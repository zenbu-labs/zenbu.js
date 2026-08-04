// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import zod from "zod";
import { createKyjuReact } from "../src/v2/react/index";
import { createSchema, f, type InferSchema } from "../src/v2/db/schema";
import { setup, setupMultiClient, delay, type TestSchema } from "./helpers";

const { KyjuProvider, useDb, useCollection } = createKyjuReact<TestSchema>();

function makeWrapper(ctx: { client: any; replica: any }) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(KyjuProvider, {
      client: ctx.client,
      replica: ctx.replica,
      children,
    });
  };
}

let cleanup: () => void;
afterEach(() => cleanup?.());

describe("useDb", () => {
  it("returns full root without selector", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    const { result } = renderHook(() => useDb(), {
      wrapper: makeWrapper(ctx),
    });

    expect(result.current).toBeDefined();
    expect((result.current as any).title).toBe("untitled");
  });

  it("returns selected field with selector", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    const { result } = renderHook(() => useDb((root) => root.title), {
      wrapper: makeWrapper(ctx),
    });

    expect(result.current).toBe("untitled");
  });

  it("re-renders when selected field changes", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    let renderCount = 0;
    const { result } = renderHook(
      () => {
        renderCount++;
        return useDb((root) => root.title);
      },
      { wrapper: makeWrapper(ctx) },
    );

    expect(result.current).toBe("untitled");
    const initialRenders = renderCount;

    await act(async () => {
      await ctx.client.title.set("changed");
      await delay(20);
    });

    expect(result.current).toBe("changed");
    expect(renderCount).toBeGreaterThan(initialRenders);
  });

  it("does NOT re-render when unrelated field changes", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    let renderCount = 0;
    const { result } = renderHook(
      () => {
        renderCount++;
        return useDb((root) => root.title);
      },
      { wrapper: makeWrapper(ctx) },
    );

    expect(result.current).toBe("untitled");
    await delay(20);
    const afterInitialRenders = renderCount;

    await act(async () => {
      await ctx.replica.postMessage({
        kind: "write",
        op: { type: "root.set", path: ["unrelated"], value: "noise" },
      });
      await delay(20);
    });

    expect(result.current).toBe("untitled");
    expect(renderCount).toBe(afterInitialRenders);
  });

  it("full root re-renders on any field change", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    let renderCount = 0;
    const { result } = renderHook(
      () => {
        renderCount++;
        return useDb();
      },
      { wrapper: makeWrapper(ctx) },
    );

    await delay(20);
    const afterInitialRenders = renderCount;

    await act(async () => {
      await ctx.client.title.set("changed");
      await delay(20);
    });

    expect((result.current as any).title).toBe("changed");
    expect(renderCount).toBeGreaterThan(afterInitialRenders);
  });
});

