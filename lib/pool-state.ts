// WHY a pool does not start its queued jobs: the runner scheduler's own per-pool decision, read from
// the `pool-state.json` it writes beside its health file every tick (never guessed here). Schema:
// {"checked_at":epoch,"queue_known":bool,"queue_unknown_since":epoch|null,"pools":{"<pool>":{label,
// state,code,reason,detail,state_since,reason_since,slots,busy,free,queued,unvetted,
// blocked_jobs:[{repo,run_id,job_id,name,queued_at,waiting_s}],slot_states:[{slot,phase,since,job:"repo=… run=… job=…"}]}}}.
// `state` is healthy / degraded / blocked / down / paused: a pool whose job runs fine but which cannot
// START the next one is degraded (every slot busy), blocked (a free slot, a gate holds the launch),
// paused or down, never healthy. Pure: the file comes in as a value; garbage parses to `null`.
// Optional additions to v1, read leniently (absent: not draining, release unknown): a top-level
// `hosts` map (host id → {pools, release, release_wanted, draining: {since, reason, actor}|null})
// and per pool `draining: {by: "host"|"pool", since}|null`, with `code` "draining" while it is set.
// Each pool's start carries its host's entry, so the views read a host's drain and release from it.

/** Whether a pool can start jobs. */
export type StartState = "healthy" | "degraded" | "blocked" | "down" | "paused";

/** A queued job the pool cannot start now. */
export interface BlockedJob {
  readonly repo: string;
  readonly runId: number;
  readonly jobId: number;
  readonly name: string;
  /** Epoch ms, or `null`. */
  readonly queuedAt: number | null;
}

/** The job a slot took, as the scheduler's slot file says (`repo=… run=… job=…`). */
export interface SlotJob {
  readonly repo: string;
  readonly runId: number;
  readonly jobId: number;
}

/** One slot that is busy. */
export interface SlotState {
  readonly slot: number;
  /** booting / ready / registering / listening / running. */
  readonly phase: string;
  /** Epoch ms the phase's clock started, or `null`. */
  readonly since: number | null;
  /** The job this slot runs, when the scheduler names it (`null`: none yet, or not said). */
  readonly job?: SlotJob | null;
}

/**
 * A scheduler slot's job line (`repo=owner/name run=123 job=456`, the slot folder's `job` file and
 * pool-state.json's `slot_states[].job`), or `null`.
 */
export function parseSlotJob(v: unknown): SlotJob | null {
  if (typeof v !== "string" || v.length > 400) return null;
  const repo = /(?:^|\s)repo=([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+)(?:\s|$)/.exec(v)?.[1];
  const run = /(?:^|\s)run=(\d{1,18})(?:\s|$)/.exec(v)?.[1];
  const job = /(?:^|\s)job=(\d{1,18})(?:\s|$)/.exec(v)?.[1];
  if (!repo || repo.includes("..") || !run || !job) return null;
  const runId = Number(run);
  const jobId = Number(job);
  if (!Number.isSafeInteger(runId) || !Number.isSafeInteger(jobId)) return null;
  return { repo, runId, jobId };
}

/** A host's drain: running jobs finish, nothing new launches on any of its pools. */
export interface HostDrain {
  /** Epoch ms. */
  readonly since: number;
  readonly reason: string;
  /** Who drained it (the helper's `--actor`, the API's `Fleet-Actor`). */
  readonly actor: string;
}

/** A host as the scheduler reports it (pool-state `hosts`). */
export interface HostState {
  readonly id: string;
  readonly pools: readonly string[];
  /** The sha256 of the host's script set now, or `null` (unknown). */
  readonly release: string | null;
  /** The release it should run, or `null` (unknown). */
  readonly releaseWanted: string | null;
  readonly draining: HostDrain | null;
}

/** Why a pool drains: its host's drain, or its own. */
export interface PoolDrain {
  readonly by: "host" | "pool";
  /** Epoch ms. */
  readonly since: number;
}

/** One pool's start state, as the scheduler decided it. */
export interface PoolStart {
  readonly state: StartState;
  /** A stable code: ram, disk, vm-limit, shared-budget, capacity, host-unreachable, paused, ... */
  readonly code: string;
  /** Plain words with the numbers ("waiting for RAM: 12 of 16 GB in use by ..., needs 8"). */
  readonly reason: string;
  /** The scheduler's own log text for the gate, when one spoke. */
  readonly detail: string | null;
  /** Epoch ms the state began / the reason code began. */
  readonly stateSince: number | null;
  readonly reasonSince: number | null;
  readonly slots: number | null;
  readonly busy: number | null;
  readonly free: number | null;
  /** Vetted queued jobs on the pool's label. */
  readonly queued: number;
  readonly blockedJobs: readonly BlockedJob[];
  readonly slotStates: readonly SlotState[];
  /** Draining (`code` is `draining`); absent or `null`: not draining. */
  readonly draining?: PoolDrain | null;
  /** The host it runs on, from `hosts` (its `pools`) or the pool's `host`; absent: not reported. */
  readonly hostState?: HostState | null;
}

/** The parsed file. */
export interface PoolStateDoc {
  /** Epoch ms of the scheduler's tick. */
  readonly checkedAt: number;
  /** False while the scheduler cannot read GitHub's queue (it launches nothing then). */
  readonly queueKnown: boolean;
  readonly queueUnknownSince: number | null;
  readonly pools: Readonly<Record<string, PoolStart>>;
  /** By host id; empty when the scheduler doesn't report hosts. */
  readonly hosts: Readonly<Record<string, HostState>>;
}

/** Older than this the scheduler is not ticking: its reasons are not shown as current. */
export const POOL_STATE_STALE_MS = 5 * 60_000;

const STATES = new Set<StartState>(["healthy", "degraded", "blocked", "down", "paused"]);
const num = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) ? v : null;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const ms = (secs: number | null): number | null => (secs === null ? null : secs * 1000);

