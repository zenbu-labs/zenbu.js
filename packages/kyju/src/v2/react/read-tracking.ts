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
 * Known limitations (documented rather than solved — see docs/sync-protocol.md):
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

export function createReadTrackingProxy<T>(root: T): {
  proxy: T;
  getPaths: () => string[][];
  /** Maps a proxy this tracker minted back to the real value it wraps. */
  rawByProxy: WeakMap<object, unknown>;
} {
  const paths: string[][] = [];
  const rawByProxy = new WeakMap<object, unknown>();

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
        paths.push(nextPath);
        return wrap(result, nextPath);
      },
      has(target, prop) {
        if (typeof prop !== "symbol") paths.push(path);
        return Reflect.has(target, prop);
      },
      ownKeys(target) {
        paths.push(path);
        return Reflect.ownKeys(target);
      },
    });
    rawByProxy.set(proxy, value);
    return proxy;
  };

  const proxy = wrap(root, []);
  return { proxy, getPaths: () => paths, rawByProxy };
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

/** Keep only the deepest path along each accessed branch: if `["a"]` and
 * `["a","b"]` were both recorded, the selector's actual dependency is the
 * more specific `["a","b"]` — watching the shallower prefix too would only
 * cause extra, unrelated-write false-positive notifications (a sibling
 * write under `a` reclones `a` without touching `a.b`). */
export function pruneToLeafPaths(paths: string[][]): string[][] {
  const isPrefixOf = (a: string[], b: string[]): boolean =>
    a.length < b.length && a.every((seg, i) => seg === b[i]);

  const seen = new Set<string>();
  const unique: string[][] = [];
  for (const p of paths) {
    const key = JSON.stringify(p);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(p);
    }
  }

  return unique.filter((p) => !unique.some((q) => q !== p && isPrefixOf(p, q)));
}
