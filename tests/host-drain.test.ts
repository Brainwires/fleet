// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// Host drain (docs/contracts/runners-api.md, Hosts): the `drainHost` setting carried into the pool
// paths and an internal build's grants; the helper's argv and its exit codes (2: unknown host,
// 3: already so); the API's requests and answers; the runner asking first and logging; and
// pool-state's `hosts` / per-pool `draining`, read leniently. No network, no script runs.

import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { validateSettings } from "../lib/settings.ts";
import {
  apiHostTransport,
  drainReason,
  execHostTransport,
  hostApiRequest,
  hostArgs,
  hostDialog,
  hostExitOutcome,
  poolPaths,
  poolPrograms,
} from "../lib/controls.ts";
import { grantsFromConfig } from "../lib/build-grants.ts";
import { hostTransport, parseHostControl, runHostControl } from "../lib/control-runner.ts";
import type { ApiRequest, ApiResponse, RunnersClient } from "../lib/runners-api.ts";
import {
  currentPoolStarts,
  drainText,
  hostStates,
  parsePoolState,
  releaseText,
  upgradePending,
} from "../lib/pool-state.ts";
import { TEST_POOL_PATHS } from "./fixture-settings.ts";

const doc = (controls: Record<string, unknown>) => ({
  v: 1,
  integrations: { runnerScheduler: { controls: { pausePool: "/opt/ops/pause.sh", ...controls } } },
});

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

Deno.test("drainHost: parsed (~/ allowed), carried into the pool paths and the build grants", () => {
  const r = validateSettings(doc({ drainHost: "~/ops/drain-host.sh" }));
  assert(r.ok);
  const c = r.settings.integrations.runnerScheduler!.controls!;
  assertEquals(c.drainHost, "~/ops/drain-host.sh");
  const p = poolPaths(c, "/home/me")!;
  assertEquals(p.drainHost, "/home/me/ops/drain-host.sh");
  assert(poolPrograms(p).includes("/home/me/ops/drain-host.sh"));
  const g = grantsFromConfig(doc({ drainHost: "~/ops/drain-host.sh" }), "/home/me");
  assert(g.run.includes("/home/me/ops/drain-host.sh"), "an internal build may run the helper");
});

Deno.test("drainHost: absent is off; a non-path is refused", () => {
  const r = validateSettings(doc({}));
  assert(r.ok);
  assertEquals(r.settings.integrations.runnerScheduler!.controls!.drainHost, undefined);
  const p = poolPaths(r.settings.integrations.runnerScheduler!.controls, "/home/me")!;
  assertEquals(p.drainHost, "");
  assertFalse(validateSettings(doc({ drainHost: "drain-host; reboot" })).ok);
});

Deno.test("host controls: the helper's argv, a sanitized reason, no flag for a host", () => {
  assertEquals(
    hostArgs({ kind: "drain", host: "linux-box", reason: "kernel; $(rm -rf ~)" }, "fleet-jo"),
    ["linux-box", "--reason", "kernel rm -rf", "--actor", "fleet-jo"],
  );
  assertEquals(
    hostArgs({ kind: "drain", host: "linux-box" }, "not an actor!"),
    ["linux-box", "--reason", "fleet", "--actor", "fleet"],
  );
  assertEquals(
    hostArgs({ kind: "resume", host: "mac-box" }, "fleet-jo"),
    ["--resume", "mac-box", "--actor", "fleet-jo"],
  );
  assertEquals(drainReason("x".repeat(400)).length, 300);
  const d = hostDialog({ kind: "drain", host: "linux-box" });
  assert(d.ok);
  assertEquals(d.confirmLabel, "Drain host");
  assertStringIncludes(d.message, "doesn't expire");
  for (const host of ["--resume", "-x", "", "a/b", "linux-box;reboot", "x".repeat(101)]) {
    assertFalse(hostDialog({ kind: "drain", host }).ok, host);
  }
});

