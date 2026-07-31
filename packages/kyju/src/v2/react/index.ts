import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { CollectionState, ClientState, ClientEvent, KyjuJSON } from "../shared";
import type { SchemaShape, InferRoot, CollectionRefBrand, InferCollectionItem } from "../db/schema";
import type { ClientProxy } from "../client/client";
import { createReadTrackingProxy, pruneToLeafPaths, unwrapTracked } from "./read-tracking";

export type CollectionResult<Item> = {
  items: Item[];
  totalCount: number;
  collection: CollectionState | null;
  concat: (items: Item[]) => void;
};

type Replica = {
  getState: () => ClientState;
  subscribe: (cb: (state: ClientState) => void, getPaths?: () => string[][] | null) => () => void;
  postMessage: (event: ClientEvent) => Promise<void>;
  onCollectionConcat: (collectionId: string, cb: (data: { collection: CollectionState; newItems: unknown[] }) => void) => void;
  offCollectionConcat: (collectionId: string, cb: (data: { collection: CollectionState; newItems: unknown[] }) => void) => void;
};

type KyjuContextValue<TShape extends SchemaShape> = {
  client: ClientProxy<TShape>;
  replica: Replica;
};

export function createKyjuReact<
  TShape extends SchemaShape = SchemaShape,
  TRoot = InferRoot<TShape>,
