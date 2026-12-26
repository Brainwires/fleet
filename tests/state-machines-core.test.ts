// Regression tests for Wave 2 core & desktop state machine refactors:
// B-1 (FleetService lifecycle/auth/poll), B-2 (Poller health/reset/synthetic runs/workflowCache),
// B-3 (local-health/pool-status/pool-state/status-line), B-4 (Machines SSE reload/throttle),
// B-5 (lib/alerts.ts silence expiry), B-6 (health-watch blind hold & pool key consistency),
// B-7 (tailSpool stop & hooksState cold boot), B-8 (FleetStream replay/order/WS reservation),
// B-9 (QuitGuard timeout/token, WindowManager last-close, SettingsChangeOrigin),
// B-13 (GitHubClient backoff), B-14 (HistoryStore savedRev), B-19 (StateWatch), B-20 (ZoomController).

import "./fixture-settings.ts";

import { assert, assertEquals, assertFalse, assertRejects } from "@std/assert";
import { createFleetService, POLL_STUCK_MS } from "../lib/service.ts";
import { Poller } from "../lib/poller.ts";
import { createGitHubClient, GitHubError } from "../lib/github.ts";
import { indexRunners, poolFromRunnerName } from "../lib/pools.ts";
import { applySettings, DEFAULT_SETTINGS, settings } from "../lib/settings.ts";
import { clearWorkflowCache, listWorkflows } from "../lib/control-runner.ts";
import { parsePoolHealth } from "../lib/health.ts";
import { mergeLocalHealth } from "../lib/local-health.ts";
import { currentPoolStarts, parsePoolState } from "../lib/pool-state.ts";
import { poolOperationalState, poolStatus } from "../lib/pool-status.ts";
import { statusFreshness } from "../lib/status-line.ts";
import { HOOK_GAP_MS, RECONCILE_MS } from "../lib/budget.ts";
import { MachinesState, type MachinesView } from "../lib/machines.ts";
import { startMachinesStream } from "../lib/deno-machines.ts";
import { alertNotifications, parseAlert } from "../lib/alerts.ts";
import { diffObservation, HEALTH_RECOVER_HOLD_MS, newTracker } from "../lib/events.ts";
import { type HealthProblem, healthTransitions } from "../lib/health-watch.ts";
import { type HookDelivery, HOOKS_STALE_MS, hooksState } from "../lib/hooks.ts";
import { HOOKS_LOG, tailSpool } from "../lib/deno-hooks.ts";
import { createStream, type StreamSink } from "../lib/stream.ts";
import { createQuitGuard } from "../lib/quit-guard.ts";
import { createWindowManager } from "../lib/tray-driver.ts";
import { HistoryStore } from "../lib/history.ts";
import { ZoomController } from "../lib/zoom.ts";
import { fakeFetch, NOW, standardRoutes } from "./helpers.ts";
import { ORG_SETTINGS } from "./fixture-settings.ts";

const TOKEN = "ghp_" + "a".repeat(36);
const tick = () => new Promise((r) => setTimeout(r, 0));

function memorySecrets(initial: string | null = null) {
  let stored = initial;
  return {
    get: () => Promise.resolve(stored),
    set: (_k: string, v: string) => {
      stored = v;
      return Promise.resolve();
    },
    delete: () => {
      stored = null;
      return Promise.resolve();
    },
  };
}

// ---- B-1: FleetService lifecycle, auth & poll loop ----

