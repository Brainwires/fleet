// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Demo mode (`FLEET_DEMO=1` in the app's environment at launch): Fleet fills its window from a
// built-in, made-up snapshot instead of GitHub, for the README's screenshots
// (scripts/screenshots.ts) and for trying the app without a token. The seam is the service's own dependencies
// (`ServiceDeps`, lib/service.ts): a `fetch` that answers the GitHub REST paths the poller reads
// from the fixture below, settings that watch the fixture's org, a pool-state reader and a seeded
// event log. Every view then renders through the normal path (client → poller → snapshot), and the
// fixture goes through the same parsers real data does. No token is asked for, nothing leaves the
// machine, nothing is written to the data folder, controls only show their dialogs.
//
// Pure apart from the clock it is handed: `demoFixture(now)` is the same for the same `now`.

import { durationKey } from "./classify.ts";
import type { GhAnnotation, GhJob, GhRepo, GhRun, GhRunner, GhStep } from "./github-types.ts";
import type { HealthState } from "./health.ts";
import { withStarts } from "./local-health.ts";
import type { FleetEvent } from "./events.ts";
import { type Frame, type MachineSeries, MachinesState, parseSeries } from "./machines.ts";
import type { MachinesStream } from "./deno-machines.ts";
import { currentPoolStarts, parsePoolState } from "./pool-state.ts";
import type { PersistedState } from "./poller.ts";
import type { ServiceDeps } from "./service.ts";
import { DEFAULT_SETTINGS } from "./settings.ts";

/** The environment variable that turns demo mode on (`1`). */
export const DEMO_ENV = "FLEET_DEMO";
/** Which screen the window opens on in demo mode (`machines`; anything else: the dashboard). */
export const DEMO_SCREEN_ENV = "FLEET_DEMO_SCREEN";
/** The controls' dry-run switch (test builds): forced on in demo mode. */
export const DRY_RUN_ENV = "FLEET_CONTROLS_DRY_RUN";

/** The screen a demo window opens on. */
export type DemoScreen = "main" | "machines";

/** How this launch runs, from its environment. */
export interface LaunchMode {
  /** Built-in demo data instead of GitHub. */
  readonly demo: boolean;
  /** The screen the window opens on (demo mode only; `main` otherwise). */
  readonly screen: DemoScreen;
  /** Controls show their dialogs and send nothing. */
  readonly dryRun: boolean;
  /** Fleet may reach GitHub and the machines service, and listen for webhooks and stream clients. */
  readonly network: boolean;
  /** Fleet looks for a GitHub token (gh, the secure store) and asks for one without. */
  readonly needsToken: boolean;
  /** Fleet reads and writes its data folder (state, settings, logs, journal, agents' files). */
  readonly writesDataDir: boolean;
  /** The first-run wizard and the native notifications (and their permission prompt). */
  readonly interactiveSetup: boolean;
}

/** The launch mode for an environment (`Deno.env.get`, or a fake). */
export function launchMode(env: (name: string) => string | undefined): LaunchMode {
  const demo = env(DEMO_ENV) === "1";
  if (!demo) {
    return {
      demo: false,
      screen: "main",
      dryRun: env(DRY_RUN_ENV) === "1",
      network: true,
      needsToken: true,
      writesDataDir: true,
      interactiveSetup: true,
    };
  }
  return {
    demo: true,
    screen: env(DEMO_SCREEN_ENV) === "machines" ? "machines" : "main",
    dryRun: true,
    network: false,
    needsToken: false,
    writesDataDir: false,
    interactiveSetup: false,
  };
}

// ---- the fixture ----

/** The demo's org, its pool-health variable and the token the demo client "holds". */
export const DEMO_OWNER = "acme";
export const DEMO_HEALTH_VARIABLE = "FLEET_POOL_HEALTH";
const DEMO_TOKEN = "fleet-demo-no-token";

/** The demo's self-hosted pools: short name, runs-on label, slots, runner-name prefix. */
export const DEMO_POOLS = [
  { id: "mac-aarch64", label: "acme-macos-arm64", slots: 2, prefix: "acme-mac-aarch64-" },
  { id: "linux-amd64", label: "acme-linux-x64", slots: 3, prefix: "acme-linux-amd64-" },
  { id: "win-amd64", label: "acme-windows-x64", slots: 2, prefix: "acme-win-amd64-" },
] as const;

type DemoPoolId = typeof DEMO_POOLS[number]["id"];

/** One run of the fixture, with its jobs. */
export interface DemoRun {
  readonly repo: string;
  readonly run: GhRun;
  readonly jobs: readonly GhJob[];
}

/** Everything the demo shows, for one `now`. */
export interface DemoFixture {
  /** The fixture's "now" (whole seconds). */
  readonly now: number;
  readonly repos: readonly GhRepo[];
  /** The active runs (in progress, queued) and two that completed earlier. */
  readonly runs: readonly DemoRun[];
  readonly runners: readonly GhRunner[];
  /** Failure annotations by job id. */
  readonly annotations: Readonly<Record<number, readonly GhAnnotation[]>>;
  /** The event log as the data folder would hold it (`{ seq, events }`). */
  readonly log: { readonly seq: number; readonly events: readonly FleetEvent[] };
  /** The usual lengths (ms) the state file would hold, by `durationKey`. */
  readonly durations: Readonly<Record<string, number[]>>;
}

