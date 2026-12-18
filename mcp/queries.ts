// The MCP server's answers, pure: freshness, the tools' filters, event paging and fleet_wait's
// trigger. The files come in as values (mcp/fleet-mcp.ts reads them), the clock as a number, so
// the tests drive every tool from fixtures.

import {
  AGENT_NAME_MAX,
  AGENT_NOTE_MAX,
  type AgentJob,
  type AgentPoolStart,
  type AgentRun,
  type AgentSnapshot,
  capText,
} from "../lib/agent-snapshot.ts";
import { type FleetEvent, inProblems } from "../lib/events.ts";
import { healthIsPaused, poolStatus } from "../lib/pool-status.ts";
import { healthProblems } from "../lib/health-watch.ts";
import { repoGlob, repoMatches } from "../lib/repo-glob.ts";
import { PASSED_CONCLUSIONS, queueBlockersForRun, runEta } from "./ax-helpers.ts";

export { repoGlob, repoMatches };

/** Fleet counts as running while it wrote the snapshot this recently. */
export const RUNNING_WITHIN_MS = 2 * 60_000;
/** Older than this, the data is stale: agents should fall back to the GitHub API. */
export const STALE_AFTER_MS = 5 * 60_000;
/** fleet_wait's longest wait. */
export const MAX_WAIT_S = 1800;
/** fleet_wait's default wait. */
export const DEFAULT_WAIT_S = 600;

/** Every answer's freshness block. */
export interface Freshness {
  /** When the data last changed hands (Fleet's last poll or webhook update), ISO, or `null`. */
  readonly as_of: string | null;
  /** Seconds since `as_of`. */
  readonly age_s: number | null;
  /** When Fleet last wrote the snapshot (every update and a heartbeat each minute). */
  readonly written_at: string | null;
  /** Fleet wrote the snapshot in the last 2 min. */
  readonly fleet_running: boolean;
  /** Don't rely on this answer: see `warning`. */
  readonly stale: boolean;
  readonly warning?: string;
}

const FALLBACK = "Fall back to gh / the GitHub API for anything that matters.";

/**
 * How fresh the snapshot is. Stale when Fleet hasn't written it for 5 min (not running), when its
 * polls have been failing too long (`poll.stale`: 5 min, or with webhooks live two safety-poll
 * intervals, lib/poller.ts), or when its data is
 * too old for what refreshes it: with webhooks live a quiet fleet changes nothing (the heartbeat
 * says Fleet is still listening); with webhooks on but quiet, the safety poll (`poll.interval_ms`)
 * still refreshes it, so it is stale only past that interval plus 5 min; polling only, past 5 min.
 */
export function freshness(snap: AgentSnapshot | null, now: number): Freshness {
  if (!snap) {
    return {
      as_of: null,
      age_s: null,
      written_at: null,
      fleet_running: false,
      stale: true,
      warning:
        `STALE: Fleet has written no snapshot (not running, or a build without the MCP files). ${FALLBACK}`,
    };
  }
  const updated = Date.parse(snap.updated_at);
  const written = Date.parse(snap.written_at ?? snap.updated_at);
  const age = Number.isFinite(updated) ? now - updated : Infinity;
  const writtenAge = Number.isFinite(written) ? now - written : Infinity;
  const running = writtenAge < RUNNING_WITHIN_MS;
  // Failing polls make the data stale even with live webhooks once they have failed long enough
  // (Fleet sets `poll.stale`): deliveries update jobs, but the pools, runners and any missed
  // delivery (a job left queued) are reconciled only by polling.
  const pollStale = snap.poll?.stale === true;
  const hooksState = snap.hooks?.state ?? "off";
  const interval = typeof snap.poll?.interval_ms === "number" ? snap.poll.interval_ms : 0;
  const maxAge = hooksState === "live"
    ? Infinity
    : hooksState === "stale"
    ? Math.max(STALE_AFTER_MS, interval + STALE_AFTER_MS)
    : STALE_AFTER_MS;
  const stale = writtenAge > STALE_AFTER_MS || pollStale || age > maxAge;
  const min = (ms: number) => Number.isFinite(ms) ? `${Math.round(ms / 60_000)} min` : "unknown";
  const out: Freshness = {
    as_of: snap.updated_at,
    age_s: Number.isFinite(age) ? Math.round(age / 1000) : null,
    written_at: snap.written_at ?? null,
    fleet_running: running,
    stale,
  };
  if (pollStale && writtenAge <= STALE_AFTER_MS) {
    return {
      ...out,
      warning: `STALE: Fleet's GitHub polls are failing (${
        snap.poll.message || "unknown error"
      }); the last good poll was ${
        snap.poll.last_success_at ?? "never"
      }, so pools and queued jobs may be out of date. ${FALLBACK}`,
    };
  }
  if (stale) {
    return {
      ...out,
      warning: `STALE: Fleet's data is ${min(age)} old and it last wrote ${min(writtenAge)} ago; ${
        running ? "its polls are failing or slowed" : "Fleet may not be running"
      }. ${FALLBACK}`,
    };
  }
  if (snap.auth === "needs-token" || snap.auth === "invalid") {
    return {
      ...out,
      warning: `Fleet has no usable GitHub token (${snap.auth}): no data. ${FALLBACK}`,
    };
  }
  if (!snap.poll.ok && snap.poll.message) {
    return { ...out, warning: `Fleet's last poll failed: ${snap.poll.message}` };
  }
  if (snap.poll.forbidden?.length) {
    return {
      ...out,
      warning: `Fleet's token is refused (403) on some endpoints (the rest are current): ${
        snap.poll.forbidden.join("; ")
      }`,
    };
  }
  return out;
}

// ---- argument checking (the JSON schemas in fleet-mcp.ts say the same) ----

/** A tool argument error: the server answers it as a tool error the agent can read. */
export class ArgError extends Error {}

type Args = Record<string, unknown>;

