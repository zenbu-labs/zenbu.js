import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { nanoid } from "nanoid";
import {
  type Ack,
  type ClientBlob,
  type ClientEvent,
  type ClientState,
  type CollectionFetchRangeAck,
  type CollectionState,
  type ConnectAck,
  type SubscribeAck,
  type BlobReadAck,
  type KyjuJSON,
  type ServerEvent,
  type WriteOp,
  ClientStateRef,
  MaxPageSizeContext,
  SendContext,
  VERSION,
} from "../shared";
import {
  applyState,
  deleteAtPath,
  getAtPath,
  makeRequestAwaiter,
  requireConnected,
  setAtPath,
  type ConnectedState,
} from "./helpers";
import { traceKyju } from "../trace";

const concatToCollection = (
  col: CollectionState,
  items: KyjuJSON[],
): CollectionState => {
  if (items.length === 0) return col;
  return {
    ...col,
    items: [...col.items, ...items],
    totalCount: col.totalCount + items.length,
  };
};

/**
 * Pure reducer: fold a single write op into a connected client state
 * snapshot. Used both for one-shot writes (`applyWrite`) and for batched
 * writes (`applyWriteBatch`), which fold N ops in a single `Ref.update`
 * so subscribers see one transition for the whole batch.
 */
const reduceWrite = (state: ConnectedState, op: WriteOp): ConnectedState => {
  switch (op.type) {
    case "root.set":
      return {
        ...state,
        root: setAtPath({ root: state.root, path: op.path, value: op.value }),
      };
    case "root.delete":
      return {
        ...state,
        root: deleteAtPath({ root: state.root, path: op.path }),
      };
    case "collection.create": {
      const collection: CollectionState = {
        id: op.collectionId,
        totalCount: op.data?.length ?? 0,
        items: op.data ?? [],
      };
      return { ...state, collections: [...state.collections, collection] };
    }
    case "collection.concat":
      return {
        ...state,
        collections: state.collections.map((col) =>
          col.id === op.collectionId
            ? concatToCollection(col, op.data)
            : col,
        ),
      };
    case "collection.delete":
      return {
        ...state,
        collections: state.collections.filter(
          (col) => col.id !== op.collectionId,
        ),
      };
    case "blob.create": {
      const blob: ClientBlob = {
        id: op.blobId,
        data: op.hot
          ? { kind: "hot", value: op.data }
          : { kind: "cold" },
        fileSize: 0,
      };
      return { ...state, blobs: [...state.blobs, blob] };
    }
    case "blob.set":
      return {
        ...state,
        blobs: state.blobs.map((blob) => {
          if (blob.id !== op.blobId) return blob;
          if (blob.data.kind === "hot") {
            return {
              ...blob,
              data: { kind: "hot" as const, value: op.data },
            };
          }
          return blob;
        }),
      };
    case "blob.delete":
      return {
        ...state,
        blobs: state.blobs.filter((blob) => blob.id !== op.blobId),
      };
  }
  op satisfies never;
  return state;
};

const applyWrite = ({
  stateRef,
  op,
}: {
  stateRef: Ref.Ref<ClientState>;
  op: WriteOp;
}) =>
  applyState({
    ref: stateRef,
    fn: (state) => reduceWrite(state, op),
  });

/**
 * Apply a whole batch in a single `Ref.update`. Subscribers see exactly
 * one state transition for the batch, even though the wire-side replication
 * still ships one server event per op.
 */
const applyWriteBatch = ({
  stateRef,
  ops,
}: {
  stateRef: Ref.Ref<ClientState>;
  ops: WriteOp[];
}) =>
  applyState({
    ref: stateRef,
    fn: (state) => ops.reduce(reduceWrite, state),
  });

// Replicated writes (events arriving from the server / other replicas)
// go through the same reducer.
const applyReplicatedWrite = applyWrite;

/** Fold a single root op into a bare root (no surrounding client state).
 * Used only to reconstruct the "server-accepted" root during rollback. */
const applyRootOp = (root: KyjuJSON, op: WriteOp): KyjuJSON => {
  switch (op.type) {
    case "root.set":
      return setAtPath({ root, path: op.path, value: op.value });
    case "root.delete":
      return deleteAtPath({ root, path: op.path });
    default:
      return root;
  }
};

