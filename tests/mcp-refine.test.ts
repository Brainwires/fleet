// The agents' tools made fit for every session: compact, filtered listings (fleet_jobs /
// fleet_runs / fleet_events: repo globs, exclude_repo, owner, since, limits, verbose), a
// self-hosted job attributed to its scheduler slot (pool, host, runner) while GitHub lags, owner /
// repo filters on fleet_wait, the health transitions (lib/health-watch.ts: the rules, the
// de-duplication, the RECOVERED line) as Fleet logs them and as fleet_watch_health notifies them.
// Pure unit tests and temp folders: no network, no gh, no subprocess.

import { assert, assertEquals, assertFalse, assertStringIncludes, assertThrows } from "@std/assert";
import type { AgentJob, AgentPoolStart, AgentRun, AgentSnapshot } from "../lib/agent-snapshot.ts";
import { AGENT_SNAPSHOT_FILE, MACHINES_FILE } from "../lib/agent-files.ts";
import type { FleetEvent } from "../lib/events.ts";
import { parsePoolHealth } from "../lib/health.ts";
import {
  CAPACITY_PROBLEM_AFTER_MS,
  healthEvent,
  healthProblems,
  healthTransitions,
} from "../lib/health-watch.ts";
import { parseSlotJob } from "../lib/pool-state.ts";
import { repoGlob } from "../lib/repo-glob.ts";
import { createFleetService } from "../lib/service.ts";
import { createFleetMcp, FleetFiles, pathsFromArgs, TOOLS } from "../mcp/fleet-mcp.ts";
import {
  ArgError,
  attributeJob,
  eventsResult,
  jobsResult,
  type QueryContext,
  runsResult,
  sinceArg,
  statusResult,
  waitArgs,
  waitRunsFor,
  waitTrigger,
} from "../mcp/queries.ts";
import { fakeFetch, NOW, standardRoutes } from "./helpers.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

const ISO = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;

// ---- fixtures ----

const run = (id: number, over: Partial<AgentRun> = {}): AgentRun => ({
  repo: "Brainwires/denext",
  run_id: id,
  workflow: "CI",
  title: "a commit",
  branch: "development",
  sha: "abcdef1234567890abcd",
  event: "push",
  status: "in_progress",
  conclusion: null,
  attempt: 1,
  created_at: ISO(NOW - 10 * MIN),
  started_at: ISO(NOW - 9 * MIN),
  completed_at: null,
  html_url: `https://github.com/Brainwires/denext/actions/runs/${id}`,
  ...over,
});

const job = (id: number, runId: number, over: Partial<AgentJob> = {}): AgentJob => ({
  repo: "Brainwires/denext",
  run_id: runId,
  job_id: id,
  name: `job-${id}`,
  workflow: "CI",
  branch: "development",
  sha: "abcdef1234567890abcd",
  status: "in_progress",
  conclusion: null,
  created_at: ISO(NOW - 9 * MIN),
  started_at: ISO(NOW - 8 * MIN),
  completed_at: null,
  html_url: `https://github.com/Brainwires/denext/actions/runs/${runId}/job/${id}`,
  labels: ["self-hosted", "denext-linux-amd64"],
  runner_name: "denext-linux-amd64-1-1",
  pool: "linux-amd64",
  steps: [{ name: "Set up job", status: "completed", conclusion: "success" }],
  failed_step: null,
  failure_annotation: null,
  ...over,
});

const start = (state: string, over: Partial<AgentPoolStart> = {}): AgentPoolStart => ({
  state,
  code: state === "healthy" ? "idle" : "capacity",
  reason: "",
  detail: null,
  state_since: ISO(NOW - 20 * MIN),
  reason_since: ISO(NOW - 20 * MIN),
  slots: 1,
  busy: 0,
  free: 1,
  queued: 0,
  blocked_jobs: [],
  slot_states: [],
  ...over,
});

function snap(over: Partial<AgentSnapshot> = {}): AgentSnapshot {
  return {
    v: 1,
    updated_at: ISO(NOW - 10_000),
    written_at: ISO(NOW - 10_000),
    source: "poll",
    auth: "gh",
    poll: {
      ok: true,
      message: "",
      last_success_at: ISO(NOW - 10_000),
      interval_ms: 60_000,
      slow: null,
    },
    rate: null,
    hooks: { state: "live", last_delivery_at: ISO(NOW) },
    health: { state: "ok", checked_at: ISO(NOW - 60_000), message: "" },
    summary: { running: 1, queued: 0, severity: "ok", reasons: [] },
    pools: [],
    hosts: [],
    alerts: [],
    event_seq: 0,
    clock_offset_ms: 0,
    runs: [],
    jobs: [],
    ...over,
  };
}

const ev = (seq: number, over: Partial<FleetEvent> = {}): FleetEvent => ({
  seq,
  at: NOW - (100 - seq) * 1000,
  sev: "info",
  kind: "started",
  repo: "Brainwires/denext",
  workflow: "CI",
  job: `job-${seq}`,
  text: "started on linux-amd64",
  url: null,
  ...over,
});