function optString(a: Args, k: string): string | undefined {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.length > 200) throw new ArgError(`${k} must be a string`);
  return v;
}

function optInt(a: Args, k: string, min: number, max: number): number | undefined {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new ArgError(`${k} must be an integer from ${min} to ${max}`);
  }
  return v;
}

function optIds(a: Args, k: string): number[] | undefined {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 200 || !v.every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new ArgError(`${k} must be an array of positive integer ids`);
  }
  return v as number[];
}

function optStrings(a: Args, k: string): string[] | undefined {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 50 || !v.every((s) => typeof s === "string")) {
    throw new ArgError(`${k} must be an array of strings`);
  }
  return v as string[];
}

/** Repos to keep (`null`: any) and to leave out. */
export interface RepoFilter {
  readonly include: readonly string[] | null;
  readonly exclude: readonly string[];
}

/** Whether a repo passes: one include pattern matches (when any), no exclude pattern does. */
export function repoPasses(f: RepoFilter, repo: string): boolean {
  if (f.include && !f.include.some((p) => repoGlob(p, repo))) return false;
  return !f.exclude.some((p) => repoGlob(p, repo));
}

/** A string or a list of strings (each also split on commas): `undefined` when absent. */
function optPatterns(a: Args, k: string): string[] | undefined {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  const list = typeof v === "string" ? [v] : v;
  if (
    !Array.isArray(list) || list.length > 50 ||
    !list.every((s) => typeof s === "string" && s.length <= 200)
  ) {
    throw new ArgError(`${k} must be a string or an array of strings`);
  }
  const out = (list as string[]).flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);
  return out.length ? out : undefined;
}

/** `repo` (patterns to keep) and `exclude_repo` (patterns to leave out). */
export function repoFilterArgs(a: Args): RepoFilter {
  return { include: optPatterns(a, "repo") ?? null, exclude: optPatterns(a, "exclude_repo") ?? [] };
}

/** An owner tag (the `owner` a session passed to the ci server's ci_dispatch). */
function optOwner(a: Args): string | undefined {
  const v = optString(a, "owner");
  if (v !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,63}$/.test(v)) {
    throw new ArgError("owner must be an agent id (letters, digits and ._:@/-, at most 64)");
  }
  return v;
}

/**
 * `since`: an ISO time, or a duration back from now (`90s`, `30m`, `2h`, `1d`). Epoch ms, or
 * `undefined` when absent.
 */
export function sinceArg(a: Args, now: number): number | undefined {
  const v = optString(a, "since");
  if (v === undefined) return undefined;
  const d = /^(\d{1,6})\s*([smhd])$/.exec(v.trim());
  if (d) return now - Number(d[1]) * { s: 1000, m: 60_000, h: 3600_000, d: 86400_000 }[d[2]]!;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw new ArgError("since must be an ISO time or a duration (30m, 2h)");
  return t;
}

/** A scheduler slot running a job (the slot files / pool-state.json), for the attribution. */
export interface SlotRef {
  readonly pool: string;
  readonly slot: number;
  /** The runner's registered name (the slot's `runner` file), when readable. */
  readonly runner: string | null;
}

/** What the answers join from beside the snapshot. */
export interface QueryContext {
  /** Run id → the `ci` owner (the ledger; the snapshot's own `owner` fields count too). */
  readonly owners?: ReadonlyMap<number, string>;
  /** Job id → the scheduler slot running it. */
  readonly slots?: ReadonlyMap<number, SlotRef>;
  /** Pool → the machine it runs on (machines.json). */
  readonly poolHosts?: ReadonlyMap<string, string>;
}

/** A run's `ci` owner: the context's (the ledger), else the snapshot's, else `null`. */
export function ownerOfRun(
  snap: AgentSnapshot | null,
  ctx: QueryContext,
  runId: number | null | undefined,
): string | null {
  if (runId === null || runId === undefined) return null;
  return ctx.owners?.get(runId) ?? snap?.runs.find((r) => r.run_id === runId)?.owner ?? null;
}

/** A run or job status filter: a GitHub status, or `active` for anything not completed. */
function statusMatches(filter: string, status: string): boolean {
  if (filter === "active") return status !== "completed";
  return status === filter;
}

/** Conclusions that count as a failure. */
export const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "startup_failure",
]);

const isFailed = (c: string | null) => c !== null && FAILED_CONCLUSIONS.has(c);

// ---- fleet_status ----

/** A runner watchdog's local health file, as read. */
export interface WatchdogFile {
  readonly checked_at_epoch?: unknown;
  readonly pools?: Record<string, unknown>;
}