Deno.test("B-1: 401 clears BOTH poller and client so revoked token is never reused", async () => {
  let requests = 0;
  const fetch: typeof globalThis.fetch = () => {
    requests++;
    return Promise.resolve(
      new Response(JSON.stringify({ message: "Bad credentials" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  const svc = createFleetService({
    ghToken: () => Promise.resolve(TOKEN),
    secrets: memorySecrets(),
    fetch,
    now: () => NOW,
    notify: () => {},
    load: () => Promise.resolve(null),
    save: () => Promise.resolve(),
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  await svc.start();
  assertEquals(svc.snapshot().auth, "invalid");
  assertEquals(svc.github(), null);
  const afterPoll = requests;
  // Neither ownerRepos() nor tokenInfo() should touch GitHub with the revoked client.
  assertEquals(await svc.ownerRepos("Brainwires", "org"), []);
  const info = await svc.tokenInfo();
  assertEquals(info.login, null);
  assertEquals(requests, afterPoll, "revoked client must never be reused");
  svc.stop();
});

Deno.test("B-1: stuck-poll recovery aborts prior poll so two polls never mutate Poller together", async () => {
  let t = NOW;
  let abortedSignals = 0;
  let calls = 0;
  const { fetch: inner } = fakeFetch(standardRoutes());
  const fetch = ((url: string, init?: RequestInit) => {
    calls++;
    init?.signal?.addEventListener("abort", () => abortedSignals++, { once: true });
    if (calls === 1) {
      // First poll hangs forever on its first request until aborted.
      return new Promise<Response>(() => {});
    }
    return inner(url, init);
  }) as typeof globalThis.fetch;

  const svc = createFleetService({
    ghToken: () => Promise.resolve(TOKEN),
    secrets: memorySecrets(),
    fetch,
    now: () => t,
    notify: () => {},
    load: () => Promise.resolve(null),
    save: () => Promise.resolve(),
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestTimeoutMs: 60_000,
    warn: () => {},
  });
  const first = svc.start();
  while (calls === 0) await tick();
  // Advance past POLL_STUCK_MS and trigger recovery.
  t += POLL_STUCK_MS + 1000;
  await svc.refresh();
  await first;
  assert(abortedSignals >= 1, "stuck poll AbortController must be aborted");
  assertEquals(svc.snapshot().poll.ok, true);
  assertEquals(svc.snapshot().poll.status, "ok");
  svc.stop();
});

Deno.test("B-1: stop() gates pollNow, setToken, usePublic, retryGh, saveSettings, visibility, writeAgent", async () => {
  let fetches = 0;
  let agentWrites = 0;
  let emissions = 0;
  const { fetch: inner } = fakeFetch(standardRoutes());
  const svc = createFleetService({
    ghToken: () => Promise.resolve(TOKEN),
    secrets: memorySecrets(),
    fetch: (u, i) => {
      fetches++;
      return inner(u, i);
    },
    now: () => NOW,
    notify: () => {},
    load: () => Promise.resolve(null),
    save: () => Promise.resolve(),
    saveAgentSnapshot: () => {
      agentWrites++;
      return Promise.resolve();
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  svc.onChange(() => emissions++);
  await svc.start();
  svc.stop();

  const fetchesAtStop = fetches;
  const writesAtStop = agentWrites;
  const emitsAtStop = emissions;

  await svc.refresh();
  assertEquals((await svc.setToken(TOKEN)).ok, false);
  await svc.usePublic();
  assertEquals(await svc.retryGh(), false);
  assertEquals((await svc.saveSettings(ORG_SETTINGS)).ok, false);
  svc.visibility(true);
  svc.requestSettings();

  assertEquals(fetches, fetchesAtStop, "no GitHub requests after stop()");
  assertEquals(agentWrites, writesAtStop, "no agent snapshot writes after stop()");
  assertEquals(emissions, emitsAtStop, "no listener emissions after stop()");
});

// ---- B-2: Poller health, synthetic runs, settings/pool split-brain & workflowCache ----

Deno.test("B-2: Poller reports never-polled before first poll (no false-green, no false failure)", () => {
  const { fetch } = fakeFetch(standardRoutes());
  const client = createGitHubClient({ token: TOKEN, fetch, now: () => NOW });
  const p = new Poller({ client, auth: "gh", now: () => NOW });
  assertEquals(p.pollStatus, { state: "never-polled" });
  const snap = p.snapshot();
  assertEquals(snap.poll.ok, false);
  assertEquals(snap.poll.status, "never-polled");
  assertEquals(snap.poll.lastSuccessAt, null);
  assertEquals(snap.summary.severity, "ok", "never-polled must not falsely warn 'poll failing'");
});

Deno.test("B-2: non-owner settings change preserves runnerIndex; resetRepos clears stale org data", async () => {
  const before = settings();
  try {
    applySettings(ORG_SETTINGS);
    const routes = standardRoutes();
    const { fetch } = fakeFetch(routes);
    const client = createGitHubClient({ token: TOKEN, fetch, now: () => NOW });
    const p = new Poller({ client, auth: "gh", now: () => NOW });
    await p.poll();
    indexRunners([{
      id: 1,
      name: "custom-runner-box",
      status: "online",
      busy: true,
      labels: [{ name: "denext-linux-amd64", type: "custom" }],
    }]);
    assertEquals(poolFromRunnerName("custom-runner-box"), "linux-amd64");

    // Changing an unrelated setting (startAtLogin) must NOT wipe runnerIndex.
    applySettings({ ...ORG_SETTINGS, startAtLogin: !ORG_SETTINGS.startAtLogin });
    assertEquals(poolFromRunnerName("custom-runner-box"), "linux-amd64");

    // Switching owners via resetRepos() clears runs, runners, health and runnerIndex.
    assert(p.activeRuns > 0);
    p.resetRepos();
    assertEquals(p.activeRuns, 0);
    assertEquals(p.knownRuns(), []);
    assertEquals(p.hosts(), {});
    assertEquals(poolFromRunnerName("custom-runner-box"), null);

    // If the new org returns 403 for runners, stale runners are NOT retained.
    applySettings({
      ...DEFAULT_SETTINGS,
      setupComplete: true,
      owners: [{ login: "OtherOrg", kind: "org" }],
    });
    const client2 = createGitHubClient({
      token: TOKEN,
      fetch: (u) => {
        const path = new URL(String(u)).pathname;
        if (path.includes("/actions/runners")) {
          return Promise.resolve(
            new Response(JSON.stringify({ message: "Forbidden" }), {
              status: 403,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return Promise.resolve(Response.json([]));
      },
      now: () => NOW,
    });
    const p2 = new Poller({ client: client2, auth: "gh", now: () => NOW });
    await p2.poll();
    assertEquals(p2.snapshot().pools.filter((c) => c.id !== "github"), []);
  } finally {
    applySettings(before);
  }
});

Deno.test("B-2: workflowCache invalidates on settings change and clearWorkflowCache()", async () => {
  const before = settings();
  try {
    applySettings(ORG_SETTINGS);
    clearWorkflowCache();
    let calls = 0;
    const client = createGitHubClient({
      token: TOKEN,
      fetch: (u) => {
        calls++;
        const path = new URL(String(u)).pathname;
        if (path.endsWith("/actions/workflows")) {
          return Promise.resolve(Response.json({
            workflows: [{ id: 1, name: "CI", path: ".github/workflows/ci.yml", state: "active" }],
          }));
        }
        return Promise.resolve(Response.json({
          encoding: "base64",
          content: btoa("on:\n  workflow_dispatch:\n"),
        }));
      },
      now: () => NOW,
    });
    const poller = new Poller({ client, auth: "gh", now: () => NOW });
    const deps = {
      github: () => ({ client, poller, canWrite: true }),
      confirm: () => Promise.resolve(1),
      log: () => Promise.resolve(),
    };
    const first = await listWorkflows(deps, "Brainwires/denext", NOW);
    assertEquals(first.length, 1);
    const afterFirst = calls;
    await listWorkflows(deps, "Brainwires/denext", NOW + 1000);
    assertEquals(calls, afterFirst, "cache hit within TTL");

    // Applying settings invalidates workflowCache automatically.
    applySettings({ ...ORG_SETTINGS, startAtLogin: !ORG_SETTINGS.startAtLogin });
    await listWorkflows(deps, "Brainwires/denext", NOW + 2000);
    assert(calls > afterFirst, "cache invalidated on settings change");
  } finally {
    applySettings(before);
    clearWorkflowCache();
  }
});

Deno.test("B-2: synthetic workflow_job-before-workflow_run never marks defaultBranch true until hydrated", () => {
  const { fetch } = fakeFetch(standardRoutes());
  const client = createGitHubClient({ token: TOKEN, fetch, now: () => NOW });
  const p = new Poller({ client, auth: "gh", now: () => NOW });

  // workflow_job arrives first on branch "main" (could be a fork PR whose head branch is "main").
  const jobHook: HookDelivery = {
    id: "j-synth",
    event: "workflow_job",
    receivedAt: NOW,
    payload: {
      action: "queued",
      repository: { full_name: "Brainwires/denext" },
      workflow_job: {
        id: 88001,
        run_id: 77001,
        name: "build",
        status: "queued",
        labels: ["self-hosted", "denext-linux-amd64"],
        runner_name: null,
        created_at: new Date(NOW - 5000).toISOString(),
        workflow_name: "CI",
        head_branch: "main",
        head_sha: "1234567890abcdef",
        html_url: "https://github.com/Brainwires/denext/actions/runs/77001/job/88001",
      },
    },
  };
  assert(p.applyHook(jobHook));
  const synthRun = p.snapshot().queued.flatMap((g) => g.runs).find((r) => r.id === 77001)!;
  assertEquals(synthRun.defaultBranch, false, "synthetic run must not claim trusted defaultBranch");

  // Real workflow_run arrives from the repo itself on main: now hydrated and trusted.
  const runHook: HookDelivery = {
    id: "r-hydrate",
    event: "workflow_run",
    receivedAt: NOW + 1000,
    payload: {
      action: "requested",
      repository: { full_name: "Brainwires/denext" },
      workflow_run: {
        id: 77001,
        name: "CI",
        head_branch: "main",
        head_sha: "1234567890abcdef",
        event: "push",
        repository: { full_name: "Brainwires/denext" },
        head_repository: { full_name: "Brainwires/denext" },
        status: "queued",
        html_url: "https://github.com/Brainwires/denext/actions/runs/77001",
        created_at: new Date(NOW - 5000).toISOString(),
        updated_at: new Date(NOW).toISOString(),
      },
    },
  };
  assert(p.applyHook(runHook));
  const hydrated = p.snapshot().queued.flatMap((g) => g.runs).find((r) => r.id === 77001)!;
  assertEquals(hydrated.defaultBranch, true, "hydrated push on main is trusted defaultBranch");
});

// ---- B-3: Pool health / start / drain & statusFreshness ----

Deno.test("B-3: mergeLocalHealth prefers pool-state busy and preserves paused files when variable is newer", () => {
  const S = Math.floor(NOW / 1000);
  const variable = parsePoolHealth(
    JSON.stringify({
      v: 1,
      checked_at: S,
      pools: {
        "denext-linux-amd64": {
          ok: true,
          reason: "",
          since: S - 60,
          slots: 3,
          busy: 3,
          paused: false,
        },
      },
      hosts: {
        "linux-amd64": {
          label: "denext-linux-amd64",
          ok: true,
          reason: "",
          since: S - 60,
          slots: 3,
          busy: 3,
          paused: false,
          runner_prefix: "denext-linux-amd64-",
        },
      },
    }),
    NOW,
  );
  const starts = currentPoolStarts(
    parsePoolState({
      checked_at: S,
      queue_known: true,
      pools: {
        "linux-amd64": {
          state: "healthy",
          code: "running",
          reason: "1 of 3 busy",
          slots: 3,
          busy: 1,
          free: 2,
          queued: 0,
        },
      },
    }),
    NOW,
  );
  // Newer local health file: fresh pool-state busy (1) wins over stale org-variable busy (3).
  const localNewer = {
    checked_at_epoch: S + 5,
    pools: {
      "linux-amd64": { healthy: true, label: "denext-linux-amd64", slots: 3 },
    },
  };
  const merged = mergeLocalHealth(variable, localNewer, new Set(), NOW, starts);
  assert(merged.state === "ok");
  assertEquals(merged.doc.hosts["linux-amd64"].busy, 1);
  assertEquals(merged.doc.pools["denext-linux-amd64"].busy, 1);

  // Older local health file (base.checkedAt > checkedAt): local paused-* files MUST NOT be dropped.
  const localOlder = {
    checked_at_epoch: S - 60,
    pools: {
      "linux-amd64": { healthy: true, label: "denext-linux-amd64", slots: 3 },
    },
  };
  const withPause = mergeLocalHealth(variable, localOlder, new Set(["linux-amd64"]), NOW, starts);
  assert(withPause.state === "ok");
  assertEquals(withPause.doc.hosts["linux-amd64"].paused, true);
  assertEquals(withPause.doc.pools["denext-linux-amd64"].paused, true);
  assertEquals(withPause.doc.hosts["linux-amd64"].busy, 1);
});

Deno.test("B-3: poolStatus recognizes draining and currentPoolStarts preserves draining when queue_known=false", () => {
  const ok = { ok: true, paused: false, reason: "" };
  const hostDraining = {
    state: "healthy",
    code: "draining",
    reason: "",
    draining: { by: "host" as const, since: NOW - 30_000 },
    hostState: {
      id: "linux-box",
      pools: ["linux-amd64"],
      release: null,
      releaseWanted: null,
      draining: { since: NOW - 30_000, reason: "kernel upgrade", actor: "fleet-op" },
    },
  };
  const op = poolOperationalState(ok, hostDraining);
  assertEquals(op.kind, "draining");
  if (op.kind === "draining") assertEquals(op.by, "host");
  const st = poolStatus(ok, hostDraining);
  assertEquals(st.state, "blocked");
  assert(st.reason.includes("linux-box draining"));

  const doc = parsePoolState({
    checked_at: Math.floor(NOW / 1000),
    queue_known: false,
    queue_unknown_since: Math.floor(NOW / 1000) - 60,
    pools: {
      "linux-amd64": {
        state: "blocked",
        code: "draining",
        reason: "host linux-box is draining",
        draining: { by: "host", since: Math.floor(NOW / 1000) - 120 },
      },
      "mac-aarch64": {
        state: "healthy",
        code: "idle",
        reason: "",
      },
    },
  })!;
  const cur = currentPoolStarts(doc, NOW);
  assertEquals(cur["linux-amd64"].code, "draining", "queue_known=false must not clobber draining");
  assertEquals(cur["mac-aarch64"].code, "queue-unknown");
});

Deno.test("B-3: statusFreshness handles cold-boot stale webhooks without false behind after fresh poll", () => {
  const fresh = statusFreshness({
    poll: {
      ok: true,
      message: "",
      lastSuccessAt: NOW - 10_000,
      intervalMs: RECONCILE_MS,
      backoffUntil: null,
      slow: null,
    },
    hooks: { state: "stale", lastDeliveryAt: null },
    summary: { running: 1, queued: 0, severity: "ok", reasons: [] },
  }, NOW);
  assertEquals(fresh.state, "current", "recent poll confirms active jobs on cold boot");

  const stale = statusFreshness({
    poll: {
      ok: true,
      message: "",
      lastSuccessAt: NOW - HOOK_GAP_MS - 10_000,
      intervalMs: RECONCILE_MS,
      backoffUntil: null,
      slow: null,
    },
    hooks: { state: "stale", lastDeliveryAt: null },
    summary: { running: 1, queued: 0, severity: "ok", reasons: [] },
  }, NOW);
  assertEquals(stale.state, "behind");
});

// ---- B-4: Machines SSE live reload & trailing-edge throttle ----

Deno.test("B-4: MachinesState never returns configured:false with connected:true", () => {
  const st = new MachinesState();
  st.setPhase({ status: "connected" });
  const v = st.view(false);
  assertEquals(v.configured, false);
  assertEquals(v.connected, false);
  assertEquals(v.machines, []);
});

Deno.test("B-4: startMachinesStream reload() aborts active SSE & clears stale state; trailing throttle flushes burst", async () => {
  let active: { url: string; tokenFile: string } | null = {
    url: "http://127.0.0.1:3900",
    tokenFile: "~/read.token",
  };
  let abortedCount = 0;
  const views: MachinesView[] = [];
  let t = NOW;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const enc = new TextEncoder();
  const sample = (ts: number, cpu: number) => ({
    t: ts,
    cpu: { pct: cpu, cores: [cpu], load: [1, 1, 1] },
    mem: { totalMb: 8000, usedMb: 4000, availMb: 4000, pressure: 10 },
    swap: { usedMb: 0, totalMb: 0 },
    disk: [],
    net: { rxBps: 0, txBps: 0 },
    temps: [],
    gpu: null,
    sandboxes: [],
    pools: {},
  });
  const doc = (ts: number, cpu: number) => ({
    at: ts,
    machines: [{
      id: "box",
      name: "box",
      info: null,
      source: "agent",
      lastAt: ts,
      online: true,
      latest: sample(ts, cpu),
      pools: [],
    }],
  });

  const firstConnected = Promise.withResolvers<void>();
  const stream = startMachinesStream({
    integration: () => active,
    home: () => "/home/jo",
    readFile: () => Promise.resolve("t".repeat(40)),
    fetch: (_u, init) => {
      init?.signal?.addEventListener("abort", () => abortedCount++, { once: true });
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          c.enqueue(enc.encode(`event: machines\ndata: ${JSON.stringify(doc(NOW, 20))}\n\n`));
          init?.signal?.addEventListener("abort", () => {
            try {
              c.error(new DOMException("aborted", "AbortError"));
            } catch { /* already closed */ }
          });
        },
      });
      return Promise.resolve(
        new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
    },
    now: () => t,
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(id);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const id = setTimeout(done, Math.min(ms, 20));
        signal.addEventListener("abort", done, { once: true });
      }),
    onChange: (v) => {
      views.push(v);
      if (v.connected && v.machines.length > 0) firstConnected.resolve();
    },
  });

  await firstConnected.promise;
  assertEquals(stream.view().machines[0].latest?.cpu.pct, 20);

  // Send a burst update 100 ms later (within the 1 s throttle window): trailing timer must flush it!
  t += 100;
  controller.enqueue(
    enc.encode(
      `event: samples\ndata: ${
        JSON.stringify({ host: "box", samples: [sample(NOW + 100, 88)] })
      }\n\n`,
    ),
  );
  // Wait for the trailing flush timer (~900 ms).
  await new Promise((r) => setTimeout(r, 1050));
  assertEquals(
    views.at(-1)?.machines[0].latest?.cpu.pct,
    88,
    "trailing burst update must be emitted",
  );

  // Disable integration and reload(): must immediately abort SSE and clear stale machines/trails!
  active = null;
  stream.reload!();
  await tick();
  assert(abortedCount >= 1, "active SSE connection must be aborted immediately");
  const afterDisable = stream.view();
  assertEquals(afterDisable.configured, false);
  assertEquals(afterDisable.connected, false);
  assertEquals(afterDisable.machines, []);
  assertEquals(afterDisable.trails, {});
  assertEquals(afterDisable.alerts, null);
  stream.stop();
});

// ---- B-5 (desktop lib/alerts.ts) ----

Deno.test("B-5: alertNotifications fires when silence expires while alert is still firing", () => {
  const seen = new Map<string, number>();
  const a = parseAlert({
    id: 42,
    rule: "cpu-high",
    host: "box-1",
    key: "box-1",
    state: "firing",
    severity: "critical",
    metric: "cpu.pct",
    value: 99,
    message: "CPU pegged",
    startedAt: NOW,
    resolvedAt: null,
    ackedBy: null,
    ackedAt: null,
    flapping: false,
    silenced: true,
    deliveries: [],
  })!;
  assertEquals(alertNotifications([a], seen, NOW, NOW, true), []);
  assertFalse(seen.has("monitor:42:firing"));
  const fired = alertNotifications([{ ...a, silenced: false }], seen, NOW, NOW + 3600_000, true);
  assertEquals(fired.map((n) => n.key), ["monitor:42:firing"]);
  assert(seen.has("monitor:42:firing"));
});

// ---- B-6: Health-watch blind recovery hold & pool key consistency ----

Deno.test("B-6: blind period does NOT count toward the 60 s recovery hold", () => {
  const poolProblem: HealthProblem = {
    key: "pool mac-aarch64",
    pool: "mac-aarch64",
    sev: "warn",
    sig: "blocked|vm-limit",
    text: "blocked: VM limit reached",
    since: NOW,
  };
  const blindProblem: HealthProblem = {
    key: "polls",
    pool: null,
    sev: "bad",
    sig: "failing",
    text: "GitHub polls failing",
    since: NOW,
  };

  // t=0: raise pool warn problem.
  let s = healthTransitions({}, [poolProblem], NOW);
  assertEquals(s.transitions.map((x) => x.outcome), ["raised"]);

  // t=10s: pool appears clear -> enters clearing hold (0 ms accumulated).
  s = healthTransitions(s.next, [], NOW + 10_000);
  assertEquals(s.transitions, []);

  // t=20s: still clear -> 10 s of unblind clear time accumulated.
  s = healthTransitions(s.next, [], NOW + 20_000);
  assertEquals(s.transitions, []);

  // t=25s: polls fail (Fleet is blind!). Hold freezes at 10 s.
  s = healthTransitions(s.next, [blindProblem], NOW + 25_000);
  assertEquals(s.transitions.map((x) => [x.key, x.outcome]), [["polls", "raised"]]);

  // t=5 min: Fleet unblinds (polls recovered), pool still absent.
  // Blind time (4m35s) MUST NOT count -> still only 10 s accumulated -> NO pool RECOVERED yet!
  s = healthTransitions(s.next, [], NOW + 300_000);
  assertEquals(s.transitions.map((x) => [x.key, x.outcome]), [["polls", "recovered"]]);
  assert("pool mac-aarch64" in s.next, "pool must remain in clearing hold on first unblind tick");

  // t=5m + 40s: 10s + 40s = 50s < 60s -> still held.
  s = healthTransitions(s.next, [], NOW + 340_000);
  assertEquals(s.transitions, []);

  // t=5m + 50s: 10s + 50s = 60s >= HEALTH_RECOVER_HOLD_MS -> NOW recovers!
  assertEquals(HEALTH_RECOVER_HOLD_MS, 60_000);
  s = healthTransitions(s.next, [], NOW + 350_000);
  assertEquals(s.transitions.map((x) => [x.key, x.outcome]), [["pool mac-aarch64", "recovered"]]);
});

Deno.test("B-6: diffObservation healthEvents keys multi-host pools by pool id consistently", () => {
  const S = Math.floor(NOW / 1000);
  const mkHealth = (pcOk: boolean) =>
    parsePoolHealth(
      JSON.stringify({
        v: 1,
        checked_at: S,
        pools: {
          "denext-windows-x64": {
            ok: true,
            reason: "",
            since: S,
            slots: 2,
            busy: 0,
            paused: false,
          },
        },
        hosts: {
          "win-amd64": {
            label: "denext-windows-x64",
            ok: true,
            reason: "",
            since: S,
            slots: 1,
            busy: 0,
            paused: false,
            runner_prefix: "denext-win-amd64-",
          },
          "win-amd64-pc": {
            label: "denext-windows-x64",
            ok: pcOk,
            reason: pcOk ? "" : "ssh failed",
            since: S,
            slots: 1,
            busy: 0,
            paused: false,
            runner_prefix: "denext-win-amd64-pc-",
          },
        },
      }),
      NOW,
    );
  const tr = newTracker();
  assertEquals(tr.healthSeeded, false);
  diffObservation(tr, { now: NOW, runs: [], health: mkHealth(true), annotations: new Map() });
  const evs = diffObservation(tr, {
    now: NOW + 10_000,
    runs: [],
    health: mkHealth(false),
    annotations: new Map(),
  });
  assertEquals(evs.map((e) => [e.workflow, e.text]), [[
    "pool win-amd64-pc",
    "win-amd64-pc unhealthy: ssh failed",
  ]]);
});

// ---- B-7: tailSpool stop & hooksState ----

Deno.test("B-7: tailSpool stop() prevents post-stop deliveries and recursive ticks", async () => {
  const dir = await Deno.makeTempDir({ prefix: "fleet-spool-stop-" });
  try {
    const file = `${dir}/${HOOKS_LOG}`;
    await Deno.writeTextFile(file, "");
    const delivered: HookDelivery[] = [];
    const tail = await tailSpool((d) => delivered.push(d), dir, 10_000, [], { watch: false });
    assert(tail !== null);
    tail.stop();
    // Append after stop: nothing must be delivered.
    const line = JSON.stringify({
      received_at: new Date(NOW).toISOString(),
      delivery: "post-stop-1",
      event: "workflow_job",
      payload: { repository: { full_name: "Brainwires/denext" }, workflow_job: {} },
    }) + "\n";
    await Deno.writeTextFile(file, line, { append: true });
    await new Promise((r) => setTimeout(r, 30));
    assertEquals(delivered, []);
    assertEquals(hooksState(true, null, NOW, NOW), "live");
    assertEquals(hooksState(true, null, NOW + HOOKS_STALE_MS, NOW), "stale");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---- B-8: FleetStream replay disconnect & in-order dropped ----

Deno.test("B-8: FleetStream drops nothing to disconnected client after replay and emits dropped in seq order", async () => {
  const gate = Promise.withResolvers<void>();
  let seq = 10;
  const stream = createStream({
    token: "t",
    lastSeq: () => seq,
    replay: async () => {
      await gate.promise;
      return [];
    },
    status: () => ({
      type: "status",
      at: new Date(NOW).toISOString(),
      running: 0,
      queued: 0,
      severity: "ok",
      reasons: [],
      pools: [],
      hooks: "off",
      auth: "gh",
      poll_ok: true,
      last_seq: seq,
    }),
    heartbeatMs: 60_000,
    maxClients: 2,
    maxQueue: 2,
  });

  // 1. Client disconnects while replay is awaiting: no post-close writes!
  const frames1: string[] = [];
  let closed1 = false;
  const sink1: StreamSink = {
    canSend: () => !closed1,
    write: (f) => {
      if (closed1) throw new Error("write after close");
      frames1.push(f);
    },
    close: () => {
      closed1 = true;
    },
  };
  const req = {
    filter: { kinds: null, problems: false, repo: null, pool: null, branch: null },
    sinceSeq: 5,
    format: "json" as const,
  };
  const c1 = stream.connect(sink1, req, false);
  assert(c1 !== null);
  stream.disconnectAll();
  assert(closed1);
  const countAfterClose = frames1.length;

  // 2. Second client receives 4 live events during replay with maxQueue=2:
  //    seq 11, 12 buffered in pending; seq 13, 14 overflow into dropped.
  //    On replay finish, 11 & 12 MUST arrive BEFORE dropped(13..14)!
  const frames2: Record<string, unknown>[] = [];
  const sink2: StreamSink = {
    canSend: () => true,
    write: (f) => void frames2.push(JSON.parse(f)),
    close: () => {},
  };
  const c2 = stream.connect(sink2, req, false);
  assert(c2 !== null);
  const mkEv = (s: number) => ({
    seq: s,
    at: NOW + s,
    sev: "info" as const,
    kind: "queued" as const,
    repo: "Brainwires/denext",
    workflow: "CI",
    job: `job-${s}`,
    text: "queued",
    url: null,
  });
  stream.publish([mkEv(11), mkEv(12), mkEv(13), mkEv(14)]);
  seq = 14;
  gate.resolve();
  await tick();
  await tick();

  assertEquals(frames1.length, countAfterClose, "disconnected client got no writes after replay");
  const afterStatus = frames2.slice(2);
  assertEquals(
    afterStatus.map((m) =>
      m.type === "event" ? `ev:${m.seq}` : `${m.type}:${m.first_seq}-${m.last_seq}`
    ),
    ["ev:11", "ev:12", "dropped:13-14"],
  );
  stream.stop();
});

// ---- B-9: QuitGuard timeout/token, WindowManager last-close, SettingsChangeOrigin ----

Deno.test("B-9: QuitGuard token prevents stale veto reset and safety timeout recovers vetoed quit", async () => {
  let t = NOW;
  const timers = new Map<number, () => void>();
  let nextId = 1;
  const g = createQuitGuard({
    closeWindows: () => {},
    hasTray: () => true,
    later: (fn) => fn(),
    now: () => t,
    setTimeout: (fn) => {
      const id = nextId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    intendedTimeoutMs: 5_000,
  });

  const tok1 = g.beginIntendedQuit();
  const tok2 = g.beginIntendedQuit();
  assert(tok2 > tok1);
  // Stale veto from tok1 must NOT cancel tok2!
  g.endIntendedQuit(tok1);
  assertEquals(g.mode, "intended");
  assertEquals(await g.guard(), true);

  // Vetoed quit without endIntendedQuit() reverts after intendedTimeoutMs.
  t += 6_000;
  for (const fn of [...timers.values()]) fn();
  assertEquals(g.mode, "guarding");
  assertEquals(await g.guard(), false);
});

Deno.test("B-9: WindowManager onClosed fires only when the last window closes", () => {
  let remaining: {
    id: string;
    visible: boolean;
    show(): void;
    focus(): void;
    close(): void;
    onClosed(h: () => void): () => void;
  } | undefined;
  const makeWin = (id: string) => {
    const handlers = new Set<() => void>();
    return {
      id,
      visible: true,
      show() {},
      focus() {},
      close() {
        for (const h of [...handlers]) h();
      },
      onClosed(h: () => void) {
        handlers.add(h);
        return () => handlers.delete(h);
      },
    };
  };
  const w1 = makeWin("w1");
  const w2 = makeWin("w2");
  remaining = w1;
  let closedEvents = 0;
  const mgr = createWindowManager(
    { find: () => remaining, open: () => w1 },
    { onClosed: () => closedEvents++ },
  );
  mgr.show();
  // Another window is still open when w1's close fires: onClosed must NOT fire.
  remaining = w2;
  w1.close();
  assertEquals(closedEvents, 0);
  // Now w2 closes as the last window: onClosed fires.
  mgr.show();
  remaining = undefined;
  w2.close();
  assertEquals(closedEvents, 1);
});

Deno.test("B-9: FleetService saveSettings propagates origin so tray saves never suppress UI saves", async () => {
  const before = settings();
  try {
    applySettings(ORG_SETTINGS);
    const seen: string[] = [];
    const svc = createFleetService({
      ghToken: () => Promise.resolve(null),
      secrets: memorySecrets(),
      now: () => NOW,
      notify: () => {},
      load: () => Promise.resolve(null),
      save: () => Promise.resolve(),
      setTimeout: () => 1,
      clearTimeout: () => {},
    });
    svc.onSettings((_n, _p, origin) => seen.push(origin));
    await svc.saveSettings({ ...ORG_SETTINGS, startAtLogin: true }, { origin: "tray" });
    await svc.saveSettings({ ...ORG_SETTINGS, startAtLogin: false });
    assertEquals(seen, ["tray", "ui"]);
    svc.stop();
  } finally {
    applySettings(before);
  }
});

// ---- B-13: GitHubClient rate-limit & backoff ----

Deno.test("B-13: 304 clears backoff; post() honors backoff, backs off on 429, resets on 2xx", async () => {
  let t = NOW;
  let mode: "ok" | "304" | "429" = "ok";
  const client = createGitHubClient({
    token: TOKEN,
    now: () => t,
    fetch: (_u, init) => {
      if (mode === "429") {
        return Promise.resolve(
          new Response(JSON.stringify({ message: "rate limit" }), {
            status: 429,
            headers: { "retry-after": "30" },
          }),
        );
      }
      if (mode === "304" && new Headers(init?.headers).get("if-none-match")) {
        return Promise.resolve(new Response(null, { status: 304 }));
      }
      return Promise.resolve(Response.json({ ok: true }, { headers: { etag: '"e1"' } }));
    },
  });

  // Prime ETag cache.
  await client.get("/repos/Brainwires/denext");

  // POST gets 429 -> sets backoff.
  mode = "429";
  await assertRejects(
    () => client.post("/repos/Brainwires/denext/actions/runs/1/cancel"),
    GitHubError,
  );
  assertEquals(client.backoffUntil(), NOW + 30_000);

  // Subsequent POST during backoff is rejected immediately as backoff.
  let errKind = "";
  try {
    await client.post("/repos/Brainwires/denext/actions/runs/1/cancel");
  } catch (e) {
    errKind = (e as GitHubError).kind;
  }
  assertEquals(errKind, "backoff");

  // After backoff expires, a 304 GET clears backoff & failures.
  t += 31_000;
  mode = "304";
  const cached = await client.get("/repos/Brainwires/denext");
  assertEquals(cached.cached, true);
  assertEquals(client.backoffUntil(), null);

  // Successful POST resets failures (next 429 backs off from first step, not escalated).
  mode = "ok";
  assertEquals(await client.post("/repos/Brainwires/denext/actions/runs/1/cancel"), 200);
  assertEquals(client.backoffUntil(), null);
});

// ---- B-14: HistoryStore savedRev vs revision ----

Deno.test("B-14: HistoryStore preserves dirty across failed saves and concurrent mutations", () => {
  const h = new HistoryStore();
  h.sample(NOW, [{ key: "mac-aarch64", busy: 1, slots: 2, queued: 0, waitMs: 0 }]);
  assert(h.dirty);
  const rev1 = h.saveRevision;
  h.toJSON(NOW);
  // Write hasn't succeeded yet -> still dirty.
  assert(h.dirty);
  // New sample arrives while write is in flight.
  h.sample(NOW + 20_000, [{ key: "mac-aarch64", busy: 2, slots: 2, queued: 0, waitMs: 0 }]);
  // First write finishes: markSaved(rev1) must keep dirty === true because rev2 > rev1!
  h.markSaved(rev1);
  assert(h.dirty);
  const rev2 = h.saveRevision;
  h.markSaved(rev2);
  assertFalse(h.dirty);
});

// ---- B-20: ZoomController reconciles external pushes after in-flight saves settle ----

Deno.test("B-20: ZoomController holds external push during in-flight save and reconciles when settled", async () => {
  let resolveSave!: (v: number) => void;
  const applied: number[] = [];
  const z = new ZoomController({
    apply: (pct) => applied.push(pct),
    save: () => new Promise<number>((r) => (resolveSave = r)),
    now: () => NOW,
  });
  z.zoom("in", "page"); // 110 in flight
  assertEquals(z.level, 110);
  // Another window sets zoom to 150 while our save of 110 is in flight.
  z.set(150);
  assertEquals(z.level, 110, "does not bounce mid-save");
  // Our save settles -> reconciles to the latest external push (150)!
  resolveSave(110);
  await tick();
  assertEquals(z.level, 150);
  assertEquals(applied, [110, 150]);
});