/** A busy fleet: many jobs over several repos (the 88k-character answer that was unusable). */
function busy(): AgentSnapshot {
  const runs: AgentRun[] = [];
  const jobs: AgentJob[] = [];
  const repos = ["Brainwires/denext", "Brainwires/thalora-core", "Brainwires/thalora-web"];
  for (let r = 0; r < 30; r++) {
    const repo = repos[r % 3];
    const id = 1000 + r;
    runs.push(run(id, { repo, ...(r === 0 ? { owner: "agent-a", purpose: "pre-test" } : {}) }));
    for (let j = 0; j < 10; j++) {
      jobs.push(job(id * 100 + j, id, {
        repo,
        status: j < 6 ? "completed" : j < 8 ? "in_progress" : "queued",
        conclusion: j < 5 ? "success" : j === 5 ? "failure" : null,
        completed_at: j < 6 ? ISO(NOW - 2 * MIN) : null,
        failed_step: j === 5 ? "Run tests" : null,
        runner_name: j < 8 ? `denext-linux-amd64-${j}-1` : null,
        steps: Array.from({ length: 30 }, (_, k) => ({
          name: `step ${k} with a rather long name to make the record heavy`,
          status: "completed",
          conclusion: "success",
        })),
      }));
    }
  }
  return snap({ runs, jobs });
}

// ---- listings ----

Deno.test("fleet_jobs: a compact page by default, the full record only with verbose", () => {
  const s = busy();
  const full = JSON.stringify(jobsResult(s, NOW, { verbose: true, limit: 500 }));
  const page = jobsResult(s, NOW, {});
  assertEquals(page.total, 300);
  assertEquals(page.jobs.length, 50, "a sane default limit");
  assert(page.truncated);
  assertStringIncludes(String(page.hint), "250 more");
  const text = JSON.stringify(page);
  assert(text.length < 15_000, `compact page is ${text.length} characters`);
  assert(full.length > 10 * text.length, "the verbose record is the heavy one");
  const row = page.jobs[0] as Any;
  assertEquals(
    Object.keys(row).filter((k) => !["took_s", "finished_ago_s"].includes(k)).sort(),
    [
      "conclusion",
      "host",
      "job_id",
      "name",
      "owner",
      "pool",
      "repo",
      "run_id",
      "runner",
      "status",
    ],
  );
  assertFalse("steps" in row);
  assertFalse("html_url" in row);
  const running = jobsResult(s, NOW, { status: "in_progress", limit: 1 }).jobs[0] as Any;
  assertEquals(running.running_s, 8 * 60);
  const queued = jobsResult(s, NOW, { status: "queued", limit: 1 }).jobs[0] as Any;
  assertEquals(queued.queued_s, 9 * 60);
  const failed = jobsResult(s, NOW, { conclusion: "failed" });
  assertEquals(failed.total, 30);
  assertEquals((failed.jobs[0] as Any).failed_step, "Run tests");
});

Deno.test("fleet_jobs: filters by run_ids, repo globs, exclude_repo, status, pool, branch, since, owner", () => {
  const s = busy();
  const ids = (a: Record<string, unknown>) =>
    jobsResult(s, NOW, { limit: 500, ...a }).jobs.map((j) => j.job_id);
  assertEquals(jobsResult(s, NOW, { run_ids: [1000, 1001] }).total, 20);
  assertEquals(jobsResult(s, NOW, { repo: "Brainwires/thalora-*", limit: 500 }).total, 200);
  assertEquals(jobsResult(s, NOW, { repo: "thalora-*", limit: 500 }).total, 200);
  assertEquals(jobsResult(s, NOW, { repo: ["denext", "thalora-web"], limit: 500 }).total, 200);
  assertEquals(jobsResult(s, NOW, { exclude_repo: "Brainwires/thalora-*", limit: 500 }).total, 100);
  assertEquals(jobsResult(s, NOW, { status: "queued", limit: 500 }).total, 60);
  assertEquals(jobsResult(s, NOW, { status: "active", limit: 500 }).total, 120);
  assertEquals(jobsResult(s, NOW, { pool: "linux-amd64", limit: 500 }).total, 300);
  assertEquals(jobsResult(s, NOW, { branch: "main" }).total, 0);
  assertEquals(jobsResult(s, NOW, { owner: "agent-a" }).total, 10, "the snapshot's run owner");
  assertEquals(ids({ owner: "agent-a" }), ids({ run_ids: [1000] }));
  // since: only what changed in the window (finished 2 min ago, started 8 min ago, …).
  assertEquals(jobsResult(s, NOW, { since: "3m", limit: 500 }).total, 180);
  assertEquals(jobsResult(s, NOW, { since: ISO(NOW - MIN), limit: 500 }).total, 0);
  // An owner from the context (the ci ledger) counts the same.
  const ctx: QueryContext = { owners: new Map([[1001, "agent-b"]]) };
  assertEquals(jobsResult(s, NOW, { owner: "agent-b" }, ctx).total, 10);
  for (const bad of [{ since: "yesterday" }, { owner: "has space" }, { repo: 3 }]) {
    assertThrows(() => jobsResult(s, NOW, bad), ArgError);
  }
});