/** fleet_status's answer. */
export function statusResult(
  snap: AgentSnapshot | null,
  now: number,
  extra: {
    watchdog: WatchdogFile | null;
    hooksSpoolAt: number | null;
    /**
     * The runner scheduler's `pool-state.json`, read directly at the call (current to its last
     * tick, whatever Fleet's snapshot says): each pool gets its `start`. `null` / absent: none.
     */
    starts?: Readonly<Record<string, AgentPoolStart>> | null;
  },
) {
  const fresh = freshness(snap, now);
  const wd = extra.watchdog;
  const wdAt = typeof wd?.checked_at_epoch === "number" ? wd.checked_at_epoch * 1000 : null;
  const watchdog = wd && wdAt !== null
    ? {
      checked_at: new Date(wdAt).toISOString(),
      age_s: Math.round((now - wdAt) / 1000),
      pools: Object.fromEntries(
        Object.entries(wd.pools ?? {}).map(([id, raw]) => {
          const p = (raw ?? {}) as Record<string, unknown>;
          return [id, {
            healthy: p.healthy === true,
            ...(typeof p.reason === "string" && p.reason ? { reason: p.reason } : {}),
          }];
        }),
      ),
    }
    : null;
  const hooksSpool = extra.hooksSpoolAt === null ? null : {
    last_write_at: new Date(extra.hooksSpoolAt).toISOString(),
    age_s: Math.round((now - extra.hooksSpoolAt) / 1000),
  };
  if (!snap) return { ...fresh, watchdog, hooks_spool: hooksSpool };
  // Queue waits are GitHub timestamps: aged on GitHub's clock.
  const ghNow = now + (typeof snap.clock_offset_ms === "number" ? snap.clock_offset_ms : 0);
  const waitS = (iso: string | null) =>
    iso === null ? null : Math.max(0, Math.round((ghNow - Date.parse(iso)) / 1000));
  const starts = extra.starts ?? null;
  const pools = snap.pools.map((p) => ({
    ...p,
    oldest_wait_s: waitS(p.oldest_queued_since),
    ...(starts?.[p.id] ? { start: startBrief(starts[p.id], now) } : {}),
  }));
  let oldest: { pool: string; wait_s: number } | null = null;
  for (const p of pools) {
    if (p.oldest_wait_s !== null && (!oldest || p.oldest_wait_s > oldest.wait_s)) {
      oldest = { pool: p.id, wait_s: p.oldest_wait_s };
    }
  }
  return {
    ...fresh,
    owners: snap.owners ?? [],
    fleet: {
      auth: snap.auth,
      poll: snap.poll,
      hooks: snap.hooks,
      health: snap.health,
      severity: snap.summary.severity,
      reasons: snap.summary.reasons,
    },
    rate: snap.rate,
    queue: {
      running: snap.summary.running,
      queued: snap.summary.queued,
      oldest_wait_s: oldest?.wait_s ?? null,
      oldest_wait_pool: oldest?.pool ?? null,
    },
    pools,
    hosts: snap.hosts,
    // What fleet_watch_health reports: the pool / host / fleet problems now, worst first.
    health_problems: healthProblems(snap, now, {
      starts,
      stale: fresh.stale ? fresh.warning : null,
    })
      .map((p) => ({ key: p.key, sev: p.sev, text: p.text })),
    alerts: snap.alerts.slice(0, 5),
    watchdog,
    hooks_spool: hooksSpool,
    ...(starts ? { scheduler_state: "current" } : {}),
  };
}

/** A pool's start state in brief, for fleet_status (fleet_pool_health has the whole of it). */
function startBrief(s: AgentPoolStart, now: number) {
  const since = s.state_since;
  return {
    state: s.state,
    code: s.code,
    reason: s.reason,
    since,
    for_s: since === null ? null : Math.max(0, Math.round((now - Date.parse(since)) / 1000)),
  };
}

// ---- fleet_pool_health ----

/** A pool the watchdog says nothing about: the scheduler's word alone decides its badge. */
const START_OK = { ok: true, paused: false, reason: "" };

/**
 * fleet_pool_health's answer: per pool whether it can START jobs and, when not, why — the runner
 * scheduler's own reason with since-when and the jobs it cannot start. `starts` is the scheduler's
 * state file read directly (fresher: every tick); without it the snapshot's hosts[].start; a pool the
 * scheduler says nothing about falls back to the watchdog's health (`source: "watchdog"`).
 * `unhealthy` lists the pools that are not healthy, worst first.
 */
export function poolHealthResult(
  snap: AgentSnapshot | null,
  now: number,
  args: Args,
  starts: Readonly<Record<string, AgentPoolStart>> | null = null,
) {
  const fresh = freshness(snap, now);
  const only = optString(args, "pool");
  const ghNow = now + (typeof snap?.clock_offset_ms === "number" ? snap.clock_offset_ms : 0);
  const age = (iso: string | null, clock = now) =>
    iso === null ? null : Math.max(0, Math.round((clock - Date.parse(iso)) / 1000));
  const cards = new Map((snap?.pools ?? []).map((p) => [p.id, p]));
  const hosts = new Map((snap?.hosts ?? []).map((h) => [h.id, h]));
  const ids = [...new Set([...hosts.keys(), ...Object.keys(starts ?? {})])];
  const pools = ids.filter((id) => !only || id === only).map((id) => {
    const h = hosts.get(id) ?? null;
    const card = cards.get(id);
    const s = starts?.[id] ?? h?.start ?? null;
    // Without the scheduler's word: the watchdog's (it knows unhealthy and paused, not blocked; a
    // paused pool it reports as not healthy, "paused by pause-pool.sh", is paused, not down).
    const paused = healthIsPaused(h);
    const state = s?.state ?? (paused ? "paused" : h?.ok ? "healthy" : "down");
    // The badge every Fleet surface shows (lib/pool-status.ts): red `unhealthy` only for a failure.
    const status = h ? poolStatus(h, s).state : s ? poolStatus(START_OK, s).state : "unknown";
    const since = s?.state_since ?? h?.since ?? null;
    return {
      pool: id,
      label: h?.label ?? null,
      state,
      status,
      code: s?.code ?? (paused ? "paused" : h?.ok ? "ok" : "watchdog"),
      reason: s?.reason ?? h?.reason ?? "",
      ...(s?.detail ? { detail: s.detail } : {}),
      since,
      for_s: age(since),
      source: s ? "scheduler" : "watchdog",
      ...(s && h && !h.ok && h.reason && h.reason !== s.reason
        ? { watchdog_reason: h.reason }
        : {}),
      slots: s?.slots ?? h?.slots ?? null,
      busy: s?.busy ?? h?.busy ?? null,
      free: s?.free ?? null,
      running: card?.running ?? null,
      queued: s?.queued ?? card?.queued ?? 0,
      blocked_jobs: (s?.blocked_jobs ?? []).map((j) => ({
        ...j,
        waiting_s: age(j.queued_at, ghNow),
      })),
      slot_states: (s?.slot_states ?? []).map((x) => ({ ...x, for_s: age(x.since) })),
    };
  });
  const rank: Record<string, number> = { down: 0, blocked: 1, paused: 2, degraded: 3, healthy: 4 };
  const unhealthy = pools.filter((p) => p.state !== "healthy")
    .sort((a, b) => (rank[a.state] ?? 9) - (rank[b.state] ?? 9))
    .map((p) => ({
      pool: p.pool,
      state: p.state,
      status: p.status,
      reason: p.reason,
      for_s: p.for_s,
      blocked_jobs: p.blocked_jobs.length,
    }));
  // The scheduler's own file is current even when Fleet's snapshot is not.
  return { ...(starts ? { ...fresh, scheduler_state: "current" } : fresh), pools, unhealthy };
}

