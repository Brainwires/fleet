// The event log: one line per thing that happened, derived by diffing successive polls. Pure: the
// tracker's state is plain JSON (persisted beside the log), the clock comes in the observation.
//
// - job queued, started (runner / pool), finished (conclusion; for a failure the failed step and
//   the first failure annotation);
// - job STALLED (running past 75 min) and QUEUED-LONG (past 25 min with no runner), once each and
//   again every 30 min;
// - run completed with its conclusion; a burst of cancelled jobs from one run in one round is ONE
//   line ("run N cancelled (14 jobs)");
// - pool health changes and new alerts from the pool-health variable: an alert that stays raised
//   is logged once (again only when its words change beyond its numbers, or after a day), and its
//   RECOVERED line clears it;
// - health transitions (kind `health`, lib/health-watch.ts): a pool down / unhealthy / paused /
//   blocked on disk (or blocked on capacity with jobs waiting 15 min), failing polls, an unreadable
//   pool-health variable, each logged once when it starts or changes and once when it RECOVERS.
//
// The first observation (and the first after a restart with state older than RESEED_MS) only
// records: no flood of "queued" / "started" lines for everything already in flight.

import { classifyJob, isHostedMacJob, poolIsFull, runProvenance, time } from "./classify.ts";
import type { GhJob, GhRun } from "./github-types.ts";
import type { HealthState } from "./health.ts";
import type { Observation } from "./poller.ts";
import { currentPools, GITHUB_POOL, poolIdOfLabel, runnerHostRule } from "./pools.ts";
import { healthIsPaused, poolStatus } from "./pool-status.ts";

/** A line's severity: drawn as a colour AND a glyph. */
export type EventSeverity = "info" | "ok" | "warn" | "bad" | "muted";

/** What kind of event. */
export type EventKind =
  | "queued"
  | "started"
  | "finished"
  | "stalled"
  | "queued-long"
  | "run-completed"
  | "run-cancelled"
  | "pool-health"
  | "alert"
  | "action"
  | "health";

/** One log line. */
export interface FleetEvent {
  /** Increasing; the page asks for events after the last one it has. */
  readonly seq: number;
  readonly at: number;
  readonly sev: EventSeverity;
  readonly kind: EventKind;
  /** `owner/name`, or `""` for a pool event. */
  readonly repo: string;
  readonly workflow: string;
  readonly job: string | null;
  readonly text: string;
  readonly url: string | null;
  readonly branch?: string;
  /** The workflow run this line is about (job and run lines). */
  readonly run_id?: number;
  /** The job this line is about (job lines). */
  readonly job_id?: number;
  /** The job's pool short name, or `github` (job lines; absent in lines from older builds). */
  readonly pool?: string;
  /** Logged for something the user did in Fleet (a control). */
  readonly user?: boolean;
  /**
   * The agent that dispatched / re-ran the run through the `ci` MCP server (its `owner`), on job and
   * run lines of such a run and on the `ci` ledger's own lines.
   */
  readonly owner?: string;
  /**
   * Back-filled at startup from the webhook spool: it happened while Fleet was closed, and `at` is
   * the delivery's real time (no notification is ever posted for it).
   */
  readonly backfill?: boolean;
  /**
   * About a fork or `pull_request_target` run: its names are someone else's text, and its failed
   * step and annotation are left out of `text`.
   */
  readonly untrusted?: boolean;
}

/** An event before the log numbers it. */
export type NewEvent = Omit<FleetEvent, "seq">;

/** Running longer than this is STALLED. */
export const STALL_MS = 75 * 60_000;
/** Queued with no runner longer than this is QUEUED-LONG. */
export const QUEUE_LONG_MS = 25 * 60_000;
/** Queued on GitHub-hosted macOS with no runner longer than this: GitHub's macOS is saturated. */
export const HOSTED_MAC_QUEUE_MS = 10 * 60_000;
/** GitHub's annotation on a hosted job it gave up placing. */
export const NOT_ACQUIRED = /not acquired by Runner of type hosted/i;
/** STALLED / QUEUED-LONG repeat this often. */
export const REPEAT_MS = 30 * 60_000;
/** Tracker state older than this at a restart is re-seeded silently (no catch-up flood). */
export const RESEED_MS = 15 * 60_000;
/** The log keeps this many lines. */
export const LOG_LIMIT = 2000;