const MIN = 60_000;
/** GitHub's timestamp format (whole seconds, `Z`). */
const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
const secs = (t: number) => Math.floor(t / 1000);
const pool = (id: DemoPoolId) => DEMO_POOLS.find((p) => p.id === id)!;

interface JobSpec {
  readonly id: number;
  readonly name: string;
  /** Minutes before now. */
  readonly created: number;
  readonly started?: number;
  readonly completed?: number;
  readonly conclusion?: "success" | "failure";
  /** A self-hosted pool (with the slot that runs it), else a GitHub-hosted image. */
  readonly pool?: DemoPoolId;
  readonly slot?: number;
  readonly image?: string;
  readonly failedStep?: string;
}

interface RunSpec {
  readonly id: number;
  readonly repo: string;
  readonly workflow: string;
  readonly title: string;
  readonly branch: string;
  readonly event: string;
  readonly created: number;
  /** A completed run's conclusion and when (minutes before now). */
  readonly done?: { readonly conclusion: "success" | "failure"; readonly at: number };
  readonly jobs: readonly JobSpec[];
}

const RUNS: readonly RunSpec[] = [
  {
    id: 810_001,
    repo: "acme/web",
    workflow: "CI",
    title: "Bump the chart library to 4.2",
    branch: "main",
    event: "push",
    created: 9,
    jobs: [
      { id: 910_001, name: "lint", created: 9, started: 9, completed: 7, image: "ubuntu-24.04" },
      { id: 910_002, name: "test (ubuntu)", created: 9, started: 7, image: "ubuntu-24.04" },
      { id: 910_003, name: "test (macos)", created: 9, started: 6, pool: "mac-aarch64", slot: 1 },
      { id: 910_004, name: "test (windows)", created: 9, started: 5, pool: "win-amd64", slot: 1 },
    ],
  },
  {
    id: 810_002,
    repo: "acme/web",
    workflow: "Preview",
    title: "Dark mode for the settings page",
    branch: "feat/dark-mode",
    event: "pull_request",
    created: 1,
    jobs: [{ id: 910_011, name: "deploy-preview", created: 1, image: "ubuntu-24.04" }],
  },
  {
    id: 820_001,
    repo: "acme/api",
    workflow: "CI",
    title: "Retry with jittered back-off",
    branch: "fix/retry-backoff",
    event: "pull_request",
    created: 14,
    jobs: [
      {
        id: 920_001,
        name: "unit",
        created: 14,
        started: 14,
        completed: 9,
        conclusion: "failure",
        image: "ubuntu-24.04",
        failedStep: "Run unit tests",
      },
      { id: 920_002, name: "integration", created: 14, started: 12, pool: "linux-amd64", slot: 1 },
      { id: 920_003, name: "e2e (macos)", created: 8, pool: "mac-aarch64" },
    ],
  },
  {
    id: 820_002,
    repo: "acme/api",
    workflow: "Release",
    title: "Release v2.8.0",
    branch: "main",
    event: "workflow_dispatch",
    created: 22,
    jobs: [
      {
        id: 920_011,
        name: "build (linux)",
        created: 22,
        started: 21,
        completed: 13,
        image: "ubuntu-24.04",
      },
      {
        id: 920_012,
        name: "build (macos)",
        created: 22,
        started: 20,
        pool: "mac-aarch64",
        slot: 2,
      },
    ],
  },
  {
    id: 830_001,
    repo: "acme/mobile",
    workflow: "Android",
    title: "Update the translations",
    branch: "main",
    event: "push",
    created: 4,
    jobs: [
      { id: 930_001, name: "assemble", created: 4, started: 3, pool: "linux-amd64", slot: 3 },
      {
        id: 930_002,
        name: "unit tests",
        created: 4,
        started: 4,
        completed: 1,
        image: "ubuntu-24.04",
      },
    ],
  },
  {
    id: 830_002,
    repo: "acme/mobile",
    workflow: "iOS",
    title: "Update the translations",
    branch: "main",
    event: "push",
    created: 3,
    jobs: [
      { id: 930_011, name: "build (simulator)", created: 3, pool: "mac-aarch64" },
      { id: 930_012, name: "lint (swift)", created: 3, image: "macos-15" },
    ],
  },
  {
    id: 810_000,
    repo: "acme/web",
    workflow: "CI",
    title: "Lazy-load the dashboard charts",
    branch: "main",
    event: "push",
    created: 58,
    done: { conclusion: "success", at: 46 },
    jobs: [
      { id: 909_001, name: "lint", created: 58, started: 58, completed: 56, image: "ubuntu-24.04" },
      {
        id: 909_002,
        name: "test (ubuntu)",
        created: 58,
        started: 56,
        completed: 48,
        image: "ubuntu-24.04",
      },
      {
        id: 909_003,
        name: "test (macos)",
        created: 58,
        started: 56,
        completed: 46,
        conclusion: "success",
        pool: "mac-aarch64",
        slot: 1,
      },
    ],
  },
  {
    id: 830_000,
    repo: "acme/mobile",
    workflow: "Nightly",
    title: "Nightly",
    branch: "main",
    event: "schedule",
    created: 70,
    done: { conclusion: "failure", at: 34 },
    jobs: [
      {
        id: 939_001,
        name: "ui tests (ios)",
        created: 70,
        started: 68,
        completed: 35,
        conclusion: "failure",
        pool: "mac-aarch64",
        slot: 2,
        failedStep: "Run UI tests",
      },
    ],
  },
];