Deno.test("fleet_runs: compact rows with counts, filters, verbose for the full record", () => {
  const s = busy();
  const page = runsResult(s, NOW, {});
  assertEquals(page.runs.length, 30, "default limit 30");
  const r = page.runs[0] as Any;
  assertEquals(r.sha.length, 12);
  assertFalse("title" in r);
  assertFalse("html_url" in r);
  assertEquals(r.jobs.failed.length, 1);
  assertEquals(r.owner, "agent-a");
  assertEquals(r.age_s, 10 * 60);
  assertEquals(runsResult(s, NOW, { repo: "thalora-*" }).total, 20);
  assertEquals(runsResult(s, NOW, { exclude_repo: ["thalora-*"] }).total, 10);
  assertEquals(runsResult(s, NOW, { owner: "agent-a" }).runs.map((x) => x.run_id), [1000]);
  assertEquals(runsResult(s, NOW, { run_ids: [1003, 1004] }).total, 2);
  const v = runsResult(s, NOW, { verbose: true, limit: 1 }).runs[0] as Any;
  assertEquals(v.title, "a commit");
  assertStringIncludes(v.html_url, "/runs/1000");
  assertEquals(runsResult(s, NOW, { limit: 5 }).hint?.includes("25 more"), true);
});

Deno.test("repo patterns: globs on the name or owner/name, case-insensitive; empty repos never match", () => {
  assert(repoGlob("Brainwires/thalora-*", "brainwires/Thalora-core"));
  assert(repoGlob("thalora-*", "Brainwires/thalora-core"));
  assert(repoGlob("*-rs-*", "Brainwires/webrtc-rs-rtc"));
  assert(repoGlob("denext", "Brainwires/denext"));
  assertFalse(repoGlob("denext", "Brainwires/denext-docs"));
  assertFalse(repoGlob("Brainwires/thalora-*", "Other/thalora-core"));
  assertFalse(repoGlob("thal?ra", "Brainwires/thalora-x"));
  assertFalse(repoGlob("*", ""), "a pool line has no repo");
  assertFalse(repoGlob("a.b", "o/axb"), "dots are literal");
  assertEquals(sinceArg({ since: "2h" }, NOW), NOW - 2 * 3600_000);
  assertEquals(sinceArg({}, NOW), undefined);
});

// ---- attribution ----

Deno.test("attribution: a self-hosted job the scheduler's slot names gets its pool, host and runner while GitHub lags", () => {
  // GitHub has the job running but no runner yet: its label is shared by win-amd64 and
  // win-amd64-box, so the label guess says win-amd64. The slot file says win-box's slot 1 runs it.
  const lagging = job(7, 70, {
    labels: ["self-hosted", "denext-windows-x64"],
    runner_name: null,
    pool: "win-amd64",
  });
  const ctx: QueryContext = {
    slots: new Map([[7, { pool: "win-amd64-box", slot: 1, runner: "denext-win-amd64-box-1-17" }]]),
    poolHosts: new Map([["win-amd64-box", "win-box"], ["linux-amd64", "linux-box"]]),
  };
  const a = attributeJob(lagging, ctx);
  assertEquals(a, {
    pool: "win-amd64-box",
    runner: "denext-win-amd64-box-1-17",
    host: "win-box",
    slot: 1,
    attribution: "scheduler",
  });
  const s = snap({ runs: [run(70)], jobs: [lagging, job(8, 70)] });
  const row = jobsResult(s, NOW, { pool: "win-amd64-box" }, ctx).jobs as Any[];
  assertEquals(row.map((j) => [j.job_id, j.pool, j.host, j.runner, j.slot]), [
    [7, "win-amd64-box", "win-box", "denext-win-amd64-box-1-17", 1],
  ]);
  const verbose = jobsResult(s, NOW, { run_id: 70, verbose: true }, ctx).jobs as Any[];
  assertEquals(verbose[0].runner_name, "denext-win-amd64-box-1-17");
  assertEquals(verbose[0].attribution, "scheduler");
  assertEquals(verbose[1].host, "linux-box");
  // GitHub's name wins when it has one (the slot number only when the slot's runner agrees).
  const wins = attributeJob(
    job(7, 70, { runner_name: "denext-win-amd64-1-5", pool: "win-amd64" }),
    ctx,
  );
  assertEquals([wins.pool, wins.runner, wins.slot, wins.attribution], [
    "win-amd64",
    "denext-win-amd64-1-5",
    null,
    null,
  ]);
  // The slot names a job, but GitHub gave its runner another job (a shared label): not this one.
  const taken = new Map([["denext-win-amd64-box-1-17", 99]]);
  assertEquals(attributeJob(lagging, ctx, taken).attribution, "labels");
  assertEquals(
    attributeJob(lagging, ctx, new Map([["denext-win-amd64-box-1-17", 7]])).pool,
    "win-amd64-box",
  );
  // A queued job the scheduler launched a slot for isn't running there yet.
  assertEquals(attributeJob({ ...lagging, status: "queued" }, ctx).pool, "win-amd64");
  // No slot and no runner: the pool is only a label guess.
  assertEquals(attributeJob(job(9, 70, { runner_name: null }), {}).attribution, "labels");
  assertEquals(
    attributeJob(job(9, 70, { pool: "github", runner_name: null }), {}).attribution,
    null,
  );
  // A finished job is never re-attributed (its slot has moved on).
  assertEquals(
    attributeJob(job(7, 70, { status: "completed", runner_name: null, pool: "win-amd64" }), ctx)
      .pool,
    "win-amd64",
  );
});

