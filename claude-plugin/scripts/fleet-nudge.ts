// The Fleet nudge hook (hooks/hooks.json): SessionStart `--context`, PostToolUse `--post-tool`
// (Fleet / ci tools) and `--watch` (every tool), Stop `--stop`; the decisions are scripts/nudge.ts.
// Run as
//
//   deno run --no-config --no-prompt --allow-env=<PATH_ENV>,FLEET_NUDGE --allow-read \
//     --allow-write=<plugin data> scripts/fleet-nudge.ts <mode> --memo <plugin data>/nudge.json
//
// Reads Fleet's snapshot.json (else the scheduler's pool-state.json), its settings, the tail of its
// event journal (fleet-events.jsonl) and the plugin's claude-plugin.json; writes only its memos in
// the plugin's own data folder (`nudge.json`, and `watch-<session id>.json` per session that used a
// ci owner); no network, no subprocess. Silent on every error, on stale or missing data and when
// turned off (`FLEET_NUDGE=0`, or `nudge.enabled: false` in claude-plugin.json); never exits
// non-zero, and gives up after HARD_STOP_MS so a session never waits on it.
//
// `--watch` is the ci_watch surface alone, on every PostToolUse: it records the session's ci owner
// from ci_watch / ci_dispatch / ci_rerun calls and hands the session its owners' outcomes. Its fast
// path (no memo for the session, or no owner in it) reads nothing but stdin and that memo.

import {
  chooseSettings,
  dirOf,
  fleetDataDir,
  homeDir,
  LOCAL_CONFIG_FILE,
  machinePaths,
  type NudgeConfig,
  parsePluginConfig,
  PLUGIN_CONFIG_FILE,
  type PluginConfig,
  SETTINGS_FILE,
} from "./paths.ts";
import {
  activation,
  currentPools,
  decide,
  decideWatch,
  formatAgyOutput,
  hasOwners,
  isPaused,
  machinesOf,
  markPendingContext,
  type NudgeMemo,
  parseDuration,
  parseWatchMemo,
  parseWatchText,
  recordOwner,
  SESSION_TTL_S,
  sessionIdOf,
  takePendingContext,
  WATCH_TAIL_BYTES,
  type WatchMemo,
  watchMemoName,
  type WatchOutcome,
  withWatch,
} from "./nudge.ts";
import {
  AGENT_SNAPSHOT_FILE,
  JOURNAL_FILE,
  JOURNAL_OLD_FILE,
  MACHINES_FILE,
} from "../../lib/agent-files.ts";

const OS = Deno.build.os;
const SEP = OS === "windows" ? "\\" : "/";
/** The hook never runs longer than this (ms). */
const HARD_STOP_MS = 2_000;
/** Inputs larger than this are not read (bytes). */
const MAX_INPUT = 1 << 20;

function env(name: string): string | undefined {
  try {
    return Deno.env.get(name);
  } catch {
    return undefined;
  }
}

function readText(path: string): string | null {
  try {
    return Deno.readTextFileSync(path);
  } catch {
    return null;
  }
}

function readJson(path: string | null): unknown {
  if (!path) return null;
  const t = readText(path);
  if (t === null) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

/** A file's last `max` bytes as text (`partial`: it was cut), or `null`. */
function readTail(path: string, max: number): { text: string; partial: boolean } | null {
  let file: Deno.FsFile | undefined;
  try {
    file = Deno.openSync(path, { read: true });
    const size = file.statSync().size;
    const from = Math.max(0, size - max);
    file.seekSync(from, Deno.SeekMode.Start);
    const buf = new Uint8Array(size - from);
    let off = 0;
    while (off < buf.length) {
      const n = file.readSync(buf.subarray(off));
      if (n === null || n === 0) break;
      off += n;
    }
    return { text: new TextDecoder().decode(buf.subarray(0, off)), partial: from > 0 };
  } catch {
    return null;
  } finally {
    file?.close();
  }
}

async function readStdin(): Promise<unknown> {
  try {
    const chunks: Uint8Array[] = [];
    let n = 0;
    for await (const c of Deno.stdin.readable) {
      n += c.length;
      if (n > MAX_INPUT) return null;
      chunks.push(c);
    }
    const all = new Uint8Array(n);
    let o = 0;
    for (const c of chunks) {
      all.set(c, o);
      o += c.length;
    }
    return JSON.parse(new TextDecoder().decode(all));
  } catch {
    return null;
  }
}

function flag(name: string): string | null {
  const i = Deno.args.indexOf(name);
  return i >= 0 && Deno.args[i + 1] ? Deno.args[i + 1] : null;
}

function saveJson(path: string, value: unknown): void {
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    Deno.writeTextFileSync(tmp, JSON.stringify(value), { createNew: true, mode: 0o600 });
    Deno.renameSync(tmp, path);
  } catch {
    try {
      Deno.removeSync(tmp);
    } catch {
      // already absent
    }
    // the memo is a nicety: without it the hook only repeats itself
  }
}

