// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// fleet-agent: Fleet Monitor's monitor-only agent (docs/monitor-agent.md). It samples this machine
// every 10 s and pushes the samples, signed with its own Ed25519 key, to a fleet-hub. It never
// accepts commands: the hub's answer carries only the push interval.
//
//   fleet-agent join --hub <url> --token <fj_…> [--name <id>] [--state <dir>] [--allow-http]
//   fleet-agent run [--state <dir>] [--root /host] [--hub <url> --join <fj_…> [--name] [--allow-http]]
//   fleet-agent install [--yes] [--state <dir>] [--system]   (--system: Windows, run as SYSTEM)
//   fleet-agent uninstall [--yes] [--purge] [--state <dir>]
//   fleet-agent status [--state <dir>]
//   fleet-agent --version
//
// `run` with `--hub` and `--join` joins first when the state folder has no finished join (the
// Docker image's path: one command starts and enrolls the agent). Exit codes: 0 done, 1 failed,
// 2 usage.

import denoJson from "../../deno.json" with { type: "json" };
import { AGENT_ID, JOIN_TOKEN } from "../shared/protocol.ts";
import { checkHubUrl, join } from "./client.ts";
import type { Prober } from "./probes/common.ts";
import { createLinuxProber } from "./probes/linux.ts";
import { createMacProber } from "./probes/macos.ts";
import { createWindowsProber } from "./probes/windows.ts";
import { runAgent } from "./run.ts";
import { applyPlan, describePlan, installPlan, uninstallPlan } from "./service.ts";
import {
  commitPendingState,
  defaultStateDir,
  type EnrolledAgentState,
  type PendingAgentState,
  readState,
  readStatus,
  removePendingState,
  sanitizeName,
  statusText,
  systemStateDir,
  userStateDir,
  writePendingState,
  writeStatus,
} from "./state.ts";
import * as machine from "./machine.ts";

export const VERSION: string = denoJson.version;

export const USAGE = `fleet-agent ${VERSION}: Fleet Monitor's agent (docs/monitor-agent.md)

  fleet-agent join --hub <url> --token <fj_…> [--name <id>] [--state <dir>] [--allow-http]
  fleet-agent run [--state <dir>] [--root /host] [--hub <url> --join <fj_…> [--name <id>]]
  fleet-agent install [--yes] [--state <dir>] [--system]
  fleet-agent uninstall [--yes] [--purge] [--state <dir>]
  fleet-agent status [--state <dir>]
  fleet-agent --version`;

const BOOLEAN = new Set(["yes", "purge", "allow-http", "version", "help", "system"]);
const VALUED = new Set(["hub", "token", "join", "name", "state", "root"]);

export interface Args {
  command: string | null;
  flags: Record<string, string | true>;
}

/** argv as a command and its flags (`--x v`, `--x=v`, booleans); an error message otherwise. */
export function parseArgs(argv: string[]): Args | string {
  const flags: Record<string, string | true> = {};
  let command: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h") {
      flags.help = true;
      continue;
    }
    if (!a.startsWith("--")) {
      if (command) return `unexpected argument: ${a}`;
      command = a;
      continue;
    }
    const eq = a.indexOf("=");
    const name = a.slice(2, eq < 0 ? undefined : eq);
    if (BOOLEAN.has(name)) {
      if (eq >= 0) return `--${name} takes no value`;
      flags[name] = true;
    } else if (VALUED.has(name)) {
      const v = eq >= 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined || v === "") return `--${name} needs a value`;
      flags[name] = v;
    } else return `unknown option: --${name}`;
  }
  return { command, flags };
}

const str = (v: string | true | undefined) => typeof v === "string" ? v : undefined;

/** An environment variable, or undefined (also when env access wasn't granted). */
const env = (name: string): string | undefined => {
  try {
    return Deno.env.get(name);
  } catch {
    return undefined;
  }
};

function log(message: string): void {
  console.error(`${new Date().toISOString()} ${message}`);
}