Deno.test("slot files: the job line parses; junk doesn't", () => {
  assertEquals(parseSlotJob("repo=Brainwires/denext run=45202379517 job=137789073360"), {
    repo: "Brainwires/denext",
    runId: 45202379517,
    jobId: 137789073360,
  });
  for (const bad of [null, "", "repo=x run=1", "repo=../x run=1 job=2", "job=1 run=2", 7]) {
    assertEquals(parseSlotJob(bad), null);
  }
});

async function tempFleet() {
  const root = await Deno.makeTempDir();
  const paths = {
    dataDir: `${root}/data`,
    hooksDir: null,
    healthFile: `${root}/runners/health.json`,
    runnersDir: `${root}/runners`,
  };
  await Deno.mkdir(paths.dataDir);
  await Deno.mkdir(`${root}/runners/win-amd64-box/1`, { recursive: true });
  await Deno.mkdir(`${root}/runners/linux-amd64/2`, { recursive: true });
  return { root, paths };
}

async function writeSnap(dir: string, s: AgentSnapshot) {
  await Deno.writeTextFile(`${dir}/${AGENT_SNAPSHOT_FILE}.tmp`, JSON.stringify(s));
  await Deno.rename(`${dir}/${AGENT_SNAPSHOT_FILE}.tmp`, `${dir}/${AGENT_SNAPSHOT_FILE}`);
}

const call = (server: ReturnType<typeof createFleetMcp>, name: string, args: unknown) =>
  server.handle(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    () => {},
  ) as Promise<Any>;
const body = (r: Any) => JSON.parse(r.result.content[0].text);