// ---- fleet_runs / fleet_jobs ----

/** Seconds from an ISO time to `now` (GitHub's clock), or `null`. */
const ageS = (iso: string | null | undefined, now: number): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 1000)) : null;
};

/** GitHub's now: Fleet's clock plus GitHub's offset. */
const githubNow = (snap: AgentSnapshot | null, now: number) =>
  now + (typeof snap?.clock_offset_ms === "number" ? snap.clock_offset_ms : 0);

/** The newest of a run's or job's times (epoch ms), for `since`. */
function latest(...isos: (string | null | undefined)[]): number {
  let t = -Infinity;
  for (const iso of isos) {
    const v = iso ? Date.parse(iso) : NaN;
    if (Number.isFinite(v) && v > t) t = v;
  }
  return t;
}

/** A run with its jobs' counts. */
function runWithCounts(run: AgentRun, jobs: readonly AgentJob[]) {
  const mine = jobs.filter((j) => j.run_id === run.run_id);
  const count = (f: (j: AgentJob) => boolean) => mine.filter(f).length;
  return {
    ...run,
    jobs: {
      total: mine.length,
      queued: count((j) => j.status !== "completed" && j.status !== "in_progress"),
      in_progress: count((j) => j.status === "in_progress"),
      completed: count((j) => j.status === "completed"),
      failed: mine.filter((j) => isFailed(j.conclusion)).map((j) => ({
        job_id: j.job_id,
        name: j.name,
        failed_step: j.failed_step,
      })),
    },
  };
}

/** Runs: the default page size, and at most. */
export const RUNS_DEFAULT_LIMIT = 30;
/** Jobs: the default page size, and at most. */
export const JOBS_DEFAULT_LIMIT = 50;

/** fleet_runs's answer: compact rows unless `verbose`. */
export function runsResult(
  snap: AgentSnapshot | null,
  now: number,
  args: Args,
  ctx: QueryContext = {},
) {
  const repos = repoFilterArgs(args);
  const branch = optString(args, "branch");
  const sha = optString(args, "sha");
  const status = optString(args, "status");
  const owner = optOwner(args);
  const runIds = optIds(args, "run_ids");
  const since = sinceArg(args, now);
  const verbose = args.verbose === true;
  const limit = optInt(args, "limit", 1, 200) ?? RUNS_DEFAULT_LIMIT;
  const fresh = freshness(snap, now);
  const ghNow = githubNow(snap, now);
  const all = (snap?.runs ?? []).filter((r) =>
    repoPasses(repos, r.repo) &&
    (!runIds || runIds.includes(r.run_id)) &&
    (!branch || r.branch === branch) &&
    (!sha || r.sha.toLowerCase().startsWith(sha.toLowerCase())) &&
    (!status || statusMatches(status, r.status)) &&
    (!owner || ownerOfRun(snap, ctx, r.run_id) === owner) &&
    (since === undefined || latest(r.created_at, r.started_at, r.completed_at) >= since)
  );
  const jobs = snap?.jobs ?? [];
  const rows = all.slice(0, limit).map((r) => {
    const full = runWithCounts(r, jobs);
    const own = ownerOfRun(snap, ctx, r.run_id);
    const active = r.status !== "completed";
    const eta = active ? runEta(jobs.filter((j) => j.run_id === r.run_id), ghNow) : null;
    const blockers = active && full.jobs.queued > 0
      ? queueBlockersForRun(snap, r.run_id, ghNow)
      : [];
    const axExtra = {
      ...(eta && eta.eta_s !== null ? { eta_s: eta.eta_s } : {}),
      ...(eta && eta.longest_job ? { longest_job: eta.longest_job } : {}),
      ...(blockers.length > 0 ? { blocked_by: blockers } : {}),
    };
    if (verbose) return { ...(own && !full.owner ? { ...full, owner: own } : full), ...axExtra };
    return {
      repo: r.repo,
      run_id: r.run_id,
      workflow: r.workflow,
      branch: r.branch,
      sha: r.sha.slice(0, 12),
      event: r.event,
      status: r.status,
      conclusion: r.conclusion,
      age_s: ageS(r.created_at, ghNow),
      ...(own ? { owner: own } : {}),
      ...(r.untrusted ? { untrusted: true } : {}),
      jobs: full.jobs,
      ...axExtra,
    };
  });
  return {
    ...fresh,
    total: all.length,
    truncated: all.length > limit,
    ...(all.length > limit
      ? {
        hint: `${
          all.length - limit
        } more: narrow with repo / branch / status / since, or raise limit`,
      }
      : {}),
    runs: rows,
  };
}

/** Runner name → the job GitHub reports running on it (the in-progress jobs' own word). */
export function runnersTaken(jobs: readonly AgentJob[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const j of jobs) {
    if (j.status === "in_progress" && j.runner_name) out.set(j.runner_name, j.job_id);
  }
  return out;
}

/**
 * A job with its runner attributed. GitHub's runner name, when it has one, is the truth (the slot
 * number is added when the scheduler's slot agrees). A job GitHub reports running with no runner
 * yet takes the runner scheduler's slot that names it (its pool, slot and runner;
 * `attribution: "scheduler"`), unless GitHub already has that slot's runner on another job (the
 * scheduler names the job it launched the slot for; GitHub may give the runner another job with
 * the same label). A self-hosted job running with no runner known anywhere keeps the pool its labels
 * guess (`attribution: "labels"`). `host` is the machine its pool runs on.
 */
