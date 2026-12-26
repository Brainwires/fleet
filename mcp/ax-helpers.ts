// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Pure AX (Agent Experience) helpers shared by the `fleet` and `ci` MCP servers:
// - Critical-path ETA across a run's active jobs (`runEta`)
// - Queue-blocker attribution with superseded-run detection (`queueBlockersForRun`)
// - Historical flake scoring from `fleet-history.json` (`flakeHintForJob`)
// - Compiler & test failure diagnostic extraction and cross-leg clustering (`extractDiagnostics`, `clusterFailures`)
// - Release-gate readiness evaluation (`evaluateGate`)

import {
  type AgentJob,
  type AgentRun,
  type AgentSnapshot,
  capText,
} from "../lib/agent-snapshot.ts";
import type { GhJob, GhRun } from "../lib/github-types.ts";
import type { HistoryDoc, JobRecord } from "../lib/history.ts";
import { githubFamily, jobFailed } from "./ci-guards.ts";

/** Job failure conclusions. */
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);

/** Passed / non-actionable conclusions that can be omitted in compact views. */
export const PASSED_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

/** A job's effective pool/family key for contention attribution (e.g. `github/macos`, `mac-x64`). */
export function contentionKey(pool: string | null, labels: readonly string[]): string | null {
  if (!pool) return null;
  if (pool === "github") return `github/${githubFamily(labels)}`;
  return pool;
}

const parseMs = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

/** Remaining seconds for one active job, given its estimate and start time. */
function remainingSeconds(
  status: string,
  startedAt: string | null | undefined,
  estimateMs: number | null | undefined,
  now: number,
): number | null {
  if (typeof estimateMs !== "number" || !Number.isFinite(estimateMs) || estimateMs <= 0) {
    return null;
  }
  const estS = Math.round(estimateMs / 1000);
  if (status !== "in_progress") return estS;
  const started = parseMs(startedAt);
  if (started === null) return estS;
  const elapsed = Math.max(0, Math.round((now - started) / 1000));
  return Math.max(30, estS - elapsed);
}

/** Critical-path ETA across a run's active jobs (in seconds), plus the longest remaining job. */
export function runEta(
  jobs: readonly Pick<AgentJob, "name" | "status" | "started_at" | "estimate_ms">[],
  now: number,
): { eta_s: number | null; longest_job: string | null } {
  let best = -1;
  let longest: string | null = null;
  for (const j of jobs) {
    if (j.status === "completed") continue;
    const rem = remainingSeconds(j.status, j.started_at, j.estimate_ms, now);
    if (rem !== null && rem > best) {
      best = rem;
      longest = capText(j.name, 120);
    }
  }
  return best >= 0 ? { eta_s: best, longest_job: longest } : { eta_s: null, longest_job: null };
}

/** One active run holding slots on a pool/family that another run's queued jobs are waiting on. */
export interface QueueBlocker {
  readonly run_id: number;
  readonly repo: string;
  readonly workflow: string;
  readonly branch: string;
  readonly sha: string;
  readonly event: string;
  readonly pool: string;
  readonly jobs_holding: number;
  readonly failed_jobs: number;
  readonly est_remaining_s: number | null;
  readonly superseded: boolean;
  readonly superseded_by: number | null;
}

/**
 * Find the newest run in `runs` of the same `(repo, workflow, branch)` at a DIFFERENT commit
 * created after `run`, or `null` when `run` is not superseded in the snapshot.
 */
export function supersedingRunIn(
  run: Pick<AgentRun, "run_id" | "repo" | "workflow" | "branch" | "sha" | "created_at">,
  runs: readonly AgentRun[],
): AgentRun | null {
  const runCreated = parseMs(run.created_at) ?? 0;
  let best: AgentRun | null = null;
  let bestCreated = runCreated;
  for (const cand of runs) {
    if (cand.run_id === run.run_id) continue;
    if (cand.repo !== run.repo || cand.workflow !== run.workflow || cand.branch !== run.branch) {
      continue;
    }
    if (cand.sha === run.sha) continue;
    const t = parseMs(cand.created_at) ?? 0;
    if (t > bestCreated) {
      bestCreated = t;
      best = cand;
    }
  }
  return best;
}

/**
 * Attribute why `runId` has queued jobs: list other active runs currently holding slots on the
 * same pools/GitHub families, ordered by superseded-first then remaining time, capped at 10.
 */
