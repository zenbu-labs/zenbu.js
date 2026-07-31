import { nanoid } from "nanoid";
import type { Schema } from "./db/schema";

export type MigrationOp =
  | { op: "add"; key: string; kind: "data"; hasDefault: boolean; default?: any }
  | { op: "add"; key: string; kind: "collection"; debugName?: string }
  | { op: "add"; key: string; kind: "blob"; debugName?: string }
  | { op: "remove"; key: string; kind: "collection" | "blob" | "data" }
  | { op: "alter"; key: string; changes: Record<string, any> };

export type KyjuMigration = {
  version: number;
  operations?: MigrationOp[];
  migrate?: (prev: any, ctx: { apply: (data: any) => any }) => any;
  /**
   * Runs after the root is written and any new collections/blobs are created.
   * Use when you need client access to concat into a fresh collection or
   * perform any async follow-up work that can't fit in the pure `migrate`
   * transform. Receives a client scoped to the DB root.
   */
  afterMigrate?: (ctx: { client: any }) => Promise<void> | void;
};

export type SectionConfig = {
  name: string;
  schema: Schema;
  migrations: KyjuMigration[];
};

function stableStringify(value: any): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map(stableStringify).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(value[k])).join(",") + "}";
}

/**
 * Returns true if `current` is "structurally equivalent" to `oldDefault`,
 * tolerating extra keys on objects that `oldDefault` didn't know about.
 *
 * Why this exists: when an alter op carries a `default` change, apply()
 * uses this to decide whether the current DB value is "still the stale
 * default" and therefore safe to overwrite with the new one. Strict
 * equality would skip the overwrite whenever an intermediate migration
 * (via a custom `migrate()`) enriched entries with new schema fields —
 * which is common. That bug left users stuck on old defaults indefinitely.
 *
 * For objects: every key in `oldDefault` must be present and match in
 * `current`; `current` is allowed to have *additional* keys (enrichment
 * artifacts). For arrays: same length + elementwise subset match. For
 * primitives: strict equality.
 */
function isDefaultSubsetMatch(current: any, oldDefault: any): boolean {
  if (oldDefault === null || oldDefault === undefined) {
    return current === oldDefault;
  }
  if (typeof oldDefault !== "object") {
    return current === oldDefault;
  }
  if (Array.isArray(oldDefault)) {
    if (!Array.isArray(current) || current.length !== oldDefault.length) return false;
    return oldDefault.every((item, i) => isDefaultSubsetMatch(current[i], item));
  }
  if (typeof current !== "object" || current === null || Array.isArray(current)) {
    return false;
  }
  for (const key of Object.keys(oldDefault)) {
    if (!(key in current)) return false;
    if (!isDefaultSubsetMatch(current[key], oldDefault[key])) return false;
  }
  return true;
}

function describeResult(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (value === undefined) return "undefined";
  return `a ${typeof value}`;
}

/**
 * Gate a migration's output before it is persisted and its version is
 * recorded. Both failure modes below used to write straight through and
 * still advance the version, which is unrecoverable: the next boot sees
 * the migration as already applied and never runs it again.
 *
 * - `migrate()` returns nothing. A stubbed-out body (`migrate: () => {}`)
 *   wrote `undefined` over the whole section.
 * - `migrate()` returns `prev` without calling `ctx.apply(prev)`, so the
 *   declared `operations` never ran. Nothing looks wrong at write time,
 *   but every key the migration promised is missing.
 *
 * `alter` ops are deliberately not checked — `applyOperations` only
 * rewrites an altered default when the current value still matches the
 * old one, so their effect is conditional by design.
 */
export function validateMigrationResult(args: {
  result: unknown;
  ops: MigrationOp[];
  target: string;
  version: number;
  custom: boolean;
}): Record<string, any> {
  const { result, ops, target, version, custom } = args;
  const where = `${target} migration to version ${version}`;

  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw new Error(
      `${where} returned ${describeResult(result)} instead of an object. ` +
        `migrate() must return the migrated data — call ctx.apply(prev) to run ` +
        `the declared operations and return its result.`,
    );
  }

  const record = result as Record<string, any>;

  // `applyOperations` runs ops in order, so only the last add/remove for a
  // key describes the state it should end in. Testing each op on its own
  // would reject a legitimate remove-then-re-add — which is the only way to
  // actually change a field's kind, since `alter`'s `kindChanged` doesn't
  // move storage — and refuse to open the DB over it.
  const finalOpByKey = new Map<string, MigrationOp>();
  for (const op of ops) {
    if (op.op === "add" || op.op === "remove") finalOpByKey.set(op.key, op);
  }

  const missing: string[] = [];
  const leftover: string[] = [];
  for (const [key, op] of finalOpByKey) {
    if (op.op === "add" && !(key in record)) missing.push(key);
    else if (op.op === "remove" && key in record) leftover.push(key);
  }
  if (missing.length === 0 && leftover.length === 0) return record;

  const detail = [
    missing.length ? `missing added key(s): ${missing.join(", ")}` : null,
    leftover.length ? `still has removed key(s): ${leftover.join(", ")}` : null,
  ]
    .filter(Boolean)
    .join("; ");

  throw new Error(
    `${where} did not apply its declared operations — ${detail}. ` +
      (custom
        ? `The migrate() body must call ctx.apply(prev) and return its result.`
        : `applyOperations did not honor the migration's operations.`),
  );
}

export function applyOperations(
  data: Record<string, any>,
  ops: MigrationOp[],
): Record<string, any> {
  const result: Record<string, any> = { ...data };

  for (const op of ops) {
    switch (op.op) {
      case "add": {
        // Make `add` idempotent: only seed the key when it's actually
        // missing. The schema-bootstrap path (`buildSchemaRoot`) and the
        // migration path can both target the same key — schema-bootstrap
        // populates a fresh section's defaults, then a later
        // `zen db generate` produces a v0→v1 migration whose `add` op
        // names that same key. If `add` blindly overwrote, the second
        // boot after `zen db generate` would clobber any user data the
        // section accumulated under the bootstrap defaults.
        //
        // The semantics that fall out: `add` declares "this key now
        // exists with this default", not "reset this key to default".
        // For genuinely-new fields the migration still fills them in
        // (key absent → defaulted). For replays / overlapping with
        // bootstrap, user data is preserved.
        if (op.kind === "collection") {
          if (!(op.key in result)) {
            result[op.key] = {
              collectionId: nanoid(),
              debugName: op.debugName ?? op.key,
            };
          }
        } else if (op.kind === "blob") {
          if (!(op.key in result)) {
            result[op.key] = {
              blobId: nanoid(),
              debugName: op.debugName ?? op.key,
            };
          }
        } else if (op.hasDefault) {
          if (!(op.key in result)) {
            result[op.key] = op.default;
          }
        } else if (!(op.key in result)) {
          result[op.key] = undefined;
        }
        break;
      }
      case "remove": {
        delete result[op.key];
        break;
      }
      case "alter": {
        if (op.changes.default) {
          const current = result[op.key];
          const oldDefault = op.changes.default.from;
          if (isDefaultSubsetMatch(current, oldDefault)) {
            result[op.key] = op.changes.default.to;
          }
        }
        break;
      }
    }
  }

  return result;
}
