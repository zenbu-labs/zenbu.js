import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Service } from "../src/runtime";

const here = path.dirname(fileURLToPath(import.meta.url));
const generated = fs.readFileSync(
  path.join(here, "..", "src", "registry-generated.ts"),
  "utf8",
);

describe("generated RPC surface matches the runtime router", () => {
  it("derives ServiceBase from the Service class instead of hardcoding it", () => {
    expect(generated).toContain(
      `import type { Service as ZenbuServiceBase } from "@zenbujs/core/runtime"`,
    );
    expect(generated).toContain(
      `type ServiceBase = keyof ZenbuServiceBase | "constructor"`,
    );
  });

  it("no longer carries the stale hand-written member list", () => {
    // These were in the literal but had been removed from `Service`, while
    // the members that replaced them were never added.
    for (const stale of [
      "shutdown",
      "effect",
      "__cleanupAllEffects",
      "__effectCleanups",
    ]) {
      expect(generated).not.toContain(`| "${stale}"`);
    }
  });

  it("excludes every public member `buildRouter` skips", () => {
    const base = Object.getOwnPropertyNames(Service.prototype);

    // The ones the old literal missed. `buildRouter()` has always skipped
    // them, so they type-checked at call sites the router never served.
    for (const leaked of ["setup", "inject", "advise", "trace", "traceSync"]) {
      expect(base).toContain(leaked);
    }

    // Canary: `keyof Service` covers whatever is on the prototype, so a new
    // helper is handled automatically — but seeing this list change is the
    // prompt to confirm the member really is framework-internal and not
    // something a service should be exposing over RPC.
    const publicBase = base
      .filter((name) => name !== "constructor" && !name.startsWith("_"))
      .sort();
    expect(publicBase).toEqual([
      "advise",
      "evaluate",
      "inject",
      "setup",
      "trace",
      "traceSync",
    ]);
  });
});
