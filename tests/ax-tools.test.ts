// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Unit tests for Fleet's AX (Agent Experience) MCP features:
// 1. Compact job payloads (`counts`, `include_passed`, auto-compact > 25 jobs)
// 2. Critical-path `eta_s` and queue-blocker attribution (`blocked_by` + `superseded`)
// 3. `ci_cancel_superseded` (and `prune_superseded` on `ci_dispatch`)
// 4. `ci_diagnose` compiler/test diagnostic extraction & cross-leg clustering
// 5. `ci_gate_check` release-gate readiness + `fleet-stream --until all_completed`
// 6. Historical `flake_hint` scoring from `fleet-history.json`
// 7. `fleet_version` server identity & uptime

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  clusterFailures,
  evaluateGate,
  extractDiagnostics,
  flakeHintForJob,
  queueBlockersForRun,
  runEta,
} from "../mcp/ax-helpers.ts";
import { jobsResult, runsResult } from "../mcp/queries.ts";
import { parseCliArgs } from "../mcp/fleet-stream.ts";
import { createFleetMcp, FleetFiles, type FleetPaths } from "../mcp/fleet-mcp.ts";
import { type CiDeps, CiTools } from "../mcp/ci-tools.ts";
import { createCiMcp, TOOLS as CI_TOOLS } from "../mcp/ci-mcp.ts";
import type { AgentJob, AgentRun, AgentSnapshot } from "../lib/agent-snapshot.ts";
import type { GhJob, GhRun } from "../lib/github-types.ts";
import type { HistoryDoc } from "../lib/history.ts";
import { GitHubError } from "../mcp/ci-github.ts";

const NOW = Date.parse("2026-12-16T02:00:00.000Z");
const ISO = (ms: number) => new Date(ms).toISOString();
const REPO = "Brainwires/deno";
const TIP = "a".repeat(40);
const OLD = "0".repeat(40);

function makeJob(over: Partial<AgentJob> = {}): AgentJob {
  return {
    repo: REPO,
    run_id: 100,
    job_id: 1,
    name: "test",
    workflow: "denext tests",
    branch: "development-denext",
    sha: TIP,
    status: "completed",
    conclusion: "success",
    pool: "linux-x64",
    runner_name: "r1",
    labels: ["denext-linux-x64"],
    created_at: ISO(NOW - 300_000),
    started_at: ISO(NOW - 240_000),
    completed_at: ISO(NOW - 60_000),
    failed_step: null,
    failure_annotation: null,
    steps: [],
    html_url: "https://github.com/Brainwires/deno/actions/runs/100/job/1",
    ...over,
  };
}

function makeRun(over: Partial<AgentRun> = {}): AgentRun {
  return {
    repo: REPO,
    run_id: 100,
    workflow: "denext tests",
    title: "tip commit",
    branch: "development-denext",
    sha: TIP,
    event: "push",
    actor: "dev",
    status: "in_progress",
    conclusion: null,
    attempt: 1,
    created_at: ISO(NOW - 300_000),
    started_at: ISO(NOW - 240_000),
    completed_at: null,
    html_url: "https://github.com/Brainwires/deno/actions/runs/100",
    ...over,
  };
}

function makeSnap(runs: AgentRun[], jobs: AgentJob[]): AgentSnapshot {
  return {
    v: 1,
    updated_at: ISO(NOW),
    written_at: ISO(NOW),
    source: "poll",
    auth: "gh",
    owners: ["Brainwires"],
    poll: {
      ok: true,
      message: "",
      last_success_at: ISO(NOW),
      interval_ms: 60_000,
      slow: null,
    },
    rate: null,
    hooks: { state: "off", last_delivery_at: null },
    health: { state: "ok", checked_at: ISO(NOW), message: "" },
    summary: { running: 1, queued: 1, severity: "ok", reasons: [] },
    pools: [],
    hosts: [],
    runs,
    jobs,
    alerts: [],
    event_seq: 1,
  };
}