Deno.test("host controls: exit codes 0 done, 2 unknown host, 3 already so, else failed", () => {
  assertEquals(hostExitOutcome(0, "host linux-box draining\nmore"), {
    code: "ok",
    changed: true,
    message: "host linux-box draining",
    exit: 0,
  });
  assertEquals(hostExitOutcome(3, "already draining").code, "ok");
  assertEquals(hostExitOutcome(3, "already draining").changed, false);
  assertEquals(hostExitOutcome(2, "no such host").code, "not_found");
  assertEquals(hostExitOutcome(1, "").code, "failed");
  assertEquals(hostExitOutcome(-1, "NotFound").exit, -1);
});

Deno.test("host controls: the exec transport runs the helper by its path", async () => {
  const ran: string[][] = [];
  const t = execHostTransport("/opt/ops/drain-host.sh", (p, a) => {
    ran.push([p, ...a]);
    return Promise.resolve({ code: ran.length === 1 ? 0 : 2, out: "said\n" });
  });
  assertEquals((await t.drainHost("linux-box", "upgrade", "fleet-jo")).code, "ok");
  assertEquals((await t.resumeHost("nope", "fleet-jo")).code, "not_found");
  assertEquals(ran, [
    ["/opt/ops/drain-host.sh", "linux-box", "--reason", "upgrade", "--actor", "fleet-jo"],
    ["/opt/ops/drain-host.sh", "--resume", "nope", "--actor", "fleet-jo"],
  ]);
});

/** A runners client answering each request from `answer`, recording what it was asked. */
function fakeClient(
  answer: (r: ApiRequest) => ApiResponse,
): RunnersClient & { seen: ApiRequest[] } {
  const seen: ApiRequest[] = [];
  return {
    seen,
    request: (r) => {
      seen.push(r);
      return Promise.resolve(answer(r));
    },
  };
}

Deno.test("host controls: the API's requests, answers and refusals", async () => {
  assertEquals(hostApiRequest({ kind: "drain", host: "linux-box", reason: "kernel upgrade" }), {
    method: "POST",
    path: "/api/v1/hosts/linux-box/drain",
    body: { reason: "kernel upgrade" },
  });
  assertEquals(hostApiRequest({ kind: "resume", host: "linux-box" }), {
    method: "POST",
    path: "/api/v1/hosts/linux-box/resume",
    body: {},
  });
  const c = fakeClient((r) =>
    r.path.endsWith("/drain")
      ? {
        status: 200,
        json: {
          ok: true,
          changed: false,
          message: "already draining",
          since: 1795000000,
          running: 2,
        },
        error: null,
      }
      : {
        status: 404,
        json: null,
        error: { code: "not_found", message: "no host nope" },
      }
  );
  const t = apiHostTransport(c);
  assertEquals(await t.drainHost("linux-box", "", "fleet-jo"), {
    code: "ok",
    changed: false,
    message: "already draining",
    exit: 3,
    since: 1795000000_000,
    running: 2,
  });
  assertEquals(c.seen[0], {
    method: "POST",
    path: "/api/v1/hosts/linux-box/drain",
    body: { reason: "fleet" },
    actor: "fleet-jo",
  });
  const missing = await t.resumeHost("nope", "fleet-jo");
  assertEquals([missing.code, missing.exit], ["not_found", 2]);
  assertEquals(c.seen[1].body, {});
  const down = await apiHostTransport(
    fakeClient(() => ({ status: 0, json: null, error: { code: "unreachable", message: "x" } })),
  ).drainHost("linux-box", "", "fleet-jo");
  assertEquals([down.code, down.exit], ["failed", -1]);
  const locked = await apiHostTransport(
    fakeClient(() => ({ status: 423, json: null, error: { code: "locked", message: "busy" } })),
  ).drainHost("linux-box", "", "fleet-jo");
  assertEquals([locked.code, locked.exit], ["failed", 8]);
});

