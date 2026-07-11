import { describe, it, expect, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import zod from "zod";
import { nanoid } from "nanoid";
import { createDb } from "../src/v2/db/db";
import { createReplica } from "../src/v2/replica/replica";
import { createClient } from "../src/v2/client/client";
import { createSchema, f, type SchemaShape } from "../src/v2/db/schema";
import type { KyjuMigration, SectionConfig } from "../src/v2/migrations";
import { VERSION } from "../src/v2/shared";

function tmpDbPath() {
  return path.join(os.tmpdir(), `kyju-section-migration-validate-${nanoid()}`);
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

let cleanupPath: string | null = null;
afterEach(() => {
  if (cleanupPath) {
    fs.rmSync(cleanupPath, { recursive: true, force: true });
    cleanupPath = null;
  }
});

describe("section migration schema validation", () => {
  it("rejects and does not advance the version when migrate() output doesn't match the new schema", async () => {
    const dbPath = tmpDbPath();
    cleanupPath = dbPath;

    const initialSchema = createSchema({
      tab: f
        .object({ id: zod.string(), chatId: zod.string().nullable() })
        .default({ id: "t1", chatId: null }),
    });

    await createDb({
      path: dbPath,
      sections: [{ name: "kernel", schema: initialSchema, migrations: [] }],
      send: () => {},
    });

    const nextSchema = createSchema({
      tab: f
        .object({
          id: zod.string(),
          content: zod.discriminatedUnion("kind", [
            zod.object({ kind: zod.literal("chat"), chatId: zod.string().nullable() }),
            zod.object({ kind: zod.literal("view"), viewType: zod.string() }),
          ]),
        })
        .default({ id: "t1", content: { kind: "chat", chatId: null } }),
    });

    // Simulates the unfinished-stub bug from issue #7: migrate() never
    // actually transforms `tab` into the new shape.
    const migrations: KyjuMigration[] = [{ version: 1, migrate: (prev) => prev }];

    await expect(
      openSectionedDb(dbPath, [{ name: "kernel", schema: nextSchema, migrations }]),
    ).rejects.toThrow(/doesn't match its schema/);

    // Reopen with no migrations at all and confirm the version never
    // advanced past 0, and the data is still in its pre-migration shape --
    // the failed attempt above did not persist a half-applied state.
    const { replica } = await openSectionedDb(dbPath, [
      { name: "kernel", schema: initialSchema, migrations: [] },
    ]);
    const client = createClient<SchemaShape>(replica);
    const root = client.readRoot() as Record<string, any>;
    expect(root.kernel.tab).toEqual({ id: "t1", chatId: null });
    expect(root._plugins?.sectionMigrator?.kernel?.version ?? 0).toBe(0);
  });

  it("does not delete a section's on-disk collection when the same step's validation fails", async () => {
    const dbPath = tmpDbPath();
    cleanupPath = dbPath;

    const initialSchema = createSchema({
      title: f.string().default("hi"),
      logs: f.collection(zod.object({ msg: zod.string() })),
    });

    await createDb({
      path: dbPath,
      sections: [{ name: "alpha", schema: initialSchema, migrations: [] }],
      send: () => {},
    });

    const rootBefore = JSON.parse(fs.readFileSync(path.join(dbPath, "root.json"), "utf-8"));
    const collectionId = rootBefore.alpha.logs.collectionId;
    const collectionDir = path.join(dbPath, "collections", collectionId);
    expect(fs.existsSync(collectionDir)).toBe(true);

    const nextSchema = createSchema({
      title: f.string().default(""),
    });

    // Removes `logs` AND returns schema-invalid data (title should be a
    // string, not a number) -- validation must reject this before the
    // collection's on-disk storage gets deleted.
    const migrations: KyjuMigration[] = [
      {
        version: 1,
        operations: [{ op: "remove", key: "logs", kind: "collection" }],
        migrate: (prev) => ({ title: 123 }),
      },
    ];

    await expect(
      openSectionedDb(dbPath, [{ name: "alpha", schema: nextSchema, migrations }]),
    ).rejects.toThrow(/doesn't match its schema/);

    expect(fs.existsSync(collectionDir)).toBe(true);

    const rootAfter = JSON.parse(fs.readFileSync(path.join(dbPath, "root.json"), "utf-8"));
    expect(rootAfter.alpha.logs).toEqual(rootBefore.alpha.logs);
    expect(rootAfter._plugins?.sectionMigrator?.alpha?.version ?? 0).toBe(0);
  });

  it("still applies a correct migration normally", async () => {
    const dbPath = tmpDbPath();
    cleanupPath = dbPath;

    const initialSchema = createSchema({
      count: f.number().default(1),
    });

    await createDb({
      path: dbPath,
      sections: [{ name: "alpha", schema: initialSchema, migrations: [] }],
      send: () => {},
    });

    const nextSchema = createSchema({
      count: f.number().default(0),
      label: f.string().default(""),
    });

    const migrations: KyjuMigration[] = [
      {
        version: 1,
        migrate: (prev) => ({ count: prev.count * 10, label: "ok" }),
      },
    ];

    const { replica } = await openSectionedDb(dbPath, [
      { name: "alpha", schema: nextSchema, migrations },
    ]);
    const client = createClient<SchemaShape>(replica);
    const root = client.readRoot() as Record<string, any>;
    expect(root.alpha).toEqual({ count: 10, label: "ok" });
    expect(root._plugins.sectionMigrator.alpha.version).toBe(1);
  });

  it("does not false-positive on an intermediate step missing a field only the final schema requires", async () => {
    const dbPath = tmpDbPath();
    cleanupPath = dbPath;

    const s0 = createSchema({ x: f.number().default(1) });
    await createDb({
      path: dbPath,
      sections: [{ name: "alpha", schema: s0, migrations: [] }],
      send: () => {},
    });

    const sFinal = createSchema({
      x: f.number().default(0),
      y: f.number().default(0),
    });

    const migrations: KyjuMigration[] = [
      // v1 doesn't touch `y` at all. If validation ran against the final
      // schema on every step (instead of only the last one), this step
      // would wrongly fail since `y` is required but not yet introduced.
      { version: 1, migrate: (prev) => ({ x: prev.x + 1 }) },
      // v2 is the step that actually introduces `y`.
      { version: 2, migrate: (prev) => ({ x: prev.x, y: 5 }) },
    ];

    const { replica } = await openSectionedDb(dbPath, [
      { name: "alpha", schema: sFinal, migrations },
    ]);
    const client = createClient<SchemaShape>(replica);
    const root = client.readRoot() as Record<string, any>;
    expect(root.alpha).toEqual({ x: 2, y: 5 });
    expect(root._plugins.sectionMigrator.alpha.version).toBe(2);
  });
});
