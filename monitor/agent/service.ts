// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// `fleet-agent install` / `uninstall`: the agent as a system service. Each is a plan, a list of
// steps (copy the binary, write a file, make a folder, run a command), built by a pure function per
// OS, printed in full (what is written, byte for byte, and every command) and applied only after a
// `[y/N]` (or `--yes`). `uninstall` reverses `install`, leaving the state folder (the agent's key)
// unless `--purge`.
// - Linux (systemd): the binary at /usr/local/bin/fleet-agent; a system user `fleet-agent`
//   (`useradd --system`, when missing) owning the state folder; `fleet-agent.service` with
//   ProtectSystem=strict, ReadWritePaths=<state>, NoNewPrivileges=yes, PrivateTmp=yes; enabled
//   and started. A 401 revoked doesn't exit the agent (it idles until a new join), so Restart=always
//   doesn't loop against the hub.
// - macOS (launchd): the binary at /usr/local/bin/fleet-agent; the LaunchDaemon
//   `dev.brainwires.fleet-agent` (root in this preview, KeepAlive), bootstrapped into `system`.
// - Windows: the binary at `%ProgramFiles%\Fleet Agent\fleet-agent.exe`; the state folder's ACL
//   limited to LocalService, SYSTEM and Administrators (the 0600 of the other OSes); `sc.exe
//   create FleetAgent` as LocalService, auto start, restart on failure; started.
// The plans never touch the system by themselves: `applyPlan` takes an injected file system and
// command runner, so tests apply them to fakes.

export const SERVICE_USER = "fleet-agent";
export const SYSTEMD_UNIT = "fleet-agent.service";
export const SYSTEMD_UNIT_PATH = `/etc/systemd/system/${SYSTEMD_UNIT}`;
export const UNIX_BINARY = "/usr/local/bin/fleet-agent";
export const LAUNCHD_LABEL = "dev.brainwires.fleet-agent";
export const LAUNCHD_PLIST = `/Library/LaunchDaemons/${LAUNCHD_LABEL}.plist`;
export const LAUNCHD_LOG = "/Library/Logs/fleet-agent.log";
export const WIN_SERVICE = "FleetAgent";
export const DOCS_URL = "https://github.com/Brainwires/fleet/blob/master/docs/monitor-agent.md";

/** One step of a plan. */
export type Step =
  | { kind: "copy"; from: string; to: string; mode: number }
  | { kind: "write"; path: string; content: string; mode: number }
  | { kind: "mkdir"; path: string; mode: number }
  | { kind: "remove"; path: string; recursive?: boolean }
  /** `unless`: skipped when that command succeeds. `mayFail`: a failure doesn't stop the plan. */
  | { kind: "run"; argv: string[]; unless?: string[]; mayFail?: boolean };

export interface PlanOptions {
  /** The running binary (`Deno.execPath()` of the compiled agent). */
  binary: string;
  /** The state folder the service runs with. */
  stateDir: string;
  env: (name: string) => string | undefined;
}

export function winProgramDir(env: PlanOptions["env"]): string {
  return `${env("ProgramFiles") || "C:\\Program Files"}\\Fleet Agent`;
}

export function winBinary(env: PlanOptions["env"]): string {
  return `${winProgramDir(env)}\\fleet-agent.exe`;
}

// ---- Linux ----

export function systemdUnit(stateDir: string): string {
  return `[Unit]
Description=Fleet Agent (Fleet Monitor)
Documentation=${DOCS_URL}
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
ExecStart=${UNIX_BINARY} run --state ${stateDir}
Restart=always
RestartSec=10
ProtectSystem=strict
ReadWritePaths=${stateDir}
NoNewPrivileges=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
`;
}

function linuxInstall(o: PlanOptions): Step[] {
  return [
    { kind: "mkdir", path: "/usr/local/bin", mode: 0o755 },
    { kind: "copy", from: o.binary, to: UNIX_BINARY, mode: 0o755 },
    {
      kind: "run",
      argv: [
        "useradd",
        "--system",
        "--no-create-home",
        "--home-dir",
        o.stateDir,
        "--shell",
        "/usr/sbin/nologin",
        SERVICE_USER,
      ],
      unless: ["id", "-u", SERVICE_USER],
    },
    { kind: "mkdir", path: o.stateDir, mode: 0o755 },
    { kind: "run", argv: ["chown", "-R", `${SERVICE_USER}:${SERVICE_USER}`, o.stateDir] },
    { kind: "write", path: SYSTEMD_UNIT_PATH, content: systemdUnit(o.stateDir), mode: 0o644 },
    { kind: "run", argv: ["systemctl", "daemon-reload"] },
    { kind: "run", argv: ["systemctl", "enable", "--now", SYSTEMD_UNIT] },
  ];
}