>() {
  const KyjuContext = createContext<KyjuContextValue<TShape> | null>(null);

  type ProviderProps = {
    client: ClientProxy<TShape>;
    replica: Replica;
    children: ReactNode;
  };

  function KyjuProvider({ client, replica, children }: ProviderProps) {
    const value = useMemo<KyjuContextValue<TShape>>(
      () => ({ client, replica }),
      [client, replica],
    );
    return createElement(KyjuContext.Provider, { value }, children);
  }

  function useKyjuContext() {
    const ctx = useContext(KyjuContext);
    if (!ctx)
      throw new Error("useDb/useCollection must be used inside KyjuProvider");
    return ctx;
  }

  type Root = TRoot;

  function useDb(): Root;
  function useDb<T>(
    selector: (root: Root) => T,
    isEqual?: (a: T, b: T) => boolean,
  ): T;
  function useDb<T>(
    selector?: (root: Root) => T,
    isEqual?: (a: T, b: T) => boolean,
  ): T | Root {
    const { replica } = useKyjuContext();
    const selectorRef = useRef(selector);
    selectorRef.current = selector;
    const isEqualRef = useRef<((a: T, b: T) => boolean) | undefined>(isEqual);
    isEqualRef.current = isEqual;

    const cacheRef = useRef<{ output: T } | null>(null);
    // Paths the selector touched on its most recent run (zenbu.js#31). Read
    // by `getPaths` below — a thunk, not a snapshot — because the fiber
    // that decides whether to notify calls it fresh on every write, and a
    // selector's dependencies can shift between renders (conditional
    // access). `null` means "no selector" or "selector depends on the
    // whole root" (see the `sel === undefined` and identity-return cases
    // in `getSnapshot`), and always fires — matching the old
    // fire-on-every-change behavior for those cases.
    const watchedPathsRef = useRef<string[][] | null>(null);

    const subscribe = useCallback(
      (cb: () => void) => replica.subscribe(() => cb(), () => watchedPathsRef.current),
      [replica],
    );

    const getSnapshot = useCallback((): T | Root | undefined => {
      const state = replica.getState();
      if (state.kind !== "connected") return undefined;
      const root = state.root as Root;
      const sel = selectorRef.current;
      if (!sel) {
        watchedPathsRef.current = null;
        return root;
      }
      const { proxy, getPaths, rawByProxy } = createReadTrackingProxy(root);
      const selectorResult = sel(proxy as Root);
      // Unwrap any tracking-proxy references in the result back to plain
      // data before it's cached or returned — the proxy only exists to
      // observe access during this call. Returning it directly would mint
      // a fresh, never-equal object every render (see the module doc on
      // `unwrapTracked`).
      const next = unwrapTracked(selectorResult, rawByProxy) as T;
      // `next === root` means the selector returned the tracking proxy
      // itself untouched (e.g. `root => root`) — no `get` trap fired to
      // record a dependency, but the result really does depend on the
      // whole root.
      watchedPathsRef.current = next === (root as unknown as T)
        ? null
        : pruneToLeafPaths(getPaths());
      const cache = cacheRef.current;
      if (cache != null) {
        const eq = isEqualRef.current ?? shallowEqual;
        if (eq(cache.output, next)) return cache.output;
      }
      cacheRef.current = { output: next };
      return next;
    }, [replica]);

    return useSyncExternalStore(subscribe, getSnapshot) as T | Root;
  }

  function useCollection<T extends { collectionId: string } & CollectionRefBrand<unknown>>(
    ref: T | null | undefined,
  ): CollectionResult<InferCollectionItem<T>> {
    type Item = InferCollectionItem<T>;
    const { client, replica } = useKyjuContext();
    const collectionId = ref?.collectionId || null;

    // Subscribe via `client.subscribeCollection` (not raw replica messages)
    // so the client refcount is honored: two consumers of the same collection
    // (e.g. one chat in two split panes) must not unsubscribe each other.
    useEffect(() => {
      if (!collectionId) return;
      return client.subscribeCollection(collectionId);
    }, [collectionId, client]);

    // getSnapshot must be `Object.is`-stable when nothing changed, so cache
    // keyed on `collectionId` + the `CollectionState` reference.
    type Snapshot = {
      items: Item[];
      totalCount: number;
      collection: CollectionState | null;
    };
    const cacheRef = useRef<{
      id: string | null;
      collection: CollectionState | null;
      out: Snapshot;
    } | null>(null);

    const subscribe = useCallback(
      (cb: () => void) => replica.subscribe(() => cb()),
      [replica],
    );

    // Read collection state synchronously from the replica every render.
    // Mirroring into React state instead caused a one-frame flicker of the
    // previous collection's items when `collectionId` flipped.
    const getSnapshot = useCallback((): Snapshot => {
      if (!collectionId) {
        const cached = cacheRef.current;
        if (cached && cached.id === null) return cached.out;
        const out: Snapshot = { items: [], totalCount: 0, collection: null };
        cacheRef.current = { id: null, collection: null, out };
        return out;
      }
      const s = replica.getState();
      const col =
        s.kind === "connected"
          ? s.collections.find((c) => c.id === collectionId) ?? null
          : null;
      const cached = cacheRef.current;
      if (
        cached &&
        cached.id === collectionId &&
        cached.collection === col
      ) {
        return cached.out;
      }
      const out: Snapshot = {
        items: (col?.items ?? []) as Item[],
        totalCount: col?.totalCount ?? 0,
        collection: col,
      };
      cacheRef.current = { id: collectionId, collection: col, out };
      return out;
    }, [replica, collectionId]);

    const snapshot = useSyncExternalStore(subscribe, getSnapshot);

    const concat = useMemo(() => {
      if (!collectionId) return (_items: Item[]) => {};
      return (items: Item[]) => {
        replica.postMessage({
          kind: "write",
          op: { type: "collection.concat", collectionId, data: items as KyjuJSON[] },
        });
      };
    }, [collectionId, replica]);

    return useMemo(
      () => ({
        items: snapshot.items,
        totalCount: snapshot.totalCount,
        collection: snapshot.collection,
        concat,
      }),
      [snapshot, concat],
    );
  }

  return { KyjuProvider, useDb, useCollection };
}

function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  )
    return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!Object.is(a[i], (b as unknown[])[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ka = Object.keys(ao);
  const kb = Object.keys(bo);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
    if (!Object.is(ao[k], bo[k])) return false;
  }
  return true;
}
