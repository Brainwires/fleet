// The Claude Code plugin (claude-plugin/): the launcher's path resolution per OS and the servers'
// argument lists, the nudge hook's idle / episode / rate-limit decisions with a fake clock and fake
// state, and the plugin's manifest files. Pure functions and the files in the repo; no claude, no
// subprocess, no network.

import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import {
  chooseSettings,
  ciServerFlags,
  dirOf,
  fileUrlPath,
  fleetDataDir,
  fleetServerArgs,
  homeDir,
  machinePaths,
  parsePluginConfig,
  streamArgs,
} from "../claude-plugin/scripts/paths.ts";
import {
  activation,
  currentPools,
  decide,
  episodeKey,
  IDLE_NOTE_S,
  IDLE_STOP_S,
  idlePools,
  isPaused,
  machinesOf,
  NOTE_EVERY_S,
  type NudgeMemo,
  parseDuration,
  type PoolRow,
  poolsFromPoolState,
  poolsFromSnapshot,
  SESSION_TTL_S,
  STALE_S,
  STOP_COOLDOWN_S,
} from "../claude-plugin/scripts/nudge.ts";
import { ciPathsFromArgs, serverCommand } from "../mcp/ci-mcp.ts";
import { PLUGIN_MARKETPLACE, pluginCommands } from "../app/settings-view.tsx";

const ID = "dev.brainwires.fleet";
const envOf = (vars: Record<string, string>) => (name: string) => vars[name];
const DEFAULTS = parsePluginConfig(null, "/home/jo");

// ---- the launcher's paths ----

Deno.test("plugin paths: Fleet's data folder per OS, with the environment's overrides", () => {
  assertEquals(
    fleetDataDir("darwin", envOf({ HOME: "/Users/jo" })),
    `/Users/jo/Library/Application Support/${ID}`,
  );
  assertEquals(fleetDataDir("linux", envOf({ HOME: "/home/jo" })), `/home/jo/.local/share/${ID}`);
  assertEquals(
    fleetDataDir("linux", envOf({ HOME: "/home/jo", XDG_DATA_HOME: "/data/" })),
    `/data/${ID}`,
  );
  assertEquals(
    fleetDataDir("linux", envOf({ HOME: "/home/jo", XDG_DATA_HOME: "  " })),
    `/home/jo/.local/share/${ID}`,
  );
  assertEquals(
    fleetDataDir("windows", envOf({ APPDATA: "C:\\Users\\jo\\AppData\\Roaming" })),
    `C:\\Users\\jo\\AppData\\Roaming\\${ID}`,
  );
  assertEquals(
    fleetDataDir("windows", envOf({ USERPROFILE: "C:\\Users\\jo" })),
    `C:\\Users\\jo\\AppData\\Roaming\\${ID}`,
  );
  assertEquals(fleetDataDir("darwin", envOf({ HOME: "/Users/jo", FLEET_DATA_DIR: "/x" })), "/x");
  assertEquals(fleetDataDir("darwin", envOf({})), null);
  assertEquals(fleetDataDir("windows", envOf({})), null);
  assertEquals(homeDir("windows", envOf({ HOME: "/h", USERPROFILE: "C:\\u" })), "C:\\u");
  assertEquals(homeDir("linux", envOf({ USERPROFILE: "C:\\u" })), null);
  assertEquals(dirOf("/a/b/health.json"), "/a/b");
  assertEquals(dirOf("C:\\a\\health.json"), "C:\\a");
  assertEquals(dirOf("health.json"), null);
});

