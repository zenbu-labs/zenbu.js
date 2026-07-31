import { describe, it, expect, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { nanoid } from "nanoid";
import { createDb } from "../src/v2/db/db";
import { createReplica } from "../src/v2/replica/replica";
import { createClient } from "../src/v2/client/client";
import { createSchema, f, type SchemaShape } from "../src/v2/db/schema";
import type {
  KyjuMigration,
  MigrationOp,
  SectionConfig,
} from "../src/v2/migrations";
import { applyOperations, validateMigrationResult } from "../src/v2/migrations";
import { VERSION } from "../src/v2/shared";

function tmpDbPath() {
  return path.join(os.tmpdir(), `kyju-migration-validation-${nanoid()}`);
}

async function openDb(
  dbPath: string,
  schema: any,
  migrations: KyjuMigration[] = [],
) {
  let db: Awaited<ReturnType<typeof createDb>>;

  const replica = createReplica({
    send: (event) => db.postMessage(event),
    maxPageSizeBytes: 1024 * 1024,
  });

  db = await createDb({
    path: dbPath,
    schema,
    migrations,
    send: (event) => replica.postMessage(event),
  });

  await replica.postMessage({ kind: "connect", version: VERSION });
  return { db, replica };
}

async function openSectionedDb(dbPath: string, sections: SectionConfig[]) {
  let db: Awaited<ReturnType<typeof createDb>>;

  const replica = createReplica({
    send: (event) => db.postMessage(event),
    maxPageSizeBytes: 1024 * 1024,
  });

  db = await createDb({
    path: dbPath,
    sections,
    send: (event) => replica.postMessage(event),
  });

  await replica.postMessage({ kind: "connect", version: VERSION });
  return { db, replica };
}

/**
 * `onBeforeStart` rejections surface through Effect as defects, so the
 * thrown value is a wrapper rather than the original Error. Flatten
 * everything we can reach into one string before matching.
 */
async function rejectionText(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    const err = e as { message?: string; cause?: { message?: string } };
    return [err?.message, err?.cause?.message, String(e)]
      .filter(Boolean)
      .join(" | ");
  }
  throw new Error("expected the migration to reject, but it resolved");
}

let cleanupPath: string | null = null;
afterEach(() => {
  if (cleanupPath) {
    fs.rmSync(cleanupPath, { recursive: true, force: true });
    cleanupPath = null;
  }
});

describe("validateMigrationResult", () => {
  const addOp: MigrationOp = {
    op: "add",
    key: "subtitle",
    kind: "data",
    hasDefault: true,
    default: "",
  };

  it("rejects a migrate() that returned nothing", () => {
    expect(() =>
      validateMigrationResult({
        result: undefined,
        ops: [],
        target: "Root",
        version: 1,
        custom: true,
      }),
    ).toThrow(/returned undefined instead of an object/);
  });

  it("rejects null and array results", () => {
    expect(() =>
      validateMigrationResult({
        result: null,
        ops: [],
        target: "Root",
        version: 1,
        custom: true,
      }),
    ).toThrow(/returned null instead of an object/);

    expect(() =>
      validateMigrationResult({
        result: [],
        ops: [],
        target: "Root",
        version: 1,
        custom: true,
      }),
    ).toThrow(/returned an array instead of an object/);
  });

  it("rejects a result missing a declared add key", () => {
    expect(() =>
      validateMigrationResult({
        result: { title: "hello" },
        ops: [addOp],
        target: `Section "alpha"`,
        version: 3,
        custom: true,
      }),
    ).toThrow(
      /Section "alpha" migration to version 3 did not apply its declared operations — missing added key\(s\): subtitle/,
    );
  });

  it("points a custom migrate() at ctx.apply", () => {
    expect(() =>
      validateMigrationResult({
        result: { title: "hello" },
        ops: [addOp],
        target: "Root",
        version: 1,
        custom: true,
      }),
    ).toThrow(/must call ctx\.apply\(prev\) and return its result/);
  });

  it("rejects a result that still carries a declared remove key", () => {
    expect(() =>
      validateMigrationResult({
        result: { legacy: 1 },
        ops: [{ op: "remove", key: "legacy", kind: "data" }],
        target: "Root",
        version: 2,
        custom: true,
      }),
    ).toThrow(/still has removed key\(s\): legacy/);
  });

  it("accepts a correctly applied result", () => {
    const result = { title: "hello", subtitle: "" };
    expect(
      validateMigrationResult({
        result,
        ops: [addOp],
        target: "Root",
        version: 1,
        custom: true,
      }),
    ).toBe(result);
  });

  it("accepts an add key explicitly set to undefined", () => {
    // `applyOperations` seeds non-defaulted adds as `undefined`; the key
    // being present is what matters.
    const result = { maybe: undefined };
    expect(
      validateMigrationResult({
        result,
        ops: [{ op: "add", key: "maybe", kind: "data", hasDefault: false }],
        target: "Root",
        version: 1,
        custom: false,
      }),
    ).toBe(result);
  });

  it("accepts remove-then-re-add of the same key", () => {
    // The only way to change a field's kind: drop it and add it back.
    // Ops apply in order, so the key legitimately survives.
    const ops: MigrationOp[] = [
      { op: "remove", key: "avatar", kind: "data" },
      { op: "add", key: "avatar", kind: "blob", debugName: "avatar" },
    ];
    const applied = applyOperations({ avatar: "old", other: 1 }, ops);
    expect("avatar" in applied).toBe(true);

    expect(
      validateMigrationResult({
        result: applied,
        ops,
        target: "Root",
        version: 1,
        custom: false,
      }),
    ).toBe(applied);
  });

  it("accepts add-then-remove of the same key", () => {
    const ops: MigrationOp[] = [
      { op: "add", key: "temp", kind: "data", hasDefault: true, default: 0 },
      { op: "remove", key: "temp", kind: "data" },
    ];
    const applied = applyOperations({ keep: 1 }, ops);
    expect("temp" in applied).toBe(false);

    expect(
      validateMigrationResult({
        result: applied,
        ops,
        target: "Root",
        version: 1,
        custom: false,
      }),
    ).toBe(applied);
  });

  it("still rejects a migrate() that drops a re-added key", () => {
    const ops: MigrationOp[] = [
      { op: "remove", key: "avatar", kind: "data" },
      { op: "add", key: "avatar", kind: "blob", debugName: "avatar" },
    ];
    expect(() =>
      validateMigrationResult({
        result: { other: 1 },
        ops,
        target: "Root",
        version: 1,
        custom: true,
      }),
    ).toThrow(/missing added key\(s\): avatar/);
  });

  it("ignores alter ops, whose effect is conditional by design", () => {
    const result = { theme: "dark" };
    expect(
      validateMigrationResult({
        result,
        ops: [
          { op: "alter", key: "theme", changes: { default: { from: "dark", to: "light" } } },
        ],
        target: "Root",
        version: 1,
        custom: true,
      }),
    ).toBe(result);
  });
});