describe("useCollection", () => {
  it("returns initial collection data after subscribe", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    await ctx.client.messages.concat([{ text: "welcome", author: "system" }]);

    const { result } = renderHook(() => {
      const messagesRef = useDb((root) => root.messages);
      return useCollection(messagesRef);
    }, {
      wrapper: makeWrapper(ctx),
    });

    await act(async () => {
      await delay(50);
    });

    expect(result.current.items.length).toBe(1);
    expect(result.current.items[0]).toEqual({
      text: "welcome",
      author: "system",
    });
    expect(result.current.collection).not.toBeNull();
    expect(typeof result.current.concat).toBe("function");
  });

  it("updates when local concat fires", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    await ctx.client.messages.concat([{ text: "seed", author: "system" }]);

    const { result } = renderHook(() => {
      const messagesRef = useDb((root) => root.messages);
      return useCollection(messagesRef);
    }, {
      wrapper: makeWrapper(ctx),
    });

    await act(async () => {
      await delay(50);
    });

    expect(result.current.items.length).toBe(1);

    await act(async () => {
      await result.current.concat([{ text: "hello", author: "me" }]);
      await delay(20);
    });

    expect(result.current.items.length).toBe(2);
    expect(result.current.items[1]).toEqual({ text: "hello", author: "me" });
  });

  it("updates when remote replica concats", async () => {
    const ctx = await setupMultiClient(2);
    cleanup = ctx.cleanup;

    const { result } = renderHook(() => {
      const messagesRef = useDb((root) => root.messages);
      return useCollection(messagesRef);
    }, {
      wrapper: makeWrapper({ client: ctx.clients[0], replica: ctx.replicas[0] }),
    });

    await act(async () => {
      await delay(50);
    });

    const initialCount = result.current.items.length;

    await act(async () => {
      await ctx.clients[1].messages.concat([{ text: "remote", author: "other" }]);
      await delay(50);
    });

    expect(result.current.items.length).toBe(initialCount + 1);
    expect(result.current.items[result.current.items.length - 1]).toEqual({
      text: "remote",
      author: "other",
    });
  });

  it("cleans up subscription on unmount", async () => {
    const ctx = await setup();
    cleanup = ctx.cleanup;

    const { unmount } = renderHook(() => {
      const messagesRef = useDb((root) => root.messages);
      return useCollection(messagesRef);
    }, {
      wrapper: makeWrapper(ctx),
    });

    await act(async () => {
      await delay(50);
    });

    unmount();
    await delay(20);

    const state = ctx.replica.getState();
    if (state.kind === "connected") {
      const collectionId = (state.root as any).messages.collectionId;
      const col = state.collections.find((c) => c.id === collectionId);
      expect(col).toBeUndefined();
    }
  });

  // Regression: when two `useCollection` hooks point at the same
  // collectionId (e.g. the same chat shown in two split panes), the
  // first hook to unmount used to send `unsubscribe-collection` to
  // the replica, which unconditionally dropped the collection from
  // local state — leaving the still-mounted hook reading empty items
  // until something else triggered a resubscribe. The fix routes
  // through the client's refcounted `subscribeCollection`, so the
  // replica only drops the collection when the last consumer leaves.
  it(
    "keeps data alive when one of two consumers on the same collection unmounts",
    async () => {
      const ctx = await setup();
      cleanup = ctx.cleanup;

      await ctx.client.messages.concat([
        { text: "shared", author: "system" },
      ]);

      // First consumer mounts and waits for the initial data to land.
      const first = renderHook(
        () => {
          const messagesRef = useDb((root) => root.messages);
          return useCollection(messagesRef);
        },
        { wrapper: makeWrapper(ctx) },
      );
      await act(async () => {
        await delay(50);
      });
      expect(first.result.current.items.length).toBe(1);

      // Second consumer mounts on the same collection — simulating
      // a split pane showing the same chat.
      const second = renderHook(
        () => {
          const messagesRef = useDb((root) => root.messages);
          return useCollection(messagesRef);
        },
        { wrapper: makeWrapper(ctx) },
      );
      await act(async () => {
        await delay(50);
      });
      expect(second.result.current.items.length).toBe(1);

      // Close the second pane.
      second.unmount();
      await act(async () => {
        await delay(50);
      });

      // First pane MUST still see the data. Previously this came back
      // as 0 because the replica had dropped the collection.
      expect(first.result.current.items.length).toBe(1);
      expect(first.result.current.items[0]).toEqual({
        text: "shared",
        author: "system",
      });

      // And new writes still flow through to the surviving consumer.
      await act(async () => {
        await ctx.client.messages.concat([
          { text: "after-close", author: "system" },
        ]);
        await delay(50);
      });
      expect(first.result.current.items.length).toBe(2);

      first.unmount();
      await delay(20);

      // After the last consumer leaves, the collection IS dropped.
      const state = ctx.replica.getState();
      if (state.kind === "connected") {
        const collectionId = (state.root as any).messages.collectionId;
        const col = state.collections.find((c) => c.id === collectionId);
        expect(col).toBeUndefined();
      }
    },
  );
});

const arraySchema = createSchema({
  items: f
    .array(
      zod.object({
        id: zod.string(),
        status: zod.string(),
      }),
    )
    .default([{ id: "a", status: "idle" }]),
});

type ArraySchema = InferSchema<typeof arraySchema>;

const arrayReact = createKyjuReact<ArraySchema>();

function makeArrayWrapper(ctx: { client: any; replica: any }) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(arrayReact.KyjuProvider, {
      client: ctx.client,
      replica: ctx.replica,
      children,
    });
  };
}

