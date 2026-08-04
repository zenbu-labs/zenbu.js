import { describe, it, expect } from "vitest";
import { createReplica } from "../src/v2/replica/replica";
import { getConnectedState, delay } from "./helpers";
import { VERSION } from "../src/v2/shared";
import type { ServerEvent, ClientState } from "../src/v2/shared";

/**
 * Regression coverage for the reconnect-drift bug (zenbu.js#29): an
 * optimistic write the server REJECTS (`WriteFailedError`) used to stay
 * visible on the replica forever, because reconnect switched from full
 * resync to delta sync — which layers the server's missed ops onto the
 * local root instead of replacing it, so it can no longer heal local drift.
 *
 * These tests drive the replica against a hand-rolled mock server so a
 * rejection can be provoked deterministically (the real db-side `setAtPath`
 * almost never throws). The fix rolls the optimistic apply back the moment
 * the rejection ack lands, so the replica's root can't diverge from the
 * server and a subsequent delta reconnect stays sound.
 */

type Ack = Record<string, unknown> & { type: "ack"; requestId: string };

/** A mock server: routes the replica's `ServerEvent`s to canned acks. The
 * `onWrite` hook lets a test decide, per write op, whether to accept
 * (return the resulting version) or reject (return a `WriteFailedError`). */
function makeMockServer(opts: {
  initialRoot: Record<string, unknown>;
  onWrite: (op: any) => { ok: true; version: number } | { ok: false };
}) {
  let replica!: ReturnType<typeof createReplica>;
  let version = 0;
  let sessionCounter = 0;
  // The server's authoritative root: only ACCEPTED writes mutate it.
  let serverRoot: Record<string, unknown> = { ...opts.initialRoot };
  // Root ops the server accepted, in order — replayed as a delta on
  // reconnect (mirrors the real op-log / getOpsSince behavior).
  const acceptedOps: any[] = [];
  const acks: Ack[] = [];

  const reply = (message: Ack) => {
    acks.push(message);
    queueMicrotask(() => {
      void replica.postMessage({ kind: "db-update", message } as any);
    });
  };

  const applyOp = (op: any) => {
    if (op.type === "root.set") {
      // shallow-only is enough for these tests (single-segment paths)
      if (op.path.length === 1) serverRoot = { ...serverRoot, [op.path[0]]: op.value };
    } else if (op.type === "root.delete") {
      if (op.path.length === 1) {
        const next = { ...serverRoot };
        delete next[op.path[0]];
        serverRoot = next;
      }
    }
  };

  const send = (event: ServerEvent) => {
    switch (event.kind) {
      case "connect": {
        const { requestId, sinceVersion } = event.message;
        const sessionId = `session-${sessionCounter++}`;
        if (sinceVersion !== undefined && sinceVersion <= version) {
          // Delta: exactly the ops accepted since `sinceVersion`.
          const ops = acceptedOps.slice(sinceVersion);
          reply({ type: "ack", requestId, sessionId, mode: "delta", ops, version } as any);
        } else {
          reply({ type: "ack", requestId, sessionId, mode: "full", root: serverRoot, version } as any);
        }
        return;
      }
      case "disconnect": {
        reply({ type: "ack", requestId: event.message.requestId, sessionId: event.message.sessionId } as any);
        return;
      }
      case "write": {
        const { requestId, sessionId } = event as any;
        const verdict = opts.onWrite(event.op);
        if (verdict.ok) {
          applyOp(event.op);
          acceptedOps.push(event.op);
          version = verdict.version;
          reply({ type: "ack", requestId, sessionId, version } as any);
        } else {
          reply({
            type: "ack",
            requestId,
            sessionId,
            error: { _tag: "WriteFailedError", message: "rejected by mock server" },
          } as any);
        }
        return;
      }
      default:
        return;
    }
  };

  replica = createReplica({ send, maxPageSizeBytes: 1024 * 1024 });

  const triggerReconnect = () =>
    replica.postMessage({ kind: "db-update", message: { type: "reconnect" } } as any);

  return { replica, triggerReconnect, getServerRoot: () => serverRoot };
}

const titleOf = (s: ClientState) => (s.kind === "connected" ? (s.root as any).title : null);

describe("optimistic write rollback on server rejection (#29 reconnect drift)", () => {
  it("rolls a rejected write back so local state matches the server again", async () => {
    const mock = makeMockServer({
      initialRoot: { title: "server" },
      onWrite: () => ({ ok: false }), // reject every write
    });

    const seen: (string | null)[] = [];
    mock.replica.subscribe((s) => seen.push(titleOf(s)));

    await mock.replica.postMessage({ kind: "connect", version: VERSION });
    expect((getConnectedState(mock.replica).root as any).title).toBe("server");

    await mock.replica.postMessage({
      kind: "write",
      op: { type: "root.set", path: ["title"], value: "rejected" },
    });
    await delay(10);

    // The optimistic apply DID happen (a subscriber saw it transiently)...
    expect(seen).toContain("rejected");
    // ...but the rejection rolled it back, so local state matches the server.
    expect((getConnectedState(mock.replica).root as any).title).toBe("server");
  });

  it("a reconnect (delta) after a rejected write does not resurrect it", async () => {
    const mock = makeMockServer({
      initialRoot: { title: "server" },
      onWrite: (op) =>
        // Accept normal writes, reject only the poisoned one.
        op.type === "root.set" && op.path[0] === "title" && op.value === "rejected"
          ? { ok: false }
          : { ok: true, version: 1 },
    });

    await mock.replica.postMessage({ kind: "connect", version: VERSION });

    // An accepted write first, to advance the server version so reconnect
    // takes the delta path (the interesting case that used to keep drift).
    await mock.replica.postMessage({
      kind: "write",
      op: { type: "root.set", path: ["accepted"], value: 1 },
    });
    await delay(10);

    // Now a rejected write — rolled back locally.
    await mock.replica.postMessage({
      kind: "write",
      op: { type: "root.set", path: ["title"], value: "rejected" },
    });
    await delay(10);
    expect((getConnectedState(mock.replica).root as any).title).toBe("server");

    // Reconnect via delta sync. Because the rejected write never entered
    // local state, the delta reconstructs a root identical to the server's.
    await mock.triggerReconnect();
    await delay(20);

    const root = getConnectedState(mock.replica).root as any;
    expect(root.title).toBe("server");
    expect(root.accepted).toBe(1);
    expect(root).toEqual(mock.getServerRoot());
  });

  it("in a rejected batch, keeps the accepted ops and drops the rest", async () => {
    // Batch [set a=1, set b=2, set c=3]; server rejects the op that sets b.
    const mock = makeMockServer({
      initialRoot: {},
      onWrite: (op) => {
        if (op.type === "root.set" && op.path[0] === "b") return { ok: false };
        return { ok: true, version: 1 };
      },
    });

    await mock.replica.postMessage({ kind: "connect", version: VERSION });

    await mock.replica.postMessage({
      kind: "write-batch",
      ops: [
        { type: "root.set", path: ["a"], value: 1 },
        { type: "root.set", path: ["b"], value: 2 },
        { type: "root.set", path: ["c"], value: 3 },
      ],
    });
    await delay(10);

    const root = getConnectedState(mock.replica).root as any;
    // `a` was accepted before the failure; `b` (failed) and `c` (never sent)
    // are rolled back.
    expect(root.a).toBe(1);
    expect(root.b).toBeUndefined();
    expect(root.c).toBeUndefined();
  });
});
