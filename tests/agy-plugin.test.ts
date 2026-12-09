// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Native Antigravity (agy) plugin: camelCase protojson hook I/O, manifest checks, and staged
// plugin end-to-end verification (hooks + MCP servers + `agy plugin validate --strict` when agy
// is on PATH). No network.

import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  ACTIVATING_TOOL,
  activation,
  decide,
  decideWatch,
  formatAgyOutput,
  IDLE_STOP_S,
  markPendingContext,
  OWNER_TOOL,
  parseWatchText,
  type PoolRow,
  recordOwner,
  sessionIdOf,
  stopActiveOf,
  takePendingContext,
  toolInputOf,
  toolNameOf,
  withWatch,
} from "../claude-plugin/scripts/nudge.ts";
import { buildPluginTree } from "../scripts/plugin-tree.ts";

const NOW = 1_750_000_000;
const row = (name: string, o: Partial<PoolRow> = {}): PoolRow => ({
  name,
  code: "idle",
  paused: false,
  slots: 1,
  busy: 0,
  queued: 0,
  since: NOW - 20 * 60,
  ...o,
});

Deno.test("agy inputs: conversationId, toolCall, continuationActive, and tool patterns", () => {
  const agyCall = {
    conversationId: "conv-123",
    toolCall: {
      id: "t1",
      name: "mcp_fleet_ci_ci_watch",
      args: { owner: "denext-pm", run_ids: [1] },
    },
  };
  assertEquals(sessionIdOf(agyCall), "conv-123");
  assertEquals(toolNameOf(agyCall), "mcp_fleet_ci_ci_watch");
  assertEquals(toolInputOf(agyCall), { owner: "denext-pm", run_ids: [1] });
  assertEquals(stopActiveOf({ continuationActive: true }), true);
  assertEquals(stopActiveOf({ continuationActive: false }), false);

  for (
    const t of [
      "mcp__plugin_fleet_fleet__fleet_status",
      "mcp__fleet__fleet_wait",
      "mcp_fleet_fleet_status",
      "mcp_fleet_ci_ci_dispatch",
      "fleet_status",
      "ci_watch",
    ]
  ) {
    assert(ACTIVATING_TOOL.test(t), t);
  }
  for (const t of ["run_command", "read_file", "Bash", "Monitor"]) {
    assertFalse(ACTIVATING_TOOL.test(t), t);
  }

  for (
    const t of [
      "mcp__plugin_fleet_ci__ci_watch",
      "mcp__ci__ci_dispatch",
      "mcp_fleet_ci_ci_rerun",
      "mcp_ci_ci_watch",
      "ci_watch",
      "ci_dispatch",
      "ci_rerun",
    ]
  ) {
    assert(OWNER_TOOL.test(t), t);
  }
  for (const t of ["ci_status", "ci_logs", "fleet_wait", "run_command"]) {
    assertFalse(OWNER_TOOL.test(t), t);
  }

  const gate = activation("--post-tool", {}, agyCall, NOW);
  assert(gate.active && gate.activated);
  assertEquals(gate.memo?.sessions, { "conv-123": NOW });

  const watchMemo = recordOwner({}, agyCall, NOW);
  assertEquals(watchMemo?.owners, { "denext-pm": NOW });
});