Deno.test("plugin paths: spool, health file, pool-state, logs and runners from Fleet's settings", () => {
  const settings = {
    webhooks: { enabled: true, spoolDir: "~/.runners/hooks" },
    integrations: {
      runnerScheduler: { localHealthFile: "~/.runners/health.json", logsDir: "/var/log/runners" },
    },
  };
  const p = machinePaths("/d", settings, "/home/jo", "linux", DEFAULTS);
  assertEquals(p, {
    dataDir: "/d",
    spoolDir: "/home/jo/.runners/hooks",
    healthFile: "/home/jo/.runners/health.json",
    poolStateFile: "/home/jo/.runners/pool-state.json",
    logsDir: "/var/log/runners",
    runnersDir: "/home/jo/.runners",
  });
  // Webhooks on with no spool named: hooks/ in the data folder; off: no spool at all.
  assertEquals(
    machinePaths("/d/", { webhooks: { enabled: true, spoolDir: "" } }, null, "linux", DEFAULTS)
      .spoolDir,
    "/d/hooks",
  );
  assertEquals(
    machinePaths("/d", { webhooks: { enabled: false, spoolDir: "/s" } }, null, "linux", DEFAULTS)
      .spoolDir,
    null,
  );
  // Nothing configured: only the data folder.
  assertEquals(machinePaths("/d", {}, "/home/jo", "darwin", DEFAULTS), {
    dataDir: "/d",
    spoolDir: null,
    healthFile: null,
    poolStateFile: null,
    logsDir: null,
    runnersDir: null,
  });
  // The plugin config names the runner folder.
  const cfg = parsePluginConfig({ ci: { runnersDir: "~/r" } }, "/home/jo");
  assertEquals(machinePaths("/d", settings, "/home/jo", "linux", cfg).runnersDir, "/home/jo/r");
  // `~/` with no home known is left out.
  assertEquals(machinePaths("/d", settings, null, "linux", DEFAULTS).healthFile, null);
});

Deno.test("plugin paths: the settings file first, the local config when there is none", () => {
  assertEquals(chooseSettings({ a: 1 }, { b: 2 }), { a: 1 });
  assertEquals(chooseSettings(null, { b: 2 }), { b: 2 });
  assertEquals(chooseSettings([1], "x"), {});
});

Deno.test("plugin paths: the plugin config's defaults and its sections", () => {
  assertEquals(DEFAULTS, {
    ci: { runnersDir: null, allowlist: null, tunables: null, sharedBudget: null, fullGates: [] },
    nudge: { enabled: true, context: true, postTool: true, stop: true, ignorePools: null },
  });
  assertEquals(parsePluginConfig("garbage", null), parsePluginConfig(null, null));
  const c = parsePluginConfig({
    ci: {
      allowlist: "~/ops/allowlist.json",
      tunables: "/t.conf",
      sharedBudget: "box:a,b:MAX",
      fullGates: ["acme/web:ci.yml", 3, ""],
    },
    nudge: { stop: false, ignorePools: [" rare ", 7, ""] },
  }, "/home/jo");
  assertEquals(c.ci.allowlist, "/home/jo/ops/allowlist.json");
  assertEquals(c.ci.fullGates, ["acme/web:ci.yml"]);
  assertEquals(c.nudge.stop, false);
  assertEquals(c.nudge.enabled, true);
  assertEquals(c.nudge.ignorePools, ["rare"]);
});

Deno.test("plugin paths: the fleet server gets exactly one read grant, nothing else", () => {
  const p = machinePaths(
    "/d",
    {
      webhooks: { enabled: true, spoolDir: "/r/hooks" },
      integrations: { runnerScheduler: { localHealthFile: "/r/health.json", logsDir: "/logs" } },
    },
    null,
    "linux",
    DEFAULTS,
  );
  const args = fleetServerArgs(p, "/src/fleet/mcp/fleet-mcp.ts");
  assertEquals(args, [
    "run",
    "--no-config",
    "--no-prompt",
    "--allow-read=/d,/r/hooks,/r/health.json,/r/pool-state.json,/logs,/r",
    "/src/fleet/mcp/fleet-mcp.ts",
    "--data-dir",
    "/d",
    "--hooks-dir",
    "/r/hooks",
    "--health-file",
    "/r/health.json",
    "--logs-dir",
    "/logs",
    "--runners-dir",
    "/r",
  ]);
  assertFalse(args.some((a) => /^--allow-(net|env|run|write|all)|^-A$/.test(a)));
  const bare = fleetServerArgs(machinePaths("/d", {}, null, "linux", DEFAULTS), "/m.ts");
  assertEquals(bare, [
    "run",
    "--no-config",
    "--no-prompt",
    "--allow-read=/d",
    "/m.ts",
    "--data-dir",
    "/d",
  ]);
});