export function attributeJob(
  j: AgentJob,
  ctx: QueryContext,
  taken: ReadonlyMap<string, number> = new Map(),
) {
  const slot = ctx.slots?.get(j.job_id) ?? null;
  let pool = j.pool;
  let runner = j.runner_name;
  let slotNo: number | null = null;
  let attribution: "scheduler" | "labels" | null = null;
  if (runner) {
    if (slot && slot.runner === runner) slotNo = slot.slot;
  } else if (
    j.status === "in_progress" && slot &&
    (slot.runner === null || (taken.get(slot.runner) ?? j.job_id) === j.job_id)
  ) {
    attribution = "scheduler";
    pool = slot.pool;
    runner = slot.runner;
    slotNo = slot.slot;
  } else if (j.status === "in_progress" && pool && pool !== "github") {
    attribution = "labels";
  }
  const host = pool && pool !== "github" ? ctx.poolHosts?.get(pool) ?? null : null;
  return { pool, runner, host, slot: slotNo, attribution };
}

/** A job's compact row: who, where, how long. */
function jobRow(
  j: AgentJob,
  ctx: QueryContext,
  taken: ReadonlyMap<string, number>,
  ghNow: number,
  owner: string | null,
) {
  const a = attributeJob(j, ctx, taken);
  const ages = j.status === "completed"
    ? {
      took_s: j.started_at && j.completed_at
        ? Math.max(0, Math.round((Date.parse(j.completed_at) - Date.parse(j.started_at)) / 1000))
        : null,
      finished_ago_s: ageS(j.completed_at, ghNow),
    }
    : j.status === "in_progress"
    ? {
      running_s: ageS(j.started_at, ghNow),
      ...(typeof j.estimate_ms === "number" && j.estimate_ms > 0
        ? { estimate_s: Math.round(j.estimate_ms / 1000) }
        : {}),
    }
    : { queued_s: ageS(j.created_at, ghNow) };
  return {
    repo: j.repo,
    run_id: j.run_id,
    job_id: j.job_id,
    name: j.name,
    status: j.status,
    conclusion: j.conclusion,
    pool: a.pool,
    host: a.host,
    runner: a.runner,
    ...(a.slot !== null ? { slot: a.slot } : {}),
    ...(a.attribution ? { attribution: a.attribution } : {}),
    ...ages,
    ...(isFailed(j.conclusion) ? { failed_step: j.failed_step } : {}),
    ...(owner ? { owner } : {}),
    ...(j.untrusted ? { untrusted: true } : {}),
  };
}

/** A job for a verbose answer: steps only for a failed job, or when asked for one run's jobs. */
function jobOut(
  j: AgentJob,
  steps: boolean,
  ctx: QueryContext,
  taken: ReadonlyMap<string, number>,
) {
  const a = attributeJob(j, ctx, taken);
  const attributed = {
    ...j,
    pool: a.pool,
    runner_name: a.runner,
    host: a.host,
    ...(a.slot !== null ? { slot: a.slot } : {}),
    ...(a.attribution ? { attribution: a.attribution } : {}),
  };
  if (steps || isFailed(j.conclusion)) return attributed;
  const { steps: _omit, ...rest } = attributed;
  return rest;
}

/** fleet_jobs's answer: compact rows unless `verbose`. */
export function jobsResult(
  snap: AgentSnapshot | null,
  now: number,
  args: Args,
  ctx: QueryContext = {},
) {
  const runId = optInt(args, "run_id", 1, Number.MAX_SAFE_INTEGER);
  const runIds = optIds(args, "run_ids");
  const repos = repoFilterArgs(args);
  const status = optString(args, "status");
  const conclusion = optString(args, "conclusion");
  const pool = optString(args, "pool");
  const branch = optString(args, "branch");
  const owner = optOwner(args);
  const since = sinceArg(args, now);
  const verbose = args.verbose === true;
  const includePassedArg = typeof args.include_passed === "boolean"
    ? args.include_passed
    : undefined;
  const limit = optInt(args, "limit", 1, 500) ?? JOBS_DEFAULT_LIMIT;
  const fresh = freshness(snap, now);
  const ghNow = githubNow(snap, now);
  const taken = runnersTaken(snap?.jobs ?? []);
  const all = (snap?.jobs ?? []).filter((j) =>
    (runId === undefined || j.run_id === runId) &&
    (!runIds || runIds.includes(j.run_id)) &&
    repoPasses(repos, j.repo) &&
    (!status || statusMatches(status, j.status)) &&
    (!conclusion ||
      (conclusion === "failed" ? isFailed(j.conclusion) : j.conclusion === conclusion)) &&
    (!pool || attributeJob(j, ctx, taken).pool === pool) &&
    (!branch || j.branch === branch) &&
    (!owner || (j.owner ?? ownerOfRun(snap, ctx, j.run_id)) === owner) &&
    (since === undefined || latest(j.created_at, j.started_at, j.completed_at) >= since)
  );
  const counts: Record<string, number> = {};
  for (const j of all) {
    const k = j.status === "completed" ? j.conclusion ?? "completed" : j.status;
    counts[k] = (counts[k] ?? 0) + 1;
  }
  const autoCompact = includePassedArg === undefined &&
    (runId !== undefined || runIds !== undefined) && !status && !conclusion && all.length > 25;
  const includePassed = includePassedArg ?? !autoCompact;
  const visible = includePassed
    ? all
    : all.filter((j) =>
      j.status !== "completed" || !j.conclusion || !PASSED_CONCLUSIONS.has(j.conclusion)
    );
  const omittedPassed = all.length - visible.length;
  const page = visible.slice(0, limit);
  const hints: string[] = [];
  if (visible.length > limit) {
    hints.push(
      `${
        visible.length - limit
      } more: narrow with run_ids / repo / status / pool / since, or raise limit`,
    );
  }
  if (omittedPassed > 0) {
    hints.push(
      `${omittedPassed} passed/skipped omitted: pass include_passed: true to include them`,
    );
  }
  return {
    ...fresh,
    total: visible.length,
    counts,
    ...(omittedPassed > 0 ? { omitted_passed: omittedPassed } : {}),
    truncated: visible.length > limit,
    ...(hints.length ? { hint: hints.join("; ") } : {}),
    jobs: verbose
      ? page.map((j) => jobOut(j, runId !== undefined || runIds !== undefined, ctx, taken))
      : page.map((j) => jobRow(j, ctx, taken, ghNow, j.owner ?? ownerOfRun(snap, ctx, j.run_id))),
  };
}

