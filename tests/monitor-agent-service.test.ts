// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// fleet-agent install / uninstall (monitor/agent/service.ts): the systemd unit, the LaunchDaemon
// plist and the Windows `sc.exe` commands as the spec has them, the printout the user confirms,
// and the plans applied to a fake file system and command runner (nothing is installed). Plus the
// CLI's argument parsing and its version (deno.json's).

import { assert, assertEquals, assertFalse, assertStringIncludes, assertThrows } from "@std/assert";
import {
  type ApplyDeps,
  applyPlan,
  argvText,
  describePlan,
  installPlan,
  LAUNCHD_PLIST,
  launchdPlist,
  type Step,
  SYSTEMD_UNIT_PATH,
  systemdUnit,
  uninstallPlan,
  winBinPath,
} from "../monitor/agent/service.ts";
import { parseArgs, VERSION } from "../monitor/agent/main.ts";
import denoJson from "../deno.json" with { type: "json" };

const LINUX = {
  binary: "/tmp/fleet-agent",
  stateDir: "/var/lib/fleet-agent",
  env: () => undefined,
};
const MAC = {
  binary: "/tmp/fleet-agent",
  stateDir: "/Library/Application Support/Fleet Agent",
  env: () => undefined,
};
const WIN = {
  binary: "C:\\Downloads\\fleet-agent.exe",
  stateDir: "C:\\ProgramData\\Fleet Agent",
  env: (n: string) =>
    ({ ProgramFiles: "C:\\Program Files", ProgramData: "C:\\ProgramData" } as Record<
      string,
      string
    >)[
      n
    ],
};

const runs = (steps: Step[]) =>
  steps.filter((s) => s.kind === "run").map((s) => (s as { argv: string[] }).argv);

Deno.test("service: the systemd unit (spec §3)", () => {
  const unit = systemdUnit("/var/lib/fleet-agent");
  for (
    const line of [
      "User=fleet-agent",
      "ExecStart=/usr/local/bin/fleet-agent run --state /var/lib/fleet-agent",
      "ProtectSystem=strict",
      "ReadWritePaths=/var/lib/fleet-agent",
      "NoNewPrivileges=yes",
      "PrivateTmp=yes",
      "Restart=always",
      "WantedBy=multi-user.target",
    ]
  ) assertStringIncludes(unit, `\n${line}\n`);
  const steps = installPlan("linux", LINUX);
  assertEquals(steps.find((s) => s.kind === "copy"), {
    kind: "copy",
    from: "/tmp/fleet-agent",
    to: "/usr/local/bin/fleet-agent",
    mode: 0o755,
  });
  const ua = steps.find((s) => s.kind === "run" && s.argv[0] === "useradd") as Step & {
    kind: "run";
  };
  assertEquals(ua.argv.slice(0, 2), ["useradd", "--system"]);
  assertEquals(ua.unless, ["id", "-u", "fleet-agent"]);
  assertEquals(steps.find((s) => s.kind === "write"), {
    kind: "write",
    path: SYSTEMD_UNIT_PATH,
    content: unit,
    mode: 0o644,
  });
  assertEquals(runs(steps).slice(-3), [
    ["chown", "-R", "fleet-agent:fleet-agent", "/var/lib/fleet-agent"],
    ["systemctl", "daemon-reload"],
    ["systemctl", "enable", "--now", "fleet-agent.service"],
  ]);
  // Uninstall reverses it, keeping the state unless --purge.
  const un = uninstallPlan("linux", LINUX, false);
  assertEquals(runs(un)[0], ["systemctl", "disable", "--now", "fleet-agent.service"]);
  assertFalse(un.some((s) => s.kind === "remove" && s.path === "/var/lib/fleet-agent"));
  const purge = uninstallPlan("linux", LINUX, true);
  assert(
    purge.some((s) => s.kind === "remove" && s.path === "/var/lib/fleet-agent" && s.recursive),
  );
});