Deno.test("plugin paths: the ci server's flags parse into its own least-privilege command", () => {
  const p = machinePaths(
    "/d",
    {
      integrations: { runnerScheduler: { localHealthFile: "/r/health.json" } },
    },
    null,
    "linux",
    DEFAULTS,
  );
  const cfg = parsePluginConfig({
    ci: {
      allowlist: "/a.json",
      tunables: "/t.conf",
      sharedBudget: "box:a,b:MAX",
      fullGates: ["o/r:ci.yml"],
    },
  }, null);
  const flags = ciServerFlags(p, cfg.ci);
  assertEquals(flags, [
    "--data-dir",
    "/d",
    "--runners-dir",
    "/r",
    "--allowlist",
    "/a.json",
    "--tunables",
    "/t.conf",
    "--shared-budget",
    "box:a,b:MAX",
    "--full-gate",
    "o/r:ci.yml",
  ]);
  const parsed = ciPathsFromArgs(flags);
  assert(typeof parsed !== "string", String(parsed));
  const cmd = serverCommand(parsed, "/src/fleet/mcp/ci-mcp.ts");
  assertEquals(cmd[0], "deno");
  assert(
    cmd.includes(
      "--allow-write=/r/ci-audit.log,/r/ci-audit.log.1,/r/ci-notices.jsonl,/r/ci-notices.jsonl.1",
    ),
  );
  assert(cmd.some((a) => a.startsWith("--allow-read=/d,/r,/a.json,/t.conf")));
  // A malformed shared budget is refused with the usage line (the launcher exits with it).
  const bad = ciPathsFromArgs(ciServerFlags(p, { ...cfg.ci, sharedBudget: "nope" }));
  assertEquals(typeof bad, "string");
  // Without a runner folder: the ledger is written in the data folder (and only there).
  const plain = ciPathsFromArgs(
    ciServerFlags(machinePaths("/d", {}, null, "linux", DEFAULTS), DEFAULTS.ci),
  );
  assert(typeof plain !== "string");
  assert(
    serverCommand(plain, "/x.ts").includes(
      "--allow-write=/d/ci-audit.log,/d/ci-audit.log.1,/d/ci-notices.jsonl,/d/ci-notices.jsonl.1",
    ),
  );
});

Deno.test("plugin paths: the stream reads the data folder and connects to loopback only", () => {
  const p = machinePaths("/d", {}, null, "linux", DEFAULTS);
  assertEquals(streamArgs(p, "/s.ts", ["--kinds", "problems"]), [
    "run",
    "--no-config",
    "--no-prompt",
    "--allow-read=/d",
    "--allow-net=127.0.0.1",
    "/s.ts",
    "--data-dir",
    "/d",
    "--kinds",
    "problems",
  ]);
});

Deno.test("plugin paths: a file URL's path, Windows drive letters included", () => {
  assertEquals(fileUrlPath(new URL("file:///a/b%20c/x.ts"), "darwin"), "/a/b c/x.ts");
  assertEquals(fileUrlPath(new URL("file:///C:/fleet/mcp/x.ts"), "windows"), "C:/fleet/mcp/x.ts");
});

// ---- the nudge hook ----

const NOW = 1_800_000_000; // epoch seconds
const iso = (s: number) => new Date(s * 1000).toISOString();

function row(name: string, patch: Partial<PoolRow> = {}): PoolRow {
  return {
    name,
    code: "idle",
    paused: false,
    slots: 1,
    busy: 0,
    queued: 0,
    since: NOW - 3600,
    ...patch,
  };
}