// ---- fleet_events ----

/**
 * An event for an answer: its time as ISO, its free text capped (names 120, text 300) and stripped
 * of control characters. An `untrusted` event (a fork / pull_request_target run) never carries a
 * failed step or annotation in its text.
 */
export function eventOut(e: FleetEvent) {
  return {
    ...e,
    at: new Date(e.at).toISOString(),
    workflow: capText(e.workflow, AGENT_NAME_MAX),
    job: e.job === null ? null : capText(e.job, AGENT_NAME_MAX),
    text: capText(e.text, AGENT_NOTE_MAX),
    ...(e.branch !== undefined ? { branch: capText(e.branch, AGENT_NAME_MAX) } : {}),
  };
}

/** The run and job an event is about: its own fields, else parsed from its link. */
export function eventIds(e: FleetEvent): { run: number | null; job: number | null } {
  const m = /\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/.exec(e.url ?? "");
  return {
    run: e.run_id ?? (m ? Number(m[1]) : null),
    job: e.job_id ?? (m?.[2] ? Number(m[2]) : null),
  };
}

/** Which events an answer, a wait or a stream keeps. */
export interface EventFilter {
  /** Kinds (`null`: any); `problems` keeps every warn / bad event besides. */
  readonly kinds: readonly string[] | null;
  readonly problems: boolean;
  readonly repos: RepoFilter;
  readonly owner: string | null;
  readonly pool: string | null;
}

/** The event filter's arguments: `kinds`, `repo`, `exclude_repo`, `owner`, `pool`. */
export function eventFilterArgs(a: Args): EventFilter {
  const raw = optStrings(a, "kinds");
  const problems = raw?.includes("problems") ?? false;
  const kinds = raw ? raw.filter((k) => k !== "problems") : null;
  return {
    kinds: kinds && (kinds.length || problems) ? kinds : null,
    problems,
    repos: repoFilterArgs(a),
    owner: optOwner(a) ?? null,
    pool: optString(a, "pool") ?? null,
  };
}

/** An event's `ci` owner: its own field, else its run's. */
export function eventOwner(
  e: FleetEvent,
  snap: AgentSnapshot | null,
  ctx: QueryContext,
): string | null {
  return e.owner ?? ownerOfRun(snap, ctx, eventIds(e).run);
}

/** Whether an event passes a filter. */
export function eventPasses(
  f: EventFilter,
  e: FleetEvent,
  snap: AgentSnapshot | null,
  ctx: QueryContext,
): boolean {
  if (f.kinds && !(f.kinds.includes(e.kind) || (f.problems && inProblems(e)))) return false;
  if (!f.kinds && f.problems && !inProblems(e)) return false;
  if (!repoPasses(f.repos, e.repo)) return false;
  if (f.pool && (e.pool ?? /^pool (\S+)$/.exec(e.workflow)?.[1] ?? null) !== f.pool) return false;
  if (f.owner && eventOwner(e, snap, ctx) !== f.owner) return false;
  return true;
}

/** fleet_events's default page. */
export const EVENTS_DEFAULT_LIMIT = 50;

/** fleet_events's answer: page forward from `since_seq` with `next_seq`. */
export function eventsResult(
  snap: AgentSnapshot | null,
  events: readonly FleetEvent[],
  now: number,
  args: Args,
  ctx: QueryContext = {},
) {
  const since = optInt(args, "since_seq", 0, Number.MAX_SAFE_INTEGER);
  const filter = eventFilterArgs(args);
  const limit = optInt(args, "limit", 1, 500) ?? EVENTS_DEFAULT_LIMIT;
  const last = events.at(-1)?.seq ?? 0;
  const first = events[0]?.seq ?? 0;
  const match = (e: FleetEvent) => eventPasses(filter, e, snap, ctx);
  let out: FleetEvent[];
  let next: number;
  let more = false;
  if (since === undefined) {
    // No cursor: the newest `limit` matches, and the cursor to follow from here.
    out = events.filter(match).slice(-limit);
    next = Math.max(last, snap?.event_seq ?? 0);
  } else {
    const after = events.filter((e) => e.seq > since && match(e));
    out = after.slice(0, limit);
    more = after.length > limit;
    // With nothing more to return, skip past what didn't match so the next call starts there.
    next = more ? out.at(-1)!.seq : Math.max(since, last);
  }
  return {
    ...freshness(snap, now),
    events: out.map(eventOut),
    next_seq: next,
    has_more: more,
    ...(since !== undefined && events.length > 0 && since + 1 < first
      ? { gap: `events ${since + 1}..${first - 1} are no longer kept` }
      : {}),
  };
}

// ---- fleet_wait ----

/** What fleet_wait waits for. */
export type WaitUntil = "any_failure" | "completed" | "first_event" | "idle";

/** fleet_wait's checked arguments. */
export interface WaitArgs {
  readonly runIds: readonly number[];
  readonly jobIds: readonly number[];
  readonly until: WaitUntil;
  readonly timeoutS: number;
  /**
   * `repo` / `exclude_repo` / `owner`: which events count for `first_event`; for `any_failure` /
   * `completed` without ids, which active runs are waited for (resolved at the start).
   */
  readonly filter?: EventFilter;
}

