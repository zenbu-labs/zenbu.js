import zod from "zod";
import type { DbPlugin } from "../db/handlers/plugins";
import type { Schema } from "../db/schema";
import { COLLECTION_REF_MARKER, getZodDefault } from "../db/schema";
import type { KyjuMigration, MigrationOp, SectionConfig } from "../migrations";
import { applyOperations } from "../migrations";

/**
 * Builds a permissive validator for a section's current schema, used to
 * catch a `migrate()` whose output doesn't match the schema it's supposed
 * to produce (see `runSectionMigrations`). Unknown keys pass through since
 * the goal is catching wrong-shaped known fields, not exhaustive exactness.
 * Blob/collection fields are validated as their on-root pointer shape only
 * (`{ blobId, debugName }` / `{ collectionId, debugName }`), never their
 * off-root content. Fields without a default are optional, mirroring
 * `InferRoot`'s `T | undefined` semantics for non-defaulted fields.
 */
function buildSectionValidator(schema: Schema): zod.ZodTypeAny {
  const shape: Record<string, zod.ZodTypeAny> = {};

  for (const [key, entry] of Object.entries(schema.shape)) {
    // Field<T> wraps the actual schema in `.schema`; raw zod / BlobRef are
    // the entry itself. Either way `fieldSchema` is the thing we test
    // markers on (mirrors the unwrapping in db.ts's buildSchemaRoot).
    const hasWrapper =
      entry && typeof entry === "object" && "schema" in entry;
    const fieldSchema = hasWrapper
      ? (entry as { schema: unknown }).schema
      : entry;
    const fs_obj = fieldSchema as Record<string, unknown>;

    if (fs_obj?.[COLLECTION_REF_MARKER]) {
      shape[key] = zod.object({
        collectionId: zod.string(),
        debugName: zod.string(),
      });
      continue;
    }

    if (fs_obj?.type === "blob") {
      shape[key] = zod.object({
        blobId: zod.string(),
        debugName: zod.string(),
      });
      continue;
    }

    const zodSchema = fieldSchema as zod.ZodTypeAny;
    const hasDefault = hasWrapper
      ? Boolean((entry as { _hasDefault?: boolean })._hasDefault)
      : getZodDefault(entry).hasDefault;

    shape[key] = hasDefault ? zodSchema : zodSchema.optional();
  }

  return zod.object(shape).passthrough();
}

export const migrationPlugin = (migrations: KyjuMigration[]): DbPlugin => ({
  name: "kyjuMigrator",
  onBeforeStart: async ({ client, pluginPath }) => {
    const targetVersion = migrations.length;

    const root = (client.readRoot() as Record<string, any>) ?? {};
    const pluginState = root?._plugins?.kyjuMigrator ?? {};
    const currentVersion: number =
      typeof pluginState === "object" && pluginState !== null
        ? (pluginState as Record<string, any>).version ?? 0
        : 0;

    if (currentVersion >= targetVersion) return;

    for (let v = currentVersion; v < targetVersion; v++) {
      const migration = migrations[v]!;
      const ops: MigrationOp[] = migration.operations ?? [];

      const removeOps = ops.filter(
        (o) =>
          o.op === "remove" && (o.kind === "collection" || o.kind === "blob"),
      );
      for (const op of removeOps) {
        await (client as any)[op.key]?.delete?.();
      }

      const currentRoot = client.readRoot() as Record<string, any>;

      const apply = (data: Record<string, any>) => applyOperations(data, ops);

      let newRoot: Record<string, any>;
      if (migration.migrate) {
        newRoot = migration.migrate(currentRoot, { apply });
      } else {
        newRoot = apply(currentRoot);
      }

      await client.update(() => newRoot as any);

      const addCollectionOps = ops.filter(
        (o): o is Extract<MigrationOp, { op: "add"; kind: "collection" }> =>
          o.op === "add" && o.kind === "collection",
      );
      for (const op of addCollectionOps) {
        await (client as any)[op.key]?.create?.();
      }

      const addBlobOps = ops.filter(
        (o): o is Extract<MigrationOp, { op: "add"; kind: "blob" }> =>
          o.op === "add" && o.kind === "blob",
      );
      for (const op of addBlobOps) {
        await (client as any)[op.key]?.create?.(new Uint8Array(0));
      }

      if (migration.afterMigrate) {
        await migration.afterMigrate({ client });
      }

      await client.update((r: any) => {
        let target = r;
        for (const segment of pluginPath) {
          if (!target[segment]) target[segment] = {};
          target = target[segment];
        }
        target.version = v + 1;
      });
    }
  },
});


