// Machine updates: the orchestrator's state machine over fake pools, remote, clock and store — the
// happy path's order, deferred-busy at the drain cap, busy at the final check, a failed install,
// a host that never returns, a pool paused before the run, a restart mid-install, cancel through
// step 3 only, and a no-pool server (happy and failed verify). The holds: released on every
// ending (only while the pause is still the run's own), sized to the run, never taken while the
// host's own busy work runs, and lifted after a restart when no run owns them. The failed-unit
// diff against the units failed before the update. Plus the hold pool command, which only the
// orchestrator builds. Nothing here runs a program or reaches a host.

import { TEST_POOL_PATHS } from "./fixture-settings.ts";
import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { holdPoolCommand, type PoolCommand, poolCommand } from "../lib/controls.ts";
import { parsePoolControl } from "../lib/control-runner.ts";
import { validateUpdatesConfig } from "../lib/updates/config.ts";
import {
  type AuditEntry,
  type Clock,
  type CommandResult,
  emptyStatus,
  type MachineStatus,
  type PoolPause,
  type PoolState,
  type RemoteResult,
  type RemoteVerb,
  type RunEvent,
  type RunRecord,
  type UpdatesConfig,
  type UpdatesMachine,
  withCheck,
} from "../lib/updates/model.ts";
import {
  holdSeconds,
  mergeFailedUnits,
  newFailedUnits,
  type RunRequest,
  UpdateOrchestrator,
  workBudgetMs,
} from "../lib/updates/orchestrator.ts";

const T0 = Date.parse("2026-11-22T08:40:00Z");
const MIN = 60_000;
const RUN_ID = "host-a-test-0001";

const CONFIG: UpdatesConfig = (() => {
  const r = validateUpdatesConfig({
    ssh: { program: "/usr/bin/ssh", configFile: "~/fleet-test/ssh_config" },
    machines: [
      {
        id: "host-a",
        os: "ubuntu",
        via: { ssh: "host-a" },
        pools: ["lx-a", "lx-b"],
        busy: ["pools", "remote"],
        verify: { mounts: ["/srv/data"] },
        drainCapMinutes: 30,
      },
      { id: "mail-1", os: "ubuntu", kind: "server", via: { ssh: "mail-1" } },
      { id: "here", os: "macos", via: "local", self: true },
    ],
  });
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.value!;
})();

class FakeClock implements Clock {
  t = T0;
  onSleep: (() => void) | null = null;
  now() {
    return this.t;
  }
  async sleep(ms: number, signal?: AbortSignal) {
    await Promise.resolve();
    if (signal?.aborted) return;
    this.t += ms;
    this.onSleep?.();
  }
}

class FakePools {
  jobs: Record<string, number> = { "lx-a": 0, "lx-b": 0 };
  pause: Record<string, PoolPause | null> = { "lx-a": null, "lx-b": null };
  commands: string[][] = [];
  readyOk = true;
  constructor(private clock: FakeClock) {}
  state(pool: string): Promise<PoolState> {
    const jobs = this.jobs[pool] ?? 0;
    return Promise.resolve({
      idle: jobs === 0,
      jobs,
      pause: this.pause[pool] ?? null,
      healthy: true,
    });
  }
  run(c: PoolCommand): Promise<CommandResult> {
    assertEquals(c.program, TEST_POOL_PATHS.pausePool, "only the pause-pool program runs");
    this.commands.push([...c.args]);
    if (c.args[0] === "--resume") this.pause[c.args[1]] = null;
    else if (c.args[1] === "--for") {
      this.pause[c.args[0]] = {
        reason: c.args[5],
        until: this.clock.now() + Number(c.args[4].replace(/s$/, "")) * 1000,
      };
    }
    return Promise.resolve({ code: 0, output: "" });
  }
  ready() {
    return Promise.resolve({ ok: this.readyOk, reason: this.readyOk ? "" : "slot 2 not ready" });
  }
}

const VERIFY_OK = {
  system: "running",
  failedUnits: [] as string[],
  docker: "active",
  mounts: ["/", "/srv/data"],
  checks: [] as { name: string; ok: boolean }[],
  xcodePlatforms: null,
  freeDiskMb: 50_000,
};

