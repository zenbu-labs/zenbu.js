import { describe, it, expect } from "vitest";
import { nanoid } from "nanoid";
import { createProxy } from "../../src/proxy";
import { createPendingRequests } from "../../src/pending";
import { deserialize, serialize } from "../../src/protocol";

/**
 * zenbu.js#33 — micro-benchmark of RPC proxy call overhead.
 *
 * `createProxy` re-creates this exact pre-fix shape (a fresh `Proxy` +
 * path array on every `get`) so the comparison is against real prior
 * behavior rather than a synthetic strawman.
 */
const createUncachedProxy = (deps: {
  send: (data: string) => void;
  pending: ReturnType<typeof createPendingRequests>;
}) => {
  const makeProxy = (currentPath: string[]): any => {
    return new Proxy(function () {}, {
      get(_target, prop) {
        if (typeof prop === "symbol") return undefined;
        return makeProxy([...currentPath, prop as string]);
      },
      apply(_target, _thisArg, args: unknown[]) {
        const id = nanoid();
        const promise = deps.pending.add(id);
        deps.send(serialize({ type: "request", id, path: currentPath, args }));
        return promise;
      },
    });
  };
  return makeProxy([]) as any;
};

function bench(makeCall: () => void, iterations: number): number {
  // Warm up so both variants get a fair shot at JIT optimization.
  for (let i = 0; i < 1000; i++) makeCall();
  const start = performance.now();
  for (let i = 0; i < iterations; i++) makeCall();
  return performance.now() - start;
}

describe("zenrpc proxy call overhead (#33)", () => {
  it("full round-trip call (traverse + invoke + serialize) — honest numbers", () => {
    // End-to-end cost per call: property traversal, `nanoid()`, pending-map
    // insert, and `JSON.stringify` of the request. Reported for honesty —
    // the traversal savings below are real, but on the full call path
    // they're dwarfed by id generation and serialization, so don't expect
    // a large ratio here. The fix targets the traversal component
    // specifically (isolated in the next test), not full call overhead.
    const ITERATIONS = 50_000;

    const pendingA = createPendingRequests();
    const uncached = createUncachedProxy({
      send: (data) => {
        const msg = deserialize(data);
        if (msg.type === "request") pendingA.resolve(msg.id, undefined);
      },
      pending: pendingA,
    });

    const pendingB = createPendingRequests();
    const cached = createProxy<{ users: { get: (id: string) => unknown } }>({
      send: (data) => {
        const msg = deserialize(data);
        if (msg.type === "request") pendingB.resolve(msg.id, undefined);
      },
      pending: pendingB,
    });

    const uncachedMs = bench(() => {
      void uncached.users.get("id");
    }, ITERATIONS);

    const cachedMs = bench(() => {
      void cached.users.get("id");
    }, ITERATIONS);

    console.log(
      `[perf] full call, ${ITERATIONS} calls — ` +
        `uncached: ${uncachedMs.toFixed(1)}ms, cached: ${cachedMs.toFixed(1)}ms, ` +
        `ratio: ${(uncachedMs / cachedMs).toFixed(2)}x`,
    );

    // Must not regress the full call path; generous bound for CI noise.
    expect(cachedMs).toBeLessThan(uncachedMs * 1.3);
  });

  it("repeated path traversal without invocation — isolates the allocation fix", () => {
    // Property access without calling isolates exactly what #33 targets:
    // proxies frequently re-read the same nested path (e.g. across
    // re-renders, or building up `client.a.b.c` before deciding whether to
    // call it) far more often than they invoke it. Here the id/serialize
    // cost from the test above is absent, so the traversal saving is the
    // whole signal.
    const ITERATIONS = 200_000;

    const uncached = createUncachedProxy({ send: () => {}, pending: createPendingRequests() });
    const cached = createProxy<{ a: { b: { c: { d: () => void } } } }>({
      send: () => {},
      pending: createPendingRequests(),
    });

    const uncachedMs = bench(() => {
      void uncached.a.b.c.d;
    }, ITERATIONS);

    const cachedMs = bench(() => {
      void cached.a.b.c.d;
    }, ITERATIONS);

    const speedup = uncachedMs / cachedMs;
    console.log(
      `[perf] traversal-only (depth 4), ${ITERATIONS} traversals — ` +
        `uncached: ${uncachedMs.toFixed(1)}ms, cached: ${cachedMs.toFixed(1)}ms, ` +
        `speedup: ${speedup.toFixed(2)}x`,
    );

    // Real, repeatable win from eliminating the per-segment Proxy + array
    // allocation; not a tight bound, just proof it clears "meaningfully
    // faster" rather than noise-level.
    expect(speedup).toBeGreaterThan(2);
  });

  it("cached proxy returns the same node on repeated traversal (allocation elimination)", () => {
    const pending = createPendingRequests();
    const proxy = createProxy<{ a: { b: { c: () => void } } }>({
      send: () => {},
      pending,
    });

    const seen = new Set<unknown>();
    for (let i = 0; i < 1000; i++) {
      seen.add(proxy.a);
      seen.add(proxy.a.b);
      seen.add(proxy.a.b.c);
    }
    // 1000 traversals of the same 3-segment path collapse to 3 distinct
    // node objects instead of 3000 — the allocations the fix removes.
    expect(seen.size).toBe(3);
  });
});