/** A release id: the sha256 (hex) of a host's script set. */
const RELEASE = /^[0-9a-f]{64}$/;
const HOST_ID = /^[\w.+-]{1,100}$/;
const clean = (v: unknown, max: number) =>
  // deno-lint-ignore no-control-regex
  str(v).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);
const release = (v: unknown): string | null => typeof v === "string" && RELEASE.test(v) ? v : null;

/** The `hosts` map, leniently: a bad entry or field is left out, never the whole document. */
function parseHosts(v: unknown): Record<string, HostState> {
  const out: Record<string, HostState> = {};
  if (!isObj(v)) return out;
  for (const [id, raw] of Object.entries(v)) {
    if (!HOST_ID.test(id) || !isObj(raw)) continue;
    const d = raw.draining;
    const since = isObj(d) ? num(d.since) : null;
    out[id] = {
      id,
      pools: Array.isArray(raw.pools)
        ? raw.pools.filter((p): p is string => typeof p === "string").slice(0, 100)
        : [],
      release: release(raw.release),
      releaseWanted: release(raw.release_wanted),
      draining: isObj(d) && since !== null
        ? { since: since * 1000, reason: clean(d.reason, 300), actor: clean(d.actor, 40) }
        : null,
    };
  }
  return out;
}

/** A pool's `draining`, or `null`. */
function parsePoolDrain(v: unknown): PoolDrain | null {
  if (!isObj(v)) return null;
  const since = num(v.since);
  return (v.by === "host" || v.by === "pool") && since !== null
    ? { by: v.by, since: since * 1000 }
    : null;
}

