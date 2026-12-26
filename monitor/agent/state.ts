// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The agent's files in its state folder:
// - `agent.json` (mode 0600; on Windows the folder's ACL does the job, see service.ts): the agent's
//   identity, written by `join`: its id, the hub's URL, the Ed25519 private key (PKCS8, base64url),
//   whether plain http was allowed at join, and whether enroll finished. It is written once before
//   enroll (so an unwritable folder fails before the single-use token is spent) and again after;
// - `status.json` (no secret, readable by anyone): what `fleet-agent status` prints: the agent id,
//   the hub, the last push's result, the buffered sample count, and why the agent stopped pushing.
// The state folder: `--state`, else the system one when running as root / an administrator (Linux
// `/var/lib/fleet-agent`, macOS `/Library/Application Support/Fleet Agent`, Windows
// `%ProgramData%\Fleet Agent`), else the user's data folder (Linux `$XDG_DATA_HOME/fleet-agent` or
// `~/.local/share/fleet-agent`, macOS `~/Library/Application Support/Fleet Agent`, Windows
// `%LOCALAPPDATA%\Fleet Agent`). Pure over an injected file system.

import { AGENT_ID } from "../shared/protocol.ts";

export const STATE_FILE = "agent.json";
export const PENDING_STATE_FILE = "agent.json.pending";
export const STATUS_FILE = "status.json";

interface AgentStateBase {
  v: 1;
  agentId: string;
  hub: string;
  /** PKCS8, base64url. */
  privateKey: string;
  /** The raw public key, base64url (what enroll sent). */
  publicKey: string;
  allowHttp: boolean;
  joinedAt: number;
}

export interface PendingAgentState extends AgentStateBase {
  status?: "pending-enroll";
  enrolled: false;
}

export interface EnrolledAgentState extends AgentStateBase {
  status?: "enrolled";
  enrolled: true;
}

export type AgentState = PendingAgentState | EnrolledAgentState;

export type PushResult =
  | {
    readonly ok: true;
    readonly at: number;
    readonly status: number;
    readonly accepted: number;
  }
  | {
    readonly ok: false;
    readonly at: number;
    /** HTTP status, or null when the hub couldn't be reached. */
    readonly status: number | null;
    readonly error: string;
  };

export interface AgentStatus {
  agentId: string;
  hub: string;
  updatedAt: number;
  lastPush: PushResult | null;
  buffered: number;
  /** Set when pushing stopped for good (the hub revoked or forgot the agent). */
  stopped: string | null;
}

export type EnvGet = (name: string) => string | undefined;

/** The system state folder of `os`. */
export function systemStateDir(os: string, env: EnvGet): string {
  if (os === "windows") return `${env("ProgramData") || "C:\\ProgramData"}\\Fleet Agent`;
  if (os === "darwin") return "/Library/Application Support/Fleet Agent";
  return "/var/lib/fleet-agent";
}

/** The user's state folder of `os`, or null without a home. */
export function userStateDir(os: string, env: EnvGet): string | null {
  if (os === "windows") {
    const local = env("LOCALAPPDATA") ||
      (env("USERPROFILE") ? `${env("USERPROFILE")}\\AppData\\Local` : "");
    return local ? `${local}\\Fleet Agent` : null;
  }
  const home = env("HOME");
  if (os === "darwin") return home ? `${home}/Library/Application Support/Fleet Agent` : null;
  const xdg = env("XDG_DATA_HOME");
  if (xdg) return `${xdg.replace(/\/+$/, "")}/fleet-agent`;
  return home ? `${home.replace(/\/+$/, "")}/.local/share/fleet-agent` : null;
}

/** `--state`, else the system folder for a privileged run, else the user's. */
export function defaultStateDir(
  os: string,
  privileged: boolean,
  env: EnvGet,
  explicit?: string,
): string {
  if (explicit) return explicit;
  if (privileged) return systemStateDir(os, env);
  return userStateDir(os, env) ?? systemStateDir(os, env);
}

export function joinPath(os: string, dir: string, name: string): string {
  const sep = os === "windows" ? "\\" : "/";
  return `${dir.replace(/[\\/]+$/, "")}${sep}${name}`;
}

/** The host name as an agent id: invalid characters become `-`, at most 100 characters. */
export function sanitizeName(name: string): string {
  let s = name.trim().replace(/[^\w.+-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 100);
  if (!s) s = "agent";
  return AGENT_ID.test(s) ? s : "agent";
}

/** The file system the state needs. */
export interface StateFs {
  readTextFile(path: string): Promise<string | null>;
  writeTextFile(path: string, text: string, mode: number): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string, mode: number): Promise<void>;
  /** Best-effort file removal (optional for fakes that don't track pending cleanup). */
  remove?(path: string): Promise<void>;
}

/** Writes `text` through a temporary file and a rename, with `mode` (skipped on Windows). */
async function writeAtomic(
  fs: StateFs,
  os: string,
  path: string,
  text: string,
  mode: number,
): Promise<void> {
  const tmp = `${path}.tmp`;
  await fs.writeTextFile(tmp, text, mode);
  if (os !== "windows") await fs.chmod(tmp, mode);
  await fs.rename(tmp, path);
}