export function queueBlockersForRun(
  snap: AgentSnapshot | null,
  runId: number,
  now: number,
): QueueBlocker[] {
  if (!snap) return [];
  const needed = new Set<string>();
  for (const j of snap.jobs) {
    if (j.run_id !== runId || j.status === "completed" || j.status === "in_progress") continue;
    const key = contentionKey(j.pool, j.labels);
    if (key) needed.add(key);
  }
  if (needed.size === 0) return [];

  const runById = new Map(snap.runs.map((r) => [r.run_id, r]));
  const failedCount = new Map<number, number>();
  for (const j of snap.jobs) {
    if (j.conclusion && FAILED_CONCLUSIONS.has(j.conclusion)) {
      failedCount.set(j.run_id, (failedCount.get(j.run_id) ?? 0) + 1);
    }
  }

  // Group holding jobs by (otherRunId, contentionKey).
  const groups = new Map<string, {
    runId: number;
    pool: string;
    holding: number;
    maxRem: number | null;
  }>();
  for (const j of snap.jobs) {
    if (j.run_id === runId || j.status !== "in_progress") continue;
    const key = contentionKey(j.pool, j.labels);
    if (!key || !needed.has(key)) continue;
    const gk = `${j.run_id}\u0000${key}`;
    const g = groups.get(gk) ?? { runId: j.run_id, pool: key, holding: 0, maxRem: null };
    g.holding++;
    const rem = remainingSeconds(j.status, j.started_at, j.estimate_ms, now);
    if (rem !== null && (g.maxRem === null || rem > g.maxRem)) g.maxRem = rem;
    groups.set(gk, g);
  }

  const out: QueueBlocker[] = [];
  for (const g of groups.values()) {
    const r = runById.get(g.runId);
    if (!r) continue;
    const newer = supersedingRunIn(r, snap.runs);
    out.push({
      run_id: r.run_id,
      repo: r.repo,
      workflow: capText(r.workflow, 120),
      branch: capText(r.branch, 120),
      sha: r.sha.slice(0, 12),
      event: r.event,
      pool: g.pool,
      jobs_holding: g.holding,
      failed_jobs: failedCount.get(r.run_id) ?? 0,
      est_remaining_s: g.maxRem,
      superseded: newer !== null,
      superseded_by: newer?.run_id ?? null,
    });
  }
  out.sort((a, b) =>
    Number(b.superseded) - Number(a.superseded) ||
    (b.est_remaining_s ?? -1) - (a.est_remaining_s ?? -1) ||
    b.jobs_holding - a.jobs_holding
  );
  return out.slice(0, 10);
}

// ---- Historical flake scoring ----

const FLAKE_WINDOW_MS = 14 * 24 * 60 * 60_000;

/** Historical flake signal for one failed job, computed from `fleet-history.json`. */
export interface FlakeHint {
  readonly likely_flake: boolean;
  readonly recent_failures: number;
  readonly recent_passes: number;
  readonly same_run_flake: boolean;
  readonly flake_rate: number;
  readonly note: string;
}

/**
 * Score whether `(repo, workflow, jobName)` looks like a recurring flake based on Fleet's
 * 14-day finished-job history (`HistoryDoc.jobs`). Returns `null` when history has too few
 * samples (or no passes at all alongside failures).
 */
