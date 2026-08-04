/**
 * Read-tracking proxy for `useDb(selector)` (zenbu.js#31).
 *
 * Wraps a JSON root so that every property a selector reads is recorded
 * as a path (e.g. `root.app.settings` records `["app", "settings"]`).
 * `useDb` uses the recorded paths to register a path-keyed subscription
 * (see `replica.ts`'s `listenerShouldFire`) instead of re-rendering on
 * every write anywhere in the document.
 *
 * The proxy exists purely to *observe* the selector — the selector's
 * return value must be unwrapped back to plain, untracked data before
 * it's cached or handed to the caller (`unwrapTracked`). Otherwise a
 * selector like `root => root.items` would hand back a fresh Proxy on
 * every call, which is never `Object.is`/shallow-equal to the previous
 * one even when nothing changed — breaking `useSyncExternalStore`'s
 * caching and looping forever.
 *
 * Known limitations (documented rather than solved):
 *  - Only `get`/`has`/`ownKeys` are trapped. A selector that returns the
 *    tracking proxy itself untouched (`root => root`) is detected via
 *    identity and treated as "depends on everything".
 *  - `has`/`ownKeys` (from `in`, `Object.keys`, spread) are recorded as a
 *    dependency on the object at that path, since adding/removing a key
 *    always changes that object's reference (same clone-on-write
 *    guarantee `get` relies on).
 */

const isPlainObjectOrArray = (value: unknown): value is Record<string, unknown> | unknown[] =>
  value !== null && typeof value === "object";

/** A path recorded by the `get` trap while descending toward a leaf value
 * ("traversal") is a different kind of dependency than one recorded by
 * `has`/`ownKeys` because the selector inspected an object's key set
 * ("shape") — see `pruneToLeafPaths`. */
export type TrackedPath = { path: string[]; origin: "traversal" | "shape" };

export function createReadTrackingProxy<T>(root: T): {
  proxy: T;
  getPaths: () => TrackedPath[];
  /** Maps a proxy this tracker minted back to the real value it wraps. */
  rawByProxy: WeakMap<object, unknown>;
  /** Maps a proxy this tracker minted to the path at which it was minted.
   * Used by `collectReturnedPaths` to recover the path of a value the
   * selector *returns* without re-triggering the `get` traps. */
  pathByProxy: WeakMap<object, string[]>;
} {
  const paths: TrackedPath[] = [];
  const rawByProxy = new WeakMap<object, unknown>();
  const pathByProxy = new WeakMap<object, string[]>();

  const wrap = (value: unknown, path: string[]): any => {
    if (!isPlainObjectOrArray(value)) return value;
    const proxy = new Proxy(value as object, {
      get(target, prop, receiver) {
        if (typeof prop === "symbol") return Reflect.get(target, prop, receiver);
        const nextPath = [...path, prop as string];
        const result = Reflect.get(target, prop, receiver);
        // Don't wrap/record through function properties (array methods
        // like `.map`/`.filter`): they're invoked with `this` bound to
        // this proxy, so the engine's own element/length reads inside
        // them still go through our traps and get recorded normally.
        if (typeof result === "function") return result;
        paths.push({ path: nextPath, origin: "traversal" });
        return wrap(result, nextPath);
      },
      has(target, prop) {
        if (typeof prop !== "symbol") paths.push({ path, origin: "shape" });
        return Reflect.has(target, prop);
      },
      ownKeys(target) {
        paths.push({ path, origin: "shape" });
        return Reflect.ownKeys(target);
      },
    });
    rawByProxy.set(proxy, value);
    pathByProxy.set(proxy, path);
    return proxy;
  };

  const proxy = wrap(root, []);
  return { proxy, getPaths: () => paths, rawByProxy, pathByProxy };
}

/**
 * Collect the path of every tracking proxy reachable from a selector's
 * return value (walking through plain objects/arrays the selector may have
 * *constructed* around them, but never descending *through* a proxy —
 * that would trip its `get` traps and record phantom reads).
 *
 * These paths correspond to values the selector actually RETURNS, as
 * opposed to ones it merely traversed on the way to a leaf. The component
 * therefore depends on the *whole* object at each such path: an edit to
 * ANY field of it must refresh. `pruneToLeafPaths` must not discard them
 * behind a deeper read (the classic case: `root.messages.find(m => m.id
 * === active)` reads `msg.id` — a child of the very object it hands back —
 * so the returned object's path would otherwise be pruned, and a later
 * edit to `msg.text` would never re-render). See zenbu.js#31.
 */