function linuxUninstall(o: PlanOptions, purge: boolean): Step[] {
  const steps: Step[] = [
    { kind: "run", argv: ["systemctl", "disable", "--now", SYSTEMD_UNIT], mayFail: true },
    { kind: "remove", path: SYSTEMD_UNIT_PATH },
    { kind: "run", argv: ["systemctl", "daemon-reload"] },
    { kind: "remove", path: UNIX_BINARY },
  ];
  if (purge) {
    steps.push({ kind: "remove", path: o.stateDir, recursive: true });
    steps.push({ kind: "run", argv: ["userdel", SERVICE_USER], mayFail: true });
  }
  return steps;
}

// ---- macOS ----

const xml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function launchdPlist(stateDir: string): string {
  const args = [UNIX_BINARY, "run", "--state", stateDir]
    .map((a) => `    <string>${xml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${LAUNCHD_LOG}</string>
  <key>StandardErrorPath</key>
  <string>${LAUNCHD_LOG}</string>
</dict>
</plist>
`;
}

function macInstall(o: PlanOptions): Step[] {
  return [
    { kind: "mkdir", path: "/usr/local/bin", mode: 0o755 },
    { kind: "copy", from: o.binary, to: UNIX_BINARY, mode: 0o755 },
    { kind: "mkdir", path: o.stateDir, mode: 0o755 },
    // A reinstall replaces a loaded daemon: unload it first (a failure means none was loaded).
    { kind: "run", argv: ["launchctl", "bootout", `system/${LAUNCHD_LABEL}`], mayFail: true },
    { kind: "write", path: LAUNCHD_PLIST, content: launchdPlist(o.stateDir), mode: 0o644 },
    { kind: "run", argv: ["launchctl", "bootstrap", "system", LAUNCHD_PLIST] },
    { kind: "run", argv: ["launchctl", "enable", `system/${LAUNCHD_LABEL}`] },
  ];
}

function macUninstall(o: PlanOptions, purge: boolean): Step[] {
  const steps: Step[] = [
    { kind: "run", argv: ["launchctl", "bootout", `system/${LAUNCHD_LABEL}`], mayFail: true },
    { kind: "remove", path: LAUNCHD_PLIST },
    { kind: "remove", path: UNIX_BINARY },
  ];
  if (purge) steps.push({ kind: "remove", path: o.stateDir, recursive: true });
  return steps;
}

// ---- Windows ----

/** The service's command line: the quoted binary, `run`, the quoted state folder. */
export function winBinPath(o: PlanOptions): string {
  return `"${winBinary(o.env)}" run --state "${o.stateDir}"`;
}

function winInstall(o: PlanOptions): Step[] {
  return [
    { kind: "mkdir", path: winProgramDir(o.env), mode: 0o755 },
    { kind: "copy", from: o.binary, to: winBinary(o.env), mode: 0o755 },
    { kind: "mkdir", path: o.stateDir, mode: 0o755 },
    // Only LocalService (S-1-5-19), SYSTEM (S-1-5-18) and Administrators (S-1-5-32-544): SIDs, so a
    // localized Windows names them too.
    {
      kind: "run",
      argv: [
        "icacls",
        o.stateDir,
        "/inheritance:r",
        "/grant:r",
        "*S-1-5-19:(OI)(CI)M",
        "*S-1-5-18:(OI)(CI)F",
        "*S-1-5-32-544:(OI)(CI)F",
        "/T",
      ],
    },
    {
      kind: "run",
      argv: [
        "sc.exe",
        "create",
        WIN_SERVICE,
        "binPath=",
        winBinPath(o),
        "start=",
        "auto",
        "obj=",
        "NT AUTHORITY\\LocalService",
        "DisplayName=",
        "Fleet Agent",
      ],
    },
    {
      kind: "run",
      argv: [
        "sc.exe",
        "description",
        WIN_SERVICE,
        "Fleet Monitor agent: pushes this machine's stats to the hub.",
      ],
    },
    {
      kind: "run",
      argv: [
        "sc.exe",
        "failure",
        WIN_SERVICE,
        "reset=",
        "86400",
        "actions=",
        "restart/10000/restart/10000/restart/60000",
      ],
    },
    { kind: "run", argv: ["sc.exe", "start", WIN_SERVICE] },
  ];
}

function winUninstall(o: PlanOptions, purge: boolean): Step[] {
  const steps: Step[] = [
    { kind: "run", argv: ["sc.exe", "stop", WIN_SERVICE], mayFail: true },
    { kind: "run", argv: ["sc.exe", "delete", WIN_SERVICE] },
    { kind: "remove", path: winProgramDir(o.env), recursive: true },
  ];
  if (purge) steps.push({ kind: "remove", path: o.stateDir, recursive: true });
  return steps;
}

// ---- plans ----

export function installPlan(os: string, o: PlanOptions): Step[] {
  if (os === "linux") return linuxInstall(o);
  if (os === "darwin") return macInstall(o);
  if (os === "windows") return winInstall(o);
  throw new Error(`install isn't supported on ${os}`);
}

export function uninstallPlan(os: string, o: PlanOptions, purge: boolean): Step[] {
  if (os === "linux") return linuxUninstall(o, purge);
  if (os === "darwin") return macUninstall(o, purge);
  if (os === "windows") return winUninstall(o, purge);
  throw new Error(`uninstall isn't supported on ${os}`);
}

/** An argv as one shell-like line (quoted where it has spaces or quotes), for the printout. */
export function argvText(argv: string[]): string {
  return argv.map((a) => /^[\w@%+=:,./\\*()-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)
    .join(" ");
}

/** The plan as the user reads it before saying yes: every file's content and every command. */
export function describePlan(steps: Step[]): string {
  const out: string[] = [];
  for (const s of steps) {
    const mode = (m: number) => m.toString(8).padStart(4, "0");
    switch (s.kind) {
      case "copy":
        out.push(`copy ${s.from} -> ${s.to} (mode ${mode(s.mode)})`);
        break;
      case "mkdir":
        out.push(`create folder ${s.path} (mode ${mode(s.mode)}) if missing`);
        break;
      case "remove":
        out.push(`remove ${s.path}${s.recursive ? " and everything in it" : ""}`);
        break;
      case "write":
        out.push(`write ${s.path} (mode ${mode(s.mode)}):`);
        out.push(...s.content.replace(/\n$/, "").split("\n").map((l) => `  | ${l}`));
        break;
      case "run":
        out.push(
          `run ${argvText(s.argv)}${s.unless ? ` (unless ${argvText(s.unless)} succeeds)` : ""}${
            s.mayFail ? " (a failure is ignored)" : ""
          }`,
        );
        break;
    }
  }
  return out.join("\n");
}

/** What applying a plan needs. */
export interface ApplyDeps {
  copyFile(from: string, to: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  writeTextFile(path: string, text: string): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  mkdir(path: string, mode: number): Promise<void>;
  /** Removes a file or folder; a missing one is fine. */
  remove(path: string, recursive: boolean): Promise<void>;
  /** Runs a command to its end, its output passed through; the exit code (null: didn't start). */
  run(argv: string[]): Promise<number | null>;
  log(line: string): void;
  /** False on Windows, where modes don't apply. */
  modes: boolean;
}

/** Applies the steps in order; stops at the first failure (except `mayFail`) with its reason. */
export async function applyPlan(
  steps: Step[],
  d: ApplyDeps,
): Promise<{ ok: true } | { error: string }> {
  for (const s of steps) {
    try {
      switch (s.kind) {
        case "copy": {
          if (s.from === s.to) break; // reinstalled from the installed binary
          // Through a new file and a rename: a running binary can't be written over (ETXTBSY).
          const tmp = `${s.to}.new`;
          await d.copyFile(s.from, tmp);
          if (d.modes) await d.chmod(tmp, s.mode);
          await d.rename(tmp, s.to);
          break;
        }
        case "write":
          await d.writeTextFile(s.path, s.content);
          if (d.modes) await d.chmod(s.path, s.mode);
          break;
        case "mkdir":
          await d.mkdir(s.path, s.mode);
          break;
        case "remove":
          await d.remove(s.path, s.recursive === true);
          break;
        case "run": {
          if (s.unless && (await d.run(s.unless)) === 0) {
            d.log(`skipped (${argvText(s.unless)} succeeded): ${argvText(s.argv)}`);
            break;
          }
          const code = await d.run(s.argv);
          if (code !== 0 && !s.mayFail) {
            return { error: `${argvText(s.argv)} failed (${code ?? "didn't start"})` };
          }
          break;
        }
      }
    } catch (e) {
      return { error: `${describePlan([s]).split("\n")[0]}: ${(e as Error).message}` };
    }
  }
  return { ok: true };
}
