import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { WriteOp } from "../shared";

/**
 * Tracks a monotonic version counter for the root document plus a bounded
 * log of the ops that produced each version, so a reconnecting replica can
 * be brought up to date with only the ops it missed instead of the whole
 * document (zenbu.js#29).
 *
 * Only `root.set`/`root.delete` ops are recorded — those are exactly the
 * ops that make up `root` (see `spec.md`'s "Reconnect (delta sync)"
 * section). Collection and blob state already have their own
 * subscribe/fetch-range protocol and aren't affected.
 *
 * Why a scalar counter and not a version vector: this database has one
 * canonical in-memory root per process (`root-cache.ts`), and every write
 * to it is serialized through `rootMutex` before reaching here — there is
 * no concurrent-writer, multi-master scenario to reconcile. A version
 * vector exists to order writes from independent authorities; here there
 * is exactly one authority (the process holding the write lock), so a
 * single incrementing counter plus an op log is the whole of what's
 * needed, and is trivially correct to reason about.
 */
export type RootVersionLog = {
  /** Current version — the count of root ops applied so far. */
  getVersion: () => Effect.Effect<number>;
  /** Record a just-applied root op, bump the version, and return it. */
  record: (op: WriteOp) => Effect.Effect<number>;
  /**
   * Ops with version strictly greater than `sinceVersion`. Returns `null`
   * when a contiguous delta can't be served: `sinceVersion` is older than
   * what the bounded log retains, or newer than the current version
   * (e.g. the process restarted and the in-memory counter reset) — the
   * caller must fall back to a full root sync in either case.
   */
  getOpsSince: (sinceVersion: number) => Effect.Effect<WriteOp[] | null>;
};

export const makeRootVersionLog = (capacity: number): Effect.Effect<RootVersionLog> =>
  Effect.gen(function* () {
    const versionRef = yield* Ref.make(0);
    const logRef = yield* Ref.make<Array<{ version: number; op: WriteOp }>>([]);

    return {
      getVersion: () => Ref.get(versionRef),

      record: (op: WriteOp) =>
        Effect.gen(function* () {
          const version = yield* Ref.updateAndGet(versionRef, (v) => v + 1);
          yield* Ref.update(logRef, (log) => {
            const next = [...log, { version, op }];
            return next.length > capacity ? next.slice(next.length - capacity) : next;
          });
          return version;
        }),

      getOpsSince: (sinceVersion: number) =>
        Effect.gen(function* () {
          if (!Number.isInteger(sinceVersion) || sinceVersion < 0) return null;

          const version = yield* Ref.get(versionRef);
          if (sinceVersion === version) return [];
          // Client is somehow ahead of us — a version-space mismatch (e.g.
          // this process restarted and its in-memory counter reset while
          // the client's remembered version didn't). Unsafe to serve a
          // delta; the client must resync from the full root.
          if (sinceVersion > version) return null;

          const log = yield* Ref.get(logRef);
          if (log.length === 0) return null;
          const oldest = log[0]!.version;
          // Gap: the op immediately after `sinceVersion` already fell off
          // the bounded log.
          if (sinceVersion < oldest - 1) return null;

          return log.filter((entry) => entry.version > sinceVersion).map((entry) => entry.op);
        }),
    };
  });
