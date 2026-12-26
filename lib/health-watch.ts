// Health transitions: the pool / host / fleet problems worth an agent's attention, and the one
// event per change. Fleet logs them (kind `health`, lib/service.ts) and the MCP server's
// fleet_watch_health (mcp/fleet-mcp.ts) notifies about them; both read the same rules from here.
// Pure: the agents' snapshot comes in as a value, the clock as a number.
//
// A problem, per pool (one key `pool <id>`, whatever says it):
// - down / unhealthy (bad): the scheduler says the host is down (unreachable), or the watchdog
//   reports a failure (registration failing, out of disk, …);
// - paused (warn): paused by hand, by the scheduler's or the watchdog's word;
// - blocked on disk (warn), always; blocked because the scheduler can't read GitHub's queue
//   (warn), always;
// - blocked by a capacity policy (a VM limit, RAM, "held back while an Intel macOS job …", a
//   shared budget; warn) only once queued jobs have waited 15 min behind it: a short wait for a
//   slot is the policy working, not a problem.
// Busy (every slot running) is never a problem. Fleet-wide: GitHub polls failing (bad), the
// pool-health variable stale or unreadable (warn), and (from the MCP server only, which can tell)
// Fleet's snapshot itself stale (bad).
//
// De-duplication: each problem has a signature built from its state and the scheduler's stable
// `code` (or the reason's words without their numbers), never the minutes or counts in its text, so
// "blocked 16 min" → "blocked 17 min" is the same problem and logs nothing; a new state or code is a
// change (one event), and a key that clears is one RECOVERED event.

import type { AgentPoolStart, AgentSnapshot } from "./agent-snapshot.ts";
import { HEALTH_RECOVER_HOLD_MS } from "./events.ts";
import type { HealthMemo, HealthProblemState, NewEvent } from "./events.ts";
import { healthIsPaused, poolStatus } from "./pool-status.ts";

/** A capacity-policy block is a problem only once jobs have waited this long behind it. */
export const CAPACITY_PROBLEM_AFTER_MS = 15 * 60_000;

/** The key of the snapshot-staleness problem (the MCP server's own). */
export const SNAPSHOT_KEY = "snapshot";

/** One current problem. */
export interface HealthProblem {
  /** `pool <id>`, `polls`, `pool-health` or `snapshot`. */
  readonly key: string;
  /** The pool, for a pool problem. */
  readonly pool: string | null;
  readonly sev: "warn" | "bad";
  /** What de-duplicates it: its state and code, never its numbers. */
  readonly sig: string;
  /** One line: `<state>: <reason>`. */
  readonly text: string;
  /** Since when, as the source says (epoch ms), or `null`. */
  readonly since: number | null;
}

/** Signature words: lowercase, numbers out, short. */
function words(text: string): string {
  return text.toLowerCase().replace(/\d+(?:[.:]\d+)*/g, "#").replace(/\s+/g, " ").trim()
    .slice(0, 80);
}

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

/** Whether a block is the disk's (always a problem). */
function diskBlock(start: AgentPoolStart | null, reason: string): boolean {
  return start?.code === "disk" || /\bdisk\b/i.test(reason);
}

/** The longest wait (ms) of the jobs queued behind a pool, on GitHub's clock, or 0. */
function longestWait(
  start: AgentPoolStart | null,
  oldestQueuedSince: string | null,
  queued: number,
  ghNow: number,
): number {
  let oldest: number | null = null;
  for (const j of start?.blocked_jobs ?? []) {
    const t = ms(j.queued_at);
    if (t !== null && (oldest === null || t < oldest)) oldest = t;
  }
  if (oldest === null && queued > 0) oldest = ms(oldestQueuedSince);
  return oldest === null ? 0 : Math.max(0, ghNow - oldest);
}

/**
 * The problems now, worst first. `starts` (the scheduler's pool-state file read directly, fresher
 * than the snapshot) overrides the snapshot's `hosts[].start`; `stale` (a warning) adds the
 * snapshot problem.
 */