export function collectReturnedPaths(
  result: unknown,
  pathByProxy: WeakMap<object, string[]>,
): string[][] {
  const out: string[][] = [];
  const seen = new Set<object>();

  const walk = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    const proxyPath = pathByProxy.get(value as object);
    if (proxyPath !== undefined) {
      out.push(proxyPath);
      return;
    }
    if (seen.has(value as object)) return;
    seen.add(value as object);
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      walk((value as Record<string, unknown>)[key]);
    }
  };

  walk(result);
  return out;
}

/**
 * Recursively replace any tracking-proxy reference in `value` with the
 * real value it wraps. Returns `value` itself (same reference) when
 * nothing needed unwrapping, so structural-sharing-based equality checks
 * downstream (`shallowEqual`, `Object.is`) keep working exactly as they
 * did before tracking existed.
 */
export function unwrapTracked(value: unknown, rawByProxy: WeakMap<object, unknown>): unknown {
  if (value === null || typeof value !== "object") return value;

  const raw = rawByProxy.get(value);
  if (raw !== undefined) return raw;

  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const u = unwrapTracked(item, rawByProxy);
      if (u !== item) changed = true;
      return u;
    });
    return changed ? out : value;
  }

  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    // Not a plain object (Map/Set/class instance/etc) — nothing we minted
    // could be reached this way from selector-constructed data; leave as-is.
    return value;
  }

  let changed = false;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const original = (value as Record<string, unknown>)[key];
    const u = unwrapTracked(original, rawByProxy);
    if (u !== original) changed = true;
    out[key] = u;
  }
  return changed ? out : value;
}

/** Keep only the deepest path along each *traversal* branch: if `["a"]` and
 * `["a","b"]` were both recorded by the `get` trap while descending, the
 * selector's actual dependency is the more specific `["a","b"]` — watching
 * the shallower prefix too would only cause extra, unrelated-write
 * false-positive notifications (a sibling write under `a` reclones `a`
 * without touching `a.b`).
 *
 * A `"shape"` path (from `has`/`ownKeys` — `in`, `Object.keys`, spread)
 * means the selector depends on that object's *key set*, not on any
 * particular leaf beneath it. A key added/removed under that object
 * changes its reference without necessarily changing the value at any
 * leaf path recorded under the same prefix, so a shape path is never
 * pruned by a deeper traversal path — it's always kept as its own
 * independent watched path.
 *
 * `returnedPaths` (from `collectReturnedPaths`) are the paths of values the
 * selector RETURNS. Pruning one of these behind a deeper read would be
 * unsound: the deeper read was the selector inspecting a *child* of the
 * object it handed back, but the component depends on the whole returned
 * object, so an edit to any of its fields must refresh. They are therefore
 * kept regardless of any deeper path, and are always present in the result
 * even if a matching traversal record somehow never fired. */
export function pruneToLeafPaths(
  paths: TrackedPath[],
  returnedPaths: string[][] = [],
): string[][] {
  const returnedKeys = new Set(returnedPaths.map((p) => JSON.stringify(p)));

  const seen = new Set<string>();
  const unique: TrackedPath[] = [];
  for (const p of paths) {
    const key = `${p.origin}:${JSON.stringify(p.path)}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(p);
    }
  }

  // A traversal path is pruned iff a *deeper* traversal path extends it —
  // i.e. it is a strict prefix of another recorded traversal path. Rather
  // than compare every pair (O(n²), which dominates the per-call cost for a
  // selector that scans a large collection — each element read records a
  // path), collect the JSON key of every strict prefix of every traversal
  // path once (O(total segments)); a path is then prunable in O(1). See
  // zenbu.js#31.
  const hasDeeper = new Set<string>();
  for (const p of unique) {
    if (p.origin !== "traversal") continue;
    for (let i = 1; i < p.path.length; i++) {
      hasDeeper.add(JSON.stringify(p.path.slice(0, i)));
    }
  }

  const kept = unique.filter((p) => {
    if (p.origin === "shape") return true;
    if (returnedKeys.has(JSON.stringify(p.path))) return true;
    return !hasDeeper.has(JSON.stringify(p.path));
  });

  const dedupedKeys = new Set<string>();
  const result: string[][] = [];
  const push = (path: string[]) => {
    const key = JSON.stringify(path);
    if (!dedupedKeys.has(key)) {
      dedupedKeys.add(key);
      result.push(path);
    }
  };
  for (const p of kept) push(p.path);
  // Safety net: a returned value's path is a genuine dependency even if it
  // never appeared as a standalone traversal record.
  for (const p of returnedPaths) push(p);
  return result;
}