function makeGhRun(id: number, over: Partial<GhRun> = {}): GhRun {
  return {
    id,
    name: "denext tests",
    path: ".github/workflows/denext_tests.yml",
    workflow_id: 7,
    head_branch: "development-denext",
    head_sha: TIP,
    event: "push",
    status: "in_progress",
    conclusion: null,
    created_at: ISO(NOW - 60_000),
    html_url: `https://github.com/${REPO}/actions/runs/${id}`,
    ...over,
  };
}

function makeGhJob(id: number, over: Partial<GhJob> = {}): GhJob {
  return {
    id,
    run_id: 100,
    name: `job-${id}`,
    status: "completed",
    conclusion: "success",
    labels: ["ubuntu-22.04"],
    created_at: ISO(NOW - 120_000),
    started_at: ISO(NOW - 100_000),
    completed_at: ISO(NOW - 20_000),
    steps: [],
    html_url: `https://github.com/${REPO}/actions/runs/100/job/${id}`,
    ...over,
  };
}

function stubCi(
  routes: Record<string, unknown>,
  files: Record<string, string> = {},
  logs: Record<string, string> = {},
) {
  const posts: { path: string; body?: unknown }[] = [];
  const written: string[] = [];
  const deps: CiDeps = {
    paths: {
      dataDir: "/data",
      runnersDir: null,
      allowlist: null,
      tunables: null,
      shared: null,
      fullGates: [],
    },
    now: () => NOW,
    readText: (p) => Promise.resolve(files[p] ?? null),
    append: (_p, line) => {
      written.push(line);
      return Promise.resolve();
    },
    sleep: () => Promise.resolve(),
    github: {
      get: <T>(path: string): Promise<T> => {
        if (path in routes) return Promise.resolve(routes[path] as T);
        return Promise.reject(new GitHubError(`404 ${path}`, 404, "not-found"));
      },
      post: <T>(path: string, body?: unknown): Promise<T> => {
        posts.push({ path, body });
        return Promise.resolve({} as T);
      },
      log: (path: string) => {
        if (path in logs) {
          return Promise.resolve({ text: logs[path], bytes: logs[path].length, truncated: false });
        }
        return Promise.reject(new GitHubError(`404 ${path}`, 404, "not-found"));
      },
      rate: () => null,
    },
  };
  return { tools: new CiTools(deps), posts, written };
}

Deno.test("AX-1: fleet_jobs auto-compacts large runs (>25 jobs) and exposes counts + include_passed", () => {
  const jobs: AgentJob[] = [
    ...Array.from({ length: 28 }, (_, i) => makeJob({ job_id: i + 1, name: `ok-${i}` })),
    makeJob({
      job_id: 99,
      name: "macos-15 / test unit",
      status: "in_progress",
      conclusion: null,
      completed_at: null,
      estimate_ms: 500_000,
    }),
    makeJob({
      job_id: 100,
      name: "lint / ubuntu",
      status: "completed",
      conclusion: "failure",
      failed_step: "lint.js",
    }),
  ];
  const snap = makeSnap([makeRun()], jobs);

  // Auto-compact on single-run query with > 25 jobs: only the 2 non-passed jobs are returned.
  const compact = jobsResult(snap, NOW, { run_id: 100 });
  assertEquals(compact.total, 2);
  assertEquals(compact.omitted_passed, 28);
  assertEquals(compact.counts, { success: 28, in_progress: 1, failure: 1 });
  assertStringIncludes(compact.hint ?? "", "include_passed: true");

  // Explicit include_passed: true returns all 30.
  const full = jobsResult(snap, NOW, { run_id: 100, include_passed: true });
  assertEquals(full.total, 30);
  assertEquals(full.omitted_passed, undefined);
});