/**
 * Undo the optimistic apply of the root ops at or after `failedIndex` in a
 * `write` / `write-batch` whose server ack errored (or was never accepted),
 * so the replica's local root can't keep a change the server rejected.
 *
 * Why this matters (zenbu.js#29): reconnect uses delta sync — it layers the
 * server's missed ops onto the root the replica already has rather than
 * replacing it. That's only sound if the local root never diverges from the
 * server except by ops the server WILL replay. A write the server rejected
 * (`WriteFailedError`) is never in that set, so without this rollback it
 * would stay visible forever and a delta reconnect would never repair it.
 *
 * `ops[0..failedIndex-1]` were accepted by the server (their acks came back
 * clean), so the correct local root is `priorRoot` with just those applied.
 * We revert only the paths the rejected/unsent ops touched, leaving any
 * concurrent writes to unrelated paths intact. Only root ops are delta-
 * synced (collections/blobs are re-fetched fresh on reconnect) and batches
 * only ever carry root ops, so root ops are all this needs to handle.
 */
const rollbackFailedRootOps = ({
  stateRef,
  priorRoot,
  ops,
  failedIndex,
}: {
  stateRef: Ref.Ref<ClientState>;
  priorRoot: KyjuJSON;
  ops: WriteOp[];
  failedIndex: number;
}) =>
  applyState({
    ref: stateRef,
    fn: (state) => {
      const acceptedRoot = ops
        .slice(0, failedIndex)
        .reduce(applyRootOp, priorRoot);
      let root = state.root;
      for (let i = failedIndex; i < ops.length; i++) {
        const op = ops[i]!;
        if (op.type !== "root.set" && op.type !== "root.delete") continue;
        if (op.path.length === 0) {
          // Whole-root replace: restore the server-accepted root wholesale.
          root = acceptedRoot;
          continue;
        }
        const target = getAtPath(acceptedRoot, op.path);
        root =
          target !== undefined
            ? setAtPath({ root, path: op.path, value: target as KyjuJSON })
            : deleteAtPath({ root, path: op.path });
      }
      return { ...state, root };
    },
  });

/**
 * Fold a `RootSync` connect ack (full or delta) into `{ root, version }`.
 * For `mode: "delta"`, replays the missed root ops onto the root we
 * already have — the server only sends a delta when it verified this is
 * contiguous with our last known version (see `root-version-log.ts`).
 */
const applyRootSync = (
  priorRoot: KyjuJSON | undefined,
  sync: { mode: "full"; root: KyjuJSON; version: number } | { mode: "delta"; ops: WriteOp[]; version: number },
): { root: KyjuJSON; version: number } => {
  if (sync.mode === "full") return { root: sync.root, version: sync.version };
  const root = sync.ops.reduce<KyjuJSON>((acc, op) => {
    switch (op.type) {
      case "root.set":
        return setAtPath({ root: acc, path: op.path, value: op.value });
      case "root.delete":
        return deleteAtPath({ root: acc, path: op.path });
      default:
        // Only root ops are ever written to the server's op log.
        return acc;
    }
  }, priorRoot ?? {});
  return { root, version: sync.version };
};

export type CollectionConcatCallback = (data: {
  collectionId: string;
  newItems: KyjuJSON[];
  collection: CollectionState;
}) => void;