/** A host: answers the gate's verbs; installs take `installPolls` result polls. */
class FakeHost {
  bootId = "boot-1";
  calls: [string, RemoteVerb][] = [];
  installPolls = 1;
  installState: "succeeded" | "failed" = "succeeded";
  installedAt: number | null = null;
  rebootRequired = true;
  comesBack = true;
  verifyAfter = VERIFY_OK;
  #polls = 0;
  #rebooted = false;
  constructor(private clock: FakeClock) {}
  run(m: UpdatesMachine, verb: RemoteVerb): Promise<RemoteResult> {
    this.calls.push([m.id, verb]);
    const out = (stdout: string, code = 0): Promise<RemoteResult> =>
      Promise.resolve({ code, stdout, unreachable: false, timedOut: false });
    switch (verb) {
      case "boot-id":
        if (this.#rebooted && !this.comesBack) {
          return Promise.resolve({ code: 255, stdout: "", unreachable: true, timedOut: false });
        }
        return out(this.bootId);
      case "verify":
        return out(
          JSON.stringify(this.#rebooted || this.installedAt ? this.verifyAfter : VERIFY_OK),
        );
      case "busy":
        return out("");
      case "install-security":
      case "install-all":
        this.installedAt = this.clock.now();
        return out("started");
      case "result": {
        if (this.installedAt === null) return out(JSON.stringify({ state: "none" }));
        const done = ++this.#polls >= this.installPolls;
        return out(JSON.stringify({
          state: done ? this.installState : "running",
          startedAt: Math.floor(this.installedAt / 1000),
          exitCode: done ? (this.installState === "succeeded" ? 0 : 100) : null,
          rebootRequired: done && this.rebootRequired,
          tail: "Setting up openssl ...\nGITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        }));
      }
      case "reboot":
        this.#rebooted = true;
        if (this.comesBack) this.bootId = "boot-2";
        return out("");
      case "status":
        return out("{}");
    }
  }
}

/** Remote calls `busy` with an exit code the test scripts. */
function scriptedBusy(host: FakeHost, codes: number[]) {
  const orig = host.run.bind(host);
  host.run = (m, verb) => {
    if (verb !== "busy") return orig(m, verb);
    host.calls.push([m.id, verb]);
    const code = codes.length ? codes.shift()! : 0;
    return Promise.resolve({
      code,
      stdout: code === 10 ? "backup running" : "",
      unreachable: false,
      timedOut: false,
    });
  };
}

class FakeStore {
  run: RunRecord | null = null;
  audit: AuditEntry[] = [];
  readRun() {
    return Promise.resolve(this.run);
  }
  claimRun(r: RunRecord) {
    if (this.run) return Promise.resolve(false);
    this.run = r;
    return Promise.resolve(true);
  }
  saveRun(r: RunRecord) {
    this.run = r;
    return Promise.resolve();
  }
  clearRun(id: string) {
    if (this.run?.id === id) this.run = null;
    return Promise.resolve();
  }
  appendAudit(e: AuditEntry) {
    this.audit.push(e);
    return Promise.resolve();
  }
}

function harness(over: { pending?: { total: number; security: number }; reboot?: boolean } = {}) {
  const clock = new FakeClock();
  const pools = new FakePools(clock);
  const host = new FakeHost(clock);
  const store = new FakeStore();
  const events: RunEvent[] = [];
  const refreshes: string[] = [];
  const status = {
    refresh(m: UpdatesMachine): Promise<MachineStatus> {
      refreshes.push(m.id);
      const p = over.pending ?? { total: 3, security: 2 };
      return Promise.resolve(withCheck(emptyStatus(m.id), {
        pending: { ...p, names: [], securityNames: [] },
        reboot: { required: over.reboot ?? false, since: null, packages: [] },
        indexAt: clock.now(),
      }, clock.now()));
    },
    current: () => null,
  };
  const orch = new UpdateOrchestrator({
    config: CONFIG,
    paths: TEST_POOL_PATHS,
    pools,
    remote: host,
    clock,
    store,
    status,
    peers: {
      facts: () =>
        Promise.resolve({
          pools: {
            "lx-a": { label: "lx", healthy: true, held: false },
            "lx-b": { label: "lx", healthy: true, held: false },
            "other": { label: "lx", healthy: true, held: false },
          },
          unreachable: [],
        }),
    },
    telemetry: null,
    events: (e) => events.push(e),
    newRunId: () => RUN_ID,
  });
  return { clock, pools, host, store, events, refreshes, orch };
}

async function runToEnd(h: ReturnType<typeof harness>, req: Partial<RunRequest> = {}) {
  const s = await h.orch.start({ machine: "host-a", origin: { kind: "user" }, ...req });
  if (!s.ok) throw new Error(s.reason);
  return await s.done;
}

const steps = (r: RunRecord) => r.steps.map((s) => s.step);
const verbs = (h: ReturnType<typeof harness>) => h.host.calls.map(([, v]) => v);
/** The default run's hold: drain cap 30 + install 60 + boot wait 15 + verify 15 + margin 15 min. */
const HOLD = (pool: string, s = 135 * 60) => [
  pool,
  "--for",
  "hold",
  "--duration",
  `${s}s`,
  `fleet-update:${RUN_ID}`,
];

Deno.test("orchestrator: the happy path, in order", async () => {
  const h = harness();
  h.pools.jobs["lx-a"] = 1;
  let sleeps = 0;
  h.clock.onSleep = () => {
    if (++sleeps === 2) h.pools.jobs["lx-a"] = 0; // the job finishes during the drain
  };
  const r = await runToEnd(h);
  assertEquals(r.outcome, "succeeded");
  assertEquals(steps(r), [
    "preflight",
    "hold",
    "drain",
    "final-check",
    "install",
    "reboot",
    "wait-boot",
    "verify",
    "resume",
  ]);
  assert(r.steps.every((s) => s.ok));
  assertEquals(h.pools.commands, [
    HOLD("lx-a"),
    HOLD("lx-b"),
    ["--resume", "lx-a"],
    ["--resume", "lx-b"],
  ]);
  assertEquals(verbs(h), [
    "boot-id",
    "verify",
    "busy", // the host's own busy work, before any hold
    // drain: one busy check per poll (every plugin runs; the job ends after two polls)
    "busy",
    "busy",
    "busy",
    "busy", // final check
    "verify", // the failed units again, just before the install
    "install-security",
    "result",
    "busy", // step 3 again before the reboot
    "reboot",
    "boot-id",
    "verify",
  ]);
  // The audit line, the lock released, a fresh status, a done event, the token redacted.
  assertEquals(h.store.run, null);
  assertEquals(h.store.audit.length, 1);
  assertEquals(h.store.audit[0].outcome, "succeeded");
  const tail = h.store.audit[0].steps.find((s) => s.step === "install")!.tail!;
  assertStringIncludes(tail, "Setting up openssl");
  assertFalse(tail.includes("ghp_"), "the output tail is redacted");
  assertEquals(h.refreshes, ["host-a", "host-a"]);
  assertEquals(h.events.at(-1)?.kind, "done");
});

Deno.test("orchestrator: a job still running at the drain cap ends deferred-busy, nothing installed", async () => {
  const h = harness();
  h.pools.jobs["lx-b"] = 2;
  const r = await runToEnd(h);
  assertEquals(r.outcome, "deferred-busy");
  assertEquals(steps(r), ["preflight", "hold", "drain"]);
  assertFalse(verbs(h).some((v) => v.startsWith("install") || v === "reboot"));
  assertEquals(h.pools.commands.slice(2), [["--resume", "lx-a"], ["--resume", "lx-b"]]);
  assertEquals(h.clock.t - T0, 30 * MIN, "it waited exactly the drain cap");
  assertStringIncludes(r.steps.at(-1)!.detail, "lx-b: 2 jobs running");
  // The window's end comes first when it is sooner than the cap.
  const w = harness();
  w.pools.jobs["lx-a"] = 1;
  const rw = await runToEnd(w, { windowEnd: T0 + 10 * MIN });
  assertEquals(rw.outcome, "deferred-busy");
  assertEquals(w.clock.t - T0, 10 * MIN);
});

Deno.test("orchestrator: busy at the final check installs nothing", async () => {
  const h = harness();
  scriptedBusy(h.host, [0, 0, 10]); // free before the hold and while draining, busy at step 3
  const r = await runToEnd(h);
  assertEquals(r.outcome, "aborted");
  assertEquals(steps(r), ["preflight", "hold", "drain", "final-check"]);
  assertStringIncludes(r.steps.at(-1)!.detail, "backup running");
  assertFalse(verbs(h).some((v) => v.startsWith("install")));
  assertEquals(h.pools.commands.slice(2), [["--resume", "lx-a"], ["--resume", "lx-b"]]);
});

Deno.test("orchestrator: a failed install never reboots, still verifies, and resumes on a pass", async () => {
  const h = harness();
  h.host.installState = "failed";
  h.host.installPolls = 3;
  const r = await runToEnd(h);
  assertEquals(r.outcome, "install-failed");
  assertFalse(verbs(h).includes("reboot"));
  assertEquals(steps(r), [
    "preflight",
    "hold",
    "drain",
    "final-check",
    "install",
    "verify",
    "resume",
  ]);
  assertEquals(r.steps.find((s) => s.step === "install")!.code, 100);
  assertEquals(h.pools.commands.slice(2), [["--resume", "lx-a"], ["--resume", "lx-b"]]);
  // A failed install whose verify fails still resumes the pools.
  const k = harness();
  k.host.installState = "failed";
  k.host.verifyAfter = { ...VERIFY_OK, failedUnits: ["docker.service"] };
  const rk = await runToEnd(k);
  assertEquals(rk.outcome, "verify-failed");
  assertEquals(k.pools.commands.slice(2), [["--resume", "lx-a"], ["--resume", "lx-b"]]);
  assertEquals(rk.keptHolds, []);
});

Deno.test("orchestrator: a host that never returns: pools resumed, a bad alert, no second reboot", async () => {
  const h = harness();
  h.host.comesBack = false;
  const r = await runToEnd(h);
  assertEquals(r.outcome, "host-down");
  assertEquals(steps(r).slice(-3), ["reboot", "wait-boot", "resume"]);
  assertEquals(verbs(h).filter((v) => v === "reboot").length, 1);
  assertEquals(h.pools.commands.slice(2), [["--resume", "lx-a"], ["--resume", "lx-b"]]);
  assertEquals(r.keptHolds, []);
  assertEquals(h.store.audit[0].keptHolds, []);
  assert(h.events.some((e) => e.kind === "alert" && e.text.includes("didn't come back")));
  assert(h.clock.t - T0 >= 15 * MIN);
});

Deno.test("orchestrator: a pool paused before the run stays paused", async () => {
  const h = harness();
  h.pools.pause["lx-b"] = { reason: "manual base swap", until: null };
  const r = await runToEnd(h);
  assertEquals(r.outcome, "succeeded");
  assertEquals(r.holds.map((x) => [x.pool, x.pausedBefore]), [["lx-a", false], ["lx-b", true]]);
  assertEquals(h.pools.commands, [HOLD("lx-a"), ["--resume", "lx-a"]]);
  assertEquals(h.pools.pause["lx-b"], { reason: "manual base swap", until: null });
  assertStringIncludes(r.steps.find((s) => s.step === "hold")!.detail, "already paused: lx-b");
});

Deno.test("orchestrator: a Fleet restart mid-install re-attaches and never installs twice", async () => {
  const h = harness();
  h.host.installedAt = T0 - 5 * MIN; // the install was started by the Fleet that died
  h.host.installPolls = 3;
  h.pools.pause = {
    "lx-a": { reason: `fleet-update:${RUN_ID}`, until: T0 + 120 * MIN },
    "lx-b": { reason: `fleet-update:${RUN_ID}`, until: T0 + 120 * MIN },
  };
  const verify = JSON.parse(JSON.stringify(VERIFY_OK));
  h.store.run = {
    v: 1,
    id: RUN_ID,
    machine: "host-a",
    origin: { kind: "schedule", scheduleId: "s1" },
    mode: "security",
    reboot: "if-needed",
    drainCapMinutes: 30,
    windowEnd: null,
    startedAt: T0 - 20 * MIN,
    step: "install",
    stepAt: T0 - 5 * MIN,
    holds: [
      { pool: "lx-a", until: T0 + 120 * MIN, pausedBefore: false },
      { pool: "lx-b", until: T0 + 120 * MIN, pausedBefore: false },
    ],
    bootId: "boot-1",
    baseline: verify,
    installAt: T0 - 5 * MIN,
    installOk: null,
    rebootNeeded: false,
    rebooted: false,
    steps: [],
    outcome: null,
    keptHolds: [],
  };
  const done = await h.orch.reattach();
  assert(done);
  const r = await done;
  assertEquals(r.outcome, "succeeded");
  assertFalse(verbs(h).some((v) => v.startsWith("install")), "the install is polled, not re-run");
  assertEquals(verbs(h).filter((v) => v === "result").length, 3);
  assertEquals(steps(r), ["install", "reboot", "wait-boot", "verify", "resume"]);
  assertEquals(h.pools.commands, [["--resume", "lx-a"], ["--resume", "lx-b"]]);
  assertEquals(h.store.audit[0].origin, { kind: "schedule", scheduleId: "s1" });

  // A restart before the install: nothing was installed, this run's holds are resumed.
  const e = harness();
  e.pools.pause["lx-a"] = { reason: `fleet-update:${RUN_ID}`, until: T0 + 150 * MIN };
  e.store.run = {
    v: 1,
    id: RUN_ID,
    machine: "host-a",
    origin: { kind: "user" },
    mode: "security",
    reboot: "if-needed",
    drainCapMinutes: 30,
    windowEnd: null,
    startedAt: T0,
    step: "drain",
    stepAt: T0,
    holds: [{ pool: "lx-a", until: T0 + 150 * MIN, pausedBefore: false }],
    bootId: "boot-1",
    baseline: verify,
    installAt: null,
    installOk: null,
    rebootNeeded: false,
    rebooted: false,
    steps: [],
    outcome: null,
    keptHolds: [],
  };
  const re = await (await e.orch.reattach())!;
  assertEquals(re.outcome, "aborted");
  assertEquals(e.pools.commands, [["--resume", "lx-a"]]);
  assertFalse(verbs(e).some((v) => v.startsWith("install")));
  // Nothing in flight: nothing to re-attach.
  assertEquals(await harness().orch.reattach(), null);
});

Deno.test("orchestrator: cancel through step 3 resumes the pools; after it, refused", async () => {
  // During the drain: accepted.
  const h = harness();
  h.pools.jobs["lx-a"] = 1;
  h.clock.onSleep = () => {
    const cur = h.orch.current()!;
    if (cur.step === "drain") assertEquals(h.orch.cancel(cur.id), { ok: true });
  };
  const r = await runToEnd(h);
  assertEquals(r.outcome, "cancelled");
  assertFalse(verbs(h).some((v) => v.startsWith("install")));
  assertEquals(h.pools.commands.slice(2), [["--resume", "lx-a"], ["--resume", "lx-b"]]);

  // During the install: refused, and the run goes on.
  const k = harness();
  k.host.installPolls = 3;
  const refusals: string[] = [];
  k.clock.onSleep = () => {
    const cur = k.orch.current()!;
    if (cur.step === "install") {
      const c = k.orch.cancel(cur.id);
      if (!c.ok) refusals.push(c.reason);
    }
  };
  const rk = await runToEnd(k);
  assertEquals(rk.outcome, "succeeded");
  assert(refusals.length > 0);
  assertStringIncludes(refusals[0], "can't be cancelled after the final check");
  assertFalse(k.orch.cancel("nope").ok);
});

Deno.test("orchestrator: refusals before anything runs (self, unknown, lock, nothing due)", async () => {
  const h = harness();
  const self = await h.orch.start({ machine: "here", origin: { kind: "user" } });
  assertFalse(self.ok);
  if (!self.ok) assertStringIncludes(self.reason, "notify only");
  assertFalse((await h.orch.start({ machine: "ghost", origin: { kind: "user" } })).ok);
  h.store.run = { id: "other", machine: "mail-1" } as RunRecord;
  const locked = await h.orch.start({ machine: "host-a", origin: { kind: "user" } });
  assertFalse(locked.ok);
  assertEquals(h.host.calls, []);
  assertEquals(h.pools.commands, []);
  // Nothing pending, no reboot due: nothing held, nothing installed.
  const n = harness({ pending: { total: 0, security: 0 } });
  const r = await runToEnd(n);
  assertEquals(r.outcome, "nothing-to-do");
  assertEquals(n.pools.commands, []);
  assertEquals(verbs(n), []);
  // Only non-security pending in security mode: nothing to do either; in all mode it runs.
  const all = harness({ pending: { total: 2, security: 0 } });
  assertEquals((await runToEnd(all)).outcome, "nothing-to-do");
  const all2 = harness({ pending: { total: 2, security: 0 } });
  const ra = await runToEnd(all2, { mode: "all" });
  assertEquals(ra.outcome, "succeeded");
  assert(verbs(all2).includes("install-all"));
});

Deno.test("orchestrator: reboot policy never leaves the reboot pending", async () => {
  const h = harness();
  const r = await runToEnd(h, { reboot: "never" });
  assertEquals(r.outcome, "reboot-pending");
  assertFalse(verbs(h).includes("reboot"));
  assertEquals(h.pools.commands.slice(2), [["--resume", "lx-a"], ["--resume", "lx-b"]]);
});

Deno.test("orchestrator: a no-pool server skips hold, drain and resume (happy path)", async () => {
  const h = harness();
  const r = await runToEnd(h, { machine: "mail-1" });
  assertEquals(r.outcome, "succeeded");
  assertEquals(steps(r), ["preflight", "install", "reboot", "wait-boot", "verify"]);
  assertEquals(h.pools.commands, [], "no pool is held or resumed");
  assertEquals(verbs(h), [
    "boot-id",
    "verify",
    "install-security",
    "result",
    "reboot",
    "boot-id",
    "verify",
  ]);
  assert(h.host.calls.every(([m]) => m === "mail-1"));
});

Deno.test("orchestrator: a no-pool server's failed verify.d check is reported", async () => {
  const h = harness();
  h.host.verifyAfter = {
    ...VERIFY_OK,
    checks: [{ name: "mailcow", ok: false }, { name: "samba", ok: true }],
  };
  const r = await runToEnd(h, { machine: "mail-1" });
  assertEquals(r.outcome, "verify-failed");
  assertEquals(h.pools.commands, []);
  assertStringIncludes(r.steps.at(-1)!.detail, "verify.d/mailcow failed");
  assert(h.events.some((e) => e.kind === "alert" && e.text.includes("verify.d/mailcow")));
  assertEquals(h.store.run, null, "the lock is released");
});

Deno.test("hold: only the orchestrator builds it; a page request can't", () => {
  const p = TEST_POOL_PATHS;
  const ok = holdPoolCommand("lx-a", 5400, RUN_ID, p);
  assert(ok.ok);
  if (ok.ok) {
    assertEquals(ok.command.program, p.pausePool);
    assertEquals(ok.command.args, [
      "lx-a",
      "--for",
      "hold",
      "--duration",
      "5400s",
      `fleet-update:${RUN_ID}`,
    ]);
  }
  assertFalse(holdPoolCommand("-x", 5400, RUN_ID, p).ok);
  assertFalse(holdPoolCommand("lx-a; reboot", 5400, RUN_ID, p).ok);
  assertFalse(holdPoolCommand("lx-a", 30, RUN_ID, p).ok);
  assertFalse(holdPoolCommand("lx-a", 8 * 24 * 3600, RUN_ID, p).ok);
  assertFalse(holdPoolCommand("lx-a", 5400, "x y", p).ok);
  // The page's pool controls have no hold.
  assertEquals(parsePoolControl({ kind: "hold", pool: "win-x64", seconds: 5400 }), null);
  assertFalse(
    poolCommand({ kind: "pause", pool: "win-x64", seconds: 5400 }, p, 501).ok,
    "a page pause stays capped",
  );
});

// ---- restarts only when needed, deferred to a window (the auto-install policy) ----

Deno.test("orchestrator: an install that needs no restart never reboots, whatever the policy allows", async () => {
  const h = harness();
  h.host.rebootRequired = false;
  const r = await runToEnd(h, { reboot: "if-needed" });
  assertEquals(r.outcome, "succeeded");
  assertFalse(verbs(h).includes("reboot"));
  assertEquals(steps(r), [
    "preflight",
    "hold",
    "drain",
    "final-check",
    "install",
    "reboot",
    "verify",
    "resume",
  ]);
  assertEquals(r.steps.find((s) => s.step === "reboot")!.detail, "no reboot needed");
});

Deno.test("orchestrator: an auto-install (policy never) that needs a restart ends reboot-pending, pools resumed", async () => {
  const h = harness();
  h.host.rebootRequired = true;
  const r = await runToEnd(h, { origin: { kind: "auto" }, reboot: "never" });
  assertEquals(r.outcome, "reboot-pending");
  assertFalse(verbs(h).includes("reboot"), "the restart waits for a window");
  assertEquals(h.pools.commands.slice(2), [["--resume", "lx-a"], ["--resume", "lx-b"]]);
  assertEquals(h.store.audit[0].origin, { kind: "auto" });
  assertEquals(h.store.audit[0].action, "install");
});

Deno.test("orchestrator: a restart run installs nothing, reboots, verifies and resumes", async () => {
  const h = harness({ pending: { total: 0, security: 0 }, reboot: true });
  const r = await runToEnd(h, { action: "restart", reboot: "never" });
  assertEquals(r.outcome, "succeeded");
  assertEquals(r.reboot, "if-needed", "a restart run's own policy");
  assertEquals(steps(r), [
    "preflight",
    "hold",
    "drain",
    "final-check",
    "reboot",
    "wait-boot",
    "verify",
    "resume",
  ]);
  assertFalse(verbs(h).some((v) => v.startsWith("install") || v === "result"));
  assert(verbs(h).includes("reboot"));
  assertEquals(h.store.audit[0].action, "restart");
});

Deno.test("orchestrator: a restart run with no restart pending does nothing", async () => {
  const h = harness({ pending: { total: 5, security: 5 }, reboot: false });
  const r = await runToEnd(h, { action: "restart" });
  assertEquals(r.outcome, "nothing-to-do");
  assertFalse(verbs(h).some((v) => v.startsWith("install") || v === "reboot"));
  assertEquals(h.pools.commands, []);
});

Deno.test("orchestrator: a server's restart run reboots without holding anything", async () => {
  const h = harness({ pending: { total: 0, security: 0 }, reboot: true });
  const s = await h.orch.start({ machine: "mail-1", origin: { kind: "user" }, action: "restart" });
  if (!s.ok) throw new Error(s.reason);
  const r = await s.done;
  assertEquals(r.outcome, "succeeded");
  assertEquals(steps(r), ["preflight", "final-check", "reboot", "wait-boot", "verify"]);
  assertEquals(h.pools.commands, []);
});

// ---- the holds: released on every ending, sized to the run, lifted after a restart ----

/** Every own pool resumed, and nothing left paused, at the end of a run. */
function assertReleased(h: ReturnType<typeof harness>, r: RunRecord, label: string) {
  const resumes = h.pools.commands.filter((c) => c[0] === "--resume").map((c) => c[1]);
  assertEquals(resumes, ["lx-a", "lx-b"], `${label}: both holds resumed`);
  assertEquals(h.pools.pause, { "lx-a": null, "lx-b": null }, `${label}: nothing left paused`);
  assertEquals(r.keptHolds, [], `${label}: no kept holds`);
  assertEquals(h.store.audit.at(-1)?.keptHolds, [], `${label}: none in the audit`);
  assertEquals(h.store.run, null, `${label}: the lock is released`);
}

Deno.test("holds: every way a run ends releases its holds", async () => {
  type Case = {
    label: string;
    outcome: string;
    setup: (h: ReturnType<typeof harness>) => void;
    req?: Partial<RunRequest>;
  };
  const cases: Case[] = [
    { label: "success", outcome: "succeeded", setup: () => {} },
    {
      label: "deferred at the drain cap",
      outcome: "deferred-busy",
      setup: (h) => (h.pools.jobs["lx-a"] = 1),
    },
    {
      label: "busy at the final check",
      outcome: "aborted",
      setup: (h) => scriptedBusy(h.host, [0, 0, 10]),
    },
    {
      label: "cancelled while draining",
      outcome: "cancelled",
      setup: (h) => {
        h.pools.jobs["lx-a"] = 1;
        h.clock.onSleep = () => {
          const cur = h.orch.current();
          if (cur?.step === "drain") h.orch.cancel(cur.id);
        };
      },
    },
    {
      label: "the install failed",
      outcome: "install-failed",
      setup: (h) => (h.host.installState = "failed"),
    },
    {
      label: "the install timed out",
      outcome: "install-failed",
      setup: (h) => (h.host.installPolls = 10_000),
    },
    {
      label: "verify failed",
      outcome: "verify-failed",
      setup: (h) => (h.host.verifyAfter = { ...VERIFY_OK, failedUnits: ["nginx.service"] }),
    },
    {
      label: "verify failed after a failed install",
      outcome: "verify-failed",
      setup: (h) => {
        h.host.installState = "failed";
        h.host.verifyAfter = { ...VERIFY_OK, docker: "inactive" };
      },
    },
    {
      label: "slots not ready",
      outcome: "verify-failed",
      setup: (h) => (h.pools.readyOk = false),
    },
    { label: "host down", outcome: "host-down", setup: (h) => (h.host.comesBack = false) },
    {
      label: "reboot pending",
      outcome: "reboot-pending",
      setup: () => {},
      req: { reboot: "never" },
    },
    {
      label: "a port threw mid-install",
      outcome: "verify-failed",
      setup: (h) => {
        const orig = h.host.run.bind(h.host);
        h.host.run = (m, verb) => {
          if (verb === "result") return Promise.reject(new Error("ssh exploded"));
          return orig(m, verb);
        };
      },
    },
    {
      label: "a port threw while draining",
      outcome: "aborted",
      setup: (h) => {
        const orig = h.host.run.bind(h.host);
        let n = 0;
        h.host.run = (m, verb) => {
          if (verb === "busy" && ++n === 2) return Promise.reject(new Error("ssh exploded"));
          return orig(m, verb);
        };
      },
    },
  ];
  for (const c of cases) {
    const h = harness();
    c.setup(h);
    const r = await runToEnd(h, c.req);
    assertEquals(r.outcome, c.outcome, c.label);
    assertReleased(h, r, c.label);
  }
});

Deno.test("holds: a failed verify is an alert, not a held pool", async () => {
  const h = harness();
  h.host.verifyAfter = { ...VERIFY_OK, failedUnits: ["nginx.service"] };
  const r = await runToEnd(h);
  assertEquals(r.outcome, "verify-failed");
  assertEquals(steps(r).slice(-2), ["verify", "resume"]);
  const alert = h.events.find((e) => e.kind === "alert");
  assert(alert && alert.kind === "alert");
  assertStringIncludes(alert.text, "host-a failed verify");
  assertStringIncludes(alert.text, "new failed units: nginx.service");
  assertStringIncludes(alert.text, "pools are resumed");
  assertEquals(h.events.at(-1)?.kind, "done");
  assertReleased(h, r, "verify failed");
});

Deno.test("holds: only the run's own pause is lifted, never one put in its place", async () => {
  const h = harness();
  h.host.verifyAfter = { ...VERIFY_OK, failedUnits: ["nginx.service"] };
  h.host.installPolls = 2;
  h.clock.onSleep = () => {
    // During the install someone resumes lx-a and pauses it for a base swap.
    if (h.orch.current()?.step === "install") {
      h.pools.pause["lx-a"] = { reason: "manual base swap", until: null };
    }
  };
  const r = await runToEnd(h);
  assertEquals(r.outcome, "verify-failed");
  assertEquals(h.pools.pause["lx-a"], { reason: "manual base swap", until: null });
  assertEquals(h.pools.pause["lx-b"], null);
  const resumes = h.pools.commands.filter((c) => c[0] === "--resume").map((c) => c[1]);
  assertEquals(resumes, ["lx-b"], "lx-a's pause isn't this run's any more");
  assertEquals(r.keptHolds, []);
  // A hold that expired (or was resumed by hand) is simply gone: nothing to run.
  const g = harness();
  g.clock.onSleep = () => {
    if (g.orch.current()?.step === "drain") g.pools.pause["lx-b"] = null;
  };
  g.pools.jobs["lx-a"] = 1;
  const rg = await runToEnd(g, { windowEnd: T0 + MIN });
  assertEquals(rg.outcome, "deferred-busy");
  assertEquals(g.pools.commands.filter((c) => c[0] === "--resume").map((c) => c[1]), ["lx-a"]);
});

Deno.test("holds: a resume that fails is kept, alerted with the command, and the machine shows it", async () => {
  const h = harness();
  const orig = h.pools.run.bind(h.pools);
  h.pools.run = (c) => {
    if (c.args[0] === "--resume" && c.args[1] === "lx-b") {
      h.pools.commands.push([...c.args]);
      return Promise.resolve({ code: 1, output: "" });
    }
    return orig(c);
  };
  const r = await runToEnd(h);
  assertEquals(r.outcome, "resume-failed");
  assertEquals(r.keptHolds, ["lx-b"]);
  assertEquals(h.store.audit[0].keptHolds, ["lx-b"]);
  assert(
    h.events.some((e) =>
      e.kind === "alert" && e.text.includes(`${TEST_POOL_PATHS.pausePool} --resume lx-b`)
    ),
  );
});

Deno.test("holds: sized to the run, not a fixed length", () => {
  const m = CONFIG.machines.find((x) => x.id === "host-a")!;
  const install = { action: "install" as const, reboot: "if-needed" as const };
  // install 60 + boot wait 15 + verify 15
  assertEquals(workBudgetMs(install, m, "final-check"), 90 * MIN);
  // an install that may not restart: no boot wait
  assertEquals(workBudgetMs({ ...install, reboot: "never" }, m, "final-check"), 75 * MIN);
  // a restart run installs nothing
  assertEquals(
    workBudgetMs({ action: "restart", reboot: "if-needed" }, m, "final-check"),
    30 * MIN,
  );
  // from the reboot on: the boot wait and verify only
  assertEquals(workBudgetMs(install, m, "reboot"), 30 * MIN);
  // a Windows host waits longer for its boot
  assertEquals(workBudgetMs(install, { ...m, os: "windows" }, "reboot"), 60 * MIN);
  // the hold: the drain left + the work + a 15 min margin
  assertEquals(holdSeconds(install, m, T0, T0 + 30 * MIN), 135 * 60);
  assertEquals(holdSeconds({ ...install, reboot: "never" }, m, T0, T0 + 90 * MIN), 180 * 60);
  assertEquals(holdSeconds(install, m, T0 + 40 * MIN, T0 + 30 * MIN), 105 * 60, "no drain left");
});

Deno.test("holds: the hold taken is the run's own length (auto-install, never restarts)", async () => {
  const h = harness();
  const r = await runToEnd(h, { origin: { kind: "auto" }, reboot: "never" });
  assertEquals(r.outcome, "reboot-pending");
  // drain cap 30 + install 60 + verify 15 + margin 15
  assertEquals(h.pools.commands.slice(0, 2), [HOLD("lx-a", 120 * 60), HOLD("lx-b", 120 * 60)]);
  // A window that ends sooner shortens the drain part.
  const w = harness();
  await runToEnd(w, { reboot: "never", windowEnd: T0 + 10 * MIN });
  assertEquals(w.pools.commands[0], HOLD("lx-a", 100 * 60));
});

Deno.test("holds: the host's own busy work is waited for before anything is held", async () => {
  // Busy (a flake hunt) the whole drain cap: deferred with no pool ever paused.
  const h = harness();
  scriptedBusy(h.host, Array(1000).fill(10));
  const r = await runToEnd(h);
  assertEquals(r.outcome, "deferred-busy");
  assertEquals(steps(r), ["preflight", "hold"]);
  assertStringIncludes(r.steps.at(-1)!.detail, "no pool held");
  assertStringIncludes(r.steps.at(-1)!.detail, "backup running");
  assertEquals(h.pools.commands, [], "no pool was held while the host was busy");
  assertEquals(h.clock.t - T0, 30 * MIN);
  // Busy for two polls, then free: held after it, for the drain left (30 s less).
  const k = harness();
  scriptedBusy(k.host, [10, 10]);
  const rk = await runToEnd(k);
  assertEquals(rk.outcome, "succeeded");
  assertEquals(k.pools.commands[0], HOLD("lx-a", 135 * 60 - 30));
  // Pool jobs alone never delay the hold (they need it to drain).
  const j = harness();
  j.pools.jobs["lx-a"] = 1;
  j.clock.onSleep = () => (j.pools.jobs["lx-a"] = 0);
  await runToEnd(j);
  assertEquals(j.pools.commands[0], HOLD("lx-a"));
});

Deno.test("holds: after a restart, Fleet holds no run owns are lifted; others are left alone", async () => {
  const h = harness();
  h.pools.pause = {
    "lx-a": { reason: "fleet-update:host-a-dead-0001", until: T0 + 100 * MIN },
    "lx-b": { reason: "manual base swap", until: null },
  };
  const r = await h.orch.reconcileHolds();
  assertEquals(r.resumed, [{ pool: "lx-a", machine: "host-a", runId: "host-a-dead-0001" }]);
  assertEquals(r.failed, []);
  assertEquals(h.pools.commands, [["--resume", "lx-a"]]);
  assertEquals(h.pools.pause["lx-b"], { reason: "manual base swap", until: null });

  // The run update-run.json holds (being picked up) keeps its holds.
  const k = harness();
  k.store.run = { id: "host-a-live-0002", machine: "host-a" } as RunRecord;
  k.pools.pause = {
    "lx-a": { reason: "fleet-update:host-a-live-0002", until: T0 + 100 * MIN },
    "lx-b": { reason: "fleet-update:host-a-dead-0001", until: T0 + 100 * MIN },
  };
  const rk = await k.orch.reconcileHolds();
  assertEquals(rk.resumed.map((x) => x.pool), ["lx-b"]);
  assertEquals(k.pools.commands, [["--resume", "lx-b"]]);

  // A text that only looks like a hold, or no pause at all: nothing runs.
  const n = harness();
  n.pools.pause = {
    "lx-a": { reason: "paused by me: fleet-update:x y", until: null },
    "lx-b": null,
  };
  assertEquals(await n.orch.reconcileHolds(), { resumed: [], failed: [] });
  assertEquals(n.pools.commands, []);

  // A resume that fails is reported.
  const f = harness();
  f.pools.pause["lx-a"] = { reason: "fleet-update:host-a-dead-0001", until: null };
  f.pools.run = () => Promise.resolve({ code: 1, output: "" });
  const rf = await f.orch.reconcileHolds();
  assertEquals(rf.failed.map((x) => x.pool), ["lx-a"]);
});

// ---- "new failed units" are new ----

/** Verify answers these documents in turn (the last one repeats). */
function scriptedVerify(host: FakeHost, docs: (typeof VERIFY_OK)[]) {
  const orig = host.run.bind(host);
  host.run = (m, verb) => {
    if (verb !== "verify") return orig(m, verb);
    host.calls.push([m.id, verb]);
    const doc = docs.length > 1 ? docs.shift()! : docs[0];
    return Promise.resolve({
      code: 0,
      stdout: JSON.stringify(doc),
      unreachable: false,
      timedOut: false,
    });
  };
}

Deno.test("failed units: only units failed after the update and not before it are new", () => {
  assertEquals(newFailedUnits([], ["a.service"]), ["a.service"]);
  assertEquals(newFailedUnits(["certbot.service"], ["certbot.service"]), []);
  assertEquals(
    newFailedUnits(["certbot.service"], ["certbot.service", "nginx.service", "nginx.service"]),
    ["nginx.service"],
  );
  assertEquals(newFailedUnits(["gone.service"], []), [], "a unit that recovered isn't new");
  assertEquals(mergeFailedUnits(["a", "b"], ["b", "c"]), ["a", "b", "c"]);
});

Deno.test("failed units: a unit that failed during the drain (a daily timer) isn't the update's", async () => {
  // Preflight: nothing failed. The final check: certbot failed meanwhile. After: still failed.
  const certbot = { ...VERIFY_OK, failedUnits: ["certbot.service"] };
  const h = harness();
  h.host.rebootRequired = false;
  scriptedVerify(h.host, [VERIFY_OK, certbot, certbot]);
  const r = await runToEnd(h, { reboot: "never" });
  assertEquals(r.outcome, "succeeded");
  assertEquals(r.steps.find((s) => s.step === "verify")?.detail, "verified");
  assertEquals(r.baseline?.failedUnits, ["certbot.service"]);
  assertReleased(h, r, "certbot during the drain");

  // Failing before the run already: the same.
  const b = harness();
  b.host.rebootRequired = false;
  scriptedVerify(b.host, [certbot, certbot, certbot]);
  assertEquals((await runToEnd(b, { reboot: "never" })).outcome, "succeeded");

  // A unit failing only after the install is new, and it alone is named.
  const n = harness();
  n.host.rebootRequired = false;
  const after = { ...VERIFY_OK, failedUnits: ["certbot.service", "nginx.service"] };
  scriptedVerify(n.host, [certbot, certbot, after]);
  const rn = await runToEnd(n, { reboot: "never" });
  assertEquals(rn.outcome, "verify-failed");
  assertEquals(
    rn.steps.find((s) => s.step === "verify")?.detail,
    "new failed units: nginx.service",
  );
  assertReleased(n, rn, "a new failed unit");

  // A verify before the install that fails its hooks still contributes its failed units.
  const x = harness();
  x.host.rebootRequired = false;
  const orig = x.host.run.bind(x.host);
  let calls = 0;
  x.host.run = (m, verb) => {
    if (verb !== "verify") return orig(m, verb);
    x.host.calls.push([m.id, verb]);
    const doc = ++calls === 1 ? VERIFY_OK : certbot;
    return Promise.resolve({
      code: calls === 2 ? 1 : 0,
      stdout: JSON.stringify(doc),
      unreachable: false,
      timedOut: false,
    });
  };
  assertEquals((await runToEnd(x, { reboot: "never" })).outcome, "succeeded");
});