export const runSectionMigrations = async (args: {
  section: SectionConfig;
  client: any;

  pluginPath: string[];
}): Promise<void> => {
  const { section, client, pluginPath } = args;
  const { name, migrations } = section;
  const targetVersion = migrations.length;

  const root = (client.readRoot() as Record<string, any>) ?? {};
  const pluginState = root?._plugins?.sectionMigrator?.[name] ?? {};
  const currentVersion: number =
    typeof pluginState === "object" && pluginState !== null
      ? (pluginState as Record<string, any>).version ?? 0
      : 0;

  if (currentVersion >= targetVersion) return;

  for (let v = currentVersion; v < targetVersion; v++) {
    const migration = migrations[v]!;
    const ops: MigrationOp[] = migration.operations ?? [];

    const currentRoot = client.readRoot() as Record<string, any>;
    const sectionData = currentRoot?.[name] ?? {};

    const apply = (data: Record<string, any>) => applyOperations(data, ops);

    let newSectionData: Record<string, any>;
    if (migration.migrate) {
      newSectionData = migration.migrate(sectionData, { apply });
    } else {
      newSectionData = apply(sectionData);
    }

    // Only the final step of this run can be checked against the current
    // schema: intermediate steps in a multi-version chain legitimately
    // don't match it yet (a field the final schema requires may only be
    // added by a later step in the same chain). Validating here, before
    // either write below, means a bad migrate() leaves both the section
    // data and its version untouched instead of silently advancing past
    // the transform that was supposed to run (see issue #7).
    if (v === targetVersion - 1) {
      const result = buildSectionValidator(section.schema).safeParse(newSectionData);
      if (!result.success) {
        const issues = result.error.issues
          .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
          .join("; ");
        throw new Error(
          `Section "${name}" migration to version ${v + 1} produced data that doesn't match its schema: ${issues}`,
        );
      }
    }

    // The destructive counterpart to `addCollectionOps`/`addBlobOps` below:
    // deliberately placed after a possible throw above (migrate() itself
    // throwing, or the validation check failing) so a rejected step never
    // deletes physical storage the root JSON still points to. Must still
    // run before the write, since `getCollectionId()` resolves each id by
    // reading the current root pointer.
    const removeOps = ops.filter(
      (o) =>
        o.op === "remove" && (o.kind === "collection" || o.kind === "blob"),
    );
    for (const op of removeOps) {
      await (client as any)[name]?.[op.key]?.delete?.();
    }

    await client.update((r: any) => {
      r[name] = newSectionData;
    });

    const addCollectionOps = ops.filter(
      (o): o is Extract<MigrationOp, { op: "add"; kind: "collection" }> =>
        o.op === "add" && o.kind === "collection",
    );
    for (const op of addCollectionOps) {
      await (client as any)[name]?.[op.key]?.create?.();
    }

    const addBlobOps = ops.filter(
      (o): o is Extract<MigrationOp, { op: "add"; kind: "blob" }> =>
        o.op === "add" && o.kind === "blob",
    );
    for (const op of addBlobOps) {
      await (client as any)[name]?.[op.key]?.create?.(new Uint8Array(0));
    }

    if (migration.afterMigrate) {
      const sectionClient = (client as any)[name];
      await migration.afterMigrate({ client: sectionClient });
    }

    await client.update((r: any) => {
      let target = r;
      for (const segment of [...pluginPath, name]) {
        if (!target[segment]) target[segment] = {};
        target = target[segment];
      }
      target.version = v + 1;
    });
  }
};

export const sectionMigrationPlugin = (
  sections: SectionConfig[],
): DbPlugin => ({
  name: "sectionMigrator",
  onBeforeStart: async ({ client, pluginPath }) => {
    for (const section of sections) {
      await runSectionMigrations({ section, client, pluginPath });
    }
  },
});