Deno.test("server: fleet_jobs reads the slot files, pool-state.json, machines.json and the ci ledger", async () => {
  const { root, paths } = await tempFleet();
  try {
    const t = Date.now();
    const lagging = job(7, 70, {
      labels: ["self-hosted", "denext-windows-x64"],
      runner_name: null,
      pool: "win-amd64",
    });
    const viaState = job(8, 71, { runner_name: null, pool: "linux-amd64" });
    await writeSnap(
      paths.dataDir,
      snap({
        updated_at: ISO(t),
        written_at: ISO(t),
        pools: [
          { ...poolCard("win-amd64-box") },
          { ...poolCard("linux-amd64") },
        ],
        runs: [run(70), run(71)],
        jobs: [lagging, viaState],
      }),
    );
    // win-box's slot folder names job 7 and its runner (the scheduler's own files).
    const slot = `${paths.runnersDir}/win-amd64-box/1`;
    await Deno.writeTextFile(`${slot}/job`, "repo=Brainwires/denext run=70 job=7\n");
    await Deno.writeTextFile(`${slot}/runner`, "denext-win-amd64-box-1-1795447710\n");
    // linux-amd64's slot 2 is only in pool-state.json (no runner file readable for it).
    await Deno.writeTextFile(
      `${paths.runnersDir}/pool-state.json`,
      JSON.stringify({
        checked_at: t / 1000,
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
            slot_states: [{
              slot: 2,
              phase: "running",
              since: t / 1000,
              job: "repo=Brainwires/denext run=71 job=8",
            }],
          },
        },
      }),
    );
    await Deno.writeTextFile(
      `${paths.dataDir}/${MACHINES_FILE}`,
      JSON.stringify({
        v: 1,
        written_at: t / 1000,
        connected: true,
        machines: [
          { id: "win-box", name: "win-box (Windows PC)", pools: [{ pool: "win-amd64-box" }] },
          { id: "linux-box", name: "linux-box", pools: [{ pool: "linux-amd64" }] },
        ],
      }),
    );
    await Deno.writeTextFile(
      `${paths.runnersDir}/ci-audit.log`,
      JSON.stringify({
        v: 1,
        kind: "audit",
        at: t,
        op: "dispatch",
        ok: true,
        owner: "agent-z",
        purpose: "pre-test",
        repo: "Brainwires/denext",
        run_id: 71,
      }) + "\n",
    );
    const server = createFleetMcp(new FleetFiles(paths), { watch: false });
    const rows = body(await call(server, "fleet_jobs", { status: "in_progress" })).jobs;
    assertEquals(
      rows.map((j: Any) => [j.job_id, j.pool, j.host, j.runner, j.slot, j.attribution]),
      [
        [7, "win-amd64-box", "win-box", "denext-win-amd64-box-1-1795447710", 1, "scheduler"],
        [8, "linux-amd64", "linux-box", null, 2, "scheduler"],
      ],
    );
    // The ledger names run 71's owner: the owner filter finds it.
    const mine = body(await call(server, "fleet_jobs", { owner: "agent-z" })).jobs;
    assertEquals(mine.map((j: Any) => [j.job_id, j.owner]), [[8, "agent-z"]]);
    const runs = body(await call(server, "fleet_runs", { owner: "agent-z" })).runs;
    assertEquals(runs.map((r: Any) => r.run_id), [71]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

function poolCard(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    label: `denext-${id}`,
    state: "ok",
    reason: "",
    slots: 1,
    busy: 0,
    running: 0,
    queued: 0,
    state_since: null,
    oldest_queued_since: null,
    ...over,
  } as AgentSnapshot["pools"][number];
}

Deno.test("arguments: --runners-dir is read; the tools list the new filters and the health watch", () => {
  const p = pathsFromArgs(["--data-dir", "/d", "--runners-dir", "/r"]);
  assert(typeof p !== "string");
  assertEquals(p.runnersDir, "/r");
  const byName = new Map<string, (typeof TOOLS)[number]>(TOOLS.map((t) => [t.name, t]));
  for (const name of ["fleet_jobs", "fleet_runs", "fleet_events", "fleet_wait"]) {
    const props = (byName.get(name)!.inputSchema as Any).properties;
    for (const k of ["repo", "exclude_repo", "owner"]) assert(k in props, `${name} takes ${k}`);
  }
  for (const k of ["run_ids", "since", "verbose", "branch", "pool"]) {
    assert(k in (byName.get("fleet_jobs")!.inputSchema as Any).properties, `fleet_jobs ${k}`);
  }
  assert(byName.has("fleet_watch_health"));
  // Every tool says when to use it, and the listings and waits say never to poll gh.
  for (const t of TOOLS) assert(/USE (IT|THIS)|Use it/.test(t.description), `${t.name}: when`);
  for (const name of ["fleet_status", "fleet_jobs", "fleet_runs", "fleet_events", "fleet_wait"]) {
    assertStringIncludes(byName.get(name)!.description.toLowerCase(), "poll");
  }
});

// ---- events and waits ----

Deno.test("fleet_events: kinds (with problems and health), repo globs, exclude_repo, owner, pool", () => {
  const events = [
    ev(1),
    ev(2, { repo: "Brainwires/thalora-core", kind: "finished", sev: "bad", run_id: 5 }),
    ev(3, {
      repo: "",
      workflow: "pool mac-aarch64",
      kind: "health",
      sev: "warn",
      pool: "mac-aarch64",
    }),
    ev(4, {
      repo: "",
      workflow: "pool mac-aarch64",
      kind: "health",
      sev: "ok",
      pool: "mac-aarch64",
    }),
    ev(5, { kind: "action", owner: "agent-a", run_id: 9 }),
    ev(6, { kind: "finished", sev: "ok", run_id: 9 }),
  ];
  const seqs = (a: Record<string, unknown>, ctx: QueryContext = {}) =>
    eventsResult(snap(), events, NOW, { since_seq: 0, ...a }, ctx).events.map((e) => e.seq);
  assertEquals(seqs({ kinds: ["problems"] }), [2, 3, 4], "a health RECOVERED rides along");
  assertEquals(seqs({ kinds: ["health"] }), [3, 4]);
  assertEquals(seqs({ kinds: ["started", "problems"] }), [1, 2, 3, 4]);
  assertEquals(seqs({ repo: "thalora-*" }), [2]);
  assertEquals(seqs({ exclude_repo: "Brainwires/thalora-*" }), [1, 3, 4, 5, 6]);
  assertEquals(seqs({ pool: "mac-aarch64" }), [3, 4]);
  // owner: the line's own, else its run's (the context's ledger, or the snapshot's run).
  assertEquals(seqs({ owner: "agent-a" }), [5]);
  assertEquals(seqs({ owner: "agent-a" }, { owners: new Map([[9, "agent-a"]]) }), [5, 6]);
  assertEquals(
    eventsResult(snap({ runs: [run(9, { owner: "agent-a" })] }), events, NOW, {
      since_seq: 0,
      owner: "agent-a",
    }).events.map((e) => e.seq),
    [5, 6],
  );
  const many = Array.from({ length: 120 }, (_, i) => ev(i + 1));
  assertEquals(eventsResult(snap(), many, NOW, {}).events.length, 50, "default limit 50");
});

Deno.test("fleet_wait: owner / repo pick the runs; first_event narrows to them; idle refuses them", () => {
  assertThrows(() => waitArgs({ until: "any_failure" }), ArgError, "owner / repo");
  const w = waitArgs({ until: "any_failure", owner: "agent-a" });
  assertEquals(w.runIds, []);
  const s = snap({
    runs: [
      run(1, { owner: "agent-a" }),
      run(2, { owner: "agent-a", status: "completed", conclusion: "success" }),
      run(3, { owner: "agent-b" }),
      run(4, { repo: "Brainwires/thalora-core" }),
    ],
  });
  assertEquals(waitRunsFor(s, w), [1]);
  assertEquals(waitRunsFor(s, waitArgs({ until: "completed", repo: "thalora-*" })), [4]);
  assertEquals(
    waitRunsFor(s, waitArgs({ until: "completed", exclude_repo: "thalora-*" })),
    [1, 3],
  );
  assertEquals(waitRunsFor(s, w, { owners: new Map([[3, "agent-a"]]) }), [1, 3]);
  assertThrows(() => waitArgs({ until: "idle", owner: "agent-a" }), ArgError, "idle");
  // first_event: only events about the filter's work.
  const fe = waitArgs({ until: "first_event", repo: "thalora-*" });
  assertEquals(waitTrigger(s, [ev(1)], fe), null);
  assertEquals(waitTrigger(s, [ev(2, { repo: "Brainwires/thalora-core" })], fe), "event");
  const mine = waitArgs({ until: "first_event", owner: "agent-a" });
  assertEquals(waitTrigger(s, [ev(3, { run_id: 3 })], mine), null);
  assertEquals(waitTrigger(s, [ev(3, { run_id: 1 })], mine), "event");
});

Deno.test("server: fleet_wait with only an owner waits for that owner's active runs", async () => {
  const { root, paths } = await tempFleet();
  try {
    const t = Date.now();
    await writeSnap(
      paths.dataDir,
      snap({
        updated_at: ISO(t),
        written_at: ISO(t),
        runs: [run(1, { owner: "agent-a", status: "completed", conclusion: "failure" })],
        jobs: [job(10, 1, { status: "completed", conclusion: "failure" })],
      }),
    );
    const server = createFleetMcp(new FleetFiles(paths), { watch: false });
    const none = await call(server, "fleet_wait", { until: "any_failure", owner: "agent-a" });
    assert(none.result.isError, "no active run of that owner");
    assertStringIncludes(none.result.content[0].text, "no active run");
    // A later snapshot, as Fleet writes one: a newer written_at (the reader's cache keys on it;
    // the same time and file tick served the first snapshot again, a flake).
    await writeSnap(
      paths.dataDir,
      snap({
        updated_at: ISO(t + 1000),
        written_at: ISO(t + 1000),
        runs: [run(1, { owner: "agent-a" }), run(2, { owner: "agent-b" })],
        jobs: [
          job(10, 1, { status: "completed", conclusion: "failure" }),
          job(20, 2, { status: "completed", conclusion: "failure" }),
        ],
      }),
    );
    const r = body(
      await call(server, "fleet_wait", { until: "any_failure", owner: "agent-a", timeout_s: 1 }),
    );
    assertEquals(r.triggered, "failure");
    assertEquals(r.run_ids, [1]);
    assertEquals(r.failed_jobs.map((j: Any) => j.job_id), [10]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// ---- health ----

Deno.test("health rules: down / unhealthy / paused / disk always; capacity only after 15 min of waiting; busy never", () => {
  const host = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    label: null,
    ok: true,
    paused: false,
    reason: "",
    slots: 1,
    busy: 0,
    since: null,
    ...over,
  });
  const queuedAt = (ago: number) => [{
    repo: "Brainwires/denext",
    run_id: 1,
    job_id: 2,
    name: "j",
    queued_at: ISO(NOW - ago),
  }];
  const s = snap({
    hosts: [
      host("down", {
        start: start("down", { code: "host-unreachable", reason: "win-box unreachable" }),
      }),
      host("sick", { ok: false, reason: "launcher failing: 2 setup failures" }),
      host("paused", { ok: false, reason: "paused by pause-pool.sh (288 s left)" }),
      host("disk", {
        start: start("blocked", { code: "disk", reason: "disk 12 GB < 20 needed", queued: 0 }),
      }),
      host("vm-short", {
        start: start("blocked", {
          code: "vm-limit",
          reason: "VM limit 2 on the mac-box reached",
          queued: 1,
          blocked_jobs: queuedAt(5 * MIN),
        }),
      }),
      host("vm-long", {
        start: start("blocked", {
          code: "intel-hold",
          reason: "the laptop VM is held back while an Intel macOS job is queued or running",
          queued: 1,
          blocked_jobs: queuedAt(CAPACITY_PROBLEM_AFTER_MS + MIN),
        }),
      }),
      host("busy", { start: start("degraded", { code: "capacity", queued: 3, busy: 1 }) }),
      host("fine", { start: start("healthy") }),
    ],
  });
  const ps = healthProblems(s, NOW);
  assertEquals(ps.map((p) => [p.key, p.sev, p.sig]), [
    ["pool down", "bad", "down|host-unreachable"],
    ["pool sick", "bad", "unhealthy|launcher failing: # setup failures"],
    ["pool disk", "warn", "blocked|disk"],
    ["pool paused", "warn", "paused"],
    ["pool vm-long", "warn", "blocked|intel-hold"],
  ]);
  assertStringIncludes(ps.find((p) => p.key === "pool vm-long")!.text, "jobs waiting 16 min");
  // Fleet-wide: failing polls, an unreadable pool-health variable, a stale snapshot (MCP side).
  const fleet = healthProblems(
    snap({
      poll: {
        ok: false,
        message: "HTTP 502",
        last_success_at: ISO(NOW - 9 * MIN),
        interval_ms: 60_000,
        slow: null,
        stale: true,
      },
      health: { state: "stale", checked_at: ISO(NOW - 40 * MIN), message: "40 min old" },
    }),
    NOW,
    { stale: "Fleet may not be running" },
  );
  assertEquals(fleet.map((p) => p.key), ["polls", "snapshot", "pool-health"]);
  // The scheduler's file read at the call overrides the snapshot's word.
  const fresh = healthProblems(s, NOW, { starts: { down: start("healthy") } });
  assertFalse(fresh.some((p) => p.key === "pool down"));
  assertEquals(healthProblems(null, NOW), []);
});

Deno.test("health transitions: one event per change, numbers don't count, RECOVERED when it clears", () => {
  const blocked = (min: number, code = "vm-limit") =>
    healthProblems(
      snap({
        hosts: [{
          id: "mac-aarch64",
          label: null,
          ok: true,
          paused: false,
          reason: "",
          slots: 2,
          busy: 1,
          since: null,
          start: start("blocked", {
            code,
            reason: `blocked for ${min} min`,
            queued: 2,
            blocked_jobs: [{
              repo: "o/r",
              run_id: 1,
              job_id: 2,
              name: "j",
              queued_at: ISO(NOW - min * MIN),
            }],
          }),
        }],
      }),
      NOW,
    );
  let memo = {};
  let step = healthTransitions(memo, blocked(16), NOW);
  assertEquals(step.transitions.map((t) => [t.outcome, t.key]), [["raised", "pool mac-aarch64"]]);
  memo = step.next;
  step = healthTransitions(memo, blocked(17), NOW + MIN);
  assertEquals(step.transitions, [], "a changing wait-minutes number is the same problem");
  memo = step.next;
  step = healthTransitions(memo, blocked(18, "ram"), NOW + 2 * MIN);
  assertEquals(step.transitions.map((t) => t.outcome), ["changed"]);
  memo = step.next;
  // A capacity block that clears is held a minute (it flips back while VMs boot): nothing yet,
  step = healthTransitions(memo, [], NOW + 10 * MIN);
  assertEquals(step.transitions, [], "a cleared capacity block is held before its RECOVERED");
  memo = step.next;
  // and back within the hold: still nothing (the flap is suppressed),
  step = healthTransitions(memo, blocked(19, "ram"), NOW + 10 * MIN + 20_000);
  assertEquals(step.transitions, [], "back within the hold: no event");
  memo = step.next;
  step = healthTransitions(memo, [], NOW + 11 * MIN);
  assertEquals(step.transitions, []);
  memo = step.next;
  // then gone for the whole hold: RECOVERED, timed to when it first went.
  step = healthTransitions(memo, [], NOW + 12 * MIN + 1000);
  assertEquals(step.transitions.map((t) => [t.outcome, t.sev, t.pool]), [
    ["recovered", "ok", "mac-aarch64"],
  ]);
  // timed from its last change (NOW + 2 min) to when it went for good (NOW + 11 min)
  assertEquals(step.transitions[0].lasted_ms, 9 * MIN);
  const e = healthEvent(step.transitions[0], NOW + 10 * MIN);
  assertEquals([e.kind, e.sev, e.workflow, e.pool, e.repo], [
    "health",
    "ok",
    "pool mac-aarch64",
    "mac-aarch64",
    "",
  ]);
  assertStringIncludes(e.text, "RECOVERED pool mac-aarch64 (was blocked: ");
  const raised = healthEvent(
    healthTransitions({}, blocked(16), NOW).transitions[0],
    NOW,
  );
  assertEquals([raised.sev, raised.text.startsWith("HEALTH pool mac-aarch64: blocked: ")], [
    "warn",
    true,
  ]);
});

Deno.test("Fleet logs health transitions once each, with RECOVERED, never at the seed", async () => {
  const routes = standardRoutes();
  const { fetch } = fakeFetch(routes);
  let t = NOW;
  let bad = false;
  const journal: FleetEvent[] = [];
  const svc = createFleetService({
    ghToken: () => Promise.resolve("gho_" + "b".repeat(36)),
    secrets: {
      get: () => Promise.resolve(null),
      set: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    },
    fetch,
    now: () => t,
    notify: () => {},
    load: () => Promise.resolve(null),
    save: () => Promise.resolve(),
    saveAgentSnapshot: () => Promise.resolve(),
    appendJournal: (e) => Promise.resolve(void journal.push(...e)),
    localHealth: (v) =>
      Promise.resolve(
        bad ? { state: "invalid" as const, message: "pool health is not JSON" } : v,
      ),
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  try {
    await svc.start();
    const health = () => journal.filter((e) => e.kind === "health");
    assertEquals(health(), [], "the first pass only records");
    bad = true;
    t += MIN;
    await svc.refresh();
    assertEquals(health().map((e) => [e.sev, e.workflow, e.text]), [
      ["warn", "fleet", "HEALTH fleet pool-health: pool health invalid: pool health is not JSON"],
    ]);
    t += MIN;
    await svc.refresh();
    assertEquals(health().length, 1, "still raised: not logged again");
    bad = false;
    t += MIN;
    await svc.refresh();
    assertEquals(health().map((e) => e.sev), ["warn", "ok"]);
    assertStringIncludes(health()[1].text, "RECOVERED fleet pool-health");
  } finally {
    svc.stop();
  }
});

Deno.test("fleet_status: names the health problems now", () => {
  const s = snap({
    hosts: [{
      id: "win-amd64",
      label: null,
      ok: true,
      paused: true,
      reason: "paused by hand",
      slots: 1,
      busy: 0,
      since: null,
    }],
  });
  const r = statusResult(s, NOW, { watchdog: null, hooksSpoolAt: null }) as Any;
  assertEquals(r.health_problems, [{
    key: "pool win-amd64",
    sev: "warn",
    text: "paused: paused by hand",
  }]);
  void parsePoolHealth;
});

// ---- fleet_watch_health over the server ----

Deno.test("server: fleet_watch_health answers the problems now, then one notification per transition", async () => {
  const root = await Deno.makeTempDir();
  try {
    const paths = { dataDir: root, hooksDir: null, healthFile: null };
    const t0 = Date.now();
    const hostOf = (over: Record<string, unknown>) => ({
      id: "mac-aarch64",
      label: null,
      ok: true,
      paused: false,
      reason: "",
      slots: 2,
      busy: 0,
      since: null,
      ...over,
    });
    const write = (over: Partial<AgentSnapshot>) =>
      writeSnap(root, snap({ updated_at: ISO(Date.now()), written_at: ISO(Date.now()), ...over }));
    await write({ hosts: [hostOf({ paused: true, reason: "paused by hand" })] });
    const server = createFleetMcp(new FleetFiles(paths), { watch: false, pollMs: 15 });
    const sent: Any[] = [];
    const r = await server.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "fleet_watch_health", arguments: {} },
      },
      (m) => sent.push(m),
    ) as Any;
    const answer = body(r);
    assertStringIncludes(answer.watch_id, "health-");
    assertEquals(answer.current.map((p: Any) => p.key), ["pool mac-aarch64"]);
    assertEquals(server.healthWatches().length, 1);
    const notes = () => sent.filter((m) => m.method === "notifications/message");
    const until = async (n: number) => {
      const deadline = Date.now() + 3000;
      while (notes().length < n) {
        if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(sent)}`);
        await new Promise((res) => setTimeout(res, 10));
      }
    };
    // The same problem rewritten (another reason text, same state): nothing.
    await write({ hosts: [hostOf({ paused: true, reason: "paused by hand (5 min left)" })] });
    await new Promise((res) => setTimeout(res, 100));
    assertEquals(notes().length, 0);
    // Down: a change.
    await write({
      hosts: [
        hostOf({ start: start("down", { code: "host-unreachable", reason: "mac-box down" }) }),
      ],
    });
    await until(1);
    assertEquals(notes()[0].params.level, "error");
    assertEquals(
      [notes()[0].params.data.outcome, notes()[0].params.data.key],
      ["changed", "pool mac-aarch64"],
    );
    // Healthy: RECOVERED.
    await write({ hosts: [hostOf({ start: start("healthy") })] });
    await until(2);
    assertEquals(notes()[1].params.level, "notice");
    assertEquals(notes()[1].params.data.outcome, "recovered");
    assertStringIncludes(notes()[1].params.data.was, "down: mac-box down");
    assert(Date.now() - t0 < 10_000);
    // Arguments are checked.
    const bad = await call(server, "fleet_watch_health", { pools: ["nope"] });
    assert(bad.result.isError);
    server.abortAll();
    assertEquals(server.healthWatches().length, 0);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("health: an episode is timed from when it is first seen, not the pool's old state change", () => {
  const now = Date.parse("2026-11-23T19:07:33Z");
  const stale = now - 18 * 3600_000; // the pool's scheduler state changed 18 h ago
  const problem = {
    key: "pool linux-amd64",
    pool: "linux-amd64",
    sev: "bad" as const,
    sig: "unhealthy:unreachable",
    text: "unhealthy: linux-box unreachable",
    since: stale,
  };
  const raised = healthTransitions({}, [problem], now);
  const later = now + 3 * 60_000;
  const cleared = healthTransitions(raised.next, [], later);
  const rec = cleared.transitions.find((t) => t.outcome === "recovered");
  assertEquals(rec?.lasted_ms, 3 * 60_000);
  // a source time from just before this pass is kept
  const fresh = { ...problem, since: now - 60_000 };
  const r2 = healthTransitions({}, [fresh], now);
  assertEquals(healthTransitions(r2.next, [], later).transitions[0].lasted_ms, 4 * 60_000);
});
