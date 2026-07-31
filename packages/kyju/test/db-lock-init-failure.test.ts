import { describe, it, expect, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { nanoid } from "nanoid";
import { createDb } from "../src/v2/db/db";
import { createSchema, f } from "../src/v2/db/schema";
import type { KyjuMigration } from "../src/v2/migrations";

function tmpDbPath() {
  return path.join(os.tmpdir(), `kyju-lock-init-${nanoid()}`);
}

const lockFile = (dbPath: string) => path.join(dbPath, ".lock");

let cleanupPath: string | null = null;
afterEach(() => {
  if (cleanupPath) {
    fs.rmSync(cleanupPath, { recursive: true, force: true });
    cleanupPath = null;
  }
});

describe("createDb releases the writer lock when init fails", () => {
  it("drops the lock when a migration is rejected", async () => {
    const dbPath = tmpDbPath();
    cleanupPath = dbPath;

    const initial = createSchema({ title: f.string().default("hello") });
    const db = await createDb({
      path: dbPath,
      schema: initial,
      migrations: [],
      send: () => {},
    });
    await db.close();
    expect(fs.existsSync(lockFile(dbPath))).toBe(false);

    const next = createSchema({
      title: f.string().default(""),
      subtitle: f.string().default(""),
    });
    const broken: KyjuMigration[] = [
      {
        version: 1,
        operations: [
          {
            op: "add",
            key: "subtitle",
            kind: "data",
            hasDefault: true,
            default: "",
          },
        ],
        // Never calls apply(), so the migrator rejects it.
        migrate: (prev) => prev,
      },
    ];

    await expect(
      createDb({ path: dbPath, schema: next, migrations: broken, send: () => {} }),
    ).rejects.toThrow();

    // The process outlives the failed open, so a leaked lock would carry a
    // live PID and `acquireLock` would refuse it for every sibling process.
    expect(fs.existsSync(lockFile(dbPath))).toBe(false);
  });

  it("drops the lock when init fails before any migration runs", async () => {
    const dbPath = tmpDbPath();
    cleanupPath = dbPath;

    const schema = createSchema({ x: f.number().default(1) });

    await expect(
      createDb({
        path: dbPath,
        sections: [
          { name: "dupe", schema, migrations: [] },
          { name: "dupe", schema, migrations: [] },
        ],
        send: () => {},
      }),
    ).rejects.toThrow(/Duplicate section names/);

    expect(fs.existsSync(lockFile(dbPath))).toBe(false);
  });

  it("still opens normally afterwards", async () => {
    const dbPath = tmpDbPath();
    cleanupPath = dbPath;

    const schema = createSchema({ x: f.number().default(1) });
    await expect(
      createDb({
        path: dbPath,
        sections: [
          { name: "dupe", schema, migrations: [] },
          { name: "dupe", schema, migrations: [] },
        ],
        send: () => {},
      }),
    ).rejects.toThrow();

    const db = await createDb({
      path: dbPath,
      sections: [{ name: "ok", schema, migrations: [] }],
      send: () => {},
    });
    expect(fs.existsSync(lockFile(dbPath))).toBe(true);
    await db.close();
  });
});
