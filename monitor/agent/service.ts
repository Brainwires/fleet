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
//   limited to LocalService, SYSTEM and Administrators (the 0600 of the other OSes); a scheduled
//   task "Fleet Agent" (`schtasks /Create /XML`) started at boot as LOCAL SERVICE (S-1-5-19), or
//   SYSTEM (S-1-5-18) with `install --system`, restarted every minute on failure, no time limit;
//   run at once. A scheduled task rather than a service: a `deno compile` binary can't answer the
//   Service Control Manager, so `sc.exe` would report it failed (error 1053) and stop it.
//   LocalService's access to the perf / CIM classes the probes read isn't verified yet; `--system`
//   is the fallback.
// The plans never touch the system by themselves: `applyPlan` takes an injected file system and
// command runner, so tests apply them to fakes.

export const SERVICE_USER = "fleet-agent";
export const SYSTEMD_UNIT = "fleet-agent.service";
export const SYSTEMD_UNIT_PATH = `/etc/systemd/system/${SYSTEMD_UNIT}`;
export const UNIX_BINARY = "/usr/local/bin/fleet-agent";
export const LAUNCHD_LABEL = "dev.brainwires.fleet-agent";
export const LAUNCHD_PLIST = `/Library/LaunchDaemons/${LAUNCHD_LABEL}.plist`;
export const LAUNCHD_LOG = "/Library/Logs/fleet-agent.log";
export const WIN_TASK = "Fleet Agent";
export const SID_LOCAL_SERVICE = "S-1-5-19";
export const SID_SYSTEM = "S-1-5-18";
export const DOCS_URL = "https://github.com/Brainwires/fleet/blob/master/docs/monitor-agent.md";

/** One step of a plan. */
export type Step =
  | { kind: "copy"; from: string; to: string; mode: number }
  /** `utf16`: written as UTF-16LE with a BOM (what `schtasks /XML` reads reliably). */
  | { kind: "write"; path: string; content: string; mode: number; utf16?: boolean }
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
  /** Windows only: run the task as SYSTEM instead of LOCAL SERVICE (`install --system`). */
  system?: boolean;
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

/** Where install keeps the task's XML (next to the binary; uninstall removes the folder). */
export function winTaskXmlPath(env: PlanOptions["env"]): string {
  return `${winProgramDir(env)}\\fleet-agent-task.xml`;
}

/** The task's arguments: `run` and the quoted state folder. */
export function winTaskArgs(o: PlanOptions): string {
  return `run --state "${o.stateDir}"`;
}

/** The Task Scheduler XML: at boot, LOCAL SERVICE (or SYSTEM), restarted on failure, no limit. */
export function winTaskXml(o: PlanOptions): string {
  const sid = o.system ? SID_SYSTEM : SID_LOCAL_SERVICE;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Fleet Monitor agent: pushes this machine's stats to the hub.</Description>
    <URI>\\${xml(WIN_TASK)}</URI>
  </RegistrationInfo>
  <Triggers>
    <BootTrigger>
      <Enabled>true</Enabled>
    </BootTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${sid}</UserId>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
    <StartWhenAvailable>true</StartWhenAvailable>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(winBinary(o.env))}</Command>
      <Arguments>${xml(winTaskArgs(o))}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function winInstall(o: PlanOptions): Step[] {
  const xmlPath = winTaskXmlPath(o.env);
  return [
    // A reinstall: stop the running agent first so its binary can be replaced.
    { kind: "run", argv: ["schtasks", "/End", "/TN", WIN_TASK], mayFail: true },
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
    { kind: "write", path: xmlPath, content: winTaskXml(o), mode: 0o644, utf16: true },
    // /F: a reinstall replaces the task.
    { kind: "run", argv: ["schtasks", "/Create", "/XML", xmlPath, "/TN", WIN_TASK, "/F"] },
    { kind: "run", argv: ["schtasks", "/Run", "/TN", WIN_TASK] },
  ];
}

function winUninstall(o: PlanOptions, purge: boolean): Step[] {
  const steps: Step[] = [
    { kind: "run", argv: ["schtasks", "/End", "/TN", WIN_TASK], mayFail: true },
    { kind: "run", argv: ["schtasks", "/Delete", "/TN", WIN_TASK, "/F"] },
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

/** `text` as UTF-16LE with a byte order mark, CRLF line ends (Windows' own XML form). */
export function utf16le(text: string): Uint8Array {
  const s = `﻿${text.replace(/\r?\n/g, "\r\n")}`;
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out[i * 2] = c & 0xff;
    out[i * 2 + 1] = c >> 8;
  }
  return out;
}

/** What applying a plan needs. */
export interface ApplyDeps {
  copyFile(from: string, to: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  writeTextFile(path: string, text: string): Promise<void>;
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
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
          if (s.utf16) await d.writeFile(s.path, utf16le(s.content));
          else await d.writeTextFile(s.path, s.content);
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
