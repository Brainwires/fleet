// Where Fleet keeps its files on this machine, for the Claude Code plugin (claude-plugin/): the
// launcher that starts the `fleet` and `ci` MCP servers and the nudge hook both resolve the same
// paths here. Pure: the OS, the environment and the files' contents come in as values, so every
// branch is unit-tested (tests/claude-plugin.test.ts).
//
// The data folder is the desktop runtime's per-OS app data root for Fleet's identifier
// (lib/data-dir.ts, re-exported here); `FLEET_DATA_DIR` overrides it. The optional paths come from Fleet's own settings, as the app's
// Settings view shows them: the webhook spool (only while webhooks are on), the runner scheduler's
// local health file with its `pool-state.json`, and its log folder; the scheduler's folder (the
// `ci` ledger, slot files) is the health file's folder unless the plugin's config names another.

import { DATA_DIR_ENV, type EnvGet, fleetDataDir, homeDir } from "../../lib/data-dir.ts";
import { expandHome, LOCAL_CONFIG_FILE, SETTINGS_FILE } from "../../lib/settings.ts";

export { type EnvGet, fleetDataDir, homeDir, LOCAL_CONFIG_FILE, SETTINGS_FILE };

/** The plugin's own settings in Fleet's data folder (optional; written by hand, never by Fleet). */
export const PLUGIN_CONFIG_FILE = "claude-plugin.json";
/** The spool's folder inside the data folder when the settings name none (lib/deno-hooks.ts). */
const DEFAULT_SPOOL_SUBDIR = "hooks";
/** The scheduler's per-pool start state, beside its health file (lib/pool-state.ts). */
export const POOL_STATE_FILE = "pool-state.json";

/** The environment variables the launcher and the hook read (their `--allow-env`). */
export const PATH_ENV = DATA_DIR_ENV;
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** `a` and `b` joined with the OS's separator (a trailing separator on `a` is dropped). */
function join(os: string, a: string, ...rest: string[]): string {
  const sep = os === "windows" ? "\\" : "/";
  return [a.replace(/[\\/]+$/, ""), ...rest].join(sep);
}

/** The folder a file is in (`null` for a bare name). */
export function dirOf(path: string): string | null {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i > 0 ? path.slice(0, i) : null;
}

/** The settings document to read paths from: the settings file, else the local config. */
export function chooseSettings(settings: unknown, localConfig: unknown): Record<string, unknown> {
  if (isObj(settings)) return settings;
  return isObj(localConfig) ? localConfig : {};
}

/** The `ci` server's machine-specific flags (the plugin config's `ci` section). */
export interface CiConfig {
  /** The runner scheduler's folder (the ledger); `null`: the health file's folder. */
  readonly runnersDir: string | null;
  readonly allowlist: string | null;
  readonly tunables: string | null;
  /** `<name>:<pool,pool>:<KEY|N>` (ci-mcp.ts `--shared-budget`). */
  readonly sharedBudget: string | null;
  /** `<owner/name>:<workflow file>` each (ci-mcp.ts `--full-gate`). */
  readonly fullGates: readonly string[];
}

/** The nudge hook's switches (the plugin config's `nudge` section). */
export interface NudgeConfig {
  readonly enabled: boolean;
  readonly context: boolean;
  readonly postTool: boolean;
  readonly stop: boolean;
  /** Hand the session's ci_watch outcomes to it (SessionStart, PostToolUse, Stop). */
  readonly watch: boolean;
  /** Pools that sit idle by design; `null`: none set. */
  readonly ignorePools: readonly string[] | null;
}

/** The plugin's config file, parsed (anything missing or malformed takes its default). */
export interface PluginConfig {
  readonly ci: CiConfig;
  readonly nudge: NudgeConfig;
}

/** Reject paths that could inject extra Deno permission roots (`,`), control chars, or `..`. */
export function safeGrantPath(p: string): boolean {
  if (!p || /[,\0\r\n]/.test(p)) return false;
  return !p.split(/[\\/]/).includes("..");
}

/** A path from the config with `~/` expanded, or `null` (invalid/unsafe paths are rejected). */
function pathOf(v: unknown, home: string | null): string | null {
  const s = str(v).trim();
  if (!s) return null;
  const expanded = expandHome(s, home);
  return expanded && safeGrantPath(expanded) ? expanded : null;
}

const bool = (v: unknown, dflt: boolean): boolean => (typeof v === "boolean" ? v : dflt);

/** Parse `claude-plugin.json` (docs/claude-plugin.md, Configuration); garbage is the defaults. */
export function parsePluginConfig(raw: unknown, home: string | null): PluginConfig {
  const r = isObj(raw) ? raw : {};
  const ci = isObj(r.ci) ? r.ci : {};
  const nudge = isObj(r.nudge) ? r.nudge : {};
  const gates = Array.isArray(ci.fullGates)
    ? ci.fullGates.filter((g): g is string => typeof g === "string" && g.trim() !== "")
    : [];
  const ignore = Array.isArray(nudge.ignorePools)
    ? nudge.ignorePools.filter((p): p is string => typeof p === "string" && p.trim() !== "")
      .map((p) => p.trim())
    : null;
  return {
    ci: {
      runnersDir: pathOf(ci.runnersDir, home),
      allowlist: pathOf(ci.allowlist, home),
      tunables: pathOf(ci.tunables, home),
      sharedBudget: str(ci.sharedBudget).trim() || null,
      fullGates: gates,
    },
    nudge: {
      enabled: bool(nudge.enabled, true),
      context: bool(nudge.context, true),
      postTool: bool(nudge.postTool, true),
      stop: bool(nudge.stop, true),
      watch: bool(nudge.watch, true),
      ignorePools: ignore,
    },
  };
}