Deno.test("nudge: pools from Fleet's snapshot first, the scheduler's file as the fallback", () => {
  const snap = {
    written_at: iso(NOW - 60),
    hosts: [
      {
        id: "mac",
        paused: false,
        slots: 2,
        start: {
          state: "healthy",
          code: "idle",
          slots: 2,
          busy: 0,
          queued: 0,
          reason_since: iso(NOW - 1200),
        },
      },
      { id: "nostart", paused: false, slots: 1 },
      {
        id: "held",
        paused: true,
        slots: 1,
        start: { state: "healthy", code: "idle", slots: 1, busy: 0, queued: 0 },
      },
    ],
  };
  assertEquals(poolsFromSnapshot(snap, NOW), [
    { name: "mac", code: "idle", paused: false, slots: 2, busy: 0, queued: 0, since: NOW - 1200 },
    { name: "held", code: "idle", paused: true, slots: 1, busy: 0, queued: 0, since: null },
  ]);
  // Stale (Fleet not writing), or no host with a start state: not this source.
  assertEquals(poolsFromSnapshot({ ...snap, written_at: iso(NOW - STALE_S - 1) }, NOW), null);
  assertEquals(poolsFromSnapshot({ written_at: iso(NOW), hosts: [{ id: "x" }] }, NOW), null);
  assertEquals(poolsFromSnapshot("garbage", NOW), null);

  const ps = {
    checked_at: NOW - 30,
    pools: {
      lin: {
        state: "healthy",
        code: "idle",
        slots: 3,
        busy: 0,
        queued: 0,
        reason_since: NOW - 2000,
        state_since: NOW - 9000,
      },
      win: { state: "paused", code: "paused", slots: 1, busy: 0, queued: 0, state_since: NOW - 10 },
    },
  };
  assertEquals(poolsFromPoolState(ps, NOW)?.map((p) => [p.name, p.since, p.paused]), [
    ["lin", NOW - 2000, false],
    ["win", NOW - 10, true],
  ]);
  assertEquals(poolsFromPoolState({ ...ps, checked_at: NOW - STALE_S - 1 }, NOW), null);
  // The snapshot wins when current; the scheduler's file when it isn't; nothing when neither is.
  assertEquals(currentPools(snap, ps, NOW)?.[0].name, "mac");
  assertEquals(currentPools(null, ps, NOW)?.[0].name, "lin");
  assertEquals(currentPools(null, { ...ps, checked_at: 0 }, NOW), null);
});

Deno.test("nudge: idle means code idle, slots, nothing running or queued, not paused or ignored", () => {
  const rows = [
    row("a", { since: NOW - 100 }),
    row("b", { since: NOW - 5000 }),
    row("busy", { busy: 1 }),
    row("queued", { queued: 2 }),
    row("blocked", { code: "vm-limit" }),
    row("paused", { paused: true }),
    row("noslots", { slots: 0 }),
    row("rare"),
    row("nosince", { since: null }),
  ];
  const idle = idlePools(rows, NOW, new Set(["rare"]));
  assertEquals(idle.map((p) => [p.name, p.idleS]), [["b", 5000], ["a", 100], ["nosince", 0]]);
  assertEquals(episodeKey(idle.slice(0, 2)), `b@${NOW - 5000},a@${NOW - 100}`);
});

Deno.test("nudge: a free pool on a machine at a host limit is not idle", () => {
  const machineOf = machinesOf({
    machines: [
      {
        id: "mac-box",
        pools: [{ pool: "mac-aarch64" }, { pool: "win-aarch64" }, { pool: "linux-aarch64" }],
      },
      { id: "linux-box", pools: [{ pool: "linux-amd64" }, "linux-amd64-2204"] },
      { id: "", pools: [{ pool: "ghost" }] },
    ],
  });
  assertEquals(machineOf.get("linux-aarch64"), "mac-box");
  assertEquals(machineOf.get("linux-amd64-2204"), "linux-box");
  assertFalse(machineOf.has("ghost"));
  const rows = [
    row("mac-aarch64", { code: "vm-limit", busy: 1, queued: 3 }),
    row("win-aarch64", { code: "running", busy: 1 }),
    row("linux-aarch64", { since: NOW - 2000 }),
    row("linux-amd64", { since: NOW - 1800 }),
    row("linux-amd64-2204", { code: "running", busy: 1 }),
    row("elsewhere", { since: NOW - 1700 }),
  ];
  // The mac-box is at its VM limit, so its idle linux-aarch64 can't start anything: left out.
  assertEquals(idlePools(rows, NOW, new Set(), machineOf).map((p) => p.name), [
    "linux-amd64",
    "elsewhere",
  ]);
  // Without the machine map nothing changes.
  assertEquals(idlePools(rows, NOW, new Set()).map((p) => p.name), [
    "linux-aarch64",
    "linux-amd64",
    "elsewhere",
  ]);
  for (const code of ["ram", "shared-budget", "macos-vm-limit", "intel-first"]) {
    const r = [row("mac-aarch64", { code }), row("linux-aarch64", { since: NOW - 2000 })];
    assertEquals(idlePools(r, NOW, new Set(), machineOf), [], code);
  }
  // The Stop hook follows the same rule.
  const stop = decide("--stop", rows, NOW, {}, {}, new Set(), machineOf);
  assertStringIncludes(
    String((stop.output as { reason: string }).reason),
    "linux-amd64 idle 30 min",
  );
  assertFalse(String((stop.output as { reason: string }).reason).includes("linux-aarch64"));
});