function runnerDeps(answer = 0) {
  const asked: string[] = [];
  const logged: string[] = [];
  const ran: string[][] = [];
  const deps = {
    github: () => null,
    confirm: (o: { message: string; detail?: string }) => {
      asked.push(o.message + (o.detail ? ` | ${o.detail}` : ""));
      return Promise.resolve(answer);
    },
    log: (e: { text: string }) => Promise.resolve(void logged.push(e.text)),
    poolPaths: { ...TEST_POOL_PATHS, drainHost: "/opt/test-ops/drain-host.sh" },
    runProgram: (p: string, a: readonly string[]) => {
      ran.push([p, ...a]);
      const code = a.includes("nope") ? 2 : a.includes("--resume") ? 3 : 0;
      return Promise.resolve({ code, out: code === 0 ? "host linux-box draining\n" : "" });
    },
    actor: "fleet-jo",
  };
  return { deps, asked, logged, ran };
}

Deno.test("host control: asked first, then the helper; unknown host and no-change said plainly", async () => {
  const s = runnerDeps();
  const r = await runHostControl(s.deps, { kind: "drain", host: "linux-box", reason: "kernel" });
  assertEquals(r, { ok: true, message: "Drain host: done. host linux-box draining" });
  assertStringIncludes(s.asked[0], "Drain host linux-box?");
  assertEquals(s.ran[0], [
    "/opt/test-ops/drain-host.sh",
    "linux-box",
    "--reason",
    "kernel",
    "--actor",
    "fleet-jo",
  ]);
  assertEquals(s.logged[0], "drain host: done (host linux-box draining)");
  const again = await runHostControl(s.deps, { kind: "resume", host: "linux-box" });
  assertEquals(again, { ok: true, message: "Resume host: It wasn't draining." });
  const missing = await runHostControl(s.deps, { kind: "drain", host: "nope" });
  assertEquals(missing.ok, false);
  assertStringIncludes(missing.message, "unknown host nope");
  // Refused before the dialog; dismissed: nothing runs.
  const n = s.asked.length;
  assertEquals((await runHostControl(s.deps, { kind: "drain", host: "-rf" })).ok, false);
  assertEquals((await runHostControl(s.deps, { kind: "reboot", host: "linux-box" })).ok, false);
  assertEquals(s.asked.length, n);
  const no = runnerDeps(1);
  assertEquals((await runHostControl(no.deps, { kind: "drain", host: "linux-box" })).ok, false);
  assertEquals(no.ran, []);
  // Dry run: the dialog says so, nothing runs.
  const dry = runnerDeps();
  const d = await runHostControl({ ...dry.deps, dryRun: true }, { kind: "drain", host: "x" });
  assertEquals(d, { ok: false, message: "Dry run: nothing was sent." });
  assertStringIncludes(dry.asked[0], "Dry run (test build)");
  assertEquals(dry.ran, []);
});

Deno.test("host control: the API wins over the helper; neither: not offered", async () => {
  const s = runnerDeps();
  const c = fakeClient(() => ({
    status: 200,
    json: { ok: true, changed: true, message: "drained", since: 1, running: 0 },
    error: null,
  }));
  const r = await runHostControl({ ...s.deps, runners: c }, { kind: "drain", host: "linux-box" });
  assert(r.ok);
  assertEquals(s.ran, []);
  assertEquals(c.seen[0].path, "/api/v1/hosts/linux-box/drain");
  assertEquals(c.seen[0].actor, "fleet-jo");
  const none = { ...s.deps, poolPaths: TEST_POOL_PATHS };
  assertEquals(hostTransport(none), null);
  assertEquals((await runHostControl(none, { kind: "drain", host: "linux-box" })).ok, false);
  assertEquals(parseHostControl({ kind: "drain", host: "h", reason: 5 }), {
    kind: "drain",
    host: "h",
  });
  assertEquals(parseHostControl({ kind: "pause", host: "h" }), null);
});

const STATE = {
  checked_at: 1795000000,
  pools: {
    "linux-amd64": {
      host: "linux-box",
      state: "blocked",
      code: "draining",
      reason: "host linux-box is draining: kernel upgrade",
      free: 1,
      draining: { by: "host", since: 1794999000 },
    },
    "linux-arm64": { state: "healthy", code: "", reason: "" },
    "mac-aarch64": { state: "healthy", code: "", reason: "", draining: null },
    "win-amd64": {
      state: "degraded",
      code: "draining",
      reason: "pool drained for a disk swap",
      draining: { by: "pool", since: 1794999500 },
    },
  },
  hosts: {
    "linux-box": {
      pools: ["linux-amd64", "linux-arm64"],
      release: SHA_A,
      release_wanted: SHA_A,
      draining: { since: 1794999000, reason: "kernel upgrade", actor: "fleet-jo" },
    },
    "win-box": { pools: ["win-amd64"], release: SHA_A, release_wanted: SHA_B, draining: null },
  },
};