function prober(root: string): Prober {
  const d = machine.probeDeps(log);
  if (Deno.build.os === "darwin") return createMacProber(d, VERSION);
  if (Deno.build.os === "windows") return createWindowsProber(d, VERSION);
  return createLinuxProber(d, root, VERSION);
}

/** fetch with a 30 s limit per request. */
const timedFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, signal: AbortSignal.timeout(30_000) });

async function stateDir(flags: Args["flags"]): Promise<string> {
  return defaultStateDir(
    Deno.build.os,
    await machine.privileged(),
    env,
    str(flags.state),
  );
}

/** Joins the hub and writes the state; 0 on success. */
async function doJoin(
  flags: Args["flags"],
  dir: string,
  hub: string,
  token: string,
  p: Prober,
): Promise<number> {
  const allowHttp = flags["allow-http"] === true;
  const ok = checkHubUrl(hub, allowHttp);
  if ("error" in ok) {
    console.error(`fleet-agent: ${ok.error}`);
    return 2;
  }
  if (!JOIN_TOKEN.test(token)) {
    console.error("fleet-agent: the join token isn't one (fj_ and 43 characters)");
    return 2;
  }
  const info = await p.info();
  const name = str(flags.name) ?? sanitizeName(info.host);
  if (!AGENT_ID.test(name)) {
    console.error(`fleet-agent: --name must match ${AGENT_ID.source}`);
    return 2;
  }
  const prior = await readState(machine.stateFs, Deno.build.os, dir);
  if (prior && typeof prior !== "string" && prior.enrolled) {
    console.error(`fleet-agent: replacing the identity ${prior.agentId} in ${dir}`);
  }
  let r: Awaited<ReturnType<typeof join>>;
  try {
    r = await join({
      fetch: timedFetch,
      now: Date.now,
      stagePending: (s: PendingAgentState) =>
        writePendingState(machine.stateFs, Deno.build.os, dir, s),
      saveState: (s: EnrolledAgentState) =>
        commitPendingState(machine.stateFs, Deno.build.os, dir, s),
      discardPending: () => removePendingState(machine.stateFs, Deno.build.os, dir),
    }, { hub, token, name, info, allowHttp });
  } catch (e) {
    console.error(`fleet-agent: join failed: ${(e as Error).message}`);
    return 1;
  }
  if ("error" in r) {
    console.error(`fleet-agent: join failed: ${r.status ?? "no answer"} ${r.error}: ${r.message}`);
    return 1;
  }
  console.log(`Joined ${r.hub} as ${r.agentId}; state in ${dir}`);
  return 0;
}

async function doRun(flags: Args["flags"]): Promise<number> {
  const dir = await stateDir(flags);
  const root = str(flags.root) ?? "";
  if (root && Deno.build.os !== "linux") {
    console.error("fleet-agent: --root is for the Linux (Docker) agent only");
    return 2;
  }
  const p = prober(root);
  const hub = str(flags.hub), token = str(flags.join);
  if (hub || token) {
    if (!hub || !token) {
      console.error("fleet-agent: run joins with both --hub and --join");
      p.close();
      return 2;
    }
    const s = await readState(machine.stateFs, Deno.build.os, dir);
    if (!s || typeof s === "string" || !s.enrolled) {
      const code = await doJoin(flags, dir, hub, token, p);
      if (code !== 0) {
        p.close();
        return code;
      }
    }
  }
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    try {
      Deno.addSignalListener(sig, onSignal);
    } catch {
      // SIGTERM isn't available on Windows.
    }
  }
  const why = await runAgent({
    prober: p,
    loadState: () => readState(machine.stateFs, Deno.build.os, dir),
    saveStatus: (s) => writeStatus(machine.stateFs, Deno.build.os, dir, s),
    fetch: timedFetch,
    now: Date.now,
    random: Math.random,
    log,
    sleep: machine.sleep,
    signal: stop.signal,
  });
  if (why !== "stopped") {
    p.close();
    console.error(`fleet-agent: ${why} (state folder ${dir})`);
    return 1;
  }
  return 0;
}

function confirm(yes: boolean): boolean {
  if (yes) return true;
  const a = prompt("Proceed? [y/N]");
  return /^y(es)?$/i.test((a ?? "").trim());
}