const STEPS = ["Set up job", "Check out", "Install dependencies", "Run", "Upload results"];

function steps(spec: JobSpec): GhStep[] {
  const failed = spec.failedStep;
  if (spec.completed === undefined) {
    return STEPS.slice(0, 3).map((name, i) => ({
      name,
      number: i + 1,
      status: i < 2 ? "completed" : "in_progress",
      conclusion: i < 2 ? "success" : null,
    }));
  }
  const names = failed ? [...STEPS.slice(0, 3), failed, "Upload results"] : STEPS;
  let failedSeen = false;
  return names.map((name, i) => {
    const isFailed = name === failed;
    const conclusion = isFailed ? "failure" : failedSeen ? "skipped" : "success";
    if (isFailed) failedSeen = true;
    return { name, number: i + 1, status: "completed", conclusion };
  });
}

function job(now: number, run: RunSpec, s: JobSpec): GhJob {
  const at = (m: number | undefined) => (m === undefined ? null : iso(now - m * MIN));
  const p = s.pool ? pool(s.pool) : null;
  const running = s.started !== undefined;
  const runner = !running
    ? null
    : p
    ? `${p.prefix}${s.slot ?? 1}-${secs(now - (s.started ?? 0) * MIN - 40_000)}`
    : `GitHub Actions ${1000 + (s.id % 997)}`;
  return {
    id: s.id,
    run_id: run.id,
    name: s.name,
    status: s.completed !== undefined ? "completed" : running ? "in_progress" : "queued",
    conclusion: s.completed !== undefined ? s.conclusion ?? "success" : null,
    html_url: `https://github.com/${run.repo}/actions/runs/${run.id}/job/${s.id}`,
    labels: p ? ["self-hosted", p.label] : [s.image ?? "ubuntu-24.04"],
    runner_name: runner,
    runner_group_name: runner === null ? null : p ? "Default" : "GitHub Actions",
    created_at: iso(now - s.created * MIN),
    started_at: at(s.started),
    completed_at: at(s.completed),
    workflow_name: run.workflow,
    head_branch: run.branch,
    steps: steps(s),
  };
}

/** A made-up commit sha (40 hex digits) for a run. */
const sha = (id: number) => (id * 2654435761 >>> 0).toString(16).padStart(8, "0").repeat(5);

function run(now: number, s: RunSpec, jobs: readonly GhJob[]): GhRun {
  const status = s.done
    ? "completed"
    : jobs.some((j) => j.status === "in_progress" || j.status === "completed")
    ? "in_progress"
    : "queued";
  const updated = Math.min(
    ...[s.created, ...s.jobs.flatMap((j) => [j.started, j.completed])]
      .filter((m): m is number => m !== undefined),
  );
  return {
    id: s.id,
    name: s.workflow,
    display_title: s.title,
    head_branch: s.branch,
    head_sha: sha(s.id),
    event: s.event,
    status,
    conclusion: s.done?.conclusion ?? null,
    html_url: `https://github.com/${s.repo}/actions/runs/${s.id}`,
    created_at: iso(now - s.created * MIN),
    run_started_at: iso(now - s.created * MIN),
    updated_at: iso(now - (s.done?.at ?? updated) * MIN),
    run_attempt: 1,
    repository: { full_name: s.repo },
    head_repository: { full_name: s.repo, owner: { login: DEMO_OWNER } },
    actor: { login: "octo-dev" },
  };
}

/** The demo's data for `now` (epoch ms): the same for the same `now`. */
export function demoFixture(now: number): DemoFixture {
  const t = secs(now) * 1000;
  const runs: DemoRun[] = RUNS.map((s) => {
    const jobs = s.jobs.map((j) => job(t, s, j));
    return { repo: s.repo, run: run(t, s, jobs), jobs };
  });
  const active = runs.filter((r) => r.run.status !== "completed");
  // The self-hosted runners registered now: one per busy slot, plus an idle one on linux.
  const runners: GhRunner[] = [];
  for (const r of active) {
    for (const j of r.jobs) {
      if (j.status !== "in_progress" || !j.runner_name || j.runner_group_name !== "Default") {
        continue;
      }
      const label = j.labels?.[1] ?? "";
      runners.push(runner(runners.length + 1, j.runner_name, true, label));
    }
  }
  runners.push(
    runner(
      runners.length + 1,
      `${pool("linux-amd64").prefix}2-${secs(t) - 300}`,
      false,
      "acme-linux-x64",
    ),
  );
  return {
    now: t,
    repos: ["acme/web", "acme/api", "acme/mobile"].map((full_name) => ({
      full_name,
      default_branch: "main",
      private: true,
      archived: false,
      owner: { login: DEMO_OWNER },
      pushed_at: iso(t - 3 * MIN),
    })),
    runs,
    runners,
    annotations: {
      920_001: [{
        annotation_level: "failure",
        title: "unit",
        message: "3 tests failed in retry_test.ts: expected 4 attempts, got 3",
      }],
      939_001: [{
        annotation_level: "failure",
        title: "ui tests (ios)",
        message: "2 snapshot tests differ from their references",
      }],
    },
    log: demoLog(t, runs),
    durations: demoDurations(),
  };
}

function runner(id: number, name: string, busy: boolean, label: string): GhRunner {
  return {
    id,
    name,
    status: "online",
    busy,
    labels: [{ name: "self-hosted", type: "read-only" }, { name: label, type: "custom" }],
  };
}

/** Usual lengths (ms), so the rows show "usually N min". */
function demoDurations(): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  const add = (repo: string, wf: string, name: string, min: number) =>
    out[durationKey(repo, wf, name)] = [min - 1, min, min + 1, min].map((m) => m * MIN);
  add("acme/web", "CI", "lint", 2);
  add("acme/web", "CI", "test (ubuntu)", 8);
  add("acme/web", "CI", "test (macos)", 10);
  add("acme/web", "CI", "test (windows)", 12);
  add("acme/api", "CI", "integration", 9);
  add("acme/api", "Release", "build (macos)", 18);
  add("acme/mobile", "Android", "assemble", 7);
  return out;
}

/** What the event log held before this launch: the two completed runs, a failure, an alert. */
function demoLog(now: number, runs: readonly DemoRun[]): DemoFixture["log"] {
  const byId = new Map(runs.map((r) => [r.run.id, r]));
  const lines: Omit<FleetEvent, "seq">[] = [];
  const jobLine = (
    runId: number,
    jobId: number,
    min: number,
    sev: FleetEvent["sev"],
    kind: FleetEvent["kind"],
    text: string,
  ) => {
    const r = byId.get(runId)!;
    const j = r.jobs.find((x) => x.id === jobId)!;
    const labels = j.labels ?? [];
    const p = DEMO_POOLS.find((x) => labels.includes(x.label));
    lines.push({
      at: now - min * MIN,
      sev,
      kind,
      repo: r.repo,
      workflow: r.run.name ?? "workflow",
      branch: r.run.head_branch ?? "",
      run_id: runId,
      job: j.name,
      job_id: jobId,
      pool: p?.id ?? "github",
      text,
      url: j.html_url ?? r.run.html_url,
    });
  };
  const runLine = (runId: number, min: number, sev: FleetEvent["sev"]) => {
    const r = byId.get(runId)!;
    lines.push({
      at: now - min * MIN,
      sev,
      kind: "run-completed",
      repo: r.repo,
      workflow: r.run.name ?? "workflow",
      branch: r.run.head_branch ?? "",
      run_id: runId,
      job: null,
      text: `run ${runId} completed: ${r.run.conclusion}`,
      url: r.run.html_url,
    });
  };
  jobLine(810_000, 909_002, 48, "ok", "finished", "finished: success");
  jobLine(810_000, 909_003, 46, "ok", "finished", "finished: success");
  runLine(810_000, 46, "ok");
  jobLine(
    830_000,
    939_001,
    35,
    "bad",
    "finished",
    'finished: failure at step "Run UI tests" (2 snapshot tests differ from their references)',
  );
  runLine(830_000, 34, "bad");
  jobLine(820_002, 920_012, 20, "info", "started", "started on mac-aarch64");
  jobLine(820_001, 920_002, 12, "info", "started", "started on linux-amd64");
  jobLine(
    820_001,
    920_001,
    9,
    "bad",
    "finished",
    'finished: failure at step "Run unit tests" ' +
      "(3 tests failed in retry_test.ts: expected 4 attempts, got 3)",
  );
  lines.push({
    at: now - 8 * MIN,
    sev: "warn",
    kind: "alert",
    repo: "",
    workflow: "pool mac-aarch64",
    job: null,
    text: "all 2 slots busy; jobs wait for a free slot",
    url: null,
  });
  jobLine(810_001, 910_003, 6, "info", "started", "started on mac-aarch64");
  jobLine(830_001, 930_001, 3, "info", "started", "started on linux-amd64");
  jobLine(830_002, 930_011, 3, "info", "queued", "queued for mac-aarch64");
  jobLine(810_002, 910_011, 1, "info", "queued", "queued for GitHub-hosted");
  const events = lines.sort((a, b) => a.at - b.at).map((e, i) => ({ ...e, seq: i + 1 }));
  return { seq: events.length, events };
}

/** The busy slots per pool in the fixture (its running self-hosted jobs). */
function busySlots(fx: DemoFixture, id: DemoPoolId): GhJob[] {
  const p = pool(id);
  return fx.runs.filter((r) => r.run.status !== "completed").flatMap((r) => r.jobs)
    .filter((j) => j.status === "in_progress" && j.runner_name?.startsWith(p.prefix));
}

/** Queued jobs per pool in the fixture. */
function queuedFor(fx: DemoFixture, id: DemoPoolId): { repo: string; job: GhJob }[] {
  const label = pool(id).label;
  return fx.runs.filter((r) => r.run.status !== "completed").flatMap((r) =>
    r.jobs.filter((j) => j.status === "queued" && (j.labels ?? []).includes(label))
      .map((j) => ({ repo: r.repo, job: j }))
  );
}

/**
 * The pool-health variable's value (docs/pool-health.md, v1) as the watchdog would publish it at
 * `at`: mac-aarch64 has every slot busy with jobs queued, the others are fine.
 */
export function demoHealthValue(fx: DemoFixture, at: number): string {
  const hosts: Record<string, unknown> = {};
  const pools: Record<string, unknown> = {};
  for (const p of DEMO_POOLS) {
    const busy = busySlots(fx, p.id).length;
    const entry = {
      ok: true,
      reason: "",
      since: secs(fx.now) - 6 * 3600,
      slots: p.slots,
      busy,
      paused: false,
    };
    hosts[p.id] = { ...entry, label: p.label, runner_prefix: p.prefix };
    pools[p.label] = entry;
  }
  return JSON.stringify({
    v: 1,
    checked_at: secs(at) - 20,
    pools,
    hosts,
    alerts: [{
      at: secs(fx.now) - 8 * 60,
      pool: "mac-aarch64",
      msg: "all 2 slots busy; jobs wait for a free slot",
    }],
  });
}

/** The release ids (sha256 of a host's script set) the demo's hosts run and should run. */
export const DEMO_RELEASE = "4c7f2a9e1b3d".repeat(6).slice(0, 64);
export const DEMO_RELEASE_NEXT = "9b2e6d1f0a8c".repeat(6).slice(0, 64);
/** The demo's draining host (its linux machine) and the one with an upgrade pending (windows). */
export const DEMO_DRAINING_HOST = "build-linux-1";
export const DEMO_UPGRADE_HOST = "build-win-1";

/** The scheduler's hosts (one per machine): one draining, one with an upgrade pending. */
function demoHosts(fx: DemoFixture): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const m of MACHINES) {
    out[m.id] = {
      pools: [m.pool],
      release: DEMO_RELEASE,
      release_wanted: m.id === DEMO_UPGRADE_HOST ? DEMO_RELEASE_NEXT : DEMO_RELEASE,
      draining: m.id === DEMO_DRAINING_HOST
        ? { since: secs(fx.now) - 25 * 60, reason: "kernel upgrade", actor: "fleet-demo" }
        : null,
    };
  }
  return out;
}

/** The runner scheduler's pool-state file (lib/pool-state.ts) as it would read at `at`. */
export function demoPoolState(fx: DemoFixture, at: number): unknown {
  const out: Record<string, unknown> = {};
  for (const p of DEMO_POOLS) {
    const busy = busySlots(fx, p.id);
    const queued = queuedFor(fx, p.id);
    const full = busy.length >= p.slots && queued.length > 0;
    const host = MACHINES.find((m) => m.pool === p.id)!.id;
    // A draining host's pools start nothing: blocked with a free slot, degraded when all are busy.
    const drain = host === DEMO_DRAINING_HOST;
    const since = secs(fx.now) - (drain ? 25 * 60 : full ? 8 * 60 : 6 * 3600);
    out[p.id] = {
      label: p.label,
      host,
      state: drain
        ? (busy.length >= p.slots ? "degraded" : "blocked")
        : full
        ? "degraded"
        : "healthy",
      code: drain ? "draining" : full ? "capacity" : "",
      reason: drain
        ? `host ${host} is draining: kernel upgrade`
        : full
        ? `all ${p.slots} slots busy`
        : "",
      detail: null,
      state_since: since,
      reason_since: since,
      draining: drain ? { by: "host", since } : null,
      slots: p.slots,
      busy: busy.length,
      free: Math.max(0, p.slots - busy.length),
      queued: queued.length,
      unvetted: 0,
      blocked_jobs: full || drain
        ? queued.map(({ repo, job: j }) => ({
          repo,
          run_id: j.run_id,
          job_id: j.id,
          name: j.name,
          queued_at: j.created_at,
          waiting_s: Math.max(0, secs(at) - secs(Date.parse(j.created_at))),
        }))
        : [],
      slot_states: busy.map((j) => {
        const slot = Number(/-(\d+)-\d+$/.exec(j.runner_name ?? "")?.[1] ?? 1);
        const repo = fx.runs.find((r) => r.run.id === j.run_id)?.repo ?? "";
        return {
          slot,
          phase: "running",
          since: secs(Date.parse(j.started_at ?? j.created_at)),
          job: `repo=${repo} run=${j.run_id} job=${j.id}`,
        };
      }),
    };
  }
  return {
    checked_at: secs(at) - 2,
    queue_known: true,
    queue_unknown_since: null,
    pools: out,
    hosts: demoHosts(fx),
  };
}

/** The settings document demo mode starts with (validated like any settings file). */
export function demoSettingsDoc(): Record<string, unknown> {
  return {
    ...DEFAULT_SETTINGS,
    setupComplete: true,
    owners: [{ login: DEMO_OWNER, kind: "org" }],
    repos: { allow: [], deny: [], pinned: ["acme/web", "acme/api", "acme/mobile"] },
    pools: { healthVariable: { org: DEMO_OWNER, name: DEMO_HEALTH_VARIABLE } },
    startAtLogin: false,
    webhooks: { ...DEFAULT_SETTINGS.webhooks, enabled: false },
    stream: { ...DEFAULT_SETTINGS.stream, enabled: false },
    integrations: { runnerScheduler: null },
  };
}

// ---- the GitHub API, answered from the fixture ----

/** A short, stable hash for ETags. */
function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16);
}

/** The body for a GET of `key` (path + query), or `undefined` for a 404. */
export function demoAnswer(fx: DemoFixture, key: string, at: number): unknown {
  const url = new URL(key, "https://api.github.com");
  const path = url.pathname;
  const q = url.searchParams;
  if (path === `/orgs/${DEMO_OWNER}/repos`) return fx.repos;
  if (path === `/orgs/${DEMO_OWNER}/actions/runners`) {
    return { total_count: fx.runners.length, runners: fx.runners };
  }
  if (path === `/orgs/${DEMO_OWNER}/actions/variables/${DEMO_HEALTH_VARIABLE}`) {
    return { name: DEMO_HEALTH_VARIABLE, value: demoHealthValue(fx, at), updated_at: iso(at) };
  }
  if (path === "/rate_limit") return { resources: {} };
  let m = /^\/repos\/([\w.-]+\/[\w.-]+)\/actions\/runs$/.exec(path);
  if (m) {
    const status = q.get("status");
    const runs = fx.runs.filter((r) => r.repo === m![1] && r.run.status === status)
      .map((r) => r.run);
    return { total_count: runs.length, workflow_runs: runs };
  }
  m = /^\/repos\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)(\/jobs)?$/.exec(path);
  if (m) {
    const r = fx.runs.find((x) => x.repo === m![1] && x.run.id === Number(m![2]));
    if (!r) return undefined;
    return m[3] ? { total_count: r.jobs.length, jobs: r.jobs } : r.run;
  }
  m = /^\/repos\/[\w.-]+\/[\w.-]+\/check-runs\/(\d+)\/annotations$/.exec(path);
  if (m) return fx.annotations[Number(m[1])] ?? [];
  return undefined;
}

/**
 * A `fetch` over the fixture for the GitHub client: GETs answered with ETags (and 304s, so the
 * rate budget isn't spent), a healthy rate limit, GitHub's clock equal to ours; nothing else
 * (POSTs, other hosts) gets anywhere.
 */
export function demoFetch(fx: DemoFixture, clock: () => number = Date.now): typeof fetch {
  const f = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const at = clock();
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET"))
      .toUpperCase();
    const headers: Record<string, string> = {
      "content-type": "application/json",
      date: new Date(at).toUTCString(),
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "4812",
      "x-ratelimit-reset": String(secs(at) + 40 * 60),
    };
    const json = (status: number, body: unknown) =>
      Promise.resolve(new Response(JSON.stringify(body), { status, headers }));
    if (url.origin !== "https://api.github.com") {
      return json(404, { message: "Not Found (demo mode)" });
    }
    if (method !== "GET") {
      return json(422, { message: "demo mode: nothing is sent to GitHub" });
    }
    const body = demoAnswer(fx, url.pathname + url.search, at);
    if (body === undefined) return json(404, { message: "Not Found" });
    const text = JSON.stringify(body);
    const etag = `"${hash(text)}"`;
    if (new Headers(init?.headers).get("if-none-match") === etag) {
      return Promise.resolve(new Response(null, { status: 304, headers: { ...headers, etag } }));
    }
    return Promise.resolve(new Response(text, { status: 200, headers: { ...headers, etag } }));
  };
  return f as typeof fetch;
}

/** The pool health with the scheduler's start states (why a pool can't start jobs) merged in. */
export function demoLocalHealth(fx: DemoFixture, variable: HealthState, at: number): HealthState {
  return withStarts(variable, currentPoolStarts(parsePoolState(demoPoolState(fx, at)), at));
}

/**
 * The service's dependencies in demo mode: the fixture's GitHub, its settings and seeded event log,
 * no token lookup, no notifications, and nothing read from or written to the data folder.
 */
export function demoServiceDeps(fx: DemoFixture, clock: () => number = Date.now): ServiceDeps {
  const secrets = new Map<string, string>();
  const state: PersistedState = {
    durations: { ...fx.durations },
    notified: {},
    prefs: { launched: true, loginDefaulted: true },
  };
  return {
    ghToken: () => Promise.resolve(DEMO_TOKEN),
    secrets: {
      get: (k) => Promise.resolve(secrets.get(k) ?? null),
      set: (k, v) => Promise.resolve(void secrets.set(k, v)),
      delete: (k) => Promise.resolve(void secrets.delete(k)),
    },
    fetch: demoFetch(fx, clock),
    now: clock,
    notify: () => {},
    watchdogNotifies: () => false,
    load: () => Promise.resolve(state),
    save: () => Promise.resolve(),
    loadLog: () => Promise.resolve({ log: fx.log, tracker: null }),
    saveLog: () => Promise.resolve(),
    loadSettings: () => Promise.resolve({ settingsRaw: demoSettingsDoc(), localConfigRaw: null }),
    saveSettings: () => Promise.resolve(),
    localHealth: (v) => Promise.resolve(demoLocalHealth(fx, v, clock())),
  };
}

// ---- machines ----