/** Whether a wait's filter narrows anything (repo, exclude_repo or owner). */
export function filterNarrows(f: EventFilter | undefined): boolean {
  return !!f && (f.repos.include !== null || f.repos.exclude.length > 0 || f.owner !== null);
}

/**
 * The active runs a wait without ids covers: those its filter keeps (repo / exclude_repo / owner),
 * not completed. Empty when the filter narrows nothing.
 */
export function waitRunsFor(
  snap: AgentSnapshot | null,
  w: WaitArgs,
  ctx: QueryContext = {},
): number[] {
  const f = w.filter;
  if (!f || !filterNarrows(f)) return [];
  return (snap?.runs ?? []).filter((r) =>
    r.status !== "completed" && repoPasses(f.repos, r.repo) &&
    (!f.owner || ownerOfRun(snap, ctx, r.run_id) === f.owner)
  ).map((r) => r.run_id);
}

/** Check fleet_wait's arguments. */
export function waitArgs(args: Args): WaitArgs {
  const runIds = optIds(args, "run_ids") ?? [];
  const jobIds = optIds(args, "job_ids") ?? [];
  const until = args.until;
  if (
    until !== "any_failure" && until !== "completed" && until !== "first_event" &&
    until !== "idle"
  ) {
    throw new ArgError(`until must be "any_failure", "completed", "first_event" or "idle"`);
  }
  if (until === "idle" && (runIds.length > 0 || jobIds.length > 0)) {
    throw new ArgError(`until "idle" watches runner pools (pools), not run_ids / job_ids`);
  }
  const filter = {
    kinds: null,
    problems: false,
    repos: repoFilterArgs(args),
    owner: optOwner(args) ?? null,
    pool: null,
  };
  if (
    until !== "first_event" && until !== "idle" && runIds.length === 0 && jobIds.length === 0 &&
    !filterNarrows(filter)
  ) {
    throw new ArgError(`until "${until}" needs run_ids, job_ids, or owner / repo to pick the runs`);
  }
  if (until === "idle" && filterNarrows(filter)) {
    throw new ArgError(`until "idle" watches runner pools (pools), not repos or owners`);
  }
  const timeoutS = optInt(args, "timeout_s", 1, MAX_WAIT_S) ?? DEFAULT_WAIT_S;
  return { runIds, jobIds, until, timeoutS, filter };
}

/** Why fleet_wait returned. */
export type WaitTrigger = "failure" | "completed" | "event" | "idle" | "timeout" | "stale";

/** The targeted runs and jobs now. */
function targets(snap: AgentSnapshot | null, w: WaitArgs) {
  const runs = (snap?.runs ?? []).filter((r) => w.runIds.includes(r.run_id));
  const jobs = (snap?.jobs ?? []).filter((j) =>
    w.jobIds.includes(j.job_id) || w.runIds.includes(j.run_id)
  );
  return {
    runs,
    jobs,
    missingRuns: w.runIds.filter((id) => !runs.some((r) => r.run_id === id)),
    missingJobs: w.jobIds.filter((id) => !jobs.some((j) => j.job_id === id)),
  };
}

/**
 * Whether the wait is over: `null` while it isn't. `events` are those logged since the wait began.
 * A failure (a targeted job, or a targeted run, concluding failure / timed_out / startup_failure)
 * ends `any_failure`; every target completed ends `any_failure` and `completed`; a new event about
 * a target (any event without targets) ends `first_event`.
 */
export function waitTrigger(
  snap: AgentSnapshot | null,
  events: readonly FleetEvent[],
  w: WaitArgs,
  ctx: QueryContext = {},
): WaitTrigger | null {
  // The idle condition needs time: mcp/fleet-mcp.ts waits on it with an IdleTracker (mcp/idle.ts).
  if (w.until === "idle") return null;
  if (w.until === "first_event") {
    return events.some((e) => eventMatches(e, w, snap, ctx)) ? "event" : null;
  }
  const t = targets(snap, w);
  if (
    w.until === "any_failure" &&
    (t.jobs.some((j) => isFailed(j.conclusion)) || t.runs.some((r) => isFailed(r.conclusion)))
  ) {
    return "failure";
  }
  const done = t.missingRuns.length === 0 && t.missingJobs.length === 0 &&
    t.runs.every((r) => r.status === "completed") &&
    w.jobIds.every((id) => t.jobs.find((j) => j.job_id === id)?.status === "completed");
  return done ? "completed" : null;
}

function eventMatches(
  e: FleetEvent,
  w: WaitArgs,
  snap: AgentSnapshot | null,
  ctx: QueryContext,
): boolean {
  if (w.filter && filterNarrows(w.filter) && !eventPasses(w.filter, e, snap, ctx)) return false;
  if (w.runIds.length === 0 && w.jobIds.length === 0) return true;
  const ids = eventIds(e);
  return (ids.run !== null && w.runIds.includes(ids.run)) ||
    (ids.job !== null && w.jobIds.includes(ids.job));
}

/** fleet_wait's answer. */
export function waitResult(
  snap: AgentSnapshot | null,
  events: readonly FleetEvent[],
  w: WaitArgs,
  triggered: WaitTrigger,
  now: number,
  waitedMs: number,
  lastSeq: number,
  ctx: QueryContext = {},
) {
  const t = targets(snap, w);
  const job = (j: AgentJob) => ({
    job_id: j.job_id,
    run_id: j.run_id,
    name: j.name,
    status: j.status,
    conclusion: j.conclusion,
    ...(isFailed(j.conclusion)
      ? { failed_step: j.failed_step, failure_annotation: j.failure_annotation }
      : {}),
    html_url: j.html_url,
  });
  const matching = events.filter((e) => eventMatches(e, w, snap, ctx));
  return {
    triggered,
    waited_s: Math.round(waitedMs / 1000),
    ...freshness(snap, now),
    runs: t.runs,
    failed_jobs: t.jobs.filter((j) => isFailed(j.conclusion)).map(job),
    // Every targeted job not yet successful (all of them for job_ids), to keep the answer short.
    jobs: t.jobs
      .filter((j) => w.jobIds.includes(j.job_id) || j.conclusion !== "success")
      .map(job),
    jobs_succeeded: t.jobs.filter((j) => j.conclusion === "success").length,
    ...(w.runIds.length ? { run_ids: w.runIds } : {}),
    events: matching.slice(-50).map(eventOut),
    // The cursor for fleet_events from here.
    next_seq: lastSeq,
    ...(t.missingRuns.length || t.missingJobs.length
      ? {
        missing: {
          run_ids: t.missingRuns,
          job_ids: t.missingJobs,
          note:
            "Not in Fleet's snapshot (not seen yet, or finished over 2 h ago): check with gh if it persists.",
        },
      }
      : {}),
  };
}

