import { describe, it, expect, afterEach } from "vitest";
import { setup } from "../helpers";

let cleanup: () => void;
afterEach(() => cleanup?.());

/**
 * zenbu.js#31 — callback invocation counts, before vs after.
 *
 * Models the workload the issue describes: many independent `useDb`-style
 * subscribers, each watching a distinct leaf, while writes land
 * concentrated on one of them. Before the fix, every subscriber's
 * callback runs on every write anywhere in the document (flat listener
 * set, `replica.ts`'s old `for (const l of listeners) l(state)`); after
 * the fix, only the subscriber(s) whose watched path actually changed
 * run.
 */
describe("path-keyed subscription callback counts (#31)", () => {
  it("unrelated writes: path-keyed subscribers fire only for their own path, not for every subscriber", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    const SUBSCRIBER_COUNT = 200;
    const WRITE_COUNT = 50;

    await ctx.replica.postMessage({
      kind: "write",
      op: {
        type: "root.set",
        path: ["items"],
        value: Array.from({ length: SUBSCRIBER_COUNT }, (_, i) => ({ value: i })),
      },
    });

    // "Before" baseline: the exact pre-fix behavior — every listener fires
    // on every write, regardless of path relevance. Reproduced inline
    // (not by calling the real API without a 2nd arg) so the two totals
    // are measured against the identical write workload.
    let beforeFires = 0;
    const beforeUnsubs = Array.from({ length: SUBSCRIBER_COUNT }, () =>
      ctx.replica.subscribe(() => { beforeFires++; }),
    );
    beforeFires = 0; // discount each subscriber's initial replay

    for (let w = 0; w < WRITE_COUNT; w++) {
      await ctx.replica.postMessage({
        kind: "write",
        op: { type: "root.set", path: ["items", "0", "value"], value: w },
      });
    }
    for (const unsub of beforeUnsubs) unsub();

    // "After": path-keyed — each subscriber only watches its own item.
    let afterFires = 0;
    const afterUnsubs = Array.from({ length: SUBSCRIBER_COUNT }, (_, i) =>
      ctx.replica.subscribe(() => { afterFires++; }, () => [["items", String(i), "value"]]),
    );
    afterFires = 0;

    for (let w = 0; w < WRITE_COUNT; w++) {
      await ctx.replica.postMessage({
        kind: "write",
        op: { type: "root.set", path: ["items", "0", "value"], value: w },
      });
    }
    for (const unsub of afterUnsubs) unsub();

    console.log(
      `[perf] ${SUBSCRIBER_COUNT} subscribers, ${WRITE_COUNT} writes to one path — ` +
        `before (flat): ${beforeFires} callback invocations, ` +
        `after (path-keyed): ${afterFires} callback invocations, ` +
        `reduction: ${(beforeFires / afterFires).toFixed(1)}x`,
    );

    expect(beforeFires).toBe(SUBSCRIBER_COUNT * WRITE_COUNT);
    // Only the one subscriber watching items.0.value should fire, once per write.
    expect(afterFires).toBe(WRITE_COUNT);
  });

  it("relevant writes: a watched path still fires exactly once per write that touches it", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    let fires = 0;
    const unsub = ctx.replica.subscribe(() => { fires++; }, () => [["title"]]);
    fires = 0;

    const WRITE_COUNT = 25;
    for (let i = 0; i < WRITE_COUNT; i++) {
      await ctx.replica.postMessage({
        kind: "write",
        op: { type: "root.set", path: ["title"], value: `v${i}` },
      });
    }

    expect(fires).toBe(WRITE_COUNT);
    unsub();
  });
});