Deno.test("service: the macOS LaunchDaemon (root, KeepAlive)", () => {
  const plist = launchdPlist(MAC.stateDir);
  assertStringIncludes(plist, "<string>dev.brainwires.fleet-agent</string>");
  assertStringIncludes(
    plist,
    "    <string>/usr/local/bin/fleet-agent</string>\n    <string>run</string>\n    <string>--state</string>\n    <string>/Library/Application Support/Fleet Agent</string>",
  );
  assertStringIncludes(plist, "<key>KeepAlive</key>\n  <true/>");
  assertStringIncludes(plist, "<key>RunAtLoad</key>\n  <true/>");
  assertFalse(plist.includes("UserName"), "root in this preview");
  const steps = installPlan("darwin", MAC);
  assert(steps.some((s) => s.kind === "write" && s.path === LAUNCHD_PLIST && s.content === plist));
  assertEquals(runs(steps), [
    ["launchctl", "bootout", "system/dev.brainwires.fleet-agent"],
    ["launchctl", "bootstrap", "system", LAUNCHD_PLIST],
    ["launchctl", "enable", "system/dev.brainwires.fleet-agent"],
  ]);
  assertEquals(runs(uninstallPlan("darwin", MAC, false)), [
    ["launchctl", "bootout", "system/dev.brainwires.fleet-agent"],
  ]);
});

Deno.test("service: Windows sc.exe as LocalService with failure restarts, the state ACL", () => {
  const steps = installPlan("windows", WIN);
  assertEquals(steps.find((s) => s.kind === "copy"), {
    kind: "copy",
    from: WIN.binary,
    to: "C:\\Program Files\\Fleet Agent\\fleet-agent.exe",
    mode: 0o755,
  });
  assertEquals(
    winBinPath(WIN),
    '"C:\\Program Files\\Fleet Agent\\fleet-agent.exe" run --state "C:\\ProgramData\\Fleet Agent"',
  );
  const r = runs(steps);
  assertEquals(r.find((a) => a[1] === "create"), [
    "sc.exe",
    "create",
    "FleetAgent",
    "binPath=",
    winBinPath(WIN),
    "start=",
    "auto",
    "obj=",
    "NT AUTHORITY\\LocalService",
    "DisplayName=",
    "Fleet Agent",
  ]);
  assertEquals(r.find((a) => a[1] === "failure")?.slice(0, 4), [
    "sc.exe",
    "failure",
    "FleetAgent",
    "reset=",
  ]);
  assertEquals(r.at(-1), ["sc.exe", "start", "FleetAgent"]);
  const acl = r.find((a) => a[0] === "icacls")!;
  assert(acl.includes("/inheritance:r") && acl.includes("*S-1-5-19:(OI)(CI)M"));
  assertEquals(runs(uninstallPlan("windows", WIN, false)), [
    ["sc.exe", "stop", "FleetAgent"],
    ["sc.exe", "delete", "FleetAgent"],
  ]);
});

Deno.test("service: the printout shows every file's content and every command", () => {
  const text = describePlan(installPlan("linux", LINUX));
  assertStringIncludes(text, `write ${SYSTEMD_UNIT_PATH} (mode 0644):`);
  assertStringIncludes(text, "  | ProtectSystem=strict");
  assertStringIncludes(text, "run systemctl enable --now fleet-agent.service");
  assertStringIncludes(text, "(unless id -u fleet-agent succeeds)");
  assertStringIncludes(text, "copy /tmp/fleet-agent -> /usr/local/bin/fleet-agent (mode 0755)");
  assertEquals(
    argvText(["sc.exe", "DisplayName=", "Fleet Agent"]),
    "sc.exe DisplayName= 'Fleet Agent'",
  );
  assertThrows(() => installPlan("plan9", LINUX), Error, "isn't supported");
});