interface TrackedJob {
  status: string;
  /** When the last STALLED / QUEUED-LONG line went out. */
  warnedAt?: number;
  /** GitHub-hosted macOS saturation already logged for this job (a long wait, or not acquired). */
  hostedMac?: true;
}

/** The tracker's state: plain JSON. */
export interface TrackerState {
  readonly v: 1;
  savedAt: number;
  seeded: boolean;
  jobs: Record<string, TrackedJob>;
  runs: Record<string, { status: string }>;
  pools: Record<string, { ok: boolean; paused: boolean }>;
  /** Alert keys seen (the newest 200). */
  alerts: string[];
  /**
   * Alerts raised and not yet RECOVERED, by `<pool>|<signature>` (the words without their numbers),
   * with when each was last logged: a re-raise of the same alert is not logged again.
   */
  raised?: Record<string, number>;
  /** Health problems as last logged (lib/health-watch.ts), by key. */
  health?: Record<string, HealthMemo>;
  /** The health problems were recorded once (the first pass after a (re)seed only records). */
  healthSeeded?: boolean;
}

/** Explicit recovery-hold state for a logged health problem. */
export type HealthProblemState =
  | { readonly phase: "active" }
  | {
    readonly phase: "clearing";
    /** When the problem was first seen gone (for `lasted_ms`). */
    readonly clearedAt: number;
    /** Accumulated unblind milliseconds observed clear so far (blind time never counts). */
    readonly unblindClearMs: number;
    /** Timestamp of the previous unblind check while clearing (`null` while blind). */
    readonly lastCheckedAt: number | null;
  };

/** A health problem as last logged: what it was, and since when. */
export interface HealthMemo {
  readonly sig: string;
  readonly sev: "warn" | "bad";
  readonly text: string;
  readonly since: number;
  /** When it was first seen gone (epoch ms): kept for backwards compatibility with older logs. */
  readonly clearedAt?: number;
  /** Explicit hold state: tracks unblind clear time so blind periods never trigger recovery. */
  readonly hold?: HealthProblemState;
}

/** How long a health problem must stay gone before its RECOVERED event (a host's VM limit can flip
 * blocked / recovered every few seconds while VMs boot). */
export const HEALTH_RECOVER_HOLD_MS = 60_000;

/** An alert that stays raised is logged again after this long (a reminder, not a repeat). */
export const ALERT_REPEAT_MS = 24 * 60 * 60_000;

/** A fresh tracker. */
export function newTracker(): TrackerState {
  return {
    v: 1,
    savedAt: 0,
    seeded: false,
    healthSeeded: false,
    jobs: {},
    runs: {},
    pools: {},
    alerts: [],
    health: {},
  };
}

/**
 * A tracker restored from storage: garbage gives a fresh one, and one saved longer than
 * {@linkcode RESEED_MS} ago is re-seeded (it records the next observation without events).
 */
export function restoreTracker(raw: unknown, now: number): TrackerState {
  const t = raw as Partial<TrackerState> | null;
  if (!t || t.v !== 1 || typeof t.jobs !== "object" || typeof t.runs !== "object") {
    return newTracker();
  }
  const state: TrackerState = {
    v: 1,
    savedAt: typeof t.savedAt === "number" ? t.savedAt : 0,
    seeded: t.seeded === true,
    jobs: t.jobs ?? {},
    runs: t.runs ?? {},
    pools: typeof t.pools === "object" && t.pools ? t.pools : {},
    alerts: Array.isArray(t.alerts) ? t.alerts.filter((a) => typeof a === "string") : [],
    raised: isRecord(t.raised)
      ? Object.fromEntries(Object.entries(t.raised).filter(([, v]) => typeof v === "number"))
      : {},
    health: isRecord(t.health) ? t.health as Record<string, HealthMemo> : {},
    healthSeeded: t.healthSeeded === true,
  };
  if (now - state.savedAt > RESEED_MS) {
    state.seeded = false;
    state.healthSeeded = false;
  }
  return state;
}