const createReplicaEffect = (
  replicaId: string,
  collectionCallbacks: Map<string, Set<CollectionConcatCallback>>,
  // Deliberately NOT part of `ClientState`/`stateRef` (zenbu.js#29): it's
  // internal protocol bookkeeping, not observable application data, so
  // tracking it on a separate `Ref` means updating it never publishes to
  // `stateRef.changes` — a write's own version arriving asynchronously
  // after its optimistic apply doesn't cost subscribers (path-keyed or
  // whole-state, #31) an extra, no-op notify.
  rootVersionRef: Ref.Ref<number>,
) =>
  Effect.gen(function* () {
    const awaiter = makeRequestAwaiter();
    const stateRef = yield* ClientStateRef;
    const sendToServer = <T extends Ack<any, any>>(
      event: ServerEvent,
      requestId: string,
    ) =>
      Effect.gen(function* () {
        const { send } = yield* SendContext;
        const promise = awaiter.await<T>(requestId);
        send(event);
        return yield* Effect.promise(() => promise);
      });

    const mergeSubscribeAck = (ack: SubscribeAck, collectionId: string) =>
      applyState({
        ref: stateRef,
        fn: (state) => {
          const entry: CollectionState = {
            id: collectionId,
            totalCount: ack.totalCount,
            items: ack.items,
          };
          const exists = state.collections.some((col) => col.id === collectionId);
          return {
            ...state,
            collections: exists
              ? state.collections.map((col) =>
                  col.id === collectionId ? entry : col,
                )
              : [...state.collections, entry],
          };
        },
      });

    const notifyConcatCallbacks = (op: WriteOp) =>
      Effect.gen(function* () {
        if (op.type !== "collection.concat") return;
        const cbs = collectionCallbacks.get(op.collectionId);
        if (!cbs || cbs.size === 0) return;
        const currentState = yield* Ref.get(stateRef);
        if (currentState.kind !== "connected") return;
        const col = currentState.collections.find(
          (c) => c.id === op.collectionId,
        );
        if (!col) return;
        for (const cb of cbs) {
          cb({
            collectionId: op.collectionId,
            newItems: op.data,
            collection: col,
          });
        }
      });

    const postMessage = (event: ClientEvent) =>
      Effect.gen(function* () {
        switch (event.kind) {
          case "connect": {
            // If we were already connected (this is a reconnect after a
            // dropped transport, not the replica's first-ever connect),
            // tell the server our last known root version so it can try
            // to serve a delta instead of the whole document (zenbu.js#29).
            const priorState = yield* Ref.get(stateRef);
            const sinceVersion =
              priorState.kind === "connected"
                ? yield* Ref.get(rootVersionRef)
                : undefined;

            const requestId = nanoid();
            const ack = yield* sendToServer<ConnectAck>(
              {
                kind: "connect",
                message: {
                  type: "connect",
                  version: event.version,
                  requestId,
                  replicaId,
                  sinceVersion,
                },
              },
              requestId,
            );
            if (ack.error) return yield* Effect.fail(ack.error);

            const { root, version } = applyRootSync(
              priorState.kind === "connected" ? priorState.root : undefined,
              ack,
            );
            yield* Ref.set(rootVersionRef, version);
            yield* Ref.set(stateRef, {
              kind: "connected" as const,
              sessionId: ack.sessionId,
              root,
              collections: [],
              blobs: [],
            });
            return;
          }

          case "disconnect": {
            const state = yield* requireConnected({ ref: stateRef });
            const requestId = nanoid();
            const ack = yield* sendToServer<Ack<any, any>>(
              {
                kind: "disconnect",
                replicaId,
                message: {
                  type: "disconnect",
                  sessionId: state.sessionId,
                  requestId,
                },
              },
              requestId,
            );
            if (ack.error) return yield* Effect.fail(ack.error);

            yield* Ref.set(stateRef, { kind: "disconnected" as const });
            return;
          }

          case "subscribe-collection": {
            const state = yield* requireConnected({ ref: stateRef });
            const requestId = nanoid();
            const ack = yield* sendToServer<SubscribeAck>(
              {
                kind: "subscribe-collection",
                collectionId: event.collectionId,
                sessionId: state.sessionId,
                requestId,
                replicaId,
              },
              requestId,
            );
            if (ack.error) return yield* Effect.fail(ack.error);

            yield* mergeSubscribeAck(ack, event.collectionId);
            return;
          }

          case "unsubscribe-collection": {
            const state = yield* requireConnected({ ref: stateRef });
            const requestId = nanoid();
            yield* sendToServer<Ack<any, any>>(
              {
                kind: "unsubscribe-collection",
                collectionId: event.collectionId,
                sessionId: state.sessionId,
                requestId,
                replicaId,
              },
              requestId,
            );

            yield* applyState({
              ref: stateRef,
              fn: (s) => ({
                ...s,
                collections: s.collections.filter(
                  (col) => col.id !== event.collectionId,
                ),
              }),
            });
            return;
          }

          case "write": {
            const state = yield* requireConnected({ ref: stateRef });
            // Captured before the optimistic apply so a rejected write can
            // be rolled back to it (zenbu.js#29 reconnect drift).
            const priorRoot = state.root;
            yield* traceKyju(
              "kyju:replica.applyWrite",
              applyWrite({ stateRef, op: event.op }),
              { op: event.op.type },
            );
            yield* notifyConcatCallbacks(event.op);
            const writeRequestId = nanoid();
            const writeAck = yield* traceKyju(
              "kyju:replica.sendToServer",
              sendToServer<Ack<{ version?: number }>>(
                {
                  kind: "write",
                  op: event.op,
                  sessionId: state.sessionId,
                  requestId: writeRequestId,
                  replicaId,
                },
                writeRequestId,
              ),
              { op: event.op.type },
            );
            if (writeAck.error) {
              yield* rollbackFailedRootOps({
                stateRef,
                priorRoot,
                ops: [event.op],
                failedIndex: 0,
              });
              return yield* Effect.fail(writeAck.error);
            }
            // Root ops carry the server's resulting version back on the
            // ack (zenbu.js#29) — tracked on `rootVersionRef`, not
            // `stateRef`, so this costs subscribers nothing.
            if (writeAck.version !== undefined) {
              yield* Ref.set(rootVersionRef, writeAck.version);
            }
            return;
          }

          case "write-batch": {
            const state = yield* requireConnected({ ref: stateRef });
            if (event.ops.length === 0) return;
            // Captured before the optimistic batch apply so any ops the
            // server rejects (or never receives) can be rolled back while
            // keeping the ones it already accepted (zenbu.js#29 drift).
            const priorRoot = state.root;

            // ONE Ref.update for the whole batch — subscribers see one
            // transition for the entire `client.update(fn)` call, so
            // renderers can't paint partially-applied intermediate states.
            yield* traceKyju(
              "kyju:replica.applyWriteBatch",
              applyWriteBatch({ stateRef, ops: event.ops }),
              { count: event.ops.length },
            );

            // Concat callbacks (used by collection subscribers) are
            // observed once per concat op, in batch order.
            for (const op of event.ops) {
              yield* notifyConcatCallbacks(op);
            }

            // Replicate to server op-by-op so the wire protocol stays
            // unchanged. If an ack errors, roll back the failed op and any
            // not-yet-sent ops after it — the ops before it were accepted,
            // so local state converges to exactly what the server holds and
            // a later delta reconnect stays sound.
            for (let i = 0; i < event.ops.length; i++) {
              const op = event.ops[i]!;
              const writeRequestId = nanoid();
              const writeAck = yield* traceKyju(
                "kyju:replica.sendToServer",
                sendToServer<Ack<{ version?: number }>>(
                  {
                    kind: "write",
                    op,
                    sessionId: state.sessionId,
                    requestId: writeRequestId,
                    replicaId,
                  },
                  writeRequestId,
                ),
                { op: op.type },
              );
              if (writeAck.error) {
                yield* rollbackFailedRootOps({
                  stateRef,
                  priorRoot,
                  ops: event.ops,
                  failedIndex: i,
                });
                return yield* Effect.fail(writeAck.error);
              }
              if (writeAck.version !== undefined) {
                yield* Ref.set(rootVersionRef, writeAck.version);
              }
            }
            return;
          }

          case "replicated-write": {
            yield* requireConnected({ ref: stateRef });
            yield* applyReplicatedWrite({ stateRef, op: event.op });
            if (event.version !== undefined) {
              yield* Ref.set(rootVersionRef, event.version);
            }
            yield* notifyConcatCallbacks(event.op);
            return;
          }

          case "read": {
            const readState = yield* requireConnected({ ref: stateRef });
            const readRequestId = nanoid();
            const readOp = event.op;

            switch (readOp.type) {
              case "collection.fetch-range": {
                yield* sendToServer<CollectionFetchRangeAck>(
                  {
                    kind: "read",
                    op: readOp,
                    sessionId: readState.sessionId,
                    requestId: readRequestId,
                    replicaId,
                  },
                  readRequestId,
                );
                return;
              }

              case "blob.read": {
                const ack = yield* sendToServer<BlobReadAck>(
                  {
                    kind: "read",
                    op: readOp,
                    sessionId: readState.sessionId,
                    requestId: readRequestId,
                    replicaId,
                  },
                  readRequestId,
                );
                if (ack.error) return yield* Effect.fail(ack.error);

                yield* applyState({
                  ref: stateRef,
                  fn: (state) => {
                    const entry: ClientBlob = {
                      id: readOp.blobId,
                      data: { kind: "hot" as const, value: ack.data },
                      fileSize: 0,
                    };
                    const exists = state.blobs.some(
                      (b) => b.id === readOp.blobId,
                    );
                    return {
                      ...state,
                      blobs: exists
                        ? state.blobs.map((b) =>
                            b.id === readOp.blobId ? entry : b,
                          )
                        : [...state.blobs, entry],
                    };
                  },
                });
                return;
              }
            }
            readOp satisfies never;
          }

          case "db-update": {
            const msg = event.message;

            if (msg.type === "ack") {
              awaiter.resolve(msg);
              return;
            }

            yield* requireConnected({ ref: stateRef });

            switch (msg.type) {
              case "blob.metadataUpdate": {
                yield* applyState({
                  ref: stateRef,
                  fn: (state) => ({
                    ...state,
                    blobs: state.blobs.map((blob) =>
                      blob.id === msg.blobId
                        ? { ...blob, fileSize: msg.fileSize }
                        : blob,
                    ),
                  }),
                });
                return;
              }

              case "reconnect": {
                const reconState = yield* requireConnected({ ref: stateRef });
                const lastKnownVersion = yield* Ref.get(rootVersionRef);
                const disconnectId = nanoid();
                const disconnectAck = yield* sendToServer<Ack<any, any>>(
                  {
                    kind: "disconnect",
                    replicaId,
                    message: {
                      type: "disconnect",
                      sessionId: reconState.sessionId,
                      requestId: disconnectId,
                    },
                  },
                  disconnectId,
                );
                if (disconnectAck.error)
                  return yield* Effect.fail(disconnectAck.error);

                yield* Ref.set(stateRef, { kind: "disconnected" as const });

                const connectId = nanoid();
                const connectAck = yield* sendToServer<ConnectAck>(
                  {
                    kind: "connect",
                    message: {
                      type: "connect",
                      version: VERSION,
                      requestId: connectId,
                      replicaId,
                      // Captured before the disconnect above, so we still
                      // know it here — enables delta sync (zenbu.js#29).
                      sinceVersion: lastKnownVersion,
                    },
                  },
                  connectId,
                );
                if (connectAck.error)
                  return yield* Effect.fail(connectAck.error);

                const { root, version } = applyRootSync(reconState.root, connectAck);
                yield* Ref.set(rootVersionRef, version);
                yield* Ref.set(stateRef, {
                  kind: "connected" as const,
                  sessionId: connectAck.sessionId,
                  root,
                  collections: [],
                  blobs: [],
                });
                return;
              }
            }
            msg satisfies never;
          }
        }
        event satisfies never;
      });

    return { postMessage };
  });

