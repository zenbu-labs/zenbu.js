import * as Context from "effect/Context";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
export const VERSION = 0;

export type KyjuJSON =
  | string
  | number
  | boolean
  | null
  | KyjuJSON[]
  | { [key: string]: KyjuJSON };

export type InvalidSessionError = {
  readonly _tag: "InvalidSessionError";
  readonly message: string;
};

export type VersionMismatchError = {
  readonly _tag: "VersionMismatchError";
  readonly message: string;
};

export type NotFoundError = {
  readonly _tag: "NotFoundError";
  readonly message: string;
};

export type ReferenceExistsError = {
  readonly _tag: "ReferenceExistsError";
  readonly message: string;
};

export type WriteFailedError = {
  readonly _tag: "WriteFailedError";
  readonly message: string;
};

export type KyjuError =
  | InvalidSessionError
  | VersionMismatchError
  | NotFoundError
  | ReferenceExistsError
  | WriteFailedError;

export type ErrorTag = KyjuError["_tag"];

export type Ack<T extends {} = {}, E extends ErrorTag = never> = {
  type: "ack";
  requestId: string;
  sessionId: string;
  error?: Extract<KyjuError, { _tag: E }>;
} & T;

export type RootSetOp = {
  type: "root.set";
  path: string[];
  value: KyjuJSON;
};

/**
 * Removes the leaf at `path` from the canonical root. Produced by the
 * recording proxy's `deleteProperty` trap (i.e. `delete root.foo[id]`
 * inside `client.update(fn)`) and applied by the reducer.
 *
 * `path` must have at least one segment — deleting the root itself
 * has no sensible semantics; callers wanting to clear the root should
 * return a fresh object from the updater (`root.set` to `[]`/`{}`).
 */
export type RootDeleteOp = {
  type: "root.delete";
  path: string[];
};

export type CollectionCreateOp = {
  type: "collection.create";
  collectionId: string;
  data?: KyjuJSON[];
};

export type CollectionConcatOp = {
  type: "collection.concat";
  collectionId: string;
  data: KyjuJSON[];
  authority?: { startIndex: number; totalCount: number };
};

export type CollectionDeleteOp = {
  type: "collection.delete";
  collectionId: string;
};

export type BlobCreateOp = {
  type: "blob.create";
  blobId: string;
  data: Uint8Array;
  hot?: boolean;
  contentType?: string;
};

export type BlobSetOp = {
  type: "blob.set";
  blobId: string;
  data: Uint8Array;
};

export type BlobDeleteOp = {
  type: "blob.delete";
  blobId: string;
};

export type WriteOp =
  | RootSetOp
  | RootDeleteOp
  | CollectionCreateOp
  | CollectionConcatOp
  | CollectionDeleteOp
  | BlobCreateOp
  | BlobSetOp
  | BlobDeleteOp;

export type CollectionFetchRangeOp = {
  type: "collection.fetch-range";
  collectionId: string;
  range: { start: number; end: number };
};

export type BlobReadOp = {
  type: "blob.read";
  blobId: string;
};

export type ReadOp = CollectionFetchRangeOp | BlobReadOp;

export type BlobMetadataUpdate = {
  type: "blob.metadataUpdate";
  blobId: string;
  fileSize: number;
};

export type ReconnectUpdate = {
  type: "reconnect";
};

export type DbUpdateMessage =
  | Ack
  | BlobMetadataUpdate
  | ReconnectUpdate;

/**
 * Reconnect delta sync (zenbu.js#29): a `connect` may carry `sinceVersion`
 * (the client's last known root version). When the server can serve every
 * root op since then from its bounded op log, it responds `mode: "delta"`
 * with just those ops instead of the whole document. Otherwise (no
 * `sinceVersion`, or the gap is older than the log retains, or the
 * server's version counter is behind the client's — e.g. a process
 * restart) it falls back to `mode: "full"`. See spec.md.
 */
export type RootSync =
  | { mode: "full"; root: KyjuJSON; version: number }
  | { mode: "delta"; ops: WriteOp[]; version: number };

export type ConnectAck = Ack<RootSync, "VersionMismatchError">;
export type CollectionFetchRangeAck = Ack<
  { items: KyjuJSON[]; totalCount: number },
  "NotFoundError"
>;
export type SubscribeAck = Ack<
  { items: KyjuJSON[]; totalCount: number },
  "NotFoundError"
>;
export type BlobReadAck = Ack<{ data: Uint8Array }, "NotFoundError">;

export type ClientEvent =
  | { kind: "connect"; version: number }
  | { kind: "disconnect" }
  | { kind: "subscribe-collection"; collectionId: string }
  | { kind: "unsubscribe-collection"; collectionId: string }
  | { kind: "write"; op: WriteOp }
  /**
   * Apply multiple write ops as a single local transition: subscribers
   * see one state change for the whole batch, not one per op. The wire
   * protocol is unchanged — ops still ship to the server as individual
   * `kind: "write"` events.
   */
  | { kind: "write-batch"; ops: WriteOp[] }
  /**
   * `version` is present only for root ops (`root.set`/`root.delete`) — it
   * mirrors the server's root version counter so a replica's local
   * `rootVersion` stays in lockstep for as long as it stays connected,
   * without needing a separate "what version am I at" round trip
   * (zenbu.js#29).
   */
  | { kind: "replicated-write"; op: WriteOp; version?: number }
  | { kind: "read"; op: ReadOp }
  | { kind: "db-update"; message: DbUpdateMessage };

export type DbSendEvent = ClientEvent & { replicaId: string };

export type ServerEvent =
  | {
      kind: "connect";
      message: {
        type: "connect";
        version: number;
        requestId: string;
        replicaId: string;
        /** The replica's last known root version, if it has one (i.e. this
         * is a reconnect, not a first-ever connect). Enables delta sync. */
        sinceVersion?: number;
      };
    }
  | {
      kind: "disconnect";
      message: { type: "disconnect"; sessionId: string; requestId: string };
      replicaId: string;
    }
  | {
      kind: "subscribe-collection";
      collectionId: string;
      sessionId: string;
      requestId: string;
      replicaId: string;
    }
  | {
      kind: "unsubscribe-collection";
      collectionId: string;
      sessionId: string;
      requestId: string;
      replicaId: string;
    }
  | {
      kind: "write";
      op: WriteOp;
      sessionId: string;
      requestId: string;
      replicaId: string;
    }
  | {
      kind: "read";
      op: ReadOp;
      sessionId: string;
      requestId: string;
      replicaId: string;
    };

/**
 * Replica-side collection state. The replica holds the full item set;
 * paging is an internal storage concern of the database.
 */
export type CollectionState = {
  id: string;
  totalCount: number;
  items: KyjuJSON[];
};

export type BlobData = { kind: "hot"; value: Uint8Array } | { kind: "cold" };

export type ClientBlob = {
  id: string;
  data: BlobData;
  fileSize: number;
};

export type ClientState =
  | {
      kind: "connected";
      sessionId: string;
      root: KyjuJSON;
      collections: CollectionState[];
      blobs: ClientBlob[];
    }
  | { kind: "disconnected" };

export const SendContext = Context.GenericTag<{
  send: (event: ServerEvent) => void;
}>("SendContext");

export const ClientStateRef =
  Context.GenericTag<SubscriptionRef.SubscriptionRef<ClientState>>("ClientStateRef");

export const MaxPageSizeContext = Context.GenericTag<{
  maxPageSizeBytes: number;
}>("MaxPageSizeContext");

/** @deprecated Use CollectionState */
export type CollectionWindow = CollectionState;
/** @deprecated Use CollectionState */
export type ClientCollection = CollectionState;
