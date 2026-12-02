// The Fleet nudge hook's decisions (scripts/fleet-nudge.ts runs them): keep a Claude Code session
// looking at the self-hosted runner pools, so idle runners are never left unnoticed while it
// watches single runs. Pure: the state, the clock (epoch seconds), the memo and the hook's input
// come in as values (tests/claude-plugin.test.ts).
//
// The pools come from Fleet's own `snapshot.json` first (each host's `start`, the scheduler's
// start state as Fleet last saw it), else the runner scheduler's `pool-state.json`. Either is
// ignored when older than STALE_S, and then the hook says nothing. A pool is idle when the
// scheduler's code is `idle`, it has slots, runs nothing and has nothing queued; paused pools and
// the ignore list are left out. Three modes:
//
//   --context    SessionStart: the pools' state and the standing instruction to arm
//                fleet_watch_idle, plus the pools idle IDLE_NOTE_S or more.
//   --post-tool  PostToolUse: the pools idle IDLE_NOTE_S or more, at most once per NOTE_EVERY_S.
//   --stop       Stop: a pool idle IDLE_STOP_S or more blocks the stop ONCE per idle episode (the
//                pools and their idle-since times), never while a Stop hook is already active.

/** A pool idle this long is named (s). */
export const IDLE_NOTE_S = 15 * 60;
/** …and this long blocks a stop once (s). */
export const IDLE_STOP_S = 30 * 60;
/** At most one PostToolUse note this often (s). */
export const NOTE_EVERY_S = 10 * 60;
/** State older than this is not current: the hook stays silent (s). */
export const STALE_S = 10 * 60;

/** The hook modes. */
export type NudgeMode = "--context" | "--post-tool" | "--stop";

/** One pool's start state, from either source. */
export interface PoolRow {
  readonly name: string;
  readonly code: string;
  readonly paused: boolean;
  readonly slots: number;
  readonly busy: number;
  readonly queued: number;
  /** Epoch seconds the current reason (else state) began, or `null`. */
  readonly since: number | null;
}

/** An idle pool and for how long. */
export interface IdlePool {
  readonly name: string;
  /** Epoch seconds it went idle: the episode's key. */
  readonly since: number;
  readonly idleS: number;
}

/** What the hook remembers between calls (in the plugin's data folder). */
export interface NudgeMemo {
  /** The last PostToolUse note (epoch s). */
  readonly noted_at?: number;
  /** The idle episode the last Stop block was for. */
  readonly stop_episode?: string;
  /** When the last Stop block was (epoch s): the next waits STOP_COOLDOWN_S at least. */
  readonly stop_at?: number;
  /** Every hook is silent until then (epoch s): `/fleet:pause`. */
  readonly paused_until?: number;
  /** Sessions that have used a Fleet / ci tool: session id → when last seen (epoch s). */
  readonly sessions?: Readonly<Record<string, number>>;
}

/** A tool call that switches a session's nudges on: any Fleet or ci MCP tool (plugin or hand-registered). */
export const ACTIVATING_TOOL = /^mcp__(?:plugin_fleet_(?:fleet|ci)|fleet|ci)__/;
/** How long a session stays known without a Fleet / ci call before its entry is dropped. */
export const SESSION_TTL_S = 48 * 3600;
/** After a Stop block, the next one waits at least this long (pools crossing 30 min one by one). */
export const STOP_COOLDOWN_S = 60 * 60;

/** Whether `/fleet:pause` holds now. */
export function isPaused(memo: NudgeMemo, now: number): boolean {
  return typeof memo.paused_until === "number" && memo.paused_until > now;
}

/** `8h`, `90m`, `2h30m`, `1d` or plain seconds → seconds (`null`: not a duration; at most 7 days). */
export function parseDuration(text: string): number | null {
  const t = text.trim().toLowerCase();
  if (/^\d+$/.test(t)) return Math.min(Number(t), 7 * 86400) || null;
  const m = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?$/.exec(t);
  if (!m || !(m[1] || m[2] || m[3])) return null;
  const s = Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60;
  return s > 0 ? Math.min(s, 7 * 86400) : null;
}

/** Whether the hooks speak in this session, and the memo with its session record kept current. */
export interface Activation {
  readonly active: boolean;
  /** This call is the session's first Fleet / ci tool call. */
  readonly activated: boolean;
  /** The memo to save, or `null` when it didn't change. */
  readonly memo: NudgeMemo | null;
}

/** The hook's answer: what to print (a JSON object) and the memo to save, each or neither. */
export interface NudgeDecision {
  readonly output: Record<string, unknown> | null;
  readonly memo: NudgeMemo | null;
}

const NOTHING: NudgeDecision = { output: null, memo: null };

