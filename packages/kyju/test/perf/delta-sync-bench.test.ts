import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nanoid } from "nanoid";
import { createDb, type Db } from "../../src/v2/db/db";
import { createReplica } from "../../src/v2/replica/replica";
import { createClient } from "../../src/v2/client/client";
import { VERSION } from "../../src/v2/shared";
import { dbStringify } from "../../src/v2/transport";
import type { DbSendEvent, ServerEvent } from "../../src/v2/shared";
import { testSchema, type TestSchema } from "../helpers";

function tmpDbPath() {
  return path.join(os.tmpdir(), `kyju-delta-bench-${nanoid()}`);
}

let cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups) await fn();
  cleanups = [];
});

/**
 * zenbu.js#29 — bytes over the wire on reconnect, before vs after.
 *
 * "Before" is simply what a fresh (never-connected) replica gets: a full
 * root sync, because that's what every reconnect got pre-fix. "After" is
 * what a genuinely reconnecting replica (one that already has most of the
 * document) gets once delta sync can serve it. Both are captured as the
 * real, `dbStringify`-serialized `ConnectAck` — the literal bytes that
 * would cross a WebSocket.
 */
describe("delta sync wire bytes (#29)", () => {
  it("reconnect after a small change ships only the changed field, not the whole document", async () => {
    const dbPath = tmpDbPath();
    const routes = new Map<string, (event: ServerEvent | DbSendEvent) => void>();
    const acksByReplica = new Map<string, string[]>();

    const db: Db = await createDb({
      schema: testSchema,
      path: dbPath,
      send: (event: DbSendEvent) => {
        if (event.kind === "db-update" && (event.message as any).type === "ack") {
          const bytes = dbStringify(event.message);
          const list = acksByReplica.get(event.replicaId) ?? [];
          list.push(bytes);
          acksByReplica.set(event.replicaId, list);
        }
        routes.get(event.replicaId)?.(event);
      },
    });
    cleanups.push(async () => {
      await db.flush().catch(() => {});
      fs.rmSync(dbPath, { recursive: true, force: true });
    });

    // Build a "representative" document: a chat-app-shaped settings blob
    // with ~40 fields, some nested — big enough that resending the whole
    // thing on every reconnect is meaningfully wasteful.
    await db.client.update((root: any) => {
      root.workspace = {
        name: "Acme Corp",
        theme: "dark",
        locale: "en-US",
        timezone: "America/Los_Angeles",
      };
      root.app = { settings: {} };
      for (let i = 0; i < 40; i++) {
        root.app.settings[`field${i}`] = `default-value-${i}-${"x".repeat(30)}`;
      }
    });

    const replica = createReplica({
      send: (event) => { db.postMessage(event); },
      maxPageSizeBytes: 1024 * 1024,
    });
    routes.set(replica.replicaId, (event) => { replica.postMessage(event as any); });
    await replica.postMessage({ kind: "connect", version: VERSION });

    const fullConnectAckBytes = acksByReplica.get(replica.replicaId)!.at(-1)!.length;

    // Simulate a drop: stop routing broadcasts to this replica (it doesn't
    // see the next write land) without a graceful disconnect.
    routes.delete(replica.replicaId);
    await db.client.update((root: any) => {
      root.app.settings.field7 = "updated-value";
    });

    // Reconnect — this is the case #29 targets.
    routes.set(replica.replicaId, (event) => { replica.postMessage(event as any); });
    await replica.postMessage({ kind: "connect", version: VERSION });

    const reconnectAckBytes = acksByReplica.get(replica.replicaId)!.at(-1)!.length;

    const client = createClient<TestSchema>(replica);
    expect((client.readRoot() as any).app.settings.field7).toBe("updated-value");

    const reduction = fullConnectAckBytes / reconnectAckBytes;
    console.log(
      `[perf] reconnect wire bytes — full: ${fullConnectAckBytes}B, ` +
        `delta: ${reconnectAckBytes}B, reduction: ${reduction.toFixed(1)}x`,
    );

    // Honest bound: the delta ack must be substantially smaller, not just
    // technically smaller — this is the whole point of the fix.
    expect(reconnectAckBytes).toBeLessThan(fullConnectAckBytes / 5);
  });

  it("reconnect with zero missed writes ships an almost-empty ack", async () => {
    const dbPath = tmpDbPath();
    const routes = new Map<string, (event: ServerEvent | DbSendEvent) => void>();
    const acksByReplica = new Map<string, string[]>();

    const db: Db = await createDb({
      schema: testSchema,
      path: dbPath,
      send: (event: DbSendEvent) => {
        if (event.kind === "db-update" && (event.message as any).type === "ack") {
          const bytes = dbStringify(event.message);
          const list = acksByReplica.get(event.replicaId) ?? [];
          list.push(bytes);
          acksByReplica.set(event.replicaId, list);
        }
        routes.get(event.replicaId)?.(event);
      },
    });
    cleanups.push(async () => {
      await db.flush().catch(() => {});
      fs.rmSync(dbPath, { recursive: true, force: true });
    });

    await db.client.update((root: any) => {
      root.workspace = { name: "Acme Corp", theme: "dark" };
    });

    const replica = createReplica({
      send: (event) => { db.postMessage(event); },
      maxPageSizeBytes: 1024 * 1024,
    });
    routes.set(replica.replicaId, (event) => { replica.postMessage(event as any); });
    await replica.postMessage({ kind: "connect", version: VERSION });
    const fullBytes = acksByReplica.get(replica.replicaId)!.at(-1)!.length;

    routes.delete(replica.replicaId);
    routes.set(replica.replicaId, (event) => { replica.postMessage(event as any); });
    await replica.postMessage({ kind: "connect", version: VERSION });
    const noopReconnectBytes = acksByReplica.get(replica.replicaId)!.at(-1)!.length;

    console.log(
      `[perf] no-op reconnect wire bytes — full: ${fullBytes}B, delta: ${noopReconnectBytes}B`,
    );
    // Honest, not a fixed ratio: for a document this small the fixed ack
    // envelope (type/requestId/sessionId/mode/version) is most of the
    // bytes either way, so the win here is real but modest — the
    // document-sized win is measured separately above. Still strictly
    // smaller because `ops: []` beats shipping the whole (tiny) root.
    expect(noopReconnectBytes).toBeLessThan(fullBytes);
  });
});
