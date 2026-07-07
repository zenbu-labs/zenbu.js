import type { RouterProxy } from "./types";
import { serialize } from "./protocol";
import type { createPendingRequests } from "./pending";

type ProxyDeps = {
    send: (data: string) => void;
    pending: ReturnType<typeof createPendingRequests>;
};

let _nextId = 0;

const nextId = () => String(++_nextId);

export const createProxy = <T extends Record<string, any>>(
    deps: ProxyDeps,
): RouterProxy<T> => {
    const proxyCache = new Map<string, any>();

    const makeProxy = (path: string): any => {
        if (proxyCache.has(path)) {
            return proxyCache.get(path);
        }

        const proxyInstance = new Proxy(function () {}, {
            get(_target, prop, _receiver) {
                if (
                    typeof prop === "symbol" ||
                    prop === "then" ||
                    prop === "toJSON"
                ) {
                    return undefined;
                }

                const childPath = path
                    ? `${path}.${prop as string}`
                    : (prop as string);

                return makeProxy(childPath);
            },

            apply(_target, _thisArg, args: unknown[]) {
                const id = nextId();
                const promise = deps.pending.add(id);

                const pathArray = path ? path.split(".") : [];

                deps.send(
                    serialize({
                        type: "request",
                        id,
                        path: pathArray,
                        args,
                    }),
                );

                return promise;
            },
        });

        proxyCache.set(path, proxyInstance);
        return proxyInstance;
    };

    return makeProxy("") as RouterProxy<T>;
};