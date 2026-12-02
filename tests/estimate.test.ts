// A running job's estimate (lib/estimate.ts): the same job's median on the same pool from the usage
// history, else on any pool, else the poller's own lengths, else nothing; the index cached per
// history revision; the pool passed through from the lanes; `estimate_ms` in the agents' snapshot
// and `estimate_s` on fleet_jobs rows. Pure unit tests: no network, no gh, no keychain.

import { assert, assertAlmostEquals, assertEquals, assertFalse } from "@std/assert";
import { buildAgentSnapshot } from "../lib/agent-snapshot.ts";
import { durationKey, groupLanes } from "../lib/classify.ts";
import { ESTIMATE_SAMPLES, estimatesOf, JobEstimates, normaliseJobName } from "../lib/estimate.ts";
import { createGitHubClient } from "../lib/github.ts";
import type { GhJob, GhJobList, GhRun, GhRunList } from "../lib/github-types.ts";
import { HistoryStore, type JobRecord } from "../lib/history.ts";
import type { JobRow, Snapshot } from "../lib/model.ts";
import { Poller } from "../lib/poller.ts";
import { jobsResult } from "../mcp/queries.ts";
import { ciRunId, fakeFetch, fixture, NOW } from "./helpers.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

const MIN = 60_000;
const REPO = "Brainwires/denext";
const WF = "Release";
const CLI = "cli / x86_64-apple-darwin";

let nextId = 1;

/** A finished job `mins` long, completed `ago` ms before NOW. */
function rec(over: Partial<JobRecord> & { mins: number; ago?: number }): JobRecord {
  const { mins, ago = 0, ...rest } = over;
  const completed = NOW - ago;
  return {
    id: nextId++,
    runId: 1,
    repo: REPO,
    workflow: WF,
    name: CLI,
    pool: "mac-aarch64",
    image: null,
    runner: "denext-mac-aarch64-1-1",
    created: completed - mins * MIN - MIN,
    started: completed - mins * MIN,
    completed,
    conclusion: "success",
    url: null,
    ...rest,
  };
}

/** `n` runs of `name` on `pool`, about `mins` long each (±2 min), a day apart. */
function runs(n: number, mins: number, over: Partial<JobRecord> = {}): JobRecord[] {
  return Array.from(
    { length: n },
    (_, i) => rec({ mins: mins + ((i % 5) - 2), ago: (i + 1) * 24 * 60 * MIN, ...over }),
  );
}

// ---- the lookup ----

Deno.test("estimate: a job's own history on its pool, not the pool's other jobs", () => {
  const est = new JobEstimates([
    ...runs(10, 120),
    ...runs(10, 60, { name: "cli / aarch64-apple-darwin" }),
    ...runs(10, 5, { name: "lint" }),
  ]);
  const cli = est.estimate(REPO, WF, CLI, "mac-aarch64");
  assert(cli !== null);
  assertAlmostEquals(cli, 120 * MIN, 2 * MIN);
  assertAlmostEquals(
    est.estimate(REPO, WF, "cli / aarch64-apple-darwin", "mac-aarch64")!,
    60 * MIN,
    2 * MIN,
  );
});

Deno.test("estimate: no history (or too little) gives nothing, not a guess", () => {
  const est = new JobEstimates([...runs(10, 60, { name: "other" }), rec({ mins: 120 })]);
  assertEquals(est.estimate(REPO, WF, "never-seen", "mac-aarch64"), null);
  // One successful run is not enough.
  assertEquals(est.estimate(REPO, WF, CLI, "mac-aarch64"), null);
  // Another repo's or workflow's job of the same name is another job.
  assertEquals(est.estimate("Brainwires/deno", WF, "other", "mac-aarch64"), null);
  assertEquals(est.estimate(REPO, "CI", "other", "mac-aarch64"), null);
  assertEquals(new JobEstimates([]).estimate(REPO, WF, CLI, "mac-aarch64"), null);
});

Deno.test("estimate: the same pool first, else the job on any pool", () => {
  const est = new JobEstimates([...runs(10, 120), ...runs(6, 40, { pool: "github" })]);
  assertAlmostEquals(est.estimate(REPO, WF, CLI, "mac-aarch64")!, 120 * MIN, 2 * MIN);
  assertAlmostEquals(est.estimate(REPO, WF, CLI, "github")!, 40 * MIN, 2 * MIN);
  // A pool it never ran on: the job's median over every pool (the newest 10 of the 16).
  const any = est.estimate(REPO, WF, CLI, "mac-amd64");
  assert(any !== null);
  assert(any > 40 * MIN && any <= 122 * MIN, `any-pool estimate ${any / MIN} min`);
  assertEquals(est.estimate(REPO, WF, CLI, null), any);
  assertEquals(est.estimate(REPO, WF, CLI), any);
});

Deno.test("estimate: the newest successful runs only; failures and runs with no start ignored", () => {
  const old = Array.from(
    { length: 20 },
    (_, i) => rec({ mins: 30, ago: (40 + i) * 24 * 60 * MIN }),
  );
  const recent = runs(ESTIMATE_SAMPLES, 120);
  const failed = Array.from({ length: 10 }, () => rec({ mins: 3, conclusion: "failure" }));
  const cancelled = Array.from({ length: 10 }, () => rec({ mins: 1, conclusion: "cancelled" }));
  const neverStarted = Array.from({ length: 10 }, () => rec({ mins: 1, started: null }));
  const est = new JobEstimates([...old, ...failed, ...recent, ...cancelled, ...neverStarted]);
  assertAlmostEquals(est.estimate(REPO, WF, CLI, "mac-aarch64")!, 120 * MIN, 2 * MIN);
});

Deno.test("estimate: matrix names compare however they were spaced or cased", () => {
  assertEquals(normaliseJobName("  cli /  x86_64-apple-darwin "), CLI);
  assertEquals(normaliseJobName("Build (ubuntu,\t22)"), "build (ubuntu, 22)");
  const est = new JobEstimates(runs(10, 120, { name: "cli /  x86_64-apple-darwin" }));
  assertAlmostEquals(
    est.estimate(REPO.toLowerCase(), WF, "CLI / x86_64-apple-darwin", "mac-aarch64")!,
    120 * MIN,
    2 * MIN,
  );
});

Deno.test("estimate: the index is cached per history revision and rebuilt on a new job", () => {
  const store = new HistoryStore();
  for (const r of runs(3, 120)) store.jobDone(r, NOW);
  const a = estimatesOf(store);
  assertEquals(estimatesOf(store), a, "no change: the same index");
  const before = a.estimate(REPO, WF, CLI, "mac-aarch64");
  assert(before !== null);
  // A known job again changes nothing.
  store.jobDone(store.allJobs()[0], NOW);
  assertEquals(estimatesOf(store), a);
  for (let i = 1; i <= 3; i++) store.jobDone(rec({ mins: 200, ago: i * MIN }), NOW);
  const b = estimatesOf(store);
  assert(b !== a, "a new job rebuilds the index");
  assert(b.estimate(REPO, WF, CLI, "mac-aarch64")! > before);
  // A store restored from its file is another store: its own index.
  const restored = HistoryStore.from(store.toJSON(NOW));
  assertEquals(
    estimatesOf(restored).estimate(REPO, WF, CLI, "mac-aarch64"),
    b.estimate(REPO, WF, CLI, "mac-aarch64"),
  );
});

// ---- wiring ----

Deno.test("estimate: the lanes look a running job up on its own pool", () => {
  const run = fixture<GhRunList>("denext-runs-in_progress.json").workflow_runs.map((r) => ({
    repo: REPO,
    run: r,
  }));
  const jobs = new Map([[ciRunId(), fixture<GhJobList>("denext-ci-jobs.json").jobs]]);
  const asked: { job: string; pool: string | null | undefined }[] = [];
  const { running } = groupLanes(run, jobs, (_repo, _wf, job, pool) => {
    asked.push({ job, pool });
    return 42 * MIN;
  }, NOW);
  const rows: JobRow[] = running.flatMap((g) => g.runs.flatMap((r) => r.jobs));
  assert(rows.length > 0);
  for (const row of rows) {
    assertEquals(row.usualMs, 42 * MIN);
    assertEquals(asked.find((a) => a.job === row.name)?.pool, row.pool);
  }
});

Deno.test("estimate: the poller prefers the history, then its own lengths, then nothing", () => {
  const { fetch } = fakeFetch({});
  const client = createGitHubClient({ token: null, fetch, now: () => NOW });
  const history = new JobEstimates([...runs(10, 120), ...runs(10, 60, { name: "lint" })]);
  const ownKey = durationKey(REPO, WF, "docs");
  const p = new Poller({
    client,
    auth: "public",
    now: () => NOW,
    durations: {
      [ownKey]: [10 * MIN, 11 * MIN, 12 * MIN],
      // The poller's own (pool-blind) lengths lose to the history's.
      [durationKey(REPO, WF, CLI)]: [60 * MIN, 60 * MIN, 60 * MIN],
    },
    estimates: () => history,
  });
  assertAlmostEquals(p.usual(REPO, WF, CLI, "mac-aarch64")!, 120 * MIN, 2 * MIN);
  assertEquals(p.usual(REPO, WF, "docs", "mac-aarch64"), 11 * MIN);
  assertEquals(p.usual(REPO, WF, "never-seen", "mac-aarch64"), null);
  // No history at all: the poller's own lengths, as before.
  const bare = new Poller({
    client,
    auth: "public",
    now: () => NOW,
    durations: { [ownKey]: [MIN, MIN, MIN] },
  });
  assertEquals(bare.usual(REPO, WF, "docs", "mac-aarch64"), MIN);
});

Deno.test("estimate: agents see estimate_ms in the snapshot and estimate_s on fleet_jobs rows", () => {
  const run = {
    id: 777,
    name: WF,
    head_branch: "development",
    head_sha: "abcdef1234567890",
    event: "push",
    status: "in_progress",
    conclusion: null,
    created_at: new Date(NOW - 130 * MIN).toISOString(),
    run_started_at: new Date(NOW - 125 * MIN).toISOString(),
    html_url: `https://github.com/${REPO}/actions/runs/777`,
    repository: { full_name: REPO },
    head_repository: { full_name: REPO, owner: { login: "Brainwires" } },
  } as unknown as GhRun;
  const job = (id: number, name: string): GhJob => ({
    id,
    run_id: 777,
    name,
    status: "in_progress",
    conclusion: null,
    labels: ["self-hosted", "denext-mac-aarch64"],
    runner_name: "denext-mac-aarch64-1-1",
    created_at: new Date(NOW - 120 * MIN).toISOString(),
    started_at: new Date(NOW - 115 * MIN).toISOString(),
    completed_at: null,
    html_url: `https://github.com/${REPO}/actions/runs/777/job/${id}`,
    steps: [],
  } as unknown as GhJob);
  const row = (id: number, name: string, usualMs: number | null): JobRow => ({
    id,
    name,
    url: null,
    lane: "running",
    target: "pool",
    pool: "mac-aarch64",
    runner: "denext-mac-aarch64-1-1",
    since: NOW - 115 * MIN,
    usualMs,
  });
  const snapshot = {
    at: NOW,
    auth: "gh",
    poll: {
      ok: true,
      message: "",
      lastSuccessAt: NOW,
      intervalMs: 15_000,
      backoffUntil: null,
      slow: null,
    },
    rate: null,
    health: { state: "unavailable", checkedAt: null, message: "" },
    pools: [],
    running: [{
      repo: REPO,
      runs: [{
        id: 777,
        repo: REPO,
        workflow: WF,
        title: "",
        branch: "development",
        sha: "abcdef1",
        event: "push",
        url: "",
        defaultBranch: true,
        pendingJobs: false,
        jobs: [row(1, CLI, 120 * MIN), row(2, "lint", null)],
      }],
    }],
    queued: [],
    finished: [],
    alerts: [],
    summary: { running: 2, queued: 0, severity: "ok", reasons: [] },
    repos: [],
    eventSeq: 0,
    notificationsPaused: false,
    hooks: { state: "off", lastDeliveryAt: null },
  } as unknown as Snapshot;
  const agent = buildAgentSnapshot({
    now: NOW,
    updatedAt: NOW,
    source: "poll",
    snapshot,
    hosts: {},
    runs: [{ repo: REPO, run, jobs: [job(1, CLI), job(2, "lint")] }],
    annotations: new Map(),
  });
  const byId = new Map(agent.jobs.map((j) => [j.job_id, j]));
  assertEquals(byId.get(1)?.estimate_ms, 120 * MIN);
  assertFalse("estimate_ms" in byId.get(2)!, "no history: no estimate");

  const rows = jobsResult(agent, NOW, { status: "in_progress" }).jobs as Any[];
  const cli = rows.find((r) => r.job_id === 1);
  const lint = rows.find((r) => r.job_id === 2);
  assertEquals(cli.running_s, 115 * 60);
  assertEquals(cli.estimate_s, 120 * 60);
  assertFalse("estimate_s" in lint);
});

Deno.test("estimate: a release-only job keeps its lengths when the pool's records roll over", () => {
  const store = new HistoryStore();
  // Ten releases of the slow job, then far more than JOBS_PER_POOL other jobs on the same pool.
  for (let i = 0; i < 10; i++) store.jobDone(rec({ mins: 120, ago: (400 - i) * MIN }), NOW);
  for (let i = 0; i < 300; i++) {
    store.jobDone(rec({ name: `test ${i % 7}`, mins: 5, ago: (300 - i) * MIN }), NOW);
  }
  assertFalse(store.allJobs().some((j) => j.name === CLI), "the per-pool records rolled over");
  assertAlmostEquals(estimatesOf(store).estimate(REPO, WF, CLI, "mac-aarch64")!, 120 * MIN, MIN);
  // The lengths are saved and restored with the file.
  const back = HistoryStore.from(JSON.parse(JSON.stringify(store.toJSON(NOW))));
  assertAlmostEquals(estimatesOf(back).estimate(REPO, WF, CLI, "mac-aarch64")!, 120 * MIN, MIN);
  // A file from before the lengths existed seeds them from its records.
  const old = new HistoryStore();
  for (let i = 0; i < 3; i++) old.jobDone(rec({ mins: 60, ago: i * MIN }), NOW);
  const doc = old.toJSON(NOW) as unknown as Record<string, unknown>;
  delete doc.lengths;
  assertAlmostEquals(
    estimatesOf(HistoryStore.from(doc)).estimate(REPO, WF, CLI, "mac-aarch64")!,
    60 * MIN,
    MIN,
  );
  // Failed runs never count; lengths older than LENGTHS_KEEP_MS are dropped.
  const s2 = new HistoryStore();
  s2.jobDone(rec({ mins: 10, conclusion: "failure" }), NOW);
  assertEquals(s2.lengthRecords().length, 0);
});