Deno.test("nudge: SessionStart gives the fleet's state, and names pools idle 15+ min", () => {
  const short = decide("--context", [row("a", { since: NOW - 60 })], NOW, {}, {});
  const text = (short.output?.hookSpecificOutput as Record<string, string>).additionalContext;
  assertStringIncludes(text, "a: 0/1 busy, 0 queued, idle");
  assertStringIncludes(text, "fleet_watch_idle");
  assertFalse(text.includes("IDLE NOW"));
  assertEquals(short.memo, null);
  const long = decide("--context", [row("a", { since: NOW - IDLE_NOTE_S })], NOW, {}, {});
  assertStringIncludes(
    (long.output?.hookSpecificOutput as Record<string, string>).additionalContext,
    "IDLE NOW: a idle 15 min",
  );
  assertEquals(
    (long.output?.hookSpecificOutput as Record<string, string>).hookEventName,
    "SessionStart",
  );
});

Deno.test("nudge: PostToolUse names idle pools at most once per 10 minutes (fake clock)", () => {
  const rows = [row("a", { since: NOW - IDLE_NOTE_S - 60 })];
  let memo: NudgeMemo = {};
  const first = decide("--post-tool", rows, NOW, memo, {});
  assert(first.output);
  assertEquals(first.memo, { noted_at: NOW });
  memo = first.memo!;
  // Within the rate limit: nothing, and the memo stays.
  assertEquals(decide("--post-tool", rows, NOW + NOTE_EVERY_S - 1, memo, {}), {
    output: null,
    memo: null,
  });
  // After it: the note again.
  const again = decide("--post-tool", rows, NOW + NOTE_EVERY_S, memo, {});
  assert(again.output);
  assertEquals(again.memo, { noted_at: NOW + NOTE_EVERY_S });
  // A pool idle less than 15 min is not named.
  assertEquals(decide("--post-tool", [row("a", { since: NOW - 60 })], NOW, {}, {}).output, null);
});

Deno.test("nudge: Stop blocks once per idle episode, never while a Stop hook is active", () => {
  const rows = [row("a", { since: NOW - IDLE_STOP_S })];
  const first = decide("--stop", rows, NOW, {}, { stop_hook_active: false });
  assertEquals(first.output?.decision, "block");
  assertStringIncludes(String(first.output?.reason), "a idle 30 min");
  assertEquals(first.memo, { stop_episode: `a@${NOW - IDLE_STOP_S}`, stop_at: NOW });
  // The same episode later: no second block.
  assertEquals(decide("--stop", rows, NOW + 3600, first.memo!, {}).output, null);
  // A new episode (the pool worked and went idle again), past the cooldown: blocks again.
  const next = [row("a", { since: NOW + STOP_COOLDOWN_S })];
  assertEquals(
    decide("--stop", next, NOW + STOP_COOLDOWN_S + IDLE_STOP_S, first.memo!, {}).output?.decision,
    "block",
  );
  // Fewer of the same pools (one took work): no new block.
  const two = [row("a", { since: NOW - IDLE_STOP_S }), row("b", { since: NOW - IDLE_STOP_S })];
  const both = decide("--stop", two, NOW, {}, {});
  assertEquals(both.output?.decision, "block");
  assertEquals(decide("--stop", [two[0]], NOW + 60, both.memo!, {}).output, null);
  // Already continuing because of a Stop hook: never block (no loops).
  assertEquals(decide("--stop", rows, NOW, {}, { stop_hook_active: true }).output, null);
  // Idle under 30 min: no block; nothing current, an unknown mode: silent.
  assertEquals(
    decide("--stop", [row("a", { since: NOW - IDLE_STOP_S + 1 })], NOW, {}, {}).output,
    null,
  );
  assertEquals(decide("--stop", null, NOW, {}, {}), { output: null, memo: null });
  assertEquals(decide("--context", null, NOW, {}, {}), { output: null, memo: null });
  assertEquals(decide("--nope", rows, NOW, {}, {}), { output: null, memo: null });
  // Ignored pools never block.
  assertEquals(decide("--stop", rows, NOW, {}, {}, new Set(["a"])).output, null);
});