/** The demo's machines: one per pool. */
const MACHINES = [
  {
    id: "build-mac-1",
    pool: "mac-aarch64",
    os: "macOS 15.5",
    arch: "arm64",
    cpu: "Apple M2 Pro",
    cores: 12,
    memMb: 32_768,
    base: 78,
  },
  {
    id: "build-linux-1",
    pool: "linux-amd64",
    os: "Ubuntu 24.04",
    arch: "x86_64",
    cpu: "AMD Ryzen 9 7950X",
    cores: 16,
    memMb: 65_536,
    base: 46,
  },
  {
    id: "build-win-1",
    pool: "win-amd64",
    os: "Windows 11",
    arch: "x86_64",
    cpu: "Intel Core i7-13700",
    cores: 16,
    memMb: 32_768,
    base: 31,
  },
] as const;

/** A deterministic wobble in [-1, 1] for machine `i` at step `k`. */
const wobble = (i: number, k: number) =>
  Math.sin(k * 0.37 + i * 1.7) * 0.6 + Math.sin(k * 0.11 + i) * 0.4;
const round1 = (x: number) => Math.round(x * 10) / 10;

function sample(fx: DemoFixture, i: number, t: number, k: number): Record<string, unknown> {
  const m = MACHINES[i];
  const busy = busySlots(fx, m.pool).length;
  const pct = Math.max(2, Math.min(99, m.base + wobble(i, k) * 12));
  const used = Math.round(m.memMb * (0.35 + 0.12 * busy + 0.03 * wobble(i, k + 3)));
  return {
    t,
    cpu: {
      pct: round1(pct),
      cores: Array.from(
        { length: m.cores },
        (_, c) => round1(Math.max(1, Math.min(100, pct + wobble(c, k) * 20))),
      ),
      load: [round1(m.cores * pct / 100), round1(m.cores * pct / 110), round1(m.cores * pct / 120)],
    },
    mem: {
      totalMb: m.memMb,
      usedMb: used,
      availMb: m.memMb - used,
      pressure: round1(20 + 30 * busy / 3),
    },
    swap: { usedMb: i === 0 ? 1536 : 0, totalMb: i === 2 ? 4096 : 2048 },
    disk: [
      { name: "system", mount: i === 2 ? "C:\\" : "/", totalGb: 994, freeGb: 412 - 40 * i },
      // The linux machine's data volume is nearly full (the demo's firing disk alert).
      ...(i === 1 ? [{ name: "data", mount: "/data", totalGb: 1863, freeGb: 123 }] : []),
    ],
    net: {
      rxBps: Math.round(2_400_000 + 900_000 * wobble(i, k + 5)),
      txBps: Math.round(600_000 + 300_000 * wobble(i, k + 7)),
    },
    temps: [{ name: "cpu", c: round1(48 + pct / 4) }],
    gpu: i === 0 ? { pct: round1(12 + 6 * wobble(i, k + 1)) } : null,
    sandboxes: busySlots(fx, m.pool).map((_j, s) => ({
      kind: "vm",
      name: `${m.pool}-${s + 1}`,
      cpuPct: Math.round(pct * m.cores / Math.max(1, busy) * 0.8),
      rssMb: Math.round(used * 0.7 / Math.max(1, busy)),
    })),
    pools: { [m.pool]: { cpuPct: Math.round(pct * m.cores * 0.8), rssMb: Math.round(used * 0.7) } },
  };
}

/** The machines service's document (docs/machines.md) at the fixture's now. */
export function demoMachinesDoc(fx: DemoFixture): Record<string, unknown> {
  return {
    at: fx.now,
    machines: MACHINES.map((m, i) => {
      const p = pool(m.pool);
      const busy = busySlots(fx, m.pool);
      const queued = queuedFor(fx, m.pool);
      return {
        id: m.id,
        name: m.id,
        info: {
          os: m.os,
          arch: m.arch,
          cpuModel: m.cpu,
          host: m.id,
          bootAt: fx.now - 6 * 24 * 3600_000,
        },
        source: "agent",
        lastAt: fx.now,
        online: true,
        latest: sample(fx, i, fx.now, 30),
        pools: [{
          name: m.pool,
          label: p.label,
          slots: p.slots,
          busy: busy.length,
          state: busy.length >= p.slots && queued.length ? "degraded" : "healthy",
          reason: busy.length >= p.slots && queued.length ? `all ${p.slots} slots busy` : "",
          use: { cpuPct: Math.round(m.base * m.cores * 0.8), rssMb: Math.round(m.memMb * 0.3) },
          jobs: busy.map((j, s) => {
            const r = fx.runs.find((x) => x.run.id === j.run_id)!;
            return {
              pool: m.pool,
              slot: s + 1,
              phase: "running",
              since: Date.parse(j.started_at ?? j.created_at),
              job: { repo: r.repo, runId: j.run_id, jobId: j.id, name: j.name },
              runner: j.runner_name,
              cpuPct: Math.round(m.base * m.cores / Math.max(1, busy.length) * 0.8),
              rssMb: Math.round(m.memMb * 0.3 / Math.max(1, busy.length)),
              sandbox: `${m.pool}-${s + 1}`,
            };
          }),
        }],
      };
    }),
  };
}

/**
 * Fleet Monitor's alerts document (docs/contracts/monitor-api.md) at the fixture's now: the linux
 * machine's disk over 90 % for 12 minutes (its Slack delivery failed), and the windows machine
 * silent for 3 minutes earlier today, resolved.
 */