/** Every path the MCP servers and the hook may read on this machine. */
export interface FleetMachinePaths {
  readonly dataDir: string;
  /** The webhook spool (`--hooks-dir`), only while webhooks are on. */
  readonly spoolDir: string | null;
  /** The watchdog's local health file (`--health-file`). */
  readonly healthFile: string | null;
  /** The scheduler's `pool-state.json` beside the health file. */
  readonly poolStateFile: string | null;
  /** The scheduler's log folder (`--logs-dir`). */
  readonly logsDir: string | null;
  /** The scheduler's folder (`--runners-dir`): the config's, else the health file's folder. */
  readonly runnersDir: string | null;
}

/**
 * The paths from Fleet's settings (`chooseSettings`), the way the app's Settings view shows them
 * (desktop/fleet.ts `settings`): the spool only while webhooks are on (`hooks/` in the data folder
 * when the settings name none), the health file and log folder of the runner scheduler integration.
 */
export function machinePaths(
  dataDir: string,
  settings: Record<string, unknown>,
  home: string | null,
  os: string,
  cfg: PluginConfig,
): FleetMachinePaths {
  const hooks = isObj(settings.webhooks) ? settings.webhooks : {};
  const integ = isObj(settings.integrations) ? settings.integrations : {};
  const sched = isObj(integ.runnerScheduler) ? integ.runnerScheduler : {};
  const spoolDir = hooks.enabled === true
    ? (pathOf(hooks.spoolDir, home) ?? join(os, dataDir, DEFAULT_SPOOL_SUBDIR))
    : null;
  const healthFile = pathOf(sched.localHealthFile, home);
  const healthDir = healthFile ? dirOf(healthFile) : null;
  return {
    dataDir,
    spoolDir,
    healthFile,
    poolStateFile: healthDir ? join(os, healthDir, POOL_STATE_FILE) : null,
    logsDir: pathOf(sched.logsDir, home),
    runnersDir: cfg.ci.runnersDir ?? healthDir,
  };
}

/**
 * The read-only server's `deno` arguments (mcp/fleet-mcp.ts's header): exactly one read grant over
 * the data folder and the optional paths; no network, environment, write or subprocess.
 */
export function fleetServerArgs(p: FleetMachinePaths, script: string): string[] {
  if (!safeGrantPath(p.dataDir)) {
    throw new Error("invalid Fleet dataDir (contains comma, control character, or '..')");
  }
  const reads = [
    ...new Set(
      [p.dataDir, p.spoolDir, p.healthFile, p.poolStateFile, p.logsDir, p.runnersDir]
        .filter((x): x is string => !!x && safeGrantPath(x)),
    ),
  ];
  return [
    "run",
    "--no-config",
    "--no-prompt",
    `--allow-read=${reads.join(",")}`,
    script,
    "--data-dir",
    p.dataDir,
    ...(p.spoolDir ? ["--hooks-dir", p.spoolDir] : []),
    ...(p.healthFile ? ["--health-file", p.healthFile] : []),
    ...(p.logsDir ? ["--logs-dir", p.logsDir] : []),
    ...(p.runnersDir ? ["--runners-dir", p.runnersDir] : []),
  ];
}

/**
 * `fleet-stream`'s `deno` arguments (mcp/fleet-stream.ts's header): reads the data folder, connects
 * to 127.0.0.1 only; `extra` are its own filters (`--kinds problems`, `--repo r`, ...).
 */
export function streamArgs(p: FleetMachinePaths, script: string, extra: readonly string[]) {
  if (!safeGrantPath(p.dataDir)) {
    throw new Error("invalid Fleet dataDir (contains comma, control character, or '..')");
  }
  return [
    "run",
    "--no-config",
    "--no-prompt",
    `--allow-read=${p.dataDir}`,
    "--allow-net=127.0.0.1",
    script,
    "--data-dir",
    p.dataDir,
    ...extra,
  ];
}

/**
 * The `ci` server's own flags (mcp/ci-mcp.ts `ciPathsFromArgs`), which `serverCommand` turns into
 * its least-privilege `deno` command.
 */
export function ciServerFlags(p: FleetMachinePaths, ci: CiConfig): string[] {
  return [
    "--data-dir",
    p.dataDir,
    ...(p.runnersDir ? ["--runners-dir", p.runnersDir] : []),
    ...(ci.allowlist ? ["--allowlist", ci.allowlist] : []),
    ...(ci.tunables ? ["--tunables", ci.tunables] : []),
    ...(ci.sharedBudget ? ["--shared-budget", ci.sharedBudget] : []),
    ...ci.fullGates.flatMap((g) => ["--full-gate", g]),
  ];
}

/** A `file:` URL's path on `os` (`/C:/x` → `C:/x` on Windows), decoded. */
export function fileUrlPath(url: URL, os: string): string {
  const p = decodeURIComponent(url.pathname);
  return os === "windows" && /^\/[A-Za-z]:/.test(p) ? p.slice(1) : p;
}
