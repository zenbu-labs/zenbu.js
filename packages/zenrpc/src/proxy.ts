import { nanoid } from "nanoid";
import type { RouterProxy } from "./types";
import { serialize } from "./protocol";
import type { createPendingRequests } from "./pending";

type ProxyDeps = {
  send: (data: string) => void;
  pending: ReturnType<typeof createPendingRequests>;
};

export const createProxy = <T extends Record<string, any>>(
  deps: ProxyDeps,
): RouterProxy<T> => {
  // Each proxy node owns a cache of its children, keyed by the accessed
  // property name. Callers routinely re-traverse the same method path on
  // every call (`client.users.get(id)` in a loop, or re-read on every
  // render), and without caching every `.get` walk allocates a fresh Proxy
  // + path array per segment even though the resulting node is otherwise
  // identical. Caching makes repeated traversal of the same path return
  // the exact same node, so only the terminal `apply` (one request per
  // call, which must stay unique) still allocates.
  const makeProxy = (currentPath: string[]): any => {
    const children = new Map<string, any>();

    return new Proxy(function () {}, {
      get(_target, prop, _receiver) {
        if (typeof prop === "symbol") return undefined;
        const key = prop as string;
        const cached = children.get(key);
        if (cached !== undefined) return cached;
        const child = makeProxy([...currentPath, key]);
        children.set(key, child);
        return child;
      },
      apply(_target, _thisArg, args: unknown[]) {
        const id = nanoid();
        const promise = deps.pending.add(id);
        deps.send(serialize({ type: "request", id, path: currentPath, args }));
        return promise;
      },
    });
  };

  return makeProxy([]) as RouterProxy<T>;
};