Deno.test("AX-2: runEta and queueBlockersForRun attribute contention and flag superseded blockers", () => {
  const oldRun = makeRun({
    run_id: 90,
    sha: OLD,
    created_at: ISO(NOW - 3_600_000),
  });
  const tipRun = makeRun({ run_id: 100, sha: TIP, created_at: ISO(NOW - 600_000) });
  const jobs: AgentJob[] = [
    makeJob({
      run_id: 90,
      job_id: 901,
      name: "macos-15 / test libs",
      status: "in_progress",
      conclusion: null,
      pool: "github",
      labels: ["macos-15"],
      started_at: ISO(NOW - 600_000),
      completed_at: null,
      estimate_ms: 1_800_000,
    }),
    makeJob({
      run_id: 90,
      job_id: 902,
      name: "lint",
      status: "completed",
      conclusion: "failure",
    }),
    makeJob({
      run_id: 100,
      job_id: 1001,
      name: "macos-15 / test unit",
      status: "queued",
      conclusion: null,
      pool: "github",
      labels: ["macos-15"],
      started_at: null,
      completed_at: null,
      estimate_ms: 900_000,
    }),
  ];
  const snap = makeSnap([tipRun, oldRun], jobs);

  const eta = runEta(jobs.filter((j) => j.run_id === 100), NOW);
  assertEquals(eta.eta_s, 900);
  assertEquals(eta.longest_job, "macos-15 / test unit");

  const blockers = queueBlockersForRun(snap, 100, NOW);
  assertEquals(blockers.length, 1);
  assertEquals(blockers[0].run_id, 90);
  assertEquals(blockers[0].pool, "github/macos");
  assertEquals(blockers[0].superseded, true);
  assertEquals(blockers[0].superseded_by, 100);
  assertEquals(blockers[0].failed_jobs, 1);
  assertEquals(blockers[0].est_remaining_s, 1200);

  // fleet_runs surfaces eta_s + blocked_by on active runs.
  const runs = runsResult(snap, NOW, { repo: REPO });
  const tipRow = runs.runs.find((r) => r.run_id === 100) as Record<string, unknown>;
  assertEquals(tipRow.eta_s, 900);
  assertEquals((tipRow.blocked_by as { run_id: number }[])[0].run_id, 90);
});

Deno.test("AX-3: ci_cancel_superseded cancels obsolete non-tip push runs and skips tip runs", async () => {
  const tipRun = makeGhRun(200, { head_sha: TIP, created_at: ISO(NOW - 60_000), status: "queued" });
  const oldRun = makeGhRun(190, {
    head_sha: OLD,
    created_at: ISO(NOW - 600_000),
    status: "in_progress",
  });
  const { tools, posts } = stubCi({
    [`/repos/${REPO}`]: { default_branch: "development-denext" },
    [`/repos/${REPO}/git/ref/heads/development-denext`]: { object: { sha: TIP } },
    [`/repos/${REPO}/actions/runs?branch=development-denext&status=queued&per_page=100`]: {
      workflow_runs: [tipRun],
    },
    [`/repos/${REPO}/actions/runs?branch=development-denext&status=in_progress&per_page=100`]: {
      workflow_runs: [oldRun],
    },
    [`/repos/${REPO}/actions/runs/190`]: oldRun,
    [`/repos/${REPO}/actions/runs/200`]: tipRun,
  });

  // dry_run previews without posting.
  const dry = await tools.cancelSuperseded({
    repo: REPO,
    branch: "development-denext",
    owner: "agent-1",
    reason: "prune dead pushes",
    dry_run: true,
  });
  assertEquals(dry.cancelled.length, 1);
  assertEquals(posts.length, 0);

  // Real call cancels 190 with superseded_by: 200 and leaves tip run 200 untouched.
  const res = await tools.cancelSuperseded({
    repo: REPO,
    branch: "development-denext",
    owner: "agent-1",
    reason: "prune dead pushes",
  });
  assertEquals(res.cancelled.length, 1);
  assertEquals(res.cancelled[0].run_id, 190);
  assertEquals(res.cancelled[0].superseded_by, 200);
  assertEquals(posts.map((p) => p.path), [`/repos/${REPO}/actions/runs/190/cancel`]);
});

