// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The ci_watch surface of the Fleet plugin's hook (claude-plugin/scripts/fleet-nudge.ts) run as
// Claude Code runs it, with the hooks.json grants: the fast path with nothing known, the owner
// recorded from a ci_watch call, its outcome from Fleet's journal handed to the session once, the
// Stop block, and the off switches. Temp folders for Fleet's data and the plugin's data;
// subprocesses, no network.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { appendJournal } from "../lib/deno-host.ts";
import { ciEvent, parseCiLine } from "../lib/ci-ledger.ts";

const SCRIPT = new URL("../claude-plugin/scripts/fleet-nudge.ts", import.meta.url).pathname;
const SESSION = "5f0c2d1e-0000-4000-8000-00000000abcd";

interface Dirs {
  readonly home: string;
  readonly data: string;
  readonly plugin: string;
}

async function dirs(): Promise<Dirs> {
  const home = await Deno.makeTempDir({ prefix: "fleet-watch-hook-" });
  const data = join(home, "fleet-data");
  const plugin = join(home, "plugin-data");
  await Deno.mkdir(data);
  await Deno.mkdir(plugin);
  return { home, data, plugin };
}

/**
 * Run the hook in `mode` the way hooks.json starts it, `input` as JSON on stdin (a string as is),
 * and answer its output (`null`: silent); it must exit 0.
 */
async function run(d: Dirs, mode: string, input: unknown, extraEnv: Record<string, string> = {}) {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-config",
      "--no-prompt",
      "--allow-env=HOME,USERPROFILE,APPDATA,XDG_DATA_HOME,FLEET_DATA_DIR,FLEET_NUDGE",
      "--allow-read",
      `--allow-write=${d.plugin}`,
      SCRIPT,
      mode,
      "--memo",
      join(d.plugin, "nudge.json"),
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    clearEnv: true,
    env: { HOME: d.home, FLEET_DATA_DIR: d.data, NO_COLOR: "1", ...extraEnv },
  }).spawn();
  const w = child.stdin.getWriter();
  const body = typeof input === "string" ? input : JSON.stringify(input);
  await w.write(new TextEncoder().encode(body));
  await w.close();
  const { code, stdout, stderr } = await child.output();
  const out = new TextDecoder().decode(stdout).trim();
  assertEquals(code, 0, new TextDecoder().decode(stderr));
  return out ? JSON.parse(out) as Record<string, unknown> : null;
}

/** A failed watch's journal line, as Fleet logs the ci server's notice. */
function outcome(seq: number, owner: string, atMs = Date.now()) {
  const notice = parseCiLine(JSON.stringify({
    v: 1,
    kind: "notice",
    at: atMs,
    watch_id: "w-1e839a77",
    owner,
    repo: "acme/web",
    run_id: 47274459796,
    outcome: "failure",
    conclusion: "failure",
    failed_jobs: ["lint / ubuntu-22.04"],
  }))!;
  return { ...ciEvent(notice), seq };
}

const tool = (name: string, owner?: string) => ({
  session_id: SESSION,
  hook_event_name: "PostToolUse",
  tool_name: name,
  tool_input: owner ? { run_ids: [1], owner } : { command: "ls" },
  tool_response: {},
});

const context = (out: Record<string, unknown> | null) =>
  String((out?.hookSpecificOutput as Record<string, unknown> | undefined)?.additionalContext ?? "");

const memoFile = (d: Dirs) => join(d.plugin, `watch-${SESSION}.json`);

Deno.test("watch hook: nothing known: silent, and nothing written", async () => {
  const d = await dirs();
  try {
    await appendJournal(d.data, [outcome(1, "agent-7")]);
    assertEquals(await run(d, "--watch", tool("Bash")), null);
    // A ci call without an owner, or a session id that can't name a file: still nothing.
    assertEquals(await run(d, "--watch", tool("mcp__plugin_fleet_ci__ci_status")), null);
    assertEquals(
      await run(d, "--watch", { ...tool("mcp__ci__ci_watch", "agent-7"), session_id: "../x" }),
      null,
    );
    assertEquals([...Deno.readDirSync(d.plugin)], []);
    // Garbage on stdin: silent, exit 0.
    assertEquals(await run(d, "--watch", "{not json"), null);
  } finally {
    await Deno.remove(d.home, { recursive: true });
  }
});