describe("useDb nested array reactivity", () => {
  it("re-renders when a nested field in an array element changes via update()", async () => {
    const ctx = await setup({ schema: arraySchema });
    cleanup = ctx.cleanup;

    let renderCount = 0;
    const { result } = renderHook(
      () => {
        renderCount++;
        return arrayReact.useDb((root) => root.items);
      },
      { wrapper: makeArrayWrapper(ctx) },
    );

    await act(async () => { await delay(20); });

    expect(result.current).toHaveLength(1);
    expect(result.current[0].status).toBe("idle");
    const afterInitial = renderCount;

    await act(async () => {
      await ctx.client.update((root: any) => {
        root.items[0].status = "streaming";
      });
      await delay(20);
    });

    expect(result.current[0].status).toBe("streaming");
    expect(renderCount).toBeGreaterThan(afterInitial);
  });
});

const nestedSchema = createSchema({
  app: f
    .object({
      settings: zod.object({ theme: zod.string() }),
      other: zod.number(),
    })
    .default({ settings: { theme: "light" }, other: 0 }),
  title: zod.string().default("untitled"),
});

type NestedSchema = InferSchema<typeof nestedSchema>;

const nestedReact = createKyjuReact<NestedSchema>();

function makeNestedWrapper(ctx: { client: any; replica: any }) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(nestedReact.KyjuProvider, {
      client: ctx.client,
      replica: ctx.replica,
      children,
    });
  };
}

describe("useDb path-keyed subscriptions (#31)", () => {
  it("re-renders when the selected nested object (or a descendant) changes", async () => {
    const ctx = await setup({ schema: nestedSchema });
    cleanup = ctx.cleanup;

    let renderCount = 0;
    const { result } = renderHook(
      () => {
        renderCount++;
        return nestedReact.useDb((root) => root.app.settings);
      },
      { wrapper: makeNestedWrapper(ctx) },
    );

    await act(async () => { await delay(20); });
    expect(result.current.theme).toBe("light");
    const afterInitial = renderCount;

    await act(async () => {
      await ctx.client.update((root: any) => {
        root.app.settings.theme = "dark";
      });
      await delay(20);
    });

    expect(result.current.theme).toBe("dark");
    expect(renderCount).toBeGreaterThan(afterInitial);
  });

  it("does NOT re-render when a sibling field changes", async () => {
    const ctx = await setup({ schema: nestedSchema });
    cleanup = ctx.cleanup;

    let renderCount = 0;
    const { result } = renderHook(
      () => {
        renderCount++;
        return nestedReact.useDb((root) => root.app.settings);
      },
      { wrapper: makeNestedWrapper(ctx) },
    );

    await act(async () => { await delay(20); });
    const afterInitial = renderCount;

    await act(async () => {
      await ctx.client.update((root: any) => {
        root.app.other = 42;
      });
      await delay(20);
    });

    // Value is unchanged; a stray notify would still not flip the
    // returned object (shallowEqual), but render count is the more
    // direct signal that the write-anywhere-in-app doesn't even trigger
    // a re-check for this hook.
    expect(result.current.theme).toBe("light");
    expect(renderCount).toBe(afterInitial);

    await act(async () => {
      await ctx.client.update((root: any) => {
        (root as any).unrelated = "noise";
      });
      await delay(20);
    });
    expect(renderCount).toBe(afterInitial);
  });

  it("identity selector (`root => root`) still re-renders on any change", async () => {
    const ctx = await setup({ schema: nestedSchema });
    cleanup = ctx.cleanup;

    let renderCount = 0;
    const { result } = renderHook(
      () => {
        renderCount++;
        return nestedReact.useDb((root) => root);
      },
      { wrapper: makeNestedWrapper(ctx) },
    );

    await act(async () => { await delay(20); });
    const afterInitial = renderCount;

    await act(async () => {
      await ctx.client.update((root: any) => {
        root.app.other = 99;
      });
      await delay(20);
    });

    expect((result.current as any).app.other).toBe(99);
    expect(renderCount).toBeGreaterThan(afterInitial);
  });
});

const byIdSchema = createSchema({
  app: f
    .object({
      byId: zod.record(zod.string(), zod.object({ title: zod.string() })),
    })
    .default({ byId: { a: { title: "first" } } }),
});

type ByIdSchema = InferSchema<typeof byIdSchema>;

const byIdReact = createKyjuReact<ByIdSchema>();