function parseIso(v: unknown): number | null {
  if (typeof v !== "string" || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** Parse the scheduler's pool-state file; `null` when it is not one. */
export function parsePoolState(data: unknown): PoolStateDoc | null {
  if (!isObj(data)) return null;
  const checked = num(data.checked_at);
  if (checked === null || !isObj(data.pools)) return null;
  const hosts = parseHosts(data.hosts);
  const hostOf = (id: string, named: unknown): HostState | null =>
    (typeof named === "string" ? hosts[named] : undefined) ??
      Object.values(hosts).find((h) => h.pools.includes(id)) ?? null;
  const pools: Record<string, PoolStart> = {};
  for (const [id, raw] of Object.entries(data.pools)) {
    if (!isObj(raw)) continue;
    const state = str(raw.state) as StartState;
    if (!STATES.has(state)) continue;
    const blocked: BlockedJob[] = [];
    if (Array.isArray(raw.blocked_jobs)) {
      for (const j of raw.blocked_jobs) {
        if (!isObj(j)) continue;
        const runId = num(j.run_id);
        const jobId = num(j.job_id);
        if (runId === null || jobId === null) continue;
        blocked.push({
          repo: str(j.repo),
          runId,
          jobId,
          name: str(j.name),
          queuedAt: parseIso(j.queued_at),
        });
      }
    }
    const slotStates: SlotState[] = [];
    if (Array.isArray(raw.slot_states)) {
      for (const s of raw.slot_states) {
        if (!isObj(s)) continue;
        const slot = num(s.slot);
        if (slot === null) continue;
        const job = parseSlotJob(s.job);
        slotStates.push({
          slot,
          phase: str(s.phase),
          since: ms(num(s.since)),
          ...(job ? { job } : {}),
        });
      }
    }
    pools[id] = {
      state,
      code: str(raw.code),
      reason: str(raw.reason),
      detail: str(raw.detail) || null,
      stateSince: ms(num(raw.state_since)),
      reasonSince: ms(num(raw.reason_since)),
      slots: num(raw.slots),
      busy: num(raw.busy),
      free: num(raw.free),
      queued: num(raw.queued) ?? 0,
      blockedJobs: blocked,
      slotStates,
      draining: parsePoolDrain(raw.draining),
      hostState: hostOf(id, raw.host),
    };
  }
  return {
    checkedAt: checked * 1000,
    queueKnown: data.queue_known !== false,
    queueUnknownSince: ms(num(data.queue_unknown_since)),
    pools,
    hosts,
  };
}

/** The doc's pools while it is current; none once the scheduler stopped ticking. */
export function currentPoolStarts(
  doc: PoolStateDoc | null,
  now: number,
): Readonly<Record<string, PoolStart>> {
  if (!doc || now - doc.checkedAt > POOL_STATE_STALE_MS) return {};
  if (doc.queueKnown) return doc.pools;
  // The queue is unknown: nothing launches anywhere, whatever each pool last said — except pools
  // already paused or draining keep their explicit reason / code instead of being clobbered.
  const since = doc.queueUnknownSince ?? doc.checkedAt;
  const out: Record<string, PoolStart> = {};
  for (const [id, p] of Object.entries(doc.pools)) {
    const isDraining = p.draining != null || p.code === "draining" ||
      p.hostState?.draining != null;
    out[id] = p.state === "paused" || isDraining ? p : {
      ...p,
      state: "blocked",
      code: "queue-unknown",
      reason: "the scheduler cannot read GitHub's queue (API errors): nothing launches",
      stateSince: since,
      reasonSince: since,
    };
  }
  return out;
}

/** A release id as Fleet shows it: its first 12 characters; `""` when unknown. */
export const releaseText = (r: string | null): string => (r ? r.slice(0, 12) : "");

/** Whether a host runs another release than it should (both known and different). */
export function upgradePending(h: HostState | null | undefined): boolean {
  return !!h && h.release !== null && h.releaseWanted !== null && h.release !== h.releaseWanted;
}

/**
 * Why a draining pool drains, in plain words ("host linux-box: kernel upgrade (fleet-jo)"); `null`
 * when it isn't draining.
 */
export function drainText(p: PoolStart | null | undefined): string | null {
  if (!p?.draining) return null;
  const h = p.hostState;
  if (p.draining.by === "host" && h) {
    const d = h.draining;
    const why = d?.reason ? `: ${d.reason}` : "";
    return `host ${h.id} draining${why}${d?.actor ? ` (${d.actor})` : ""}`;
  }
  return p.reason || "pool draining";
}

/** Every host the starts report (from their pools), by id. */
export function hostStates(
  starts: readonly (PoolStart | null | undefined)[],
): Record<string, HostState> {
  const out: Record<string, HostState> = {};
  for (const s of starts) if (s?.hostState) out[s.hostState.id] = s.hostState;
  return out;
}

/** "3 min", "2 h 5 min", "40 s". */
function span(msSpan: number): string {
  const s = Math.max(0, Math.round(msSpan / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 120 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/**
 * The one line a pool card shows: empty for a healthy pool, else the state, the reason and for how
 * long ("blocked 12 min: waiting for RAM: 12 of 16 GB in use by ..., needs 8 (3 jobs wait)").
 */
export function startLine(p: PoolStart | null | undefined, now: number): string {
  if (!p || p.state === "healthy") return "";
  const forHow = p.stateSince !== null && now - p.stateSince >= 60_000
    ? ` ${span(now - p.stateSince)}`
    : "";
  const n = p.blockedJobs.length;
  const jobs = n > 0 ? ` (${n} job${n === 1 ? "" : "s"} wait${n === 1 ? "s" : ""})` : "";
  return `${p.state}${forHow}: ${p.reason}${jobs}`;
}

/**
 * Pools blocked or down with a free slot and waiting jobs for at least `afterMs`: what deserves an
 * alert (the scheduler raises the same condition in its own alert log).
 */
export function longBlocked(
  pools: Readonly<Record<string, PoolStart>>,
  now: number,
  afterMs: number,
): { readonly pool: string; readonly start: PoolStart; readonly forMs: number }[] {
  const out = [];
  for (const [pool, start] of Object.entries(pools)) {
    if (start.state !== "blocked" && start.state !== "down") continue;
    if ((start.free ?? 0) <= 0 || start.blockedJobs.length === 0) continue;
    const forMs = start.stateSince === null ? 0 : now - start.stateSince;
    if (forMs >= afterMs) out.push({ pool, start, forMs });
  }
  return out;
}
