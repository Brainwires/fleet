// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Fleet's data folder on this machine: the desktop runtime's per-OS app data root for Fleet's
// identifier (denext's `osDataDir`): macOS `~/Library/Application Support/<id>`, Windows
// `%APPDATA%\<id>` (else `~\AppData\Roaming\<id>`), Linux `$XDG_DATA_HOME/<id>` (else
// `~/.local/share/<id>`). `FLEET_DATA_DIR` overrides it. Pure: the OS and the environment come in
// as values. Shared by the MCP servers' defaults, the dev tasks and the Claude Code plugin
// (claude-plugin/scripts/paths.ts re-exports it).

import { APP_ID } from "./agent-files.ts";

/** The environment variables the data folder is resolved from. */
export const DATA_DIR_ENV = ["HOME", "USERPROFILE", "APPDATA", "XDG_DATA_HOME", "FLEET_DATA_DIR"];

/** An environment lookup (`Deno.env.get`, or a fake). */
export type EnvGet = (name: string) => string | undefined;

const nonEmpty = (v: string | undefined): string | undefined => (v && v.trim() ? v : undefined);

/** `a` and `rest` joined with the OS's separator (a trailing separator on `a` is dropped). */
function join(os: string, a: string, ...rest: string[]): string {
  const sep = os === "windows" ? "\\" : "/";
  return [a.replace(/[\\/]+$/, ""), ...rest].join(sep);
}

/** The user's home folder: `HOME`, on Windows `USERPROFILE` first. */
export function homeDir(os: string, env: EnvGet): string | null {
  const h = os === "windows"
    ? nonEmpty(env("USERPROFILE")) ?? nonEmpty(env("HOME"))
    : nonEmpty(env("HOME"));
  return h ?? null;
}

/** Fleet's data folder on `os` (see the header), or `null` when no home folder is known. */
export function fleetDataDir(os: string, env: EnvGet): string | null {
  const override = nonEmpty(env("FLEET_DATA_DIR"));
  if (override) return override;
  const home = homeDir(os, env);
  if (os === "windows") {
    const roaming = home ? join(os, home, "AppData", "Roaming") : null;
    const appData = nonEmpty(env("APPDATA")) ?? roaming;
    return appData ? join(os, appData, APP_ID) : null;
  }
  if (!home) return null;
  if (os === "darwin") return join(os, home, "Library", "Application Support", APP_ID);
  const base = nonEmpty(env("XDG_DATA_HOME")) ?? join(os, home, ".local", "share");
  return join(os, base, APP_ID);
}

/**
 * This process's environment, but only the variables it was already granted (never a permission
 * prompt): a server started with exact grants and an explicit `--data-dir` reads nothing.
 */
export const grantedEnv: EnvGet = (name) => {
  try {
    if (Deno.permissions.querySync({ name: "env", variable: name }).state !== "granted") {
      return undefined;
    }
    return Deno.env.get(name);
  } catch {
    return undefined;
  }
};