/** The machines file older than this is stale (Fleet rewrites it about every 10 s). */
export const MACHINES_STALE_MS = 60_000;

/**
 * `fleet_machines`: the latest hardware stats per PHYSICAL machine and what each running job uses,
 * from Fleet's `machines.json` (the machines integration). `machine` narrows to one machine (its id
 * or name); `detail: false` leaves out the per-core list and the sandboxes.
 */
export function machinesResult(raw: unknown, now: number, args: Args) {
  const doc = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : null;
  const written = typeof doc?.written_at === "number" ? doc.written_at * 1000 : null;
  const only = optString(args, "machine");
  const detail = args.detail !== false;
  if (!doc || !Array.isArray(doc.machines)) {
    return {
      as_of: null,
      stale: true,
      warning:
        "Fleet has written no machines file: the machines integration is not set up, or Fleet is not running.",
      configured: false,
      connected: false,
      machines: [],
    };
  }
  const age = written === null ? null : Math.max(0, now - written);
  const connected = doc.connected === true;
  const stale = age === null || age > MACHINES_STALE_MS || !connected;
  type M = Record<string, unknown>;
  let machines = (doc.machines as M[]).filter((m) => typeof m === "object" && m !== null);
  if (only) machines = machines.filter((m) => m.id === only || m.name === only);
  if (only && machines.length === 0) throw new ArgError(`no machine ${only}`);
  if (!detail) {
    machines = machines.map((m) => {
      const s = m.stats as M | null;
      if (!s) return m;
      const { per_core_pct: _c, sandboxes: _s, ...rest } = s;
      return { ...m, stats: rest };
    });
  }
  return {
    as_of: written === null ? null : new Date(written).toISOString(),
    age_seconds: age === null ? null : Math.round(age / 1000),
    stale,
    warning: stale
      ? !connected
        ? `Fleet is not connected to the machines service${
          typeof doc.error === "string" ? ` (${doc.error})` : ""
        }: these are the last readings.`
        : "The machines file is old: Fleet may not be running."
      : null,
    configured: doc.configured === true,
    connected,
    machines,
  };
}

/** `*` and `?` globs over an agent id (linear-time, no regex backtracking). */
function hostGlob(pattern: string, host: string): boolean {
  let pi = 0, ti = 0, star = -1, match = 0;
  while (ti < host.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === host[ti])) {
      pi++;
      ti++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      star = pi++;
      match = ti;
    } else if (star !== -1) {
      pi = star + 1;
      ti = ++match;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

/**
 * `fleet_alerts`: Fleet Monitor's alerts from Fleet's `machines.json` (the stream's alerts document,
 * as the Machines screen shows it). `state` firing (default), resolved or all; `host` an agent id or
 * a `*` / `?` glob; `limit` at most 200 (default 50). Firing first, the most severe first.
 */
export function alertsResult(raw: unknown, now: number, args: Args) {
  const doc = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : null;
  const written = typeof doc?.written_at === "number" ? doc.written_at * 1000 : null;
  const state = optString(args, "state") ?? "firing";
  if (state !== "firing" && state !== "resolved" && state !== "all") {
    throw new ArgError(`state must be "firing", "resolved" or "all"`);
  }
  const host = optString(args, "host");
  if (host !== undefined && !/^[\w.+*?-]{1,100}$/.test(host)) {
    throw new ArgError("host must be an agent id or a glob (letters, digits, . _ + - * ?)");
  }
  const limit = optInt(args, "limit", 1, 200) ?? 50;
  if (!doc || !Array.isArray(doc.machines)) {
    return {
      as_of: null,
      stale: true,
      warning:
        "Fleet has written no machines file: the machines integration is not set up, or Fleet is not running.",
      monitor: false,
      firing: 0,
      alerts: [],
    };
  }
  const age = written === null ? null : Math.max(0, now - written);
  const connected = doc.connected === true;
  const stale = age === null || age > MACHINES_STALE_MS || !connected;
  const asOf = written === null ? null : new Date(written).toISOString();
  if (!Array.isArray(doc.alerts)) {
    return {
      as_of: asOf,
      stale,
      warning:
        "The machines service has sent no alerts: it isn't a Fleet Monitor hub, or Fleet hasn't heard from it yet.",
      monitor: false,
      firing: 0,
      alerts: [],
    };
  }
  type A = Record<string, unknown>;
  const all = (doc.alerts as A[]).filter((a) => typeof a === "object" && a !== null);
  const picked = all
    .filter((a) => state === "all" || a.state === state)
    .filter((a) => host === undefined || (typeof a.host === "string" && hostGlob(host, a.host)));
  return {
    as_of: asOf,
    age_seconds: age === null ? null : Math.round(age / 1000),
    stale,
    warning: stale
      ? !connected
        ? `Fleet is not connected to the hub${
          typeof doc.error === "string" ? ` (${doc.error})` : ""
        }: these are the last alerts it sent.`
        : "The machines file is old: Fleet may not be running."
      : null,
    monitor: true,
    firing: all.filter((a) => a.state === "firing").length,
    matched: picked.length,
    alerts: picked.slice(0, limit),
  };
}