/**
 * Stages a pending identity to the sibling `agent.json.pending` file (0600) before contacting the
 * hub, proving the state folder is writable without clobbering an existing enrolled `agent.json`.
 */
export async function writePendingState(
  fs: StateFs,
  os: string,
  dir: string,
  s: PendingAgentState,
): Promise<void> {
  await fs.mkdir(dir, 0o755);
  const pending = joinPath(os, dir, PENDING_STATE_FILE);
  await fs.writeTextFile(pending, `${JSON.stringify(s, null, 2)}\n`, 0o600);
  if (os !== "windows") await fs.chmod(pending, 0o600);
}

/** Best-effort removal of a staged `agent.json.pending` file after a failed join. */
export async function removePendingState(fs: StateFs, os: string, dir: string): Promise<void> {
  await fs.remove?.(joinPath(os, dir, PENDING_STATE_FILE));
}

/** Atomically writes the enrolled state to `agent.json.pending` (0600) and renames it to `agent.json`. */
export async function commitPendingState(
  fs: StateFs,
  os: string,
  dir: string,
  s: EnrolledAgentState,
): Promise<void> {
  await fs.mkdir(dir, 0o755);
  const pending = joinPath(os, dir, PENDING_STATE_FILE);
  const target = joinPath(os, dir, STATE_FILE);
  await fs.writeTextFile(pending, `${JSON.stringify(s, null, 2)}\n`, 0o600);
  if (os !== "windows") await fs.chmod(pending, 0o600);
  await fs.rename(pending, target);
}

export async function writeState(fs: StateFs, os: string, dir: string, s: AgentState) {
  await fs.mkdir(dir, 0o755);
  await writeAtomic(
    fs,
    os,
    joinPath(os, dir, STATE_FILE),
    `${JSON.stringify(s, null, 2)}\n`,
    0o600,
  );
}

/** The state file, or null (missing) or an error message (unreadable or not ours). */
export function parseState(text: string): AgentState | string {
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(text);
  } catch {
    return "the state file isn't JSON";
  }
  if (
    !v || v.v !== 1 || typeof v.agentId !== "string" || !AGENT_ID.test(v.agentId) ||
    typeof v.hub !== "string" || typeof v.privateKey !== "string" ||
    typeof v.publicKey !== "string"
  ) {
    return "the state file isn't a fleet-agent state";
  }
  const base: AgentStateBase = {
    v: 1,
    agentId: v.agentId,
    hub: v.hub,
    privateKey: v.privateKey,
    publicKey: v.publicKey,
    allowHttp: v.allowHttp === true,
    joinedAt: typeof v.joinedAt === "number" ? v.joinedAt : 0,
  };
  const enrolled = v.status === "enrolled" ||
    (v.status !== "pending-enroll" && v.enrolled === true);
  if (enrolled) {
    return { ...base, status: "enrolled", enrolled: true };
  }
  return { ...base, status: "pending-enroll", enrolled: false };
}

export async function readState(
  fs: StateFs,
  os: string,
  dir: string,
): Promise<AgentState | string | null> {
  const text = await fs.readTextFile(joinPath(os, dir, STATE_FILE));
  return text === null ? null : parseState(text);
}

export async function writeStatus(fs: StateFs, os: string, dir: string, s: AgentStatus) {
  await writeAtomic(
    fs,
    os,
    joinPath(os, dir, STATUS_FILE),
    `${JSON.stringify(s, null, 2)}\n`,
    0o644,
  );
}

export async function readStatus(
  fs: StateFs,
  os: string,
  dir: string,
): Promise<AgentStatus | null> {
  const text = await fs.readTextFile(joinPath(os, dir, STATUS_FILE));
  if (text === null) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v.agentId === "string" ? v as AgentStatus : null;
  } catch {
    return null;
  }
}

/** `fleet-agent status`'s text. */
export function statusText(s: AgentStatus | null, dir: string, now: number): string {
  if (!s) return `No status yet in ${dir} (has the agent run?).`;
  const ago = (t: number) => `${Math.max(0, Math.round((now - t) / 1000))} s ago`;
  const lp = s.lastPush;
  const push = !lp
    ? "none yet"
    : lp.ok
    ? `ok, ${lp.accepted ?? 0} accepted, ${ago(lp.at)}`
    : `failed (${lp.status ?? "no answer"}${lp.error ? `: ${lp.error}` : ""}), ${ago(lp.at)}`;
  const lines = [
    `agent:     ${s.agentId}`,
    `hub:       ${s.hub}`,
    `last push: ${push}`,
    `buffered:  ${s.buffered} sample${s.buffered === 1 ? "" : "s"}`,
    `updated:   ${ago(s.updatedAt)}`,
  ];
  if (s.stopped) lines.push(`stopped:   ${s.stopped}`);
  return lines.join("\n");
}
