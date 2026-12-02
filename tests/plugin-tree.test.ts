// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The staged plugin (scripts/plugin-tree.ts) runs on its own, the way `claude plugin install`
// leaves it in its cache: built into a temp folder outside the checkout, its idle-runner hook
// answers and both MCP servers start through the launcher and answer `initialize`, with an empty
// home and data folder. Subprocesses, no network.

import { assert, assertEquals, assertFalse } from "@std/assert";
import { DELIMITER, join } from "@std/path";
import { buildPluginTree } from "../scripts/plugin-tree.ts";

const WINDOWS = Deno.build.os === "windows";

/** A built tree and an empty home, removed by `done`. */
async function staged() {
  const root = await Deno.makeTempDir({ prefix: "fleet-plugin-tree-" });
  const tree = join(root, "fleet");
  const home = join(root, "home");
  await Deno.mkdir(home);
  await buildPluginTree(tree);
  return { root, tree, home, done: () => Deno.remove(root, { recursive: true }) };
}

/** Whether `deno` is on PATH: the launcher spawns the servers with it by name. */
function denoOnPath(): boolean {
  const names = WINDOWS ? ["deno.exe", "deno.cmd", "deno.bat"] : ["deno"];
  for (const dir of (Deno.env.get("PATH") ?? "").split(DELIMITER).filter(Boolean)) {
    for (const n of names) {
      try {
        if (Deno.statSync(join(dir, n)).isFile) return true;
      } catch {
        // not here
      }
    }
  }
  return false;
}
const DENO_ON_PATH = denoOnPath();

/** PATH for the launcher: as is with `deno` on it, else with a POSIX shim to this runtime first. */
async function launcherPath(root: string): Promise<string> {
  const path = Deno.env.get("PATH") ?? "";
  if (DENO_ON_PATH) return path;
  const bin = join(root, "bin");
  await Deno.mkdir(bin);
  await Deno.symlink(Deno.execPath(), join(bin, "deno"));
  return `${bin}${DELIMITER}${path}`;
}

const envFor = (home: string, path?: string) => ({
  HOME: home,
  USERPROFILE: home,
  FLEET_DATA_DIR: join(home, "fleet-data"),
  NO_COLOR: "1",
  ...(path === undefined ? {} : { PATH: path }),
});

Deno.test("plugin tree: no staged script reaches outside the tree", async () => {
  const s = await staged();
  try {
    let n = 0;
    for await (const e of Deno.readDir(join(s.tree, "scripts"))) {
      if (!e.isFile) continue;
      n++;
      const text = await Deno.readTextFile(join(s.tree, "scripts", e.name));
      assertFalse(text.includes("../../"), e.name);
    }
    assert(n >= 4, "the plugin's scripts are staged");
    for (const rel of ["lib/data-dir.ts", "mcp/ci-mcp.ts", "app/web-panel/reopen-policy.ts"]) {
      assert((await Deno.stat(join(s.tree, rel))).isFile, rel);
    }
  } finally {
    await s.done();
  }
});

Deno.test("plugin tree: the SessionStart hook runs from the staged tree", async () => {
  const s = await staged();
  try {
    const { code, stderr } = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--no-config",
        "--no-prompt",
        "-A",
        join(s.tree, "scripts", "fleet-nudge.ts"),
        "--context",
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      env: envFor(s.home),
    }).output();
    assertEquals(code, 0, new TextDecoder().decode(stderr));
  } finally {
    await s.done();
  }
});

/** Start the launcher in `mode`, send `initialize`, and return the response's result. */
async function initialize(tree: string, home: string, path: string, mode: string) {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-config",
      "--no-prompt",
      "-A",
      join(tree, "scripts", "fleet-mcp-launch.ts"),
      mode,
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    env: envFor(home, path),
  }).spawn();
  const stderr = new Response(child.stderr).text();
  const writer = child.stdin.getWriter();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: unknown;
  let failure: Error | undefined;
  try {
    const req = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    };
    await writer.write(new TextEncoder().encode(`${JSON.stringify(req)}\n`));
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${mode}: no initialize answer in 30 s`)), 30_000);
    });
    let buf = "";
    read: while (true) {
      const r = await Promise.race([reader.read(), timeout]);
      if (r.done) throw new Error(`${mode}: stdout closed before an answer`);
      buf += r.value;
      let at: number;
      while ((at = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, at).trim();
        buf = buf.slice(at + 1);
        const msg = line ? JSON.parse(line) : null;
        if (msg?.id === 1) {
          result = msg.result;
          break read;
        }
      }
    }
  } catch (e) {
    failure = e as Error;
  } finally {
    clearTimeout(timer);
    await writer.close().catch(() => {});
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
    await reader.cancel().catch(() => {});
    await child.status;
  }
  const errText = await stderr;
  if (failure) throw new Error(`${failure.message}\n${errText}`);
  return result as { serverInfo?: { name?: string } } | undefined;
}

Deno.test({
  name: "plugin tree: both MCP servers start through the staged launcher",
  // Windows gets no symlink shim here: it needs a deno on PATH, as the plugin itself does.
  ignore: WINDOWS && !DENO_ON_PATH,
  fn: async () => {
    const s = await staged();
    try {
      const path = await launcherPath(s.root);
      for (const mode of ["fleet", "ci"]) {
        const result = await initialize(s.tree, s.home, path, mode);
        assertEquals(result?.serverInfo?.name, mode);
      }
    } finally {
      await s.done();
    }
  },
});