const FAILED = new Set(["failure", "timed_out", "startup_failure"]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * An alert's signature: its words without their numbers (counts, minutes, ids, times; a name like
 * arm64 keeps its digits), lowercased,
 * so "BLOCKED for 15 min" and "BLOCKED for 45 min" are one alert and a new reason is another. A
 * run id stays: it names one occurrence, so a spill or re-route of another run is a new alert, not
 * a repeat of the last one (the same run's re-raise still is).
 */
export function alertSignature(msg: string): string {
  return msg.toLowerCase().replace(/(?<!\brun )\b\d+(?:[.:]\d+)*/g, "#").replace(/\s+/g, " ")
    .trim().slice(0, 160);
}

/** The original alert a RECOVERED line names (`… (raised N min ago: <alert>`), or `null`. */
function recoveredOf(msg: string): string | null {
  const m = /\(raised [^:]*? ago: (.+)$/s.exec(msg);
  return m ? m[1].replace(/\)\s*$/, "") : null;
}

function conclusionSev(c: string | null | undefined): EventSeverity {
  if (c === "success") return "ok";
  if (c && FAILED.has(c)) return "bad";
  if (c === "action_required") return "warn";
  return "muted"; // cancelled, skipped, neutral, stale
}

/** Where a job runs or waits: its pool's short name, or `GitHub-hosted`. */
export function poolText(job: GhJob): string {
  const c = classifyJob({
    ...job,
    status: job.status === "completed" ? "in_progress" : job.status,
  });
  return c?.pool === GITHUB_POOL ? "GitHub-hosted" : c?.pool ?? "?";
}

/** A job's pool short name (`github` for GitHub-hosted), or `undefined` when unknown. */
export function jobPool(job: GhJob): string | undefined {
  const c = classifyJob({
    ...job,
    status: job.status === "completed" ? "in_progress" : job.status,
  });
  return c?.pool ?? undefined;
}

/** `{ pool }` for a job line, or nothing when the pool is unknown. */
function poolField(job: GhJob): { pool?: string } {
  const pool = jobPool(job);
  return pool ? { pool } : {};
}

/** The failed step's name, if the job JSON has steps. */
export function failedStep(job: GhJob): string | null {
  const s = job.steps?.find((x) => x.conclusion === "failure" || x.conclusion === "timed_out");
  return s?.name ?? null;
}

/**
 * Diff an observation against the tracker: the new state (mutated in place and returned) and the
 * events, oldest first.
 */
export function diffObservation(state: TrackerState, obs: Observation): NewEvent[] {
  const now = obs.now;
  /** GitHub's now: job ages compare GitHub's timestamps with it. */
  const ghNow = now + (obs.clockOffsetMs ?? 0);
  const out: NewEvent[] = [];
  const seeding = !state.seeded;
  const seenJobs = new Set<string>();
  const seenRuns = new Set<string>();

  for (const { repo, run, jobs } of obs.runs) {
    const base = runBase(repo, run);
    const host = runnerHostRule(repo, run.name ?? "workflow") !== undefined;
    const cancelled: GhJob[] = [];
    const lines: NewEvent[] = [];
    for (const job of jobs) {
      const key = String(job.id);
      seenJobs.add(key);
      const prev = state.jobs[key];
      const tracked: TrackedJob = prev ?? { status: job.status };
      if (seeding) {
        // Recorded as is; a job already late gets its first warning a full period from now.
        tracked.status = job.status;
        if (!host && lateNow(job, ghNow)) tracked.warnedAt = now;
        state.jobs[key] = tracked;
        continue;
      }
      const ev = (sev: EventSeverity, kind: EventKind, text: string): NewEvent => ({
        ...base,
        at: now,
        sev,
        kind,
        job: job.name,
        job_id: job.id,
        ...poolField(job),
        text,
        url: job.html_url ?? run.html_url,
      });
      const was = prev?.status ?? null;
      if (job.status !== was) {
        if (job.status === "completed") {
          if (job.conclusion === "cancelled") cancelled.push(job);
          else if (job.conclusion !== "skipped" || was !== null) {
            let text = `finished: ${job.conclusion ?? "unknown"}`;
            if (FAILED.has(job.conclusion ?? "") && !base.untrusted) {
              const step = failedStep(job);
              if (step) text += ` at step "${step}"`;
              const note = obs.annotations.get(job.id);
              if (note) text += ` (${note})`;
            }
            lines.push(ev(conclusionSev(job.conclusion), "finished", text));
          }
        } else if (job.status === "in_progress") {
          const runner = job.runner_name ? ` on ${job.runner_name}` : "";
          lines.push(ev("info", "started", `started on ${poolText(job)}${runner}`));
        } else if (was === null) {
          lines.push(ev("info", "queued", `queued for ${poolText(job)}`));
        }
        tracked.status = job.status;
        tracked.warnedAt = undefined;
      }
      // GitHub-hosted macOS saturated: a long wait for a hosted runner, or GitHub gave up placing
      // the job (its annotation). Once per job; the scheduler reads the same signs to route
      // macOS jobs to our pools.
      if (!tracked.hostedMac && isHostedMacJob(job)) {
        const sat = hostedMacSaturation(job, ghNow, obs.annotations.get(job.id));
        if (sat) {
          tracked.hostedMac = true;
          lines.push(ev("warn", "queued-long", sat));
        }
      }
      // Timers: STALLED and QUEUED-LONG, then every REPEAT_MS.
      const late = host ? null : lateNow(job, ghNow, obs.health);
      if (late && (tracked.warnedAt === undefined || now - tracked.warnedAt >= REPEAT_MS)) {
        tracked.warnedAt = now;
        lines.push(ev(late.capacity ? "info" : "warn", late.kind, late.text));
      }
      state.jobs[key] = tracked;
    }

    // Cancellations: two or more in one run in one round are one line.
    const runKey = String(run.id);
    seenRuns.add(runKey);
    const prevRun = state.runs[runKey];
    const runDone = run.status === "completed" && prevRun?.status !== "completed";
    if (!seeding) {
      if (
        cancelled.length >= 2 ||
        (cancelled.length >= 1 && runDone && run.conclusion === "cancelled")
      ) {
        lines.push({
          ...base,
          at: now,
          sev: "muted",
          kind: "run-cancelled",
          job: null,
          text: `run ${run.id} cancelled (${cancelled.length} job${
            cancelled.length === 1 ? "" : "s"
          })`,
          url: run.html_url,
        });
      } else {
        for (const job of cancelled) {
          lines.push({
            ...base,
            at: now,
            sev: "muted",
            kind: "finished",
            job: job.name,
            job_id: job.id,
            ...poolField(job),
            text: "finished: cancelled",
            url: job.html_url ?? run.html_url,
          });
        }
      }
      const groupedCancel = lines.some((l) => l.kind === "run-cancelled");
      if (runDone && prevRun && !(groupedCancel && run.conclusion === "cancelled")) {
        lines.push({
          ...base,
          at: now,
          sev: conclusionSev(run.conclusion),
          kind: "run-completed",
          job: null,
          text: `run ${run.id} completed: ${run.conclusion ?? "unknown"}`,
          url: run.html_url,
        });
      }
    }
    state.runs[runKey] = { status: run.status ?? "unknown" };
    out.push(...lines);
  }

  // Forget what is no longer observed (finished runs were seen one last time above).
  for (const k of Object.keys(state.jobs)) if (!seenJobs.has(k)) delete state.jobs[k];
  for (const k of Object.keys(state.runs)) if (!seenRuns.has(k)) delete state.runs[k];

  out.push(...healthEvents(state, obs, seeding));
  state.seeded = true;
  state.savedAt = now;
  return out;
}

function runBase(repo: string, run: GhRun) {
  const untrusted = runProvenance(repo, run).untrusted;
  return {
    repo,
    workflow: run.name ?? "workflow",
    branch: run.head_branch ?? "",
    run_id: run.id,
    ...(untrusted ? { untrusted: true } : {}),
  };
}

/** Whether the job's pool is ok with every slot busy, by the fresh health variable. */
function jobPoolFull(job: GhJob, health: HealthState): boolean {
  if (health.state !== "ok") return false;
  const c = classifyJob({ ...job, status: "queued" });
  if (!c || c.pool === GITHUB_POOL) return false;
  const label = currentPools().find((p) => p.id === c.pool)?.label ?? c.pool;
  const h = health.doc.hosts?.[c.pool] ?? health.doc.pools[label];
  if (!h) return false;
  const { state } = poolStatus(h, null);
  // Pools sharing one machine (settings `host`) share its capacity.
  const defs = currentPools();
  const host = defs.find((p) => p.id === c.pool)?.host;
  const mates = host ? defs.filter((p) => p.host === host) : [];
  let shared: { hostBusy: number; hostSlots: number } | undefined;
  if (mates.length > 1) {
    const hs = mates.map((p) => health.doc.hosts?.[p.id] ?? health.doc.pools[p.label]);
    const caps = hs.map((x) => x?.slots ?? 0);
    shared = {
      hostBusy: hs.reduce((n, x) => n + (x?.busy ?? 0), 0),
      hostSlots: Math.max(...caps),
    };
  }
  return poolIsFull({ id: c.pool, state, slots: h.slots, busy: h.busy ?? 0, ...shared });
}

/** Why a GitHub-hosted macOS job shows GitHub's macOS saturated, or `null`. */
function hostedMacSaturation(job: GhJob, now: number, note: string | undefined): string | null {
  const image = job.labels?.find((l) => /^macos\b/i.test(l)) ?? "macos";
  if (job.status === "completed") {
    if (job.runner_name || !note || !NOT_ACQUIRED.test(note)) return null;
    return `HOSTED-MACOS SATURATED: GitHub never placed it on a hosted runner (${image}, ${
      job.conclusion ?? "cancelled"
    })`;
  }
  if (job.runner_name) return null;
  const created = time(job.created_at);
  if (created === null || now - created <= HOSTED_MAC_QUEUE_MS) return null;
  return `HOSTED-MACOS SATURATED: ${
    Math.floor((now - created) / 60_000)
  } min with no hosted runner (${image})`;
}

/** A job late right now: running past STALL_MS, or queued with no runner past QUEUE_LONG_MS. */
function lateNow(
  job: GhJob,
  now: number,
  health?: HealthState,
): { kind: "stalled" | "queued-long"; text: string; capacity?: boolean } | null {
  if (job.status === "in_progress") {
    const started = time(job.started_at) ?? time(job.created_at);
    if (started !== null && now - started > STALL_MS) {
      return {
        kind: "stalled",
        text: `STALLED: running ${Math.floor((now - started) / 60_000)} min on ${poolText(job)}`,
      };
    }
  } else if (job.status !== "completed" && !job.runner_name) {
    const created = time(job.created_at);
    if (created !== null && now - created > QUEUE_LONG_MS) {
      return {
        kind: "queued-long",
        text: `QUEUED-LONG: ${Math.floor((now - created) / 60_000)} min with no runner (${
          poolText(job)
        }${health && jobPoolFull(job, health) ? "; pool full, capacity wait" : ""})`,
        capacity: !!health && jobPoolFull(job, health),
      };
    }
  }
  return null;
}

function healthEvents(state: TrackerState, obs: Observation, seeding: boolean): NewEvent[] {
  const h = obs.health;
  if (h.state !== "ok") return [];
  const out: NewEvent[] = [];
  const pool = (id: string, sev: EventSeverity, text: string): NewEvent => ({
    at: obs.now,
    sev,
    kind: "pool-health",
    repo: "",
    workflow: `pool ${id}`,
    job: null,
    text,
    url: null,
  });
  // Key `state.pools` consistently by pool id (matching lib/health-watch.ts): prefer per-pool
  // `hosts` when present, else map `pools` labels via `poolIdOfLabel`.
  const hostEntries = Object.entries(h.doc.hosts ?? {});
  const poolEntries: {
    id: string;
    legacyKey: string | null;
    ok: boolean;
    paused: boolean;
    reason: string;
  }[] = hostEntries.length > 0
    ? hostEntries.map(([id, p]) => ({
      id,
      legacyKey: p.label,
      ok: p.ok,
      paused: healthIsPaused(p),
      reason: p.reason,
    }))
    : Object.entries(h.doc.pools).map(([label, p]) => ({
      id: poolIdOfLabel(label),
      legacyKey: label,
      ok: p.ok,
      paused: healthIsPaused(p),
      reason: p.reason,
    }));
  for (const entry of poolEntries) {
    const prev = state.pools[entry.id] ??
      (entry.legacyKey && entry.legacyKey !== entry.id ? state.pools[entry.legacyKey] : undefined);
    if (entry.legacyKey && entry.legacyKey !== entry.id && entry.legacyKey in state.pools) {
      delete state.pools[entry.legacyKey];
    }
    if (prev && !seeding) {
      // A pause is reported as not healthy too: only a failure is "unhealthy" (lib/pool-status.ts).
      const paused = entry.paused;
      if (prev.ok && !entry.ok && !paused) {
        out.push(
          pool(entry.id, "bad", `${entry.id} unhealthy${entry.reason ? `: ${entry.reason}` : ""}`),
        );
      }
      if (!prev.ok && !prev.paused && entry.ok) {
        out.push(pool(entry.id, "ok", `${entry.id} healthy again`));
      }
      if (!prev.paused && paused) out.push(pool(entry.id, "warn", `${entry.id} paused`));
      if (prev.paused && !paused) out.push(pool(entry.id, "info", `${entry.id} resumed`));
    }
    state.pools[entry.id] = { ok: entry.ok, paused: entry.paused };
  }
  const known = new Set(state.alerts);
  const raised = state.raised ??= {};
  for (const a of [...h.doc.alerts].sort((x, y) => x.at - y.at)) {
    const key = `${a.at}|${a.pool}|${a.msg}`;
    if (known.has(key)) continue;
    known.add(key);
    state.alerts.push(key);
    // Raised → logged once; the same alert raised again (the watchdog re-raises on its passes, its
    // numbers changed) is not a new problem until it RECOVERS, its words change, or a day passes.
    if (a.msg.startsWith("RECOVERED")) {
      const orig = recoveredOf(a.msg);
      const sig = orig === null ? null : alertSignature(orig);
      const mine = Object.keys(raised).filter((k) => k.startsWith(`${a.pool}|`));
      // The RECOVERED line quotes the alert cut short: clear the raised alert it starts.
      const hit = sig === null ? [] : mine.filter((k) => {
        const s = k.slice(a.pool.length + 1);
        return s.startsWith(sig.replace(/…$/, "")) || sig.startsWith(s);
      });
      for (const k of hit.length ? hit : mine) delete raised[k];
    } else {
      const rk = `${a.pool}|${alertSignature(a.msg)}`;
      const last = raised[rk];
      if (last !== undefined && obs.now - last < ALERT_REPEAT_MS) continue;
      // At a seed, history counts from when it was raised (an old one is soon forgotten).
      raised[rk] = seeding ? Math.min(obs.now, a.at) : obs.now;
    }
    if (seeding) continue;
    out.push({
      at: obs.now,
      sev: a.msg.startsWith("RECOVERED") ? "ok" : "warn",
      kind: "alert",
      repo: "",
      workflow: a.pool === "fleet" ? "fleet" : `pool ${a.pool}`,
      job: null,
      text: a.msg,
      url: null,
    });
  }
  if (state.alerts.length > 200) state.alerts = state.alerts.slice(-200);
  // Bounded: an alert raised and never recovered is forgotten after its repeat period.
  for (const [k, at] of Object.entries(raised)) {
    if (obs.now - at >= ALERT_REPEAT_MS) delete raised[k];
  }
  return out;
}

/** The bounded log. */
export class EventLog {
  #events: FleetEvent[];
  #seq: number;

  constructor(events: readonly FleetEvent[] = [], seq = 0) {
    this.#events = events.slice(-LOG_LIMIT);
    this.#seq = Math.max(seq, ...this.#events.map((e) => e.seq), 0);
  }

  /** Append, numbering each event; returns the appended events. */
  append(events: readonly NewEvent[]): FleetEvent[] {
    const added = events.map((e) => ({ ...e, seq: ++this.#seq }));
    this.#events.push(...added);
    if (this.#events.length > LOG_LIMIT) this.#events = this.#events.slice(-LOG_LIMIT);
    return added;
  }

  /**
   * Insert events that happened earlier (the back-fill), numbering each after the last `seq` (so
   * the page and the journal still see them as new) and placing them by `at` among the lines held.
   */
  insert(events: readonly NewEvent[]): FleetEvent[] {
    const added = events.map((e) => ({ ...e, seq: ++this.#seq }));
    this.#events = mergeEvents(this.#events, added).slice(-LOG_LIMIT);
    return added;
  }

  /** The events after `seq` (all when `seq` is 0 or from another run of the log). */
  after(seq: number): FleetEvent[] {
    if (seq > this.#seq) return [...this.#events];
    return this.#events.filter((e) => e.seq > seq);
  }

  get lastSeq(): number {
    return this.#seq;
  }

  get size(): number {
    return this.#events.length;
  }

  /** Plain JSON for storage. */
  toJSON(): { seq: number; events: FleetEvent[] } {
    return { seq: this.#seq, events: this.#events };
  }

  /** Restore from storage (garbage gives an empty log). */
  static from(raw: unknown): EventLog {
    const r = raw as { seq?: unknown; events?: unknown } | null;
    if (!r || !Array.isArray(r.events)) return new EventLog();
    const events = r.events
      .filter((e): e is FleetEvent =>
        typeof e === "object" && e !== null && typeof (e as FleetEvent).seq === "number" &&
        typeof (e as FleetEvent).text === "string"
      )
      .map((e) => ({
        ...e,
        url: typeof e.url === "string" && e.url.startsWith("https://github.com/") ? e.url : null,
      }));
    return new EventLog(events, typeof r.seq === "number" ? r.seq : 0);
  }
}

/**
 * Merge two event lists in time order (`at`, then `seq`), each seq once: the page adds what it
 * pulls with this, so back-filled lines land at their real times.
 */
export function mergeEvents(
  held: readonly FleetEvent[],
  more: readonly FleetEvent[],
): FleetEvent[] {
  const bySeq = new Map<number, FleetEvent>();
  for (const e of held) bySeq.set(e.seq, e);
  for (const e of more) bySeq.set(e.seq, e);
  return [...bySeq.values()].sort((a, b) => a.at - b.at || a.seq - b.seq);
}

/** Problems: what the "problems only" filter keeps. */
export function isProblem(e: Pick<FleetEvent, "sev">): boolean {
  return e.sev === "warn" || e.sev === "bad";
}

/**
 * What a `problems` filter (the stream's, fleet_events's) keeps: every problem, and a health
 * transition's RECOVERED line too, so a monitor of problems hears the problem end.
 */
export function inProblems(e: Pick<FleetEvent, "sev" | "kind">): boolean {
  return isProblem(e) || e.kind === "health";
}