Deno.test("nudge: silent in a session until it calls a Fleet or ci tool", () => {
  const s1 = { session_id: "s1" };
  // A fresh session: SessionStart, a Bash call, an unrelated MCP tool and Stop stay silent.
  assertEquals(activation("--context", {}, { ...s1, source: "startup" }, NOW).active, false);
  assertEquals(activation("--post-tool", {}, { ...s1, tool_name: "Bash" }, NOW).active, false);
  assertEquals(
    activation("--post-tool", {}, { ...s1, tool_name: "mcp__plugin_jev_jev__jev_pick" }, NOW)
      .active,
    false,
  );
  assertEquals(activation("--stop", {}, s1, NOW).active, false);
  // Its first Fleet / ci call switches it on (plugin and hand-registered names alike).
  for (
    const tool of [
      "mcp__plugin_fleet_fleet__fleet_status",
      "mcp__plugin_fleet_ci__ci_status",
      "mcp__ci__ci_dispatch",
      "mcp__fleet__fleet_wait",
    ]
  ) {
    const on = activation("--post-tool", {}, { ...s1, tool_name: tool }, NOW);
    assert(on.active && on.activated, tool);
    assertEquals(on.memo?.sessions, { s1: NOW });
  }
  const memo: NudgeMemo = { sessions: { s1: NOW } };
  // Later calls, Stop and a resumed SessionStart: active, not "activated" again.
  const later = activation("--post-tool", memo, { ...s1, tool_name: "Monitor" }, NOW + 60);
  assert(later.active && !later.activated);
  assertEquals(later.memo, null);
  assert(activation("--stop", memo, s1, NOW + 60).active);
  assert(activation("--context", memo, { ...s1, source: "compact" }, NOW + 60).active);
  // Another session isn't switched on by this one; no session id: never on.
  assertEquals(activation("--stop", memo, { session_id: "s2" }, NOW).active, false);
  assertEquals(
    activation("--post-tool", {}, { tool_name: "mcp__plugin_fleet_fleet__fleet_status" }, NOW)
      .active,
    false,
  );
  // An entry past SESSION_TTL_S is dropped (and the memo saved without it).
  const old = activation("--stop", memo, s1, NOW + SESSION_TTL_S);
  assertEquals(old.active, false);
  assertEquals(old.memo?.sessions, {});
  // The switch-on answer is the fleet summary, as PostToolUse context.
  const on = decide(
    "--context",
    [row("a", { since: NOW - 60 })],
    NOW,
    {},
    {},
    new Set(),
    new Map(),
    "PostToolUse",
  );
  assertEquals(
    (on.output?.hookSpecificOutput as Record<string, string>).hookEventName,
    "PostToolUse",
  );
});

Deno.test("nudge: /fleet:pause durations, the pause, and one Stop block an hour", () => {
  assertEquals(parseDuration("8h"), 8 * 3600);
  assertEquals(parseDuration("90m"), 90 * 60);
  assertEquals(parseDuration("2h30m"), 2 * 3600 + 1800);
  assertEquals(parseDuration("1d"), 86400);
  assertEquals(parseDuration("600"), 600);
  assertEquals(parseDuration("30d"), 7 * 86400);
  assertEquals(parseDuration(""), null);
  assertEquals(parseDuration("soon"), null);
  assert(isPaused({ paused_until: NOW + 1 }, NOW));
  assertFalse(isPaused({ paused_until: NOW }, NOW));
  assertFalse(isPaused({}, NOW));
  // A Stop block, then another pool crossing 30 min ten minutes later: no second block within
  // the cooldown; after it, the new pool blocks.
  const a = row("a", { since: NOW - IDLE_STOP_S });
  const first = decide("--stop", [a], NOW, {}, {});
  assertEquals(first.memo?.stop_at, NOW);
  const b = row("b", { since: NOW + 600 - IDLE_STOP_S });
  assertEquals(decide("--stop", [a, b], NOW + 600, first.memo!, {}).output, null);
  assertEquals(
    decide("--stop", [a, b], NOW + STOP_COOLDOWN_S, first.memo!, {}).output?.decision,
    "block",
  );
});

// ---- the manifests ----