export function healthProblems(
  snap: AgentSnapshot | null,
  now: number,
  opts: {
    readonly starts?: Readonly<Record<string, AgentPoolStart>> | null;
    readonly stale?: string | null;
  } = {},
): HealthProblem[] {
  const out: HealthProblem[] = [];
  if (opts.stale) {
    out.push({
      key: SNAPSHOT_KEY,
      pool: null,
      sev: "bad",
      sig: "stale",
      text: `stale: ${opts.stale}`,
      since: ms(snap?.written_at),
    });
  }
  if (!snap) return out;
  if (snap.poll?.stale) {
    out.push({
      key: "polls",
      pool: null,
      sev: "bad",
      sig: "failing",
      text: `GitHub polls failing: ${snap.poll.message || "unknown error"} (last good poll ${
        snap.poll.last_success_at ?? "never"
      })`,
      since: ms(snap.poll.last_success_at),
    });
  }
  const h = snap.health;
  // "unavailable" before the first read (or with no pool-health variable and no hosts) is no news.
  const healthBad = h?.state === "stale" || h?.state === "invalid" ||
    (h?.state === "unavailable" && snap.hosts.length > 0 && !/not read yet/.test(h.message));
  if (healthBad) {
    out.push({
      key: "pool-health",
      pool: null,
      sev: "warn",
      sig: h.state,
      text: `pool health ${h.state}${h.message ? `: ${h.message}` : ""}`,
      since: ms(h.checked_at),
    });
  }
  const ghNow = now + (typeof snap.clock_offset_ms === "number" ? snap.clock_offset_ms : 0);
  const cards = new Map(snap.pools.map((p) => [p.id, p]));
  const hosts = new Map(snap.hosts.map((x) => [x.id, x]));
  const ids = [...new Set([...cards.keys(), ...hosts.keys(), ...Object.keys(opts.starts ?? {})])];
  for (const id of ids) {
    const card = cards.get(id) ?? null;
    const host = hosts.get(id) ?? null;
    const start = opts.starts?.[id] ?? host?.start ?? null;
    // One state for the pool, as every Fleet surface shows it (lib/pool-status.ts); without the
    // watchdog's word, the scheduler's alone; without either, the card's.
    const word = host ?? (start ? { ok: true, paused: false, reason: "" } : null);
    const status = word ? poolStatus(word, start) : null;
    const state = status?.state ?? card?.state ?? "unknown";
    const reason = (status?.reason || card?.reason || host?.reason || start?.reason || "").trim();
    const since = ms(start?.state_since) ?? ms(host?.since) ?? ms(card?.state_since);
    const problem = (sev: "warn" | "bad", sig: string, text: string) =>
      out.push({ key: `pool ${id}`, pool: id, sev, sig, text, since });
    if (state === "unhealthy") {
      const code = start?.state === "down" ? `down|${start.code}` : `unhealthy|${words(reason)}`;
      const label = start?.state === "down" ? "down" : "unhealthy";
      problem("bad", code, `${label}${reason ? `: ${reason}` : ""}`);
    } else if (state === "paused" || healthIsPaused(host)) {
      problem("warn", "paused", `paused${reason ? `: ${reason}` : ""}`);
    } else if (state === "blocked") {
      if (diskBlock(start, reason)) {
        problem("warn", "blocked|disk", `blocked on disk: ${reason}`);
      } else if (start?.code === "queue-unknown") {
        problem("warn", "blocked|queue-unknown", `blocked: ${reason}`);
      } else {
        const queued = start?.queued ?? card?.queued ?? 0;
        const waited = longestWait(start, card?.oldest_queued_since ?? null, queued, ghNow);
        if (queued > 0 && waited >= CAPACITY_PROBLEM_AFTER_MS) {
          problem(
            "warn",
            `blocked|${start?.code || words(reason)}`,
            `blocked: ${reason} (jobs waiting ${Math.floor(waited / 60_000)} min)`,
          );
        }
      }
    }
  }
  const rank = (p: HealthProblem) => (p.sev === "bad" ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key));
}

/** A transition: a problem started or changed, or one cleared. */
export interface HealthTransition {
  readonly key: string;
  readonly pool: string | null;
  readonly outcome: "raised" | "changed" | "recovered";
  readonly sev: "warn" | "bad" | "ok";
  readonly text: string;
  /** For a recovery: what it was, and for how long (ms). */
  readonly was?: string;
  readonly lasted_ms?: number;
}

/** The fleet-wide problems that leave the pools' own word unknown (not cleared). */
const BLINDING = new Set([SNAPSHOT_KEY, "polls", "pool-health"]);

/** Whether these problems blind the pools: their data is stale or missing, not healthy. */
export function poolsBlind(cur: readonly HealthProblem[]): boolean {
  return cur.some((p) => BLINDING.has(p.key));
}

/** Resolve a memo's explicit hold state (upgrading legacy `clearedAt`-only memos cleanly). */
function holdOf(was: HealthMemo): HealthProblemState {
  if (was.hold) return was.hold;
  if (was.clearedAt !== undefined) {
    return {
      phase: "clearing",
      clearedAt: was.clearedAt,
      unblindClearMs: 0,
      lastCheckedAt: was.clearedAt,
    };
  }
  return { phase: "active" };
}

/**
 * Diff the problems now against the memo of those last reported: the transitions, and the memo to
 * keep. A problem whose signature is unchanged reports nothing (its text may say other numbers).
 * While the pools are blind (a stale snapshot, failing polls, an unreadable pool-health variable:
 * {@linkcode poolsBlind}), a pool problem missing now is kept as it was and blind time NEVER
 * counts toward {@linkcode HEALTH_RECOVER_HOLD_MS} (no false RECOVERED on the first unblind tick).
 */