export function flakeHintForJob(
  history: HistoryDoc | null,
  repo: string,
  workflow: string,
  jobName: string,
  now: number,
  currentRunId?: number,
): FlakeHint | null {
  if (!history || typeof history.jobs !== "object" || history.jobs === null) return null;
  const cutoff = now - FLAKE_WINDOW_MS;
  const seenJobIds = new Set<number>();
  let failures = 0;
  let passes = 0;
  const byRun = new Map<number, { pass: boolean; fail: boolean }>();

  for (const list of Object.values(history.jobs)) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const rec = raw as Partial<JobRecord>;
      if (
        typeof rec.id !== "number" || seenJobIds.has(rec.id) ||
        rec.repo !== repo || rec.name !== jobName ||
        (workflow && rec.workflow && rec.workflow !== workflow) ||
        typeof rec.completed !== "number" || rec.completed < cutoff
      ) continue;
      seenJobIds.add(rec.id);
      const isPass = rec.conclusion === "success";
      const isFail = typeof rec.conclusion === "string" && FAILED_CONCLUSIONS.has(rec.conclusion);
      if (!isPass && !isFail) continue;
      if (isPass) passes++;
      else failures++;
      if (typeof rec.runId === "number" && rec.runId !== currentRunId) {
        const entry = byRun.get(rec.runId) ?? { pass: false, fail: false };
        if (isPass) entry.pass = true;
        if (isFail) entry.fail = true;
        byRun.set(rec.runId, entry);
      }
    }
  }

  const total = failures + passes;
  if (total < 3 || failures === 0 || passes === 0) return null;
  const sameRunFlake = [...byRun.values()].some((r) => r.pass && r.fail);
  const flakeRate = Math.round((failures / total) * 100) / 100;
  const likelyFlake = sameRunFlake || (failures >= 2 && passes >= 2 && flakeRate <= 0.5);
  if (!likelyFlake) return null;
  const note = sameRunFlake
    ? `failed ${failures}x and passed ${passes}x in last 14d (including pass+fail on same run — likely flake)`
    : `failed ${failures}x and passed ${passes}x in last 14d (${
      Math.round(flakeRate * 100)
    }% fail rate — likely flake)`;
  return {
    likely_flake: true,
    recent_failures: failures,
    recent_passes: passes,
    same_run_flake: sameRunFlake,
    flake_rate: flakeRate,
    note,
  };
}

// ---- Failure diagnostic extraction & cross-leg clustering ----

/** Compiler, linker, and test-runner error patterns (ordered by specificity). */
const DIAG_PATTERNS: readonly RegExp[] = [
  /^error\[[A-Z]\d+\]:/,
  /^error: (?:could not compile|linking with|aborting due to|.*)/,
  /^TS\d+ \[ERROR\]:/,
  /:\s*(?:fatal )?error C\d+:/,
  /^(?:clang|gcc|ld|lld)(?:\+\+)?:\s*error:/i,
  /^thread '.*' panicked at /,
  /^panicked at /,
  /^(?:AssertionError|TypeError|ReferenceError|RangeError|SyntaxError|Error):/,
  /^##\[error\]/,
  /^FAIL\s+\S+/,
  /^FAILED \| /,
];

/** Extract high-signal error lines from a stripped/redacted job log (up to `maxLines`). */
export function extractDiagnostics(lines: readonly string[], maxLines = 12): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length && out.length < maxLines; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (!DIAG_PATTERNS.some((re) => re.test(trimmed))) continue;
    // Skip generic trailing noise when we already have specific errors.
    if (trimmed === "##[error]Process completed with exit code 1." && out.length > 0) continue;
    const capped = capText(trimmed, 240);
    if (seen.has(capped)) continue;
    seen.add(capped);
    out.push(capped);
    // Include one immediate location/cause line right under Rust/TS/panic diagnostics.
    const next = lines[i + 1]?.trim() ?? "";
    if (
      out.length < maxLines && next &&
      (/^(?:-->|at |note:|help:|\s*\d+\s*\|)/.test(next) || /:[0-9]+:[0-9]+/.test(next))
    ) {
      const nextCap = capText(next, 240);
      if (!seen.has(nextCap)) {
        seen.add(nextCap);
        out.push(nextCap);
      }
    }
  }
  return out;
}