/**
 * The session gate: the hooks stay silent in a session until it calls a Fleet or ci tool
 * (ACTIVATING_TOOL, in PostToolUse), so a session that never touches CI never hears about the
 * fleet; a resumed or compacted session that did hears again at SessionStart. Entries older than
 * SESSION_TTL_S are dropped.
 */
export function activation(
  mode: string,
  memo: NudgeMemo,
  hookInput: unknown,
  now: number,
): Activation {
  const input = isObj(hookInput) ? hookInput : {};
  const sid = str(input.session_id);
  const before = isObj(memo.sessions) ? memo.sessions : {};
  const sessions: Record<string, number> = {};
  let pruned = false;
  for (const [k, t] of Object.entries(before)) {
    if (typeof t === "number" && now - t < SESSION_TTL_S) sessions[k] = t;
    else pruned = true;
  }
  const known = sid !== "" && sid in sessions;
  const activates = sid !== "" && mode === "--post-tool" &&
    ACTIVATING_TOOL.test(str(input.tool_name));
  if (activates) sessions[sid] = now;
  const changed = pruned || activates;
  return {
    active: known || activates,
    activated: activates && !known,
    memo: changed ? { ...memo, sessions } : null,
  };
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** An ISO time as epoch seconds, or `null`. */
function isoS(v: unknown): number | null {
  if (typeof v !== "string" || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

/** An epoch-seconds field, or `null`. */
function epochS(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
}

/**
 * The pools from Fleet's `snapshot.json` (hosts with a `start`), or `null` when the file isn't
 * one, is older than STALE_S (`written_at`, Fleet's heartbeat) or carries no start state.
 */
export function poolsFromSnapshot(snap: unknown, now: number): PoolRow[] | null {
  if (!isObj(snap) || !Array.isArray(snap.hosts)) return null;
  const written = isoS(snap.written_at);
  if (written === null || now - written > STALE_S) return null;
  const rows: PoolRow[] = [];
  for (const h of snap.hosts) {
    if (!isObj(h) || !isObj(h.start) || !str(h.id)) continue;
    const st = h.start;
    rows.push({
      name: str(h.id),
      code: str(st.code),
      paused: h.paused === true || st.state === "paused",
      slots: num(st.slots ?? h.slots),
      busy: num(st.busy),
      queued: num(st.queued),
      since: isoS(st.reason_since) ?? isoS(st.state_since),
    });
  }
  return rows.length ? rows : null;
}

/** The pools from the scheduler's `pool-state.json`, or `null` (not one, or older than STALE_S). */
export function poolsFromPoolState(doc: unknown, now: number): PoolRow[] | null {
  if (!isObj(doc) || !isObj(doc.pools)) return null;
  const checked = epochS(doc.checked_at);
  if (checked === null || now - checked > STALE_S) return null;
  const rows: PoolRow[] = [];
  for (const [name, p] of Object.entries(doc.pools)) {
    if (!isObj(p)) continue;
    rows.push({
      name,
      code: str(p.code),
      paused: p.state === "paused",
      slots: num(p.slots),
      busy: num(p.busy),
      queued: num(p.queued),
      since: epochS(p.reason_since) ?? epochS(p.state_since),
    });
  }
  return rows;
}

/** Fleet's view first, the scheduler's as the fallback; `null`: nothing current. */
export function currentPools(snap: unknown, poolState: unknown, now: number): PoolRow[] | null {
  return poolsFromSnapshot(snap, now) ?? poolsFromPoolState(poolState, now);
}

/** The ignore list from a text file: one pool a line, `#` starts a comment. */
export function parseIgnoreText(text: string): string[] {
  return text.split(/\r?\n/).map((l) => l.split("#")[0].trim()).filter(Boolean);
}

/**
 * The runner scheduler's start codes that mean the HOST has no room (its VM limit, RAM, a shared
 * budget, the Intel-first rule): a free slot of another pool on that machine can't start a job
 * either, so it isn't idle work-wise.
 */
export const HOST_LIMIT_CODES: ReadonlySet<string> = new Set([
  "vm-limit",
  "macos-vm-limit",
  "ram",
  "shared-budget",
  "intel-first",
]);

/** Pool → machine id from Fleet's `machines.json` (`machines[].pools[].pool`); empty if none. */
export function machinesOf(doc: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!isObj(doc) || !Array.isArray(doc.machines)) return out;
  for (const m of doc.machines) {
    if (!isObj(m) || !str(m.id) || !Array.isArray(m.pools)) continue;
    for (const p of m.pools) {
      const name = isObj(p) ? str(p.pool) : str(p);
      if (name) out.set(name, str(m.id));
    }
  }
  return out;
}

/** The machines where some pool is held by a host limit (HOST_LIMIT_CODES). */
function limitedMachines(rows: readonly PoolRow[], machineOf: ReadonlyMap<string, string>) {
  const out = new Set<string>();
  for (const p of rows) {
    const m = machineOf.get(p.name);
    if (m && HOST_LIMIT_CODES.has(p.code)) out.add(m);
  }
  return out;
}

/**
 * The idle pools, longest idle first. A pool on a machine whose host is at a limit
 * (`machineOf`, HOST_LIMIT_CODES) is left out: its free slot can't start a job now.
 */
export function idlePools(
  rows: readonly PoolRow[],
  now: number,
  ignore: ReadonlySet<string>,
  machineOf: ReadonlyMap<string, string> = new Map(),
) {
  const out: IdlePool[] = [];
  const limited = limitedMachines(rows, machineOf);
  for (const p of rows) {
    if (ignore.has(p.name) || p.paused || !p.slots) continue;
    if (p.code !== "idle" || p.busy || p.queued) continue;
    const m = machineOf.get(p.name);
    if (m && limited.has(m)) continue;
    const since = p.since ?? now;
    out.push({ name: p.name, since, idleS: Math.max(0, now - since) });
  }
  return out.sort((a, b) => b.idleS - a.idleS || a.name.localeCompare(b.name));
}

/** `a idle 20 min, b idle 16 min`. */
export function formatIdle(pools: readonly IdlePool[]): string {
  return pools.map((p) => `${p.name} idle ${Math.floor(p.idleS / 60)} min`).join(", ");
}

/** One line per pool with slots: `pool: busy/slots busy, N queued, code`. */
export function formatSummary(rows: readonly PoolRow[]): string {
  return rows.filter((p) => p.slots)
    .map((p) =>
      `${p.name}: ${p.busy}/${p.slots} busy, ${p.queued} queued, ${p.paused ? "paused" : p.code}`
    )
    .join("; ");
}

/** The Stop episode's key: every long-idle pool with its idle-since time. */
export function episodeKey(pools: readonly IdlePool[]): string {
  return pools.map((p) => `${p.name}@${p.since}`).join(",");
}

function context(event: string, text: string): Record<string, unknown> {
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
}

/** What the hook does in `mode` with the current pools (`null`: nothing current: silent). */
export function decide(
  mode: string,
  rows: readonly PoolRow[] | null,
  now: number,
  memo: NudgeMemo,
  hookInput: unknown,
  ignore: ReadonlySet<string> = new Set(),
  machineOf: ReadonlyMap<string, string> = new Map(),
  /** The event a `--context` answer is for (`PostToolUse` when a session switches on). */
  contextEvent = "SessionStart",
): NudgeDecision {
  if (rows === null) return NOTHING;
  const idle = idlePools(rows, now, ignore, machineOf);
  if (mode === "--context") {
    const long = idle.filter((p) => p.idleS >= IDLE_NOTE_S);
    let text = `[fleet] Runner fleet right now: ${formatSummary(rows)}. ` +
      "Before other work: arm fleet_watch_idle (Fleet MCP; mode any, idle_for_s 900, " +
      "expires_in_s 86400) and check fleet_pool_health on every monitor re-arm. " +
      "Queue independent stages (a gate and its pre-build) in parallel on the same SHA.";
    if (long.length) text += ` IDLE NOW: ${formatIdle(long)} — queue work for them.`;
    return { output: context(contextEvent, text), memo: null };
  }
  if (mode === "--post-tool") {
    const long = idle.filter((p) => p.idleS >= IDLE_NOTE_S);
    if (!long.length || now - num(memo.noted_at) < NOTE_EVERY_S) return NOTHING;
    return {
      output: context(
        "PostToolUse",
        `[fleet] Idle self-hosted pools: ${formatIdle(long)}. Queue work for them (a gate, a ` +
          "pre-build, a pending re-run) or say why they stay idle.",
      ),
      memo: { ...memo, noted_at: now },
    };
  }
  if (mode === "--stop") {
    if (isObj(hookInput) && hookInput.stop_hook_active) return NOTHING;
    const long = idle.filter((p) => p.idleS >= IDLE_STOP_S);
    if (!long.length) return NOTHING;
    const episode = episodeKey(long);
    // Block only for a pool idle spell the last block didn't name: the same pools, or fewer of
    // them (one took work), never block twice.
    const seen = new Set((memo.stop_episode ?? "").split(",").filter(Boolean));
    if (episode.split(",").every((k) => seen.has(k))) return NOTHING;
    // Pools crossing the bound one after another: one block an hour at most.
    if (typeof memo.stop_at === "number" && now - memo.stop_at < STOP_COOLDOWN_S) return NOTHING;
    return {
      output: {
        decision: "block",
        reason: `[fleet] Pools have been idle 30+ min: ${formatIdle(long)}. Queue work for them ` +
          "now, or state in your reply why they should stay idle.",
      },
      memo: { ...memo, stop_episode: episode, stop_at: now },
    };
  }
  return NOTHING;
}