const saveMemo = (path: string, memo: NudgeMemo) => saveJson(path, memo);

/** The idle-runner nudge's answer in `mode` (`null`: silent), its memo saved. */
function idleNudge(
  mode: string,
  input: unknown,
  dataDir: string,
  home: string | null,
  cfg: PluginConfig,
  pendingSummary = false,
): Record<string, unknown> | null {
  const n = cfg.nudge;
  if (
    !n.enabled || (mode === "--context" && !n.context) ||
    ((mode === "--post-tool" || mode === "--pre-invocation") && !n.postTool) ||
    (mode === "--stop" && !n.stop)
  ) {
    return null;
  }
  const settings = chooseSettings(
    readJson(`${dataDir}${SEP}${SETTINGS_FILE}`),
    readJson(`${dataDir}${SEP}${LOCAL_CONFIG_FILE}`),
  );
  const paths = machinePaths(dataDir, settings, home, OS, cfg);
  const now = Math.floor(Date.now() / 1000);
  const rows = currentPools(
    readJson(`${dataDir}${SEP}${AGENT_SNAPSHOT_FILE}`),
    readJson(paths.poolStateFile),
    now,
  );
  if (rows === null) return null;
  const ignore = n.ignorePools ?? [];
  const memoPath = flag("--memo");
  const raw = readJson(memoPath);
  const memo: NudgeMemo = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : {};
  if (isPaused(memo, now)) return null;
  // Silent until this session has used a Fleet / ci tool (activation in nudge.ts).
  const gate = activation(mode, memo, input, now);
  let current = gate.memo ?? memo;
  let extraChanged = false;
  let deliverSummary = gate.activated;
  if (pendingSummary) {
    const taken = takePendingContext(current, sessionIdOf(input), now);
    if (taken.memo) {
      current = taken.memo;
      extraChanged = true;
    }
    if (taken.pending) deliverSummary = true;
  }
  if (!gate.active) {
    if ((gate.memo || extraChanged) && memoPath) saveMemo(memoPath, current);
    return null;
  }
  const machineOf = machinesOf(readJson(`${dataDir}${SEP}${MACHINES_FILE}`));
  // The session's first Fleet / ci call gets the fleet summary once (what SessionStart gives a
  // resumed session); every later call the ordinary note.
  const d = deliverSummary
    ? decide(
      "--context",
      rows,
      now,
      current,
      input,
      new Set(ignore),
      machineOf,
      mode === "--pre-invocation" ? "PreInvocation" : "PostToolUse",
    )
    : decide(mode, rows, now, current, input, new Set(ignore), machineOf);
  const toSave = d.memo ?? (gate.memo || extraChanged ? current : null);
  if (toSave && memoPath) saveMemo(memoPath, toSave);
  return d.output;
}

/** This session's watch memo's path (beside `--memo`), or `null`. */
function watchMemoPath(input: unknown): string | null {
  const memoPath = flag("--memo");
  const dir = memoPath ? dirOf(memoPath) : null;
  const sid = sessionIdOf(input);
  const name = sid ? watchMemoName(sid) : null;
  return dir && name ? `${dir}${SEP}${name}` : null;
}

/** Record an Antigravity PostToolUse owner + session activation in memos without emitting context. */
function recordAgyPostTool(input: unknown): void {
  const now = Math.floor(Date.now() / 1000);
  const wPath = watchMemoPath(input);
  if (wPath) {
    const raw = readJson(wPath);
    const memo = parseWatchMemo(raw);
    const next = recordOwner(memo, input, now);
    if (next) {
      if (raw === null) pruneWatchMemos(dirOf(wPath)!, now);
      saveJson(wPath, next);
    }
  }
  const memoPath = flag("--memo");
  if (!memoPath) return;
  const raw = readJson(memoPath);
  const memo: NudgeMemo = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : {};
  const gate = activation("--post-tool", memo, input, now);
  if (!gate.memo) return;
  const sid = sessionIdOf(input);
  const toSave = gate.activated && sid ? markPendingContext(gate.memo, sid, now) : gate.memo;
  saveMemo(memoPath, toSave);
}

/** Drop other sessions' watch memos unused for SESSION_TTL_S (when a session's first is made). */
function pruneWatchMemos(dir: string, now: number): void {
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (!e.isFile || !/^watch-.*\.json$/.test(e.name)) continue;
      const path = `${dir}${SEP}${e.name}`;
      const mtime = Deno.statSync(path).mtime?.getTime() ?? now * 1000;
      if (now * 1000 - mtime > SESSION_TTL_S * 1000) Deno.removeSync(path);
    }
  } catch {
    // a leftover memo costs a few bytes
  }
}