export function demoAlertsDoc(fx: DemoFixture): Record<string, unknown> {
  const started = fx.now - 12 * MIN;
  return {
    at: fx.now,
    alerts: [
      {
        id: 2,
        rule: "disk-90",
        host: MACHINES[1].id,
        key: `${MACHINES[1].id}/data`,
        state: "firing",
        severity: "warning",
        metric: "disk.usedPct",
        value: 93.4,
        message: `${MACHINES[1].id}: disk data used % 93.4 > 90 for 300 s`,
        startedAt: started,
        resolvedAt: null,
        ackedBy: null,
        ackedAt: null,
        flapping: false,
        notifiedAt: started,
        deliveries: [{
          channel: "ops-slack",
          ok: false,
          at: started + 900,
          error: "HTTP 500 after 3 tries",
        }],
        silenced: false,
      },
      {
        id: 1,
        rule: "host-down",
        host: MACHINES[2].id,
        key: MACHINES[2].id,
        state: "resolved",
        severity: "critical",
        metric: null,
        value: 184,
        message: `${MACHINES[2].id}: back after 184 s without a sample`,
        startedAt: fx.now - 3 * 3600_000,
        resolvedAt: fx.now - 3 * 3600_000 + 4 * MIN,
        ackedBy: null,
        ackedAt: null,
        flapping: false,
        notifiedAt: fx.now - 3 * 3600_000 + 4 * MIN,
        deliveries: [{ channel: "ops-slack", ok: true, at: fx.now - 3 * 3600_000 + 4 * MIN + 700 }],
        silenced: false,
      },
    ],
  };
}

/** The live stream's frames: the document, each machine's last 15 minutes (sparklines), alerts. */
export function demoMachineFrames(fx: DemoFixture): Frame[] {
  const frames: Frame[] = [{ event: "machines", data: JSON.stringify(demoMachinesDoc(fx)) }];
  MACHINES.forEach((m, i) => {
    const samples = Array.from(
      { length: 30 },
      (_, k) => sample(fx, i, fx.now - (30 - k) * 30_000, k),
    );
    frames.push({ event: "samples", data: JSON.stringify({ host: m.id, samples }) });
  });
  frames.push({ event: "alerts", data: JSON.stringify(demoAlertsDoc(fx)) });
  return frames;
}

const RANGE_STEP: Readonly<Record<string, { stepMs: number; points: number }>> = {
  "1h": { stepMs: MIN, points: 60 },
  "24h": { stepMs: 15 * MIN, points: 96 },
  "7d": { stepMs: 2 * 3600_000, points: 84 },
};

/** A machine's history over a range (the service's answer, parsed like one). */
export function demoMachineSeries(
  fx: DemoFixture,
  host: string,
  range: string,
): MachineSeries | null {
  const i = MACHINES.findIndex((m) => m.id === host);
  const r = RANGE_STEP[range];
  if (i < 0 || !r) return null;
  const m = MACHINES[i];
  const ks = Array.from({ length: r.points }, (_, k) => k);
  const cpu = ks.map((k) => round1(Math.max(2, Math.min(99, m.base + wobble(i, k) * 15))));
  return parseSeries({
    host,
    range,
    stepMs: r.stepMs,
    from: fx.now - r.points * r.stepMs,
    to: fx.now,
    t: ks.map((k) => fx.now - (r.points - k) * r.stepMs),
    cpu,
    cpuMax: cpu.map((c) => Math.min(100, c + 12)),
    load1: cpu.map((c) => round1(m.cores * c / 100)),
    memUsedMb: ks.map((k) => Math.round(m.memMb * (0.45 + 0.1 * wobble(i, k + 2)))),
    memTotalMb: m.memMb,
    swapUsedMb: ks.map(() => (i === 0 ? 1536 : 0)),
    rxBps: ks.map((k) => Math.round(2_400_000 + 900_000 * wobble(i, k + 5))),
    txBps: ks.map((k) => Math.round(600_000 + 300_000 * wobble(i, k + 7))),
    tempMaxC: cpu.map((c) => round1(48 + c / 4)),
    gpu: ks.map((k) => (i === 0 ? round1(12 + 6 * wobble(i, k + 1)) : null)),
    disk: { system: ks.map(() => 412 - 40 * i) },
    pools: {
      [m.pool]: {
        cpuPct: cpu.map((c) => Math.round(c * m.cores * 0.8)),
        rssMb: ks.map(() => Math.round(m.memMb * 0.3)),
      },
    },
  });
}

/** The Machines screen's stream in demo mode: the fixture's machines, "live", no service. */
export function demoMachinesStream(fx: DemoFixture): MachinesStream {
  const state = new MachinesState();
  for (const f of demoMachineFrames(fx)) state.apply(f, fx.now);
  state.connected = true;
  return {
    view: () => state.view(true),
    history: (host, range) =>
      Promise.resolve(
        demoMachineSeries(fx, String(host), String(range)) ??
          { error: "No such machine or range." },
      ),
    // Demo mode's controls are dry runs: nothing reaches a hub.
    admin: () => Promise.resolve({ ok: false, status: 0, message: "Demo mode: there is no hub." }),
    stop: () => {},
  };
}
