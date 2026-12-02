// The Fleet nudge hook (hooks/hooks.json): SessionStart `--context`, PostToolUse `--post-tool`,
// Stop `--stop`; the decisions are scripts/nudge.ts. Run as
//
//   deno run --no-config --no-prompt --allow-env=<PATH_ENV>,FLEET_NUDGE --allow-read \
//     --allow-write=<plugin data> scripts/fleet-nudge.ts <mode> --memo <plugin data>/nudge.json
//
// Reads Fleet's snapshot.json (else the scheduler's pool-state.json), its settings and the
// plugin's claude-plugin.json; writes only its memo in the plugin's own data folder; no network,
// no subprocess. Silent on every error, on stale or missing data and when turned off
// (`FLEET_NUDGE=0`, or `nudge.enabled: false` in claude-plugin.json); never exits non-zero, and
// gives up after HARD_STOP_MS so a session never waits on it.

import {
  chooseSettings,
  dirOf,
  fleetDataDir,
  homeDir,
  LEGACY_IGNORE_FILE,
  LOCAL_CONFIG_FILE,
  machinePaths,
  parsePluginConfig,
  PLUGIN_CONFIG_FILE,
  SETTINGS_FILE,
} from "./paths.ts";
import {
  activation,
  currentPools,
  decide,
  isPaused,
  machinesOf,
  type NudgeMemo,
  parseDuration,
  parseIgnoreText,
} from "./nudge.ts";
import { AGENT_SNAPSHOT_FILE, MACHINES_FILE } from "../../lib/agent-files.ts";

const OS = Deno.build.os;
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

function saveMemo(path: string, memo: NudgeMemo): void {
  try {
    const tmp = `${path}.tmp`;
    Deno.writeTextFileSync(tmp, JSON.stringify(memo), { mode: 0o600 });
    Deno.renameSync(tmp, path);
  } catch {
    // the memo is a nicety: without it the hook only repeats itself
  }
}

async function main(): Promise<void> {
  const mode = Deno.args[0] ?? "";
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
    const secs = parseDuration(Deno.args[1] ?? "") ?? 8 * 3600;
    saveMemo(memoPath, { ...memo, paused_until: now + secs });
    console.log(`fleet nudges paused until ${new Date((now + secs) * 1000).toISOString()}`);
    return;
  }
  const off = (env("FLEET_NUDGE") ?? "").trim().toLowerCase();
  if (off === "0" || off === "off" || off === "false") return;
  const dataDir = fleetDataDir(OS, env);
  if (!dataDir) return;
  const sep = OS === "windows" ? "\\" : "/";
  const home = homeDir(OS, env);
  const cfg = parsePluginConfig(readJson(`${dataDir}${sep}${PLUGIN_CONFIG_FILE}`), home);
  const n = cfg.nudge;
  if (
    !n.enabled || (mode === "--context" && !n.context) || (mode === "--post-tool" && !n.postTool) ||
    (mode === "--stop" && !n.stop)
  ) {
    return;
  }
  const input = await readStdin();
  const settings = chooseSettings(
    readJson(`${dataDir}${sep}${SETTINGS_FILE}`),
    readJson(`${dataDir}${sep}${LOCAL_CONFIG_FILE}`),
  );
  const paths = machinePaths(dataDir, settings, home, OS, cfg);
  const now = Math.floor(Date.now() / 1000);
  const rows = currentPools(
    readJson(`${dataDir}${sep}${AGENT_SNAPSHOT_FILE}`),
    readJson(paths.poolStateFile),
    now,
  );
  if (rows === null) return;
  let ignore = n.ignorePools;
  if (ignore === null) {
    const dir = paths.poolStateFile ? dirOf(paths.poolStateFile) : null;
    const legacy = dir ? readText(`${dir}${sep}${LEGACY_IGNORE_FILE}`) : null;
    ignore = legacy === null ? [] : parseIgnoreText(legacy);
  }
  const memoPath = flag("--memo");
  const raw = readJson(memoPath);
  const memo: NudgeMemo = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : {};
  if (isPaused(memo, now)) return;
  // Silent until this session has used a Fleet / ci tool (activation in nudge.ts).
  const gate = activation(mode, memo, input, now);
  const current = gate.memo ?? memo;
  if (!gate.active) {
    if (gate.memo && memoPath) saveMemo(memoPath, gate.memo);
    return;
  }
  const machineOf = machinesOf(readJson(`${dataDir}${sep}${MACHINES_FILE}`));
  // The session's first Fleet / ci call gets the fleet summary once (what SessionStart gives a
  // resumed session); every later call the ordinary note.
  const d = gate.activated
    ? decide("--context", rows, now, current, input, new Set(ignore), machineOf, "PostToolUse")
    : decide(mode, rows, now, current, input, new Set(ignore), machineOf);
  const toSave = d.memo ?? gate.memo;
  if (toSave && memoPath) saveMemo(memoPath, toSave);
  if (d.output) console.log(JSON.stringify(d.output));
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