async function doService(flags: Args["flags"], install: boolean): Promise<number> {
  const os = Deno.build.os;
  if (flags.system && (os !== "windows" || !install)) {
    console.error("fleet-agent: --system is for `install` on Windows only");
    return 2;
  }
  if (!await machine.privileged()) {
    console.error(
      `fleet-agent: ${install ? "install" : "uninstall"} needs root (sudo) or an elevated shell`,
    );
    return 1;
  }
  const dir = str(flags.state) ?? systemStateDir(os, env);
  const binary = Deno.execPath();
  if (install) {
    if (/^deno(\.exe)?$/i.test(binary.split(/[\\/]/).pop() ?? "")) {
      console.error(
        "fleet-agent: install needs the compiled fleet-agent binary (deno task agent:compile)",
      );
      return 1;
    }
    const s = await readState(machine.stateFs, os, dir);
    if (!s || typeof s === "string" || !s.enrolled) {
      console.error(`fleet-agent: no finished join in ${dir}: run \`fleet-agent join\` first`);
      return 1;
    }
  }
  let steps;
  try {
    const o = { binary, stateDir: dir, env, system: flags.system === true };
    steps = install ? installPlan(os, o) : uninstallPlan(os, o, flags.purge === true);
  } catch (e) {
    console.error(`fleet-agent: ${(e as Error).message}`);
    return 1;
  }
  console.log(`fleet-agent ${install ? "install" : "uninstall"} will:\n${describePlan(steps)}\n`);
  if (!confirm(flags.yes === true)) {
    console.log("Nothing changed.");
    return 1;
  }
  const r = await applyPlan(steps, machine.applyDeps((l) => console.log(l)));
  if ("error" in r) {
    console.error(`fleet-agent: ${r.error}`);
    return 1;
  }
  console.log(install ? "Installed and started." : "Uninstalled.");
  return 0;
}

async function doStatus(flags: Args["flags"]): Promise<number> {
  const os = Deno.build.os;
  // Without --state: this user's folder, then the system one (status.json is world-readable).
  const dirs = str(flags.state)
    ? [str(flags.state)!]
    : [await stateDir(flags), userStateDir(os, env), systemStateDir(os, env)]
      .filter((d): d is string => !!d);
  for (const dir of [...new Set(dirs)]) {
    const s = await readStatus(machine.stateFs, os, dir);
    if (s) {
      console.log(statusText(s, dir, Date.now()));
      return s.stopped ? 1 : 0;
    }
  }
  console.log(statusText(null, dirs[0], Date.now()));
  return 1;
}

export async function main(argv: string[]): Promise<number> {
  const a = parseArgs(argv);
  if (typeof a === "string") {
    console.error(`fleet-agent: ${a}\n\n${USAGE}`);
    return 2;
  }
  if (a.flags.version) {
    console.log(VERSION);
    return 0;
  }
  if (a.flags.help || !a.command) {
    console.log(USAGE);
    return a.command || a.flags.help ? 0 : 2;
  }
  switch (a.command) {
    case "join": {
      const hub = str(a.flags.hub), token = str(a.flags.token);
      if (!hub || !token) {
        console.error(`fleet-agent: join needs --hub and --token\n\n${USAGE}`);
        return 2;
      }
      // Refuse a bad hub before anything is read or written.
      const ok = checkHubUrl(hub, a.flags["allow-http"] === true);
      if ("error" in ok) {
        console.error(`fleet-agent: ${ok.error}`);
        return 2;
      }
      const p = prober("");
      try {
        return await doJoin(a.flags, await stateDir(a.flags), hub, token, p);
      } finally {
        p.close();
      }
    }
    case "run":
      return await doRun(a.flags);
    case "install":
      return await doService(a.flags, true);
    case "uninstall":
      return await doService(a.flags, false);
    case "status":
      return await doStatus(a.flags);
    default:
      console.error(`fleet-agent: unknown command ${a.command}\n\n${USAGE}`);
      return 2;
  }
}

if (import.meta.main) Deno.exit(await main(Deno.args));