describe("migration plugin refuses to advance past a broken migrate()", () => {
  it("an empty migrate() body fails instead of wiping the root", async () => {
    const dbPath = tmpDbPath();
    cleanupPath = dbPath;

    const schema = createSchema({ title: f.string().default("hello") });

    await createDb({
      path: dbPath,
      schema,
      migrations: [],
      send: () => {},
    });

    const text = await rejectionText(() =>
      openDb(dbPath, schema, [
        {
          version: 1,
          // The stub an author leaves behind before filling it in.
          migrate: () => {},
        } as KyjuMigration,
      ]),
    );

    expect(text).toMatch(/returned undefined instead of an object/);
  });

  it("a migrate() that never calls apply() leaves the DB re-migratable", async () => {
    const dbPath = tmpDbPath();
    cleanupPath = dbPath;

    const initialSchema = createSchema({ title: f.string().default("hello") });

    await createDb({
      path: dbPath,
      schema: initialSchema,
      migrations: [],
      send: () => {},
    });

    const nextSchema = createSchema({
      title: f.string().default(""),
      subtitle: f.string().default(""),
    });

    const ops: MigrationOp[] = [
      { op: "add", key: "subtitle", kind: "data", hasDefault: true, default: "" },
    ];

    const text = await rejectionText(() =>
      openDb(dbPath, nextSchema, [
        {
          version: 1,
          operations: ops,
          // Forgot `apply(prev)` — the declared add never runs.
          migrate: (prev) => prev,
        },
      ]),
    );
    expect(text).toMatch(/did not apply its declared operations/);
    expect(text).toMatch(/missing added key\(s\): subtitle/);

    // The version was never recorded, so fixing the migration and
    // reopening still runs it. This is the property issue #7 is about:
    // the DB must not be permanently stuck at the stale shape.
    const { replica } = await openDb(dbPath, nextSchema, [
      {
        version: 1,
        operations: ops,
        migrate: (prev, { apply }) => {
          const result = apply(prev);
          result.subtitle = `${prev.title} (derived)`;
          return result;
        },
      },
    ]);

    const client = createClient<SchemaShape>(replica);
    const root = client.readRoot() as Record<string, any>;
    expect(root.title).toBe("hello");
    expect(root.subtitle).toBe("hello (derived)");
    expect(root._plugins.kyjuMigrator.version).toBe(1);
  });
});

describe("section migrations refuse to advance past a broken migrate()", () => {
  it("a section migrate() that never calls apply() leaves the section re-migratable", async () => {
    const dbPath = tmpDbPath();
    cleanupPath = dbPath;

    const initialSchema = createSchema({ x: f.number().default(1) });
    const schema = createSchema({
      x: f.number().default(1),
      y: f.number().default(0),
    });

    await createDb({
      path: dbPath,
      sections: [{ name: "alpha", schema: initialSchema, migrations: [] }],
      send: () => {},
    });

    const ops: MigrationOp[] = [
      { op: "add", key: "y", kind: "data", hasDefault: true, default: 10 },
    ];

    const text = await rejectionText(() =>
      openSectionedDb(dbPath, [
        {
          name: "alpha",
          schema,
          migrations: [{ version: 1, operations: ops, migrate: (prev) => prev }],
        },
      ]),
    );
    expect(text).toMatch(/Section "alpha" migration to version 1/);
    expect(text).toMatch(/missing added key\(s\): y/);

    const { replica } = await openSectionedDb(dbPath, [
      {
        name: "alpha",
        schema,
        migrations: [
          {
            version: 1,
            operations: ops,
            migrate: (prev, { apply }) => apply(prev),
          },
        ],
      },
    ]);

    const client = createClient<SchemaShape>(replica);
    const root = client.readRoot() as Record<string, any>;
    expect(root.alpha.x).toBe(1);
    expect(root.alpha.y).toBe(10);
    expect(root._plugins.sectionMigrator.alpha.version).toBe(1);
  });
});
