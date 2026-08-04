import { describe, it, expect, afterEach } from "vitest";
import { setup, delay } from "./helpers";

let cleanup: () => void;
afterEach(() => cleanup?.());

/**
 * zenbu.js#31 — path-keyed subscriptions at the replica level.
 *
 * These exercise `replica.subscribe(cb, getPaths)` directly (no React)
 * so the filtering logic in `listenerShouldFire` is tested independent
 * of `useDb`'s selector-tracking layer, which has its own tests in
 * react.test.tsx.
 */
describe("replica.subscribe path filtering", () => {
  it("fires for an exact-path write and not for a sibling write", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    await ctx.replica.postMessage({
      kind: "write",
      op: { type: "root.set", path: ["app"], value: { settings: { theme: "light" }, other: 1 } },
    });

    let fires = 0;
    const unsub = ctx.replica.subscribe(() => { fires++; }, () => [["app", "settings"]]);
    fires = 0; // ignore the initial replay

    await ctx.replica.postMessage({
      kind: "write",
      op: { type: "root.set", path: ["app", "other"], value: 2 },
    });
    expect(fires).toBe(0);

    await ctx.replica.postMessage({
      kind: "write",
      op: { type: "root.set", path: ["app", "settings"], value: { theme: "dark" } },
    });
    expect(fires).toBe(1);

    unsub();
  });

  it("fires for a write to a descendant of the watched path", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    await ctx.replica.postMessage({
      kind: "write",
      op: { type: "root.set", path: ["app"], value: { settings: { theme: "light", size: "md" } } },
    });

    let fires = 0;
    const unsub = ctx.replica.subscribe(() => { fires++; }, () => [["app", "settings"]]);
    fires = 0;

    await ctx.replica.postMessage({
      kind: "write",
      op: { type: "root.set", path: ["app", "settings", "theme"], value: "dark" },
    });
    expect(fires).toBe(1);

    unsub();
  });

  it("parent-path write: fires only if the watched leaf's value actually changed", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    await ctx.replica.postMessage({
      kind: "write",
      op: { type: "root.set", path: ["app"], value: { settings: { theme: "dark" }, other: 1 } },
    });

    let fires = 0;
    const unsub = ctx.replica.subscribe(() => { fires++; }, () => [["app", "settings", "theme"]]);
    fires = 0;

    // Replace the whole `app` object wholesale, but the watched leaf
    // (`settings.theme`) keeps the same value — should NOT fire, even
    // though every container from `app` down was reallocated.
    await ctx.replica.postMessage({
      kind: "write",
      op: { type: "root.set", path: ["app"], value: { settings: { theme: "dark" }, other: 2 } },
    });
    expect(fires).toBe(0);

    // Now replace `app` again, this time actually changing the leaf.
    await ctx.replica.postMessage({
      kind: "write",
      op: { type: "root.set", path: ["app"], value: { settings: { theme: "light" }, other: 2 } },
    });
    expect(fires).toBe(1);

    unsub();
  });

  it("does not fire for an unrelated top-level write", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    let fires = 0;
    const unsub = ctx.replica.subscribe(() => { fires++; }, () => [["title"]]);
    fires = 0;

    await ctx.replica.postMessage({
      kind: "write",
      op: { type: "root.set", path: ["unrelated"], value: "noise" },
    });
    expect(fires).toBe(0);

    await ctx.replica.postMessage({ kind: "write", op: { type: "root.set", path: ["title"], value: "x" } });
    expect(fires).toBe(1);

    unsub();
  });

  it("a listener with no getPaths (back-compat) fires on every write", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    let fires = 0;
    const unsub = ctx.replica.subscribe(() => { fires++; });
    fires = 0;

    await ctx.replica.postMessage({ kind: "write", op: { type: "root.set", path: ["unrelated"], value: "a" } });
    await ctx.replica.postMessage({ kind: "write", op: { type: "root.set", path: ["title"], value: "b" } });
    expect(fires).toBe(2);

    unsub();
  });

  it("always fires across a disconnect/reconnect transition regardless of paths", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    let fires = 0;
    const unsub = ctx.replica.subscribe(() => { fires++; }, () => [["title"]]);
    fires = 0;

    await ctx.replica.postMessage({ kind: "disconnect" });
    await ctx.replica.postMessage({ kind: "connect", version: 0 });
    await delay(5);

    expect(fires).toBeGreaterThanOrEqual(1);

    unsub();
  });
});