Deno.test("watch hook: the owner from ci_watch, then its outcome once, on any tool", async () => {
  const d = await dirs();
  try {
    // An outcome from before the session used the owner is never delivered.
    await appendJournal(d.data, [outcome(1, "agent-7", Date.now() - 60_000)]);
    assertEquals(await run(d, "--watch", tool("mcp__plugin_fleet_ci__ci_watch", "agent-7")), null);
    const memo = JSON.parse(await Deno.readTextFile(memoFile(d)));
    assertEquals(Object.keys(memo.owners), ["agent-7"]);
    // The watch fires; another owner's outcome lands too.
    await appendJournal(d.data, [outcome(2, "agent-7"), outcome(3, "someone-else")]);
    const out = await run(d, "--watch", tool("Bash"));
    assertEquals(
      (out?.hookSpecificOutput as Record<string, unknown>).hookEventName,
      "PostToolUse",
    );
    const text = context(out);
    assertStringIncludes(
      text,
      "[fleet] ci_watch w-1e839a77 (owner agent-7): acme/web run 47274459796 failed: lint / ubuntu-22.04",
    );
    assert(!text.includes("someone-else"));
    assertEquals(text.split("\n").filter((l) => l.startsWith("[fleet] ci_watch")).length, 1);
    // Once per session: the next tool call, a resume and a Stop say nothing more.
    assertEquals(await run(d, "--watch", tool("Read")), null);
    assertEquals(
      await run(d, "--context", { session_id: SESSION, hook_event_name: "SessionStart" }),
      null,
    );
    assertEquals(await run(d, "--stop", { session_id: SESSION, stop_hook_active: false }), null);
  } finally {
    await Deno.remove(d.home, { recursive: true });
  }
});

Deno.test("watch hook: Stop blocks once with an undelivered outcome; SessionStart adds it", async () => {
  const d = await dirs();
  try {
    await run(d, "--watch", tool("mcp__ci__ci_dispatch", "agent-7"));
    await appendJournal(d.data, [outcome(5, "agent-7")]);
    const stop = { session_id: SESSION, hook_event_name: "Stop" };
    // Already continuing because of a Stop hook: no block, and the outcome waits.
    assertEquals(await run(d, "--stop", { ...stop, stop_hook_active: true }), null);
    const block = await run(d, "--stop", { ...stop, stop_hook_active: false });
    assertEquals(block?.decision, "block");
    assertStringIncludes(String(block?.reason), "acme/web run 47274459796 failed");
    assertEquals(await run(d, "--stop", { ...stop, stop_hook_active: false }), null);
    // The next outcome reaches a resumed session at SessionStart.
    await appendJournal(d.data, [outcome(6, "agent-7")]);
    const start = await run(d, "--context", { session_id: SESSION, source: "resume" });
    assertEquals(
      (start?.hookSpecificOutput as Record<string, unknown>).hookEventName,
      "SessionStart",
    );
    assertStringIncludes(context(start), "ci_watch w-1e839a77 (owner agent-7)");
  } finally {
    await Deno.remove(d.home, { recursive: true });
  }
});

Deno.test("watch hook: FLEET_NUDGE=0 and `nudge.watch: false` keep it silent", async () => {
  const d = await dirs();
  try {
    await run(d, "--watch", tool("mcp__ci__ci_watch", "agent-7"));
    await appendJournal(d.data, [outcome(1, "agent-7")]);
    assertEquals(await run(d, "--watch", tool("Bash"), { FLEET_NUDGE: "0" }), null);
    await Deno.writeTextFile(
      join(d.data, "claude-plugin.json"),
      JSON.stringify({ nudge: { watch: false } }),
    );
    assertEquals(await run(d, "--watch", tool("Bash")), null);
    assertEquals(await run(d, "--stop", { session_id: SESSION }), null);
    // Switched back on: the outcome is still there to deliver.
    await Deno.writeTextFile(join(d.data, "claude-plugin.json"), "{}");
    assertStringIncludes(context(await run(d, "--watch", tool("Bash"))), "ci_watch w-1e839a77");
  } finally {
    await Deno.remove(d.home, { recursive: true });
  }
});
