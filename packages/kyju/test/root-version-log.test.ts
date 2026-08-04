import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import { makeRootVersionLog } from "../src/v2/db/root-version-log";
import type { WriteOp } from "../src/v2/shared";

const op = (path: string): WriteOp => ({ type: "root.set", path: [path], value: path });

describe("makeRootVersionLog", () => {
  it("starts at version 0 with an empty log", async () => {
    const log = await Effect.runPromise(makeRootVersionLog(10));
    expect(await Effect.runPromise(log.getVersion())).toBe(0);
    expect(await Effect.runPromise(log.getOpsSince(0))).toEqual([]);
  });

  it("record() increments the version and returns it", async () => {
    const log = await Effect.runPromise(makeRootVersionLog(10));
    expect(await Effect.runPromise(log.record(op("a")))).toBe(1);
    expect(await Effect.runPromise(log.record(op("b")))).toBe(2);
    expect(await Effect.runPromise(log.getVersion())).toBe(2);
  });

  it("getOpsSince returns exactly the ops after the given version, in order", async () => {
    const log = await Effect.runPromise(makeRootVersionLog(10));
    await Effect.runPromise(log.record(op("a")));
    await Effect.runPromise(log.record(op("b")));
    await Effect.runPromise(log.record(op("c")));

    const since1 = await Effect.runPromise(log.getOpsSince(1));
    expect(since1).toEqual([op("b"), op("c")]);

    const since0 = await Effect.runPromise(log.getOpsSince(0));
    expect(since0).toEqual([op("a"), op("b"), op("c")]);

    const since3 = await Effect.runPromise(log.getOpsSince(3));
    expect(since3).toEqual([]);
  });

  it("returns null (fall back to full sync) when the gap exceeds capacity", async () => {
    const log = await Effect.runPromise(makeRootVersionLog(2));
    for (let i = 0; i < 5; i++) await Effect.runPromise(log.record(op(`k${i}`)));
    // version is 5, log retains only the last 2 entries (versions 4 and 5)
    expect(await Effect.runPromise(log.getVersion())).toBe(5);

    // sinceVersion=3 needs entry version 4 onward, which IS retained
    expect(await Effect.runPromise(log.getOpsSince(3))).toEqual([op("k3"), op("k4")]);

    // sinceVersion=2 needs entry version 3 onward, which fell off the log
    expect(await Effect.runPromise(log.getOpsSince(2))).toBeNull();
  });

  it("returns null when sinceVersion is ahead of the current version (e.g. process restart)", async () => {
    const log = await Effect.runPromise(makeRootVersionLog(10));
    await Effect.runPromise(log.record(op("a")));
    expect(await Effect.runPromise(log.getOpsSince(99))).toBeNull();
  });

  it("returns null for a malformed sinceVersion", async () => {
    const log = await Effect.runPromise(makeRootVersionLog(10));
    expect(await Effect.runPromise(log.getOpsSince(-1))).toBeNull();
    expect(await Effect.runPromise(log.getOpsSince(1.5))).toBeNull();
  });

  it("capacity 0 always forces a full-sync fallback for any prior version", async () => {
    const log = await Effect.runPromise(makeRootVersionLog(0));
    await Effect.runPromise(log.record(op("a")));
    expect(await Effect.runPromise(log.getOpsSince(0))).toBeNull();
    // Still correct when nothing has changed since:
    expect(await Effect.runPromise(log.getOpsSince(1))).toEqual([]);
  });
});