Deno.test("AX-4 & AX-6: ci_diagnose clusters identical cross-OS errors and attaches flake_hint", async () => {
  const hist: HistoryDoc = {
    v: 1,
    savedAt: NOW,
    series: {},
    jobs: {
      "linux-x64": [
        {
          id: 1,
          runId: 50,
          repo: REPO,
          workflow: "denext tests",
          name: "lint / ubuntu",
          pool: "linux-x64",
          runner: "r",
          created: NOW - 1000,
          started: NOW - 900,
          completed: NOW - 800,
          conclusion: "failure",
          url: null,
        },
        {
          id: 2,
          runId: 50,
          repo: REPO,
          workflow: "denext tests",
          name: "lint / ubuntu",
          pool: "linux-x64",
          runner: "r",
          created: NOW - 700,
          started: NOW - 600,
          completed: NOW - 500,
          conclusion: "success",
          url: null,
        },
        {
          id: 3,
          runId: 51,
          repo: REPO,
          workflow: "denext tests",
          name: "lint / ubuntu",
          pool: "linux-x64",
          runner: "r",
          created: NOW - 400,
          started: NOW - 300,
          completed: NOW - 200,
          conclusion: "success",
          url: null,
        },
      ],
    },
  };
  const flake = flakeHintForJob(hist, REPO, "denext tests", "lint / ubuntu", NOW, 100);
  assert(flake !== null && flake.likely_flake && flake.same_run_flake);

  const sharedLog = [
    "Compiling deno_runtime v0.200.0",
    "error: unused `async` for function with no await statements",
    "  --> runtime/ops/desktop_cdp.rs:490:1",
    "error: could not compile `deno_runtime` due to 1 previous error",
  ].join("\n");
  const diags = extractDiagnostics(sharedLog.split("\n"));
  assertEquals(diags[0], "error: unused `async` for function with no await statements");

  const clusters = clusterFailures([
    {
      job_id: 1,
      name: "lint / ubuntu",
      failed_step: "lint.js",
      annotations: [],
      diagnostics: diags,
      failed_tests: [],
      flake_hint: flake,
    },
    {
      job_id: 2,
      name: "lint / macos",
      failed_step: "lint.js",
      annotations: [],
      diagnostics: diags,
      failed_tests: [],
      flake_hint: null,
    },
  ]);
  assertEquals(clusters.length, 1);
  assertEquals(clusters[0].count, 2);

  // Full CiTools.diagnose call.
  const run = makeGhRun(100, { status: "completed", conclusion: "failure" });
  const j1 = makeGhJob(11, {
    name: "lint / ubuntu",
    conclusion: "failure",
    steps: [{ name: "lint.js", status: "completed", conclusion: "failure" }],
  });
  const j2 = makeGhJob(12, {
    name: "lint / macos",
    conclusion: "failure",
    steps: [{ name: "lint.js", status: "completed", conclusion: "failure" }],
  });
  const { tools } = stubCi(
    {
      [`/repos/${REPO}`]: { default_branch: "development-denext" },
      [`/repos/${REPO}/actions/runs/100`]: run,
      [`/repos/${REPO}/actions/runs/100/jobs?filter=latest&per_page=100&page=1`]: {
        jobs: [j1, j2],
      },
      [`/repos/${REPO}/check-runs/11/annotations?per_page=50`]: [],
      [`/repos/${REPO}/check-runs/12/annotations?per_page=50`]: [],
    },
    { "/data/fleet-history.json": JSON.stringify(hist) },
    {
      [`/repos/${REPO}/actions/jobs/11/logs`]: sharedLog,
      [`/repos/${REPO}/actions/jobs/12/logs`]: sharedLog,
    },
  );
  const res = await tools.diagnose({ repo: REPO, run_id: 100 });
  assertEquals(res.failed_count, 2);
  assertEquals(res.clusters.length, 1);
  assertEquals(res.clusters[0].count, 2);
  assertEquals(res.clusters[0].jobs[0].flake_hint?.likely_flake, true);
});