const root = new URL("../claude-plugin/", import.meta.url);
const readJson = async (rel: string) => JSON.parse(await Deno.readTextFile(new URL(rel, root)));

Deno.test("plugin manifests: plugin.json, the marketplace, the MCP servers and the hooks", async () => {
  const plugin = await readJson(".claude-plugin/plugin.json");
  assertEquals(plugin.name, "fleet");
  assert(typeof plugin.version === "string" && plugin.description);

  const market = await readJson(".claude-plugin/marketplace.json");
  assertEquals(market.name, PLUGIN_MARKETPLACE);
  assertEquals(market.plugins.length, 1);
  assertEquals(market.plugins[0].name, "fleet");
  assertEquals(market.plugins[0].source, "./");
  assertEquals(market.plugins[0].version, plugin.version);

  const mcp = await readJson(".mcp.json");
  assertEquals(Object.keys(mcp.mcpServers).sort(), ["ci", "fleet"]);
  for (const name of ["fleet", "ci"]) {
    const s = mcp.mcpServers[name];
    assertEquals(s.command, "deno");
    assertEquals(s.args.at(-1), name);
    assertEquals(s.args.at(-2), "${CLAUDE_PLUGIN_ROOT}/scripts/fleet-mcp-launch.ts");
    assert(s.args.includes("--no-prompt") && s.args.includes("--allow-run=deno"));
    assertFalse(s.args.some((a: string) => /^--allow-(net|write|all)|^-A$/.test(a)));
  }

  const hooks = (await readJson("hooks/hooks.json")).hooks;
  assertEquals(Object.keys(hooks).sort(), ["PostToolUse", "SessionStart", "Stop"]);
  const mode = (event: string) => hooks[event][0].hooks[0].args;
  assert(mode("SessionStart").includes("--context"));
  assert(mode("PostToolUse").includes("--post-tool"));
  assert(mode("Stop").includes("--stop"));
  assertEquals(hooks.SessionStart[0].matcher, "startup|resume|compact");
  const post = new RegExp(`^(?:${hooks.PostToolUse[0].matcher})$`);
  for (
    const t of [
      "Monitor",
      "ScheduleWakeup",
      "mcp__plugin_fleet_fleet__fleet_wait",
      "mcp__plugin_fleet_ci__ci_watch",
      "mcp__fleet__fleet_status",
      "mcp__ci__ci_dispatch",
    ]
  ) {
    assert(post.test(t), t);
  }
  assertFalse(post.test("Bash"));
  for (const event of Object.keys(hooks)) {
    const h = hooks[event][0].hooks[0];
    assertEquals(h.command, "deno");
    assert(h.args.includes("${CLAUDE_PLUGIN_ROOT}/scripts/fleet-nudge.ts"));
    assert(h.args.includes("--allow-write=${CLAUDE_PLUGIN_DATA}"));
    assertFalse(h.args.some((a: string) => /^--allow-(net|run|all)|^-A$/.test(a)));
    assert(h.timeout <= 10);
  }
});

Deno.test("plugin manifests: the skill, and no machine's own paths anywhere in the plugin", async () => {
  const skill = await Deno.readTextFile(new URL("skills/fleet-ci/SKILL.md", root));
  assert(skill.startsWith("---\nname: fleet-ci\ndescription: "));
  for (
    const rel of [
      ".claude-plugin/plugin.json",
      ".claude-plugin/marketplace.json",
      ".mcp.json",
      "hooks/hooks.json",
      "skills/fleet-ci/SKILL.md",
      "scripts/paths.ts",
      "scripts/nudge.ts",
      "scripts/fleet-mcp-launch.ts",
      "scripts/fleet-nudge.ts",
    ]
  ) {
    const text = await Deno.readTextFile(new URL(rel, root));
    assertFalse(/\/Users\/|\/home\/[a-z]|\.denext-runners|\/Volumes\//.test(text), rel);
  }
});

Deno.test("plugin commands: the marketplace from this checkout, then the install", () => {
  assertEquals(pluginCommands("/src/fleet"), [
    "claude plugin marketplace add /src/fleet/claude-plugin",
    `claude plugin install fleet@${PLUGIN_MARKETPLACE} --scope user`,
  ]);
  assertStringIncludes(pluginCommands("/my src")[0], '"/my src/claude-plugin"');
});
