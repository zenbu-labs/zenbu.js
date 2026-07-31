import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nanoid } from "nanoid";
import { createDb, type Db } from "../src/v2/db/db";
import { createReplica } from "../src/v2/replica/replica";
import { createClient, type ClientProxy } from "../src/v2/client/client";
import { VERSION } from "../src/v2/shared";
import type { DbSendEvent, ServerEvent } from "../src/v2/shared";
import { testSchema, type TestSchema, getConnectedState, delay } from "./helpers";

function tmpDbPath() {
  return path.join(os.tmpdir(), `kyju-delta-sync-test-${nanoid()}`);
}

let cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups) await fn();
  cleanups = [];
});

/**
 * A DB plus a routing table replicas register themselves into. Unlike
 * `setupMultiClient`, a replica's route can be unplugged and replugged
 * independently — that's how these tests simulate "this replica missed
 * some writes" (an abrupt drop, no graceful `disconnect`) without
 * affecting any other connected replica.
 */
async function setupRoutedDb(opts?: { rootOpLogCapacity?: number }) {
  const dbPath = tmpDbPath();

  const routes = new Map<string, (event: ServerEvent | DbSendEvent) => void>();
  const capturedAcks: any[] = [];

  const db: Db = await createDb({
    schema: testSchema,
    path: dbPath,
    send: (event: DbSendEvent) => {
      if (
        event.kind === "db-update" &&
        (event.message as any).type === "ack" &&
        "mode" in (event.message as any)
      ) {
        capturedAcks.push({ replicaId: event.replicaId, ...(event.message as any) });
      }
      routes.get(event.replicaId)?.(event);
    },
    rootOpLogCapacity: opts?.rootOpLogCapacity,
  });
  cleanups.push(async () => {
    await db.flush().catch(() => {});
    fs.rmSync(dbPath, { recursive: true, force: true });
  });

  const connectReplica = async () => {
    const replica = createReplica({
      send: (event) => { db.postMessage(event); },
      maxPageSizeBytes: 1024 * 1024,
    });
    routes.set(replica.replicaId, (event) => { replica.postMessage(event as any); });
    await replica.postMessage({ kind: "connect", version: VERSION });
    const client = createClient<TestSchema>(replica);
    return { replica, client: client as ClientProxy<TestSchema> };
  };

  const unplug = (replicaId: string) => routes.delete(replicaId);
  const replug = (replicaId: string, replica: ReturnType<typeof createReplica>) =>
    routes.set(replicaId, (event) => { replica.postMessage(event as any); });

  return { db, dbPath, connectReplica, unplug, replug, capturedAcks };
}

describe("delta sync (#29)", () => {
  it("reconnect with nothing missed gets an empty delta, not the full root", async () => {
    const { connectReplica, unplug, replug, capturedAcks } = await setupRoutedDb();

    const a = await connectReplica();
    await a.client.title.set("hello");

    unplug(a.replica.replicaId);
    replug(a.replica.replicaId, a.replica);
    await a.replica.postMessage({ kind: "connect", version: VERSION });

    const lastAck = capturedAcks[capturedAcks.length - 1];
    expect(lastAck.mode).toBe("delta");
    expect(lastAck.ops).toEqual([]);
    expect(getConnectedState(a.replica).root.title).toBe("hello");
  });

  it("reconnect after missed writes converges identically to what a full sync would produce", async () => {
    const { connectReplica, unplug, replug, capturedAcks } = await setupRoutedDb();

    const a = await connectReplica();
    await a.client.title.set("v1");

    // Simulate A going offline: stop routing server broadcasts to it, but
    // the server still thinks A's session is live (no `disconnect` sent) —
    // this is what an abrupt transport drop looks like, as opposed to a
    // graceful app-initiated disconnect.
    unplug(a.replica.replicaId);

    const b = await connectReplica();
    await b.client.title.set("v2");
    await b.client.update((root: any) => {
      root.extra = { nested: { value: 42 } };
    });
    await b.client.title.set("v3");

    // A reconnects and should receive exactly the 3 missed root ops.
    replug(a.replica.replicaId, a.replica);
    await a.replica.postMessage({ kind: "connect", version: VERSION });

    const lastAck = capturedAcks.filter((ack) => ack.replicaId === a.replica.replicaId).at(-1);
    expect(lastAck.mode).toBe("delta");
    expect(lastAck.ops).toHaveLength(3);

    const stateA = getConnectedState(a.replica);
    const stateB = getConnectedState(b.replica);
    expect(stateA.root).toEqual(stateB.root);
    expect((stateA.root as any).title).toBe("v3");
    expect((stateA.root as any).extra.nested.value).toBe(42);
  });

  it("falls back to a full sync when the gap exceeds the retained op log", async () => {
    const { connectReplica, unplug, replug, capturedAcks } = await setupRoutedDb({
      rootOpLogCapacity: 2,
    });

    const a = await connectReplica();
    await a.client.title.set("start");
    unplug(a.replica.replicaId);

    const b = await connectReplica();
    // More writes than the log retains.
    for (let i = 0; i < 5; i++) {
      await b.client.title.set(`v${i}`);
    }

    replug(a.replica.replicaId, a.replica);
    await a.replica.postMessage({ kind: "connect", version: VERSION });

    const lastAck = capturedAcks.filter((ack) => ack.replicaId === a.replica.replicaId).at(-1);
    expect(lastAck.mode).toBe("full");

    const stateA = getConnectedState(a.replica);
    const stateB = getConnectedState(b.replica);
    expect(stateA.root).toEqual(stateB.root);
    expect((stateA.root as any).title).toBe("v4");
  });

  it("root.delete ops replay correctly through a delta reconnect", async () => {
    const { connectReplica, unplug, replug, capturedAcks } = await setupRoutedDb();

    const a = await connectReplica();
    await a.client.update((root: any) => {
      root.toDelete = "bye";
      root.keep = "hi";
    });
    unplug(a.replica.replicaId);

    const b = await connectReplica();
    await b.client.update((root: any) => {
      delete root.toDelete;
    });

    replug(a.replica.replicaId, a.replica);
    await a.replica.postMessage({ kind: "connect", version: VERSION });

    const lastAck = capturedAcks.filter((ack) => ack.replicaId === a.replica.replicaId).at(-1);
    expect(lastAck.mode).toBe("delta");

    const rootA = getConnectedState(a.replica).root as any;
    expect(rootA.toDelete).toBeUndefined();
    expect(rootA.keep).toBe("hi");
  });

  it("a replica that never connected before always gets a full sync", async () => {
    const { connectReplica, capturedAcks } = await setupRoutedDb();
    await (await connectReplica()).client.title.set("seed");
    const b = await connectReplica();

    const lastAck = capturedAcks.filter((ack) => ack.replicaId === b.replica.replicaId).at(-1);
    expect(lastAck.mode).toBe("full");
    expect((getConnectedState(b.replica).root as any).title).toBe("seed");
  });

  it("multiple missed writes to the same path collapse correctly (last value wins) through a delta reconnect", async () => {
    const { connectReplica, unplug, replug } = await setupRoutedDb();

    const a = await connectReplica();
    await a.client.title.set("v0");
    unplug(a.replica.replicaId);

    const b = await connectReplica();
    for (let i = 1; i <= 4; i++) {
      await b.client.title.set(`v${i}`);
    }

    replug(a.replica.replicaId, a.replica);
    await a.replica.postMessage({ kind: "connect", version: VERSION });
    await delay(5);

    expect((getConnectedState(a.replica).root as any).title).toBe("v4");
  });
});