function makeByIdWrapper(ctx: { client: any; replica: any }) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(byIdReact.KyjuProvider, {
      client: ctx.client,
      replica: ctx.replica,
      children,
    });
  };
}

describe("useDb getSnapshot fast path (#31 perf)", () => {
  it("does not re-run a stable selector when neither root nor selector changed", async () => {
    const ctx = await setup({ schema: nestedSchema });
    cleanup = ctx.cleanup;

    let selectorCalls = 0;
    // Stable reference across renders — the shape a `useCallback`-wrapped
    // selector has, which is the documented remedy for a heavy selector.
    const stableSelector = (root: any) => {
      selectorCalls++;
      return root.app.settings;
    };

    const { result, rerender } = renderHook(
      () => nestedReact.useDb(stableSelector),
      { wrapper: makeNestedWrapper(ctx) },
    );

    await act(async () => { await delay(20); });
    expect(result.current.theme).toBe("light");
    const callsAfterMount = selectorCalls;

    // Re-renders with no store change must hit the fast path: the selector
    // is NOT invoked again (no read-tracking proxy rebuilt).
    rerender();
    rerender();
    expect(selectorCalls).toBe(callsAfterMount);

    // A real store change falls through to a full recompute.
    await act(async () => {
      await ctx.client.update((root: any) => {
        root.app.settings.theme = "dark";
      });
      await delay(20);
    });
    expect(result.current.theme).toBe("dark");
    expect(selectorCalls).toBeGreaterThan(callsAfterMount);
  });
});

describe("useDb returned-object stale-after-edit regression (#31)", () => {
  it("re-renders on an edit to a field of the object the selector RETURNED, not just the field it matched on", async () => {
    const ctx = await setup({ schema: arraySchema });
    cleanup = ctx.cleanup;

    // Seed two items so `.find` genuinely traverses and matches by id.
    await ctx.client.update((root: any) => {
      root.items = [
        { id: "a", status: "idle" },
        { id: "b", status: "idle" },
      ];
    });

    let renderCount = 0;
    const { result } = renderHook(
      () => {
        renderCount++;
        // Classic pattern: select an element by id, then read a DIFFERENT
        // field of that element. The `.find` predicate reads `.id`, but the
        // component depends on the whole returned object.
        const item = arrayReact.useDb((root) =>
          root.items.find((m: any) => m.id === "b"),
        );
        return (item as any)?.status;
      },
      { wrapper: makeArrayWrapper(ctx) },
    );

    await act(async () => { await delay(20); });
    expect(result.current).toBe("idle");
    const afterInitial = renderCount;

    // Edit a field of the RETURNED object that the selector never read.
    await act(async () => {
      await ctx.client.update((root: any) => {
        const it = root.items.find((m: any) => m.id === "b");
        it.status = "streaming";
      });
      await delay(20);
    });

    // Pre-fix: the returned object's path (`["items","1"]`) was pruned
    // behind the deeper `["items","1","id"]` read, so this edit produced no
    // notify and the hook stayed stuck on "idle".
    expect(result.current).toBe("streaming");
    expect(renderCount).toBeGreaterThan(afterInitial);
  });
});

describe("useDb pruneToLeafPaths shape-vs-traversal regression (#31)", () => {
  it("re-renders when a key is added under an object whose keys AND a leaf under a sibling key are both read", async () => {
    const ctx = await setup({ schema: byIdSchema });
    cleanup = ctx.cleanup;

    let renderCount = 0;
    const { result } = renderHook(
      () => {
        renderCount++;
        return byIdReact.useDb((root) => {
          // Joined into a primitive string (rather than returning the
          // fresh `Object.keys()` array itself) so `shallowEqual` can
          // correctly recognize repeated snapshots as equal.
          const ids = Object.keys(root.app.byId).sort().join(",");
          return { ids, aTitle: root.app.byId.a.title };
        });
      },
      { wrapper: makeByIdWrapper(ctx) },
    );

    await act(async () => { await delay(20); });
    expect(result.current.ids).toBe("a");
    expect(result.current.aTitle).toBe("first");
    const afterInitial = renderCount;

    await act(async () => {
      await ctx.client.update((root: any) => {
        root.app.byId.b = { title: "second" };
      });
      await delay(20);
    });

    expect(result.current.ids).toBe("a,b");
    expect(renderCount).toBeGreaterThan(afterInitial);
  });
});
