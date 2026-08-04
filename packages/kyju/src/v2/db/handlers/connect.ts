import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { nanoid } from "nanoid";
import type { ServerEvent } from "../../shared";
import { VERSION } from "../../shared";
import type { Session } from "../helpers";
import { makeAck, makeErrorAck, sendAck } from "../helpers";
import type { DbHandlerContext } from "../helpers";

type ConnectEvent = Extract<ServerEvent, { kind: "connect" }>;

export const handleConnect = (
  ctx: DbHandlerContext,
  event: ConnectEvent,
  latch: Effect.Latch,
) =>
  latch.whenOpen(
    Effect.gen(function* () {
      const msg = event.message;
      const { replicaId } = msg;

      if (msg.version !== VERSION) {
        ctx.dbSend({
          kind: "db-update",
          replicaId,
          message: makeErrorAck({
            requestId: msg.requestId,
            _tag: "VersionMismatchError",
            message: `Expected version ${VERSION}, got ${msg.version}`,
          }),
        });
        return;
      }

      const sessionId = nanoid();

      const session: Session = {
        sessionId,
        replicaId,
        subscriptions: new Set(),
        send: (event) => ctx.dbSend({ ...event, replicaId }),
      };
      yield* Ref.update(ctx.sessionsRef, (sessions) => {
        const next = new Map(sessions);
        next.set(sessionId, session);
        return next;
      });

      // Delta sync (zenbu.js#29): held under `rootMutex` — the same
      // critical section `handleWrite`'s root.set/root.delete cases use —
      // so the ops/root snapshot below and the version it's paired with
      // can never straddle a concurrent write.
      const sync = yield* ctx.rootMutex.withPermits(1)(
        Effect.gen(function* () {
          if (msg.sinceVersion !== undefined) {
            const ops = yield* ctx.rootVersionLog.getOpsSince(msg.sinceVersion);
            if (ops !== null) {
              const version = yield* ctx.rootVersionLog.getVersion();
              return { mode: "delta" as const, ops, version };
            }
            // Gap too old (or version regressed) — fall through to full.
          }
          // Read from the in-memory cache, not disk: a connecting/
          // reconnecting replica must observe in-flight writes that
          // haven't flushed yet.
          const root = yield* ctx.rootCache.read();
          const version = yield* ctx.rootVersionLog.getVersion();
          return { mode: "full" as const, root, version };
        }),
      );

      sendAck({
        session,
        ack: makeAck({
          requestId: msg.requestId,
          sessionId,
          data: sync,
        }),
      });
    }),
  );