/** The watch outcomes in the journal's tail (the rotated file's end when the live one is short). */
function journalOutcomes(dataDir: string): WatchOutcome[] {
  const cur = readTail(`${dataDir}${SEP}${JOURNAL_FILE}`, WATCH_TAIL_BYTES);
  const used = cur ? new TextEncoder().encode(cur.text).length : 0;
  const out: WatchOutcome[] = [];
  if (!cur?.partial && used < WATCH_TAIL_BYTES) {
    const old = readTail(`${dataDir}${SEP}${JOURNAL_OLD_FILE}`, WATCH_TAIL_BYTES - used);
    if (old) out.push(...parseWatchText(old.text, old.partial));
  }
  if (cur) out.push(...parseWatchText(cur.text, cur.partial));
  return out;
}

/**
 * The ci_watch surface: records the session's owner (PostToolUse on a ci call), then answers the
 * outcomes it hasn't had yet as lines, its memo saved. Reads nothing past the session's memo until
 * the session has an owner.
 */
function watchLines(
  mode: string,
  input: unknown,
  load: () => { dataDir: string; nudge: NudgeConfig } | null,
): string[] {
  const path = watchMemoPath(input);
  if (!path) return [];
  const now = Math.floor(Date.now() / 1000);
  const raw = readJson(path);
  let memo: WatchMemo = parseWatchMemo(raw);
  if (mode === "--watch") {
    const next = recordOwner(memo, input, now);
    if (next) {
      if (raw === null) pruneWatchMemos(dirOf(path)!, now);
      saveJson(path, next);
      memo = next;
    }
  }
  if (!hasOwners(memo)) return [];
  const loaded = load();
  if (!loaded || !loaded.nudge.enabled || !loaded.nudge.watch) return [];
  const d = decideWatch(mode, memo, journalOutcomes(loaded.dataDir), now, input);
  if (d.memo) saveJson(path, d.memo);
  return [...d.lines];
}

async function main(): Promise<void> {
  const agy = Deno.args.includes("--agy");
  const mode =
    Deno.args.find((a) =>
      a === "--context" || a === "--post-tool" || a === "--pre-invocation" || a === "--watch" ||
      a === "--stop" || a === "--pause" || a === "--resume"
    ) ?? "";
  // `/fleet:pause [duration]` / `/fleet:resume`: write the pause into the memo and say so.
  if (mode === "--pause" || mode === "--resume") {
    const memoPath = flag("--memo");
    if (!memoPath) return;
    const raw = readJson(memoPath);
    const memo: NudgeMemo = typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? raw
      : {};
    const now = Math.floor(Date.now() / 1000);
    if (mode === "--resume") {
      const { paused_until: _, ...rest } = memo;
      saveMemo(memoPath, rest);
      console.log("fleet nudges resumed");
      return;
    }
    const rawDur = flag("--pause");
    const secs = parseDuration(rawDur && !rawDur.startsWith("--") ? rawDur : "") ?? 8 * 3600;
    saveMemo(memoPath, { ...memo, paused_until: now + secs });
    console.log(`fleet nudges paused until ${new Date((now + secs) * 1000).toISOString()}`);
    return;
  }
  const emit = (out: Record<string, unknown> | null) => {
    if (agy) console.log(JSON.stringify(formatAgyOutput(mode, out)));
    else if (out) console.log(JSON.stringify(out));
  };
  const off = (env("FLEET_NUDGE") ?? "").trim().toLowerCase();
  if (off === "0" || off === "off" || off === "false") {
    emit(null);
    return;
  }
  const input = await readStdin();
  if (agy && mode === "--post-tool") {
    recordAgyPostTool(input);
    emit(null);
    return;
  }
  // Fleet's data folder and the plugin's config, read once and only when needed.
  let loaded: { dataDir: string; home: string | null; cfg: PluginConfig } | null | undefined;
  const load = () => {
    if (loaded !== undefined) return loaded;
    const dataDir = fleetDataDir(OS, env);
    if (!dataDir) return (loaded = null);
    const home = homeDir(OS, env);
    const cfg = parsePluginConfig(readJson(`${dataDir}${SEP}${PLUGIN_CONFIG_FILE}`), home);
    return (loaded = { dataDir, home, cfg });
  };
  const watchLoad = () => {
    const l = load();
    return l ? { dataDir: l.dataDir, nudge: l.cfg.nudge } : null;
  };
  if (mode === "--watch") {
    emit(withWatch(mode, null, watchLines(mode, input, watchLoad)));
    return;
  }
  const l = load();
  if (!l) {
    emit(null);
    return;
  }
  const idle = idleNudge(mode, input, l.dataDir, l.home, l.cfg, agy && mode === "--pre-invocation");
  // Watch outcomes ride along at SessionStart, Stop, and Antigravity PreInvocation.
  const lines = mode === "--context" || mode === "--stop" || mode === "--pre-invocation"
    ? watchLines(mode === "--pre-invocation" ? "--watch" : mode, input, watchLoad)
    : [];
  emit(withWatch(mode, idle, lines));
}

if (import.meta.main) {
  const timer = setTimeout(() => Deno.exit(0), HARD_STOP_MS);
  try {
    await main();
  } catch {
    // silent: a hook never breaks a session
  }
  clearTimeout(timer);
}