Deno.test("pool state: hosts and draining read, each pool carrying its host", () => {
  const doc = parsePoolState(STATE)!;
  assertEquals(Object.keys(doc.hosts).sort(), ["linux-box", "win-box"]);
  const linux = doc.pools["linux-amd64"];
  assertEquals(linux.draining, { by: "host", since: 1794999000_000 });
  assertEquals(linux.hostState?.draining, {
    since: 1794999000_000,
    reason: "kernel upgrade",
    actor: "fleet-jo",
  });
  // By the host's pools list when the pool doesn't name its host.
  assertEquals(doc.pools["linux-arm64"].hostState?.id, "linux-box");
  assertEquals(doc.pools["linux-arm64"].draining, null);
  assertEquals(doc.pools["mac-aarch64"].hostState, null);
  assertEquals(drainText(linux), "host linux-box draining: kernel upgrade (fleet-jo)");
  assertEquals(drainText(doc.pools["win-amd64"]), "pool drained for a disk swap");
  assertEquals(drainText(doc.pools["mac-aarch64"]), null);
  assert(upgradePending(doc.hosts["win-box"]));
  assertFalse(upgradePending(doc.hosts["linux-box"]));
  assertEquals(releaseText(SHA_A), "aaaaaaaaaaaa");
  assertEquals(releaseText(null), "");
  assertEquals(Object.keys(hostStates(Object.values(doc.pools))).sort(), ["linux-box", "win-box"]);
  // Still there while the queue is unknown (every pool blocked then).
  const unknown = currentPoolStarts(
    parsePoolState({ ...STATE, queue_known: false })!,
    1795000000_000,
  );
  assertEquals(unknown["linux-amd64"].hostState?.id, "linux-box");
});

Deno.test("pool state: the new fields are optional and read leniently", () => {
  // Absent: not draining, release unknown.
  const plain = parsePoolState({
    checked_at: 1,
    pools: { p: { state: "healthy", code: "", reason: "" } },
  })!;
  assertEquals(plain.hosts, {});
  assertEquals(plain.pools.p.draining, null);
  assertEquals(plain.pools.p.hostState, null);
  // Junk in them never loses the document or the pool.
  const junk = parsePoolState({
    checked_at: 1,
    pools: {
      p: {
        state: "blocked",
        code: "draining",
        reason: "",
        host: "h",
        draining: { by: "vm", since: 1 },
      },
    },
    hosts: {
      h: { pools: "p", release: "ABC", release_wanted: 7, draining: { reason: "no since" } },
      "bad host": { pools: [] },
      x: "nope",
    },
  })!;
  assertEquals(junk.pools.p.draining, null);
  assertEquals(junk.hosts.h, {
    id: "h",
    pools: [],
    release: null,
    releaseWanted: null,
    draining: null,
  });
  assertEquals(Object.keys(junk.hosts), ["h"]);
  assertEquals(junk.pools.p.hostState?.id, "h");
  assertFalse(upgradePending(junk.hosts.h));
  assertEquals(parsePoolState({ checked_at: 1, pools: {}, hosts: [] })?.hosts, {});
  // Control characters in a reason are blanked; a long one is capped.
  const loud = parsePoolState({
    checked_at: 1,
    pools: {},
    hosts: {
      h: {
        pools: [],
        release: null,
        release_wanted: null,
        draining: { since: 1, reason: `a\u0007b${"x".repeat(400)}`, actor: "jo" },
      },
    },
  })!;
  assertEquals(loud.hosts.h.draining?.reason.slice(0, 3), "a b");
  assertEquals(loud.hosts.h.draining?.reason.length, 300);
});