/** A fake machine recording what a plan does; `fail` names commands that exit 1. */
function fakeApply(fail: string[] = [], ok: string[] = []): ApplyDeps & { ops: string[] } {
  const ops: string[] = [];
  return {
    ops,
    copyFile: (a, b) => (ops.push(`copy ${a} ${b}`), Promise.resolve()),
    rename: (a, b) => (ops.push(`rename ${a} ${b}`), Promise.resolve()),
    writeTextFile: (p) => (ops.push(`write ${p}`), Promise.resolve()),
    chmod: (p, m) => (ops.push(`chmod ${p} ${m.toString(8)}`), Promise.resolve()),
    mkdir: (p) => (ops.push(`mkdir ${p}`), Promise.resolve()),
    remove: (p, r) => (ops.push(`remove ${p}${r ? " -r" : ""}`), Promise.resolve()),
    run: (argv) => {
      const line = argv.join(" ");
      ops.push(`run ${line}`);
      return Promise.resolve(
        fail.includes(line) ? 1 : ok.includes(line) || !line.startsWith("id ") ? 0 : 1,
      );
    },
    log: () => {},
    modes: true,
  };
}

Deno.test("service: apply runs the steps in order on a fake machine", async () => {
  const d = fakeApply();
  assertEquals(await applyPlan(installPlan("linux", LINUX), d), { ok: true });
  assertEquals(d.ops, [
    "mkdir /usr/local/bin",
    "copy /tmp/fleet-agent /usr/local/bin/fleet-agent.new",
    "chmod /usr/local/bin/fleet-agent.new 755",
    "rename /usr/local/bin/fleet-agent.new /usr/local/bin/fleet-agent",
    "run id -u fleet-agent",
    "run useradd --system --no-create-home --home-dir /var/lib/fleet-agent --shell /usr/sbin/nologin fleet-agent",
    "mkdir /var/lib/fleet-agent",
    "run chown -R fleet-agent:fleet-agent /var/lib/fleet-agent",
    `write ${SYSTEMD_UNIT_PATH}`,
    `chmod ${SYSTEMD_UNIT_PATH} 644`,
    "run systemctl daemon-reload",
    "run systemctl enable --now fleet-agent.service",
  ]);
  // The user exists already: no useradd.
  const again = fakeApply([], ["id -u fleet-agent"]);
  await applyPlan(installPlan("linux", LINUX), again);
  assertFalse(again.ops.some((o) => o.startsWith("run useradd")));
  // A failing command stops the plan; a mayFail one doesn't.
  const broken = fakeApply(["systemctl daemon-reload"]);
  const r = await applyPlan(installPlan("linux", LINUX), broken);
  assert("error" in r);
  assertStringIncludes(r.error, "systemctl daemon-reload failed (1)");
  assertFalse(broken.ops.includes("run systemctl enable --now fleet-agent.service"));
  const gone = fakeApply(["launchctl bootout system/dev.brainwires.fleet-agent"]);
  assertEquals(await applyPlan(uninstallPlan("darwin", MAC, true), gone), { ok: true });
  assertEquals(gone.ops.at(-1), `remove ${MAC.stateDir} -r`);
  // Reinstalling from the installed binary copies nothing.
  const self = fakeApply([], ["id -u fleet-agent"]);
  await applyPlan(installPlan("linux", { ...LINUX, binary: "/usr/local/bin/fleet-agent" }), self);
  assertFalse(self.ops.some((o) => o.startsWith("copy")));
});

Deno.test("cli: arguments, and the version is deno.json's", () => {
  assertEquals(
    parseArgs(["join", "--hub", "https://monitor.example.com", "--token=fj_x", "--allow-http"]),
    {
      command: "join",
      flags: { hub: "https://monitor.example.com", token: "fj_x", "allow-http": true },
    },
  );
  assertEquals(parseArgs(["run", "--root", "/host"]), { command: "run", flags: { root: "/host" } });
  assertEquals(parseArgs(["--version"]), { command: null, flags: { version: true } });
  assertEquals(parseArgs(["join", "--hub"]), "--hub needs a value");
  assertEquals(parseArgs(["join", "--nope"]), "unknown option: --nope");
  assertEquals(parseArgs(["install", "--yes=1"]), "--yes takes no value");
  assertEquals(parseArgs(["run", "extra", "more"]), "unexpected argument: extra");
  assertEquals(VERSION, denoJson.version);
});