Deno.test("agy outputs: strict protojson formatting and pending context handoff", () => {
  const ctx = decide("--context", [row("gpu")], NOW, {}, {}).output;
  const startOut = formatAgyOutput("--context", ctx);
  const steps = startOut.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
  assertEquals(steps.length, 1);
  assertStringIncludes(steps[0].systemMessage.systemMessage, "[fleet] Runner fleet right now");

  // PostToolUse never emits additionalContext in Antigravity.
  assertEquals(formatAgyOutput("--post-tool", ctx), {});

  // Stop maps Claude's decision:"block" to Antigravity's decision:"continue".
  const stop = decide("--stop", [row("gpu", { since: NOW - IDLE_STOP_S })], NOW, {}, {}).output;
  assertEquals(formatAgyOutput("--stop", stop).decision, "continue");
  assertStringIncludes(String(formatAgyOutput("--stop", stop).reason), "gpu idle 30 min");

  // continuationActive suppresses Stop re-blocking.
  assertEquals(
    decide("--stop", [row("gpu", { since: NOW - IDLE_STOP_S })], NOW, {}, {
      continuationActive: true,
    }).output,
    null,
  );
  const outcomes = parseWatchText(
    JSON.stringify({
      seq: 1,
      at: NOW * 1000,
      kind: "action",
      repo: "acme/web",
      text: "ci[a] watch w-1: run 9 failed: lint",
    }),
  );
  assertEquals(
    decideWatch("--stop", { owners: { a: NOW - 60 } }, outcomes, NOW, {
      continuationActive: true,
    }).lines,
    [],
  );

  // PreInvocation merges watch outcomes into injectSteps.
  const pre = withWatch("--pre-invocation", null, [
    "[fleet] ci_watch w-1 (owner a): acme/web run 9 failed: lint",
  ]);
  const preOut = formatAgyOutput("--pre-invocation", pre);
  const preSteps = preOut.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
  assertStringIncludes(preSteps[0].systemMessage.systemMessage, "ci_watch w-1");

  // Pending initial summary handoff from PostToolUse -> PreInvocation.
  const marked = markPendingContext({ sessions: { c1: NOW } }, "c1", NOW);
  const first = takePendingContext(marked, "c1", NOW + 1);
  assert(first.pending);
  assertEquals(first.memo?.pending_context, undefined);
  const second = takePendingContext(first.memo!, "c1", NOW + 2);
  assertFalse(second.pending);
  assertEquals(second.memo, null);
});