Deno.test("AX-5: ci_gate_check verifies exact-SHA readiness and fleet-stream accepts --until all_completed", async () => {
  const parsed = parseCliArgs(
    ["--data-dir", "/tmp/f", "--run-id", "1,2", "--until", "all_completed"],
    "/tmp",
  );
  assert(typeof parsed !== "string");
  assertEquals(parsed.until, "completed");
  assertEquals(parsed.runIds, [1, 2]);

  const testsGreen = makeGhRun(301, {
    name: "denext tests",
    status: "completed",
    conclusion: "success",
  });
  const runtimeGreen = makeGhRun(302, {
    name: "denext runtime",
    path: ".github/workflows/denext_runtime.yml",
    status: "completed",
    conclusion: "success",
  });
  const laufeyJobs = [
    makeGhJob(1, { name: "laufey / aarch64-apple-darwin" }),
    makeGhJob(2, { name: "laufey / x86_64-unknown-linux-gnu" }),
  ];

  const ready = evaluateGate(
    REPO,
    TIP,
    ["denext tests", "denext_runtime.yml"],
    [testsGreen, runtimeGreen],
    new Map([[302, laufeyJobs]]),
    { requiredJobs: ["laufey /"] },
  );
  assertEquals(ready.ready, true);
  assertEquals(ready.passed.length, 2);

  // Blocked when a required workflow is missing or another run failed.
  const failedTests = makeGhRun(300, {
    name: "denext tests",
    status: "completed",
    conclusion: "failure",
    created_at: ISO(NOW - 120_000),
  });
  const blocked = evaluateGate(
    REPO,
    TIP,
    ["denext tests", "missing-wf"],
    [testsGreen, failedTests],
    new Map(),
  );
  assertEquals(blocked.ready, false);
  assertEquals(blocked.failed.length, 1);
  assertEquals(blocked.missing, ["missing-wf"]);

  // Full CiTools.gateCheck call + tools/list registration.
  const { tools } = stubCi({
    [`/repos/${REPO}/actions/runs?head_sha=${TIP}&per_page=100`]: {
      workflow_runs: [testsGreen, runtimeGreen],
    },
    [`/repos/${REPO}/actions/runs/301/jobs?filter=latest&per_page=100&page=1`]: { jobs: [] },
    [`/repos/${REPO}/actions/runs/302/jobs?filter=latest&per_page=100&page=1`]: {
      jobs: laufeyJobs,
    },
  });
  const gate = await tools.gateCheck({
    repo: REPO,
    sha: TIP,
    workflows: ["denext tests", "denext runtime"],
    required_jobs: ["laufey /"],
  });
  assertEquals(gate.ready, true);

  const server = createCiMcp(tools);
  const list = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }, () => {});
  const names = (list?.result as { tools: { name: string }[] }).tools.map((t) => t.name);
  for (const expected of ["ci_cancel_superseded", "ci_diagnose", "ci_gate_check"]) {
    assert(names.includes(expected), `${expected} registered in CI_TOOLS`);
  }
  assertEquals(CI_TOOLS.length, names.length);
  server.close();
});

Deno.test("B-21: evaluateGate surfaces passed-with-active-rerun in in_progress and verdicts", () => {
  const passedRun = makeGhRun(401, {
    name: "denext tests",
    status: "completed",
    conclusion: "success",
    created_at: ISO(NOW - 600_000),
  });
  const activeRerun = makeGhRun(402, {
    name: "denext tests",
    status: "in_progress",
    conclusion: null,
    created_at: ISO(NOW - 60_000),
  });
  const res = evaluateGate(REPO, TIP, ["denext tests"], [passedRun, activeRerun], new Map());
  assertEquals(res.ready, false);
  assertEquals(res.passed.length, 1);
  assertEquals(res.passed[0].run_id, 401);
  assertEquals(res.passed[0].active_rerun_id, 402);
  assertEquals(res.in_progress.length, 1);
  assertEquals(res.in_progress[0].run_id, 402);
  assertEquals(res.in_progress[0].prior_passed_run_id, 401);
  assertEquals(res.verdicts.length, 1);
  assertEquals(res.verdicts[0].state, "passed-with-active-rerun");
  assertStringIncludes(res.blocking_reasons[0], "402");
});

Deno.test("AX-7: fleet_version reports running server identity and uptime", async () => {
  const dir = await Deno.makeTempDir({ prefix: "fleet_ver_" });
  try {
    const paths: FleetPaths = { dataDir: dir, hooksDir: null, healthFile: null };
    const srv = createFleetMcp(new FleetFiles(paths), { now: () => NOW, watch: false });
    const res = await srv.handle(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fleet_version" } },
      () => {},
    );
    const body = JSON.parse(
      (res?.result as { content: { text: string }[] }).content[0].text,
    );
    assertEquals(body.server, "fleet");
    assertEquals(typeof body.version, "string");
    assertEquals(typeof body.bundled, "boolean");
    assertEquals(body.uptime_s, 0);
    srv.abortAll();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