export function healthTransitions(
  prev: Readonly<Record<string, HealthMemo>>,
  cur: readonly HealthProblem[],
  now: number,
): { next: Record<string, HealthMemo>; transitions: HealthTransition[] } {
  const blind = poolsBlind(cur);
  const next: Record<string, HealthMemo> = {};
  const transitions: HealthTransition[] = [];
  for (const p of cur) {
    const was = prev[p.key];
    if (was && was.sig === p.sig) {
      // still (or again, within the hold) the same problem: no event, and any pending clear is off
      next[p.key] = was.clearedAt === undefined && was.hold === undefined
        ? was
        : { sig: was.sig, sev: was.sev, text: was.text, since: was.since };
      continue;
    }
    // An episode is timed from when it is first seen: a pool's `since` is when its scheduler state
    // last changed (often hours before this problem, e.g. "degraded" long before "unhealthy"),
    // which made a 3-minute outage report "1110 min". A source time is only taken when it is newer
    // than the previous pass could have seen (within 5 min of now).
    const fresh = p.since !== null && p.since <= now && now - p.since <= 300_000;
    next[p.key] = { sig: p.sig, sev: p.sev, text: p.text, since: fresh ? p.since! : now };
    transitions.push({
      key: p.key,
      pool: p.pool,
      outcome: was ? "changed" : "raised",
      sev: p.sev,
      text: p.text,
    });
  }
  for (const [key, was] of Object.entries(prev)) {
    if (next[key]) continue;
    const hold = holdOf(was);
    if (blind && key.startsWith("pool ")) {
      // Freeze any pending recovery hold while blind so blind time never counts toward the hold.
      if (hold.phase === "clearing") {
        next[key] = {
          sig: was.sig,
          sev: was.sev,
          text: was.text,
          since: was.since,
          clearedAt: hold.clearedAt,
          hold: {
            phase: "clearing",
            clearedAt: hold.clearedAt,
            unblindClearMs: hold.unblindClearMs,
            lastCheckedAt: null,
          },
        };
      } else {
        next[key] = was;
      }
      continue;
    }
    // Gone. A capacity block (`warn`: the VM limit, the Intel-first hold) is held for
    // HEALTH_RECOVER_HOLD_MS of *unblind* clear time before its RECOVERED, timed to when it first
    // went: it flips back and forth while VMs boot. A real fault (`bad`: down, disk, unreachable)
    // recovers at once.
    if (was.sev === "warn" && key.startsWith("pool ")) {
      if (hold.phase === "active") {
        next[key] = {
          sig: was.sig,
          sev: was.sev,
          text: was.text,
          since: was.since,
          clearedAt: now,
          hold: {
            phase: "clearing",
            clearedAt: now,
            unblindClearMs: 0,
            lastCheckedAt: now,
          },
        };
        continue;
      }
      const delta = hold.lastCheckedAt !== null ? Math.max(0, now - hold.lastCheckedAt) : 0;
      const unblindClearMs = hold.unblindClearMs + delta;
      if (unblindClearMs < HEALTH_RECOVER_HOLD_MS) {
        next[key] = {
          sig: was.sig,
          sev: was.sev,
          text: was.text,
          since: was.since,
          clearedAt: hold.clearedAt,
          hold: {
            phase: "clearing",
            clearedAt: hold.clearedAt,
            unblindClearMs,
            lastCheckedAt: now,
          },
        };
        continue;
      }
      transitions.push({
        key,
        pool: key.slice(5),
        outcome: "recovered",
        sev: "ok",
        text: "recovered",
        was: was.text,
        lasted_ms: Math.max(0, hold.clearedAt - was.since),
      });
      continue;
    }
    transitions.push({
      key,
      pool: key.startsWith("pool ") ? key.slice(5) : null,
      outcome: "recovered",
      sev: "ok",
      text: "recovered",
      was: was.text,
      lasted_ms: Math.max(0, (hold.phase === "clearing" ? hold.clearedAt : now) - was.since),
    });
  }
  return { next, transitions };
}

/** A transition as an event line (kind `health`). */
export function healthEvent(t: HealthTransition, now: number): NewEvent {
  const what = t.key.startsWith("pool ") ? t.key : `fleet ${t.key}`;
  const text = t.outcome === "recovered"
    ? `RECOVERED ${what} (was ${t.was ?? "a problem"}; ${
      Math.max(1, Math.round((t.lasted_ms ?? 0) / 60_000))
    } min)`
    : `HEALTH ${what}: ${t.text}`;
  return {
    at: now,
    sev: t.sev,
    kind: "health",
    repo: "",
    workflow: t.pool !== null ? `pool ${t.pool}` : "fleet",
    job: null,
    text,
    url: null,
    ...(t.pool !== null ? { pool: t.pool } : {}),
  };
}