Deno.test("agy manifests: plugin.json, mcp_config.json, hooks.json, skill, and logo", async () => {
  const pkg = JSON.parse(await Deno.readTextFile(new URL("../deno.json", import.meta.url)));
  const root = new URL("../agy-plugin/", import.meta.url);
  const readJson = async (rel: string) => JSON.parse(await Deno.readTextFile(new URL(rel, root)));

  const plugin = await readJson("plugin.json");
  assertEquals(plugin.name, "fleet");
  assertEquals(plugin.version, pkg.version);
  assertEquals(plugin.logo, "assets/logo.png");
  assert((await Deno.stat(new URL(plugin.logo, root))).isFile);

  const mcp = await readJson("mcp_config.json");
  assertEquals(Object.keys(mcp.mcpServers).sort(), ["ci", "fleet"]);
  for (const name of ["fleet", "ci"]) {
    const s = mcp.mcpServers[name];
    assertEquals(s.command, "deno");
    assertEquals(s.args.at(-1), name);
    assertEquals(s.args.at(-2), "${PLUGIN_ROOT}/scripts/fleet-mcp-launch.ts");
    assert(s.args.includes("--no-prompt") && s.args.includes("--allow-run=deno"));
    assertFalse(s.args.some((a: string) => /^--allow-(net|write|all)|^-A$/.test(a)));
  }

  const hooks = (await readJson("hooks.json")).fleet;
  assertEquals(
    Object.keys(hooks).sort(),
    ["PostToolUse", "PreInvocation", "SessionStart", "Stop"],
  );
  assertStringIncludes(hooks.SessionStart[0].command, "--agy --context");
  assertStringIncludes(hooks.PreInvocation[0].command, "--agy --pre-invocation");
  assertEquals(hooks.PostToolUse[0].matcher, ".*");
  assertStringIncludes(hooks.PostToolUse[0].hooks[0].command, "--agy --post-tool");
  assertStringIncludes(hooks.Stop[0].command, "--agy --stop");

  const skill = await Deno.readTextFile(new URL("skills/fleet-ci/SKILL.md", root));
  assert(skill.startsWith("---\nname: fleet-ci\ndescription:"));
  for (const rel of ["plugin.json", "mcp_config.json", "hooks.json", "skills/fleet-ci/SKILL.md"]) {
    const text = await Deno.readTextFile(new URL(rel, root));
    assertFalse(/\/Users\/|\/home\/[a-z]|\.denext-runners|\/Volumes\//.test(text), rel);
  }
});

Deno.test("agy plugin tree: staged plugin runs hooks end-to-end with camelCase protojson", async () => {
  const root = await Deno.makeTempDir({ prefix: "fleet-agy-tree-" });
  const tree = join(root, "fleet");
  const dataDir = join(root, "fleet-data");
  const pluginData = join(root, "plugin-data");
  await Deno.mkdir(dataDir, { recursive: true });
  await Deno.mkdir(pluginData, { recursive: true });

  try {
    await buildPluginTree(tree, false, "agy");
    assert((await Deno.stat(join(tree, "plugin.json"))).isFile);
    assert((await Deno.stat(join(tree, "mcp_config.json"))).isFile);
    assert((await Deno.stat(join(tree, "hooks.json"))).isFile);
    assert((await Deno.stat(join(tree, "assets", "logo.png"))).isFile);
    assert((await Deno.stat(join(tree, "scripts", "fleet-nudge.ts"))).isFile);

    // Seed a fresh Fleet snapshot with one pool idle for 40 minutes and a ci_watch journal entry.
    const nowSec = Math.floor(Date.now() / 1000);
    await Deno.writeTextFile(
      join(dataDir, "snapshot.json"),
      JSON.stringify({
        written_at: new Date(nowSec * 1000).toISOString(),
        hosts: [{
          id: "gpu",
          slots: 1,
          paused: false,
          start: {
            code: "idle",
            state: "idle",
            slots: 1,
            busy: 0,
            queued: 0,
            state_since: new Date((nowSec - 40 * 60) * 1000).toISOString(),
          },
        }],
      }),
    );

    const runHook = async (mode: string, stdin: unknown) => {
      const child = new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--no-config",
          "--no-prompt",
          "-A",
          join(tree, "scripts", "fleet-nudge.ts"),
          "--agy",
          mode,
          "--memo",
          join(pluginData, "nudge.json"),
        ],
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
        env: { HOME: root, FLEET_DATA_DIR: dataDir, NO_COLOR: "1" },
      }).spawn();
      const w = child.stdin.getWriter();
      await w.write(new TextEncoder().encode(JSON.stringify(stdin)));
      await w.close();
      const { code, stdout, stderr } = await child.output();
      assertEquals(code, 0, new TextDecoder().decode(stderr));
      return JSON.parse(new TextDecoder().decode(stdout));
    };

    // 1. Before any Fleet/ci tool call, PreInvocation stays silent ({}).
    assertEquals(await runHook("--pre-invocation", { conversationId: "c-1" }), {});

    // 2. PostToolUse on ci_watch activates the conversation and records owner, returning {}.
    assertEquals(
      await runHook("--post-tool", {
        conversationId: "c-1",
        toolCall: { name: "mcp_fleet_ci_ci_watch", args: { owner: "agent-1" } },
      }),
      {},
    );

    // Append a watch outcome AFTER owner was recorded.
    await Deno.writeTextFile(
      join(dataDir, "fleet-events.jsonl"),
      JSON.stringify({
        seq: 42,
        at: (nowSec + 1) * 1000,
        kind: "action",
        repo: "acme/app",
        text: "ci[agent-1] watch w-42: run 7 failed: test",
      }) + "\n",
    );

    // 3. PreInvocation delivers both the initial fleet summary and the ci_watch outcome.
    const pre = await runHook("--pre-invocation", { conversationId: "c-1", invocationNum: 1 });
    const msg = pre.injectSteps[0].systemMessage.systemMessage as string;
    assertStringIncludes(msg, "[fleet] Runner fleet right now: gpu");
    assertStringIncludes(msg, "ci_watch w-42 (owner agent-1): acme/app run 7 failed: test");

    // 4. Stop continues once on the 40-min idle pool, and stays silent with continuationActive.
    const stop1 = await runHook("--stop", { conversationId: "c-1", continuationActive: false });
    assertEquals(stop1.decision, "continue");
    assertStringIncludes(stop1.reason, "gpu idle 40 min");
    assertEquals(
      await runHook("--stop", { conversationId: "c-1", continuationActive: true }),
      {},
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