export type CreateReplicaArgs = {
  send: (event: ServerEvent) => void;
  maxPageSizeBytes: number;
  replicaId?: string;
};

export const createReplica = (args: CreateReplicaArgs) => {
  const replicaId = args.replicaId ?? nanoid();
  const stateRef = Effect.runSync(
    SubscriptionRef.make<ClientState>({ kind: "disconnected" }),
  );
  const collectionCallbacks = new Map<string, Set<CollectionConcatCallback>>();
  const rootVersionRef = Effect.runSync(Ref.make(0));

  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(SendContext, { send: args.send }),
      Effect.provideService(ClientStateRef, stateRef),
      Effect.provideService(MaxPageSizeContext, {
        maxPageSizeBytes: args.maxPageSizeBytes,
      }),
    );

  const { postMessage: rawPostMessageEffect } = Effect.runSync(
    provide(createReplicaEffect(replicaId, collectionCallbacks, rootVersionRef)),
  );

  const postMessageEffect = (event: ClientEvent) =>
    provide(rawPostMessageEffect(event));

  const postMessage = (event: ClientEvent): Promise<void> =>
    Effect.runPromise(postMessageEffect(event).pipe(Effect.catchAll(() => Effect.void)));

  const onCollectionConcat = (collectionId: string, cb: CollectionConcatCallback) => {
    let cbs = collectionCallbacks.get(collectionId);
    if (!cbs) {
      cbs = new Set();
      collectionCallbacks.set(collectionId, cbs);
    }
    cbs.add(cb);
  };

  const offCollectionConcat = (collectionId: string, cb: CollectionConcatCallback) => {
    const cbs = collectionCallbacks.get(collectionId);
    if (cbs) {
      cbs.delete(cb);
      if (cbs.size === 0) collectionCallbacks.delete(collectionId);
    }
  };

  const getState = (): ClientState => Effect.runSync(Ref.get(stateRef));

  /** The replica's last known root version (zenbu.js#29) — the value it
   * will send as `sinceVersion` on its next reconnect. Not part of
   * `ClientState`; see the doc on `createReplicaEffect`'s `rootVersionRef`
   * param for why. */
  const getRootVersion = (): number => Effect.runSync(Ref.get(rootVersionRef));

  const _forceState = (state: ClientState) => {
    Effect.runSync(Ref.set(stateRef, state));
  };

  // One shared listener set + one long-lived fiber draining
  // `stateRef.changes`, instead of forking a fiber per subscriber. Every
  // reactive read (`useDb`, `useCollection`, `client.*.subscribe`) routes
  // through here; a fiber-per-subscriber meant O(subscribers) scheduler
  // overhead per write plus async teardown that leaked under mount churn.
  //
  // Path-keyed filtering (zenbu.js#31): a listener may additionally supply
  // `getPaths`, a thunk returning the root paths it currently depends on
  // (evaluated fresh on every change, since a selector's dependencies can
  // shift between renders). When present, the listener is only invoked if
  // one of those paths' value actually changed. `getPaths` returning `null`
  // (or omitted entirely) means "depends on everything" and always fires —
  // this is the back-compat default every pre-existing caller gets.
  //
  // The filter works because `setAtPath`/`deleteAtPath` only clone
  // containers along the write path; a path outside that chain keeps its
  // prior object identity, so comparing `getAtPath(prevRoot, path)` against
  // `getAtPath(nextRoot, path)` with `Object.is` is a correct, O(depth)
  // "did this change" check — no separate diffing pass over the document.
  type Listener = {
    cb: (state: ClientState) => void;
    getPaths?: () => string[][] | null;
  };
  const listeners = new Set<Listener>();

  const listenerShouldFire = (
    prior: ClientState,
    next: ClientState,
    getPaths: (() => string[][] | null) | undefined,
  ): boolean => {
    if (!getPaths) return true;
    const paths = getPaths();
    if (paths === null) return true;
    if (prior.kind !== next.kind) return true; // connect/disconnect transitions always propagate
    if (next.kind === "disconnected") return false;
    const prevRoot = (prior as ConnectedState).root;
    const nextRoot = next.root;
    for (const path of paths) {
      if (!Object.is(getAtPath(prevRoot, path), getAtPath(nextRoot, path))) {
        return true;
      }
    }
    return false;
  };

  let priorNotifiedState: ClientState = { kind: "disconnected" };
  Effect.runFork(
    Stream.runForEach(stateRef.changes, (state) =>
      // Snapshot the set so a listener that (un)subscribes mid-notify
      // can't perturb the iteration, and isolate listener throws.
      Effect.sync(() => {
        const prior = priorNotifiedState;
        priorNotifiedState = state;
        for (const entry of Array.from(listeners)) {
          try {
            if (listenerShouldFire(prior, state, entry.getPaths)) {
              entry.cb(state);
            }
          } catch {}
        }
      }),
    ),
  );

  const subscribe = (
    cb: (state: ClientState) => void,
    getPaths?: () => string[][] | null,
  ): (() => void) => {
    const entry: Listener = { cb, getPaths };
    listeners.add(entry);
    // Replay the current value once — mirrors `SubscriptionRef.changes`'
    // emit-current-then-changes contract that lazy-init callers rely on.
    // The initial replay always fires regardless of `getPaths`: it's not a
    // change notification, it's the subscriber's first read.
    cb(Effect.runSync(Ref.get(stateRef)));
    return () => {
      listeners.delete(entry);
    };
  };

  return { postMessage, postMessageEffect, getState, getRootVersion, _forceState, subscribe, replicaId, onCollectionConcat, offCollectionConcat };
};