/** Normalize a diagnostic line into a stable cross-OS cluster key. */
function diagnosticFingerprint(line: string): string {
  return line
    .replaceAll("\\", "/")
    .replace(/(?:\/Users\/runner|\/home\/runner|D:\\a|C:\\actions-runner)\/[^\s:]+/g, "<work>")
    .replace(/\b[0-9a-f]{7,40}\b/g, "<sha>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|µs|us|s)\b/g, "<dur>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
}

/** Input for one failed job handed to `clusterFailures`. */
export interface FailedJobDiag {
  readonly job_id: number;
  readonly name: string;
  readonly failed_step: string | null;
  readonly annotations: readonly { message: string }[];
  readonly diagnostics: readonly string[];
  readonly failed_tests: readonly string[];
  readonly flake_hint: FlakeHint | null;
}

/** One deduplicated failure cluster across 1+ failed jobs. */
export interface FailureCluster {
  readonly signature: string;
  readonly count: number;
  readonly jobs: readonly {
    job_id: number;
    name: string;
    failed_step: string | null;
    flake_hint?: FlakeHint;
  }[];
  readonly sample: readonly string[];
  readonly failed_tests: readonly string[];
}

/** Group failed jobs with identical root-cause diagnostics into compact clusters. */
export function clusterFailures(entries: readonly FailedJobDiag[]): FailureCluster[] {
  const map = new Map<string, {
    signature: string;
    jobs: { job_id: number; name: string; failed_step: string | null; flake_hint?: FlakeHint }[];
    sample: string[];
    tests: Set<string>;
  }>();

  for (const e of entries) {
    const primary = e.diagnostics[0] ??
      e.annotations[0]?.message ??
      (e.failed_tests[0] ? `test failed: ${e.failed_tests[0]}` : null) ??
      (e.failed_step ? `step failed: ${e.failed_step}` : "job failed");
    const fp = diagnosticFingerprint(primary);
    let cluster = map.get(fp);
    if (!cluster) {
      cluster = {
        signature: capText(primary, 200),
        jobs: [],
        sample: e.diagnostics.length
          ? [...e.diagnostics.slice(0, 8)]
          : e.annotations.map((a) => capText(a.message, 200)).slice(0, 5),
        tests: new Set(),
      };
      map.set(fp, cluster);
    }
    cluster.jobs.push({
      job_id: e.job_id,
      name: e.name,
      failed_step: e.failed_step,
      ...(e.flake_hint ? { flake_hint: e.flake_hint } : {}),
    });
    for (const t of e.failed_tests) if (cluster.tests.size < 30) cluster.tests.add(t);
  }

  return [...map.values()]
    .sort((a, b) => b.jobs.length - a.jobs.length)
    .map((c) => ({
      signature: c.signature,
      count: c.jobs.length,
      jobs: c.jobs,
      sample: c.sample,
      failed_tests: [...c.tests],
    }));
}

// ---- Release-gate verification ----

/** One workflow's status inside `ci_gate_check`. */
export interface GateWorkflowStatus {
  readonly workflow: string;
  readonly run_id: number | null;
  readonly status: string;
  readonly conclusion: string | null;
  readonly html_url: string | null;
  /** Set on a `passed` entry when a newer rerun of the same workflow is still active on this SHA. */
  readonly active_rerun_id?: number;
  /** Set on an `in_progress` entry when an earlier run of this workflow already passed on this SHA. */
  readonly prior_passed_run_id?: number;
}

/** Explicit discriminated verdict for one required workflow in `evaluateGate`. */
export type GateWorkflowVerdict =
  | { readonly state: "missing"; readonly workflow: string }
  | { readonly state: "failed"; readonly workflow: string; readonly run: GateWorkflowStatus }
  | { readonly state: "in-progress"; readonly workflow: string; readonly run: GateWorkflowStatus }
  | { readonly state: "passed"; readonly workflow: string; readonly run: GateWorkflowStatus }
  | {
    readonly state: "passed-with-active-rerun";
    readonly workflow: string;
    readonly passed: GateWorkflowStatus;
    readonly active: GateWorkflowStatus;
  };

/** Result of `evaluateGate`. */
export interface GateCheckResult {
  readonly ready: boolean;
  readonly repo: string;
  readonly sha: string;
  readonly passed: readonly GateWorkflowStatus[];
  readonly in_progress: readonly GateWorkflowStatus[];
  readonly failed: readonly GateWorkflowStatus[];
  readonly missing: readonly string[];
  readonly verdicts: readonly GateWorkflowVerdict[];
  readonly required_jobs_missing?: readonly string[];
  readonly blocking_reasons: readonly string[];
}

function matchesWorkflowQuery(run: GhRun, query: string): boolean {
  const q = query.trim().toLowerCase();
  const name = (run.name ?? "").trim().toLowerCase();
  const path = (run.path ?? "").trim().toLowerCase();
  const file = path.split("/").pop() ?? "";
  return name === q || path === q || file === q;
}

/**
 * Evaluate whether `sha` satisfies every workflow in `workflows` (plus optional `requiredJobs`
 * prefixes/exact names and `requireNoFailures`).
 */
export function evaluateGate(
  repo: string,
  sha: string,
  workflows: readonly string[],
  runs: readonly GhRun[],
  jobsByRun: ReadonlyMap<number, readonly GhJob[]>,
  opts: { requireNoFailures?: boolean; requiredJobs?: readonly string[] } = {},
): GateCheckResult {
  const requireNoFailures = opts.requireNoFailures !== false;
  const passed: GateWorkflowStatus[] = [];
  const inProgress: GateWorkflowStatus[] = [];
  const failed: GateWorkflowStatus[] = [];
  const missing: string[] = [];
  const verdicts: GateWorkflowVerdict[] = [];
  const reasons: string[] = [];

  const toStatus = (wf: string, r: GhRun, fallbackStatus: string): GateWorkflowStatus => ({
    workflow: wf,
    run_id: r.id,
    status: r.status ?? fallbackStatus,
    conclusion: r.conclusion ?? null,
    html_url: r.html_url,
  });

  for (const wf of workflows) {
    const matching = runs
      .filter((r) => matchesWorkflowQuery(r, wf))
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    if (matching.length === 0) {
      missing.push(wf);
      verdicts.push({ state: "missing", workflow: wf });
      reasons.push(`missing workflow run: ${wf}`);
      continue;
    }
    const anyFailed = matching.find((r) =>
      r.status === "completed" && typeof r.conclusion === "string" &&
      FAILED_CONCLUSIONS.has(r.conclusion)
    );
    const anyPassed = matching.find((r) => r.status === "completed" && r.conclusion === "success");
    const active = matching.find((r) => r.status !== "completed");

    if (requireNoFailures && anyFailed) {
      const run = toStatus(wf, anyFailed, "unknown");
      failed.push(run);
      verdicts.push({ state: "failed", workflow: wf, run });
      reasons.push(`${wf} has failed run ${anyFailed.id} (${anyFailed.conclusion})`);
      continue;
    }
    if (active && !anyPassed) {
      const run = toStatus(wf, active, "unknown");
      inProgress.push(run);
      verdicts.push({ state: "in-progress", workflow: wf, run });
      reasons.push(`${wf} still ${active.status} (run ${active.id})`);
      continue;
    }
    if (anyPassed && active) {
      const passedStatus: GateWorkflowStatus = {
        ...toStatus(wf, anyPassed, "completed"),
        active_rerun_id: active.id,
      };
      const activeStatus: GateWorkflowStatus = {
        ...toStatus(wf, active, "unknown"),
        prior_passed_run_id: anyPassed.id,
      };
      passed.push(passedStatus);
      inProgress.push(activeStatus);
      verdicts.push({
        state: "passed-with-active-rerun",
        workflow: wf,
        passed: passedStatus,
        active: activeStatus,
      });
      reasons.push(`${wf} still has active run ${active.id} (prior passed run ${anyPassed.id})`);
      continue;
    }
    if (anyPassed) {
      const run = toStatus(wf, anyPassed, "completed");
      passed.push(run);
      verdicts.push({ state: "passed", workflow: wf, run });
      continue;
    }
    const latest = matching[0];
    const run = toStatus(wf, latest, "unknown");
    failed.push(run);
    verdicts.push({ state: "failed", workflow: wf, run });
    reasons.push(`${wf} ended with ${latest.conclusion ?? latest.status} (run ${latest.id})`);
  }

  const requiredJobsMissing: string[] = [];
  if (opts.requiredJobs?.length) {
    const allJobs = [...jobsByRun.values()].flat();
    for (const reqJob of opts.requiredJobs) {
      const q = reqJob.trim().toLowerCase();
      const matched = allJobs.filter((j) =>
        j.name.toLowerCase() === q || j.name.toLowerCase().startsWith(q)
      );
      if (matched.length === 0) {
        requiredJobsMissing.push(reqJob);
        reasons.push(`required job(s) matching "${reqJob}" not found`);
      } else if (matched.some((j) => j.status !== "completed" || jobFailed(j))) {
        requiredJobsMissing.push(reqJob);
        const bad = matched.filter((j) => j.status !== "completed" || jobFailed(j))
          .map((j) => `${j.name} (${j.status === "completed" ? j.conclusion : j.status})`);
        reasons.push(`required job(s) not green: ${bad.slice(0, 5).join(", ")}`);
      }
    }
  }

  return {
    ready: reasons.length === 0,
    repo,
    sha,
    passed,
    in_progress: inProgress,
    failed,
    missing,
    verdicts,
    ...(opts.requiredJobs?.length ? { required_jobs_missing: requiredJobsMissing } : {}),
    blocking_reasons: reasons,
  };
}
