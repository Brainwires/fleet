// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// What a release (public) build bakes (lib/build-grants.ts desktopGrants): GitHub's API and log
// hosts only, gh / security / the notifier's programs only, the data folder only; and an internal
// build's grants land on top of those, unchanged. Pure functions, a fake env and a fake reader.

import { assert, assertEquals } from "@std/assert";
import { desktopGrants, internalGrants } from "../lib/build-grants.ts";
import { ALL_GH_PATHS } from "../lib/deno-host.ts";
import { SECURITY_BIN } from "../lib/deno-hooks.ts";
import { LOG_HOSTS } from "../lib/github.ts";
import { LSREGISTER, OPEN_BIN } from "../lib/notifier.ts";

const noEnv = (_k: string): string | undefined => undefined;
const noRead = (_p: string): string => {
  throw new Error("a release build reads no local config");
};

Deno.test("a release build bakes GitHub's hosts, its own programs and its data folder only", () => {
  const g = desktopGrants(internalGrants(noEnv, noRead));
  assertEquals(g.netConnect, ["api.github.com", ...LOG_HOSTS]);
  assertEquals(g.run, [...ALL_GH_PATHS, SECURITY_BIN, LSREGISTER, OPEN_BIN]);
  assertEquals(g.write, ["$APPDATA"]);
});

Deno.test("a release build connects to no loopback, LAN or wildcard host", () => {
  const g = desktopGrants(internalGrants(noEnv, noRead));
  for (const h of g.netConnect) {
    assert(
      h === "api.github.com" || h.endsWith(".blob.core.windows.net") ||
        h.endsWith(".githubusercontent.com"),
      `unexpected host ${h}`,
    );
    assert(!h.includes("*") && !h.includes(":"), `a host with a wildcard or port: ${h}`);
  }
});

Deno.test("a release build runs absolute paths only, none of them a scheduler's", () => {
  const g = desktopGrants(internalGrants(noEnv, noRead));
  for (const p of g.run) {
    assert(/^(\/|[A-Za-z]:\\)/.test(p), `not an absolute path: ${p}`);
    assert(!/scheduler|runner/i.test(p), `a scheduler program in a release build: ${p}`);
  }
});

Deno.test("FLEET_INTERNAL set to anything but 1 is a release build", () => {
  const env = (k: string) => k === "FLEET_INTERNAL" ? "true" : undefined;
  assertEquals(
    desktopGrants(internalGrants(env, noRead)),
    desktopGrants(internalGrants(noEnv, noRead)),
  );
});

Deno.test("an internal build's grants land after the release build's, unchanged", () => {
  const internal = {
    net: ["machines.example:8443"],
    run: ["/opt/sched/bin/pool-ctl"],
    write: ["/var/spool/fleet"],
  };
  const g = desktopGrants(internal);
  assertEquals(g.netConnect, ["api.github.com", ...LOG_HOSTS, "machines.example:8443"]);
  assertEquals(g.run, [
    ...ALL_GH_PATHS,
    SECURITY_BIN,
    LSREGISTER,
    OPEN_BIN,
    "/opt/sched/bin/pool-ctl",
  ]);
  assertEquals(g.write, ["$APPDATA", "/var/spool/fleet"]);
});
