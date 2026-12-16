#!/usr/bin/env -S deno run -A
// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
/**
 * Rebuild Fleet's MCP server bundles and sync the local Antigravity (`~/.gemini/config/plugins/fleet`)
 * or Claude plugin folder from this checkout in one command:
 *
 *   deno task plugin:sync [--target agy|claude] [--out <dir>]
 *
 * Stages into a sibling temp directory first and swaps cleanly so a failed bundle never leaves a
 * half-written plugin directory behind.
 */

import { fromFileUrl, join, resolve } from "@std/path";

const ROOT = fromFileUrl(new URL("..", import.meta.url));

function parseArgs(args: readonly string[]) {
  let target: "agy" | "claude" = "agy";
  let out: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--target") {
      const v = args[++i];
      if (v !== "agy" && v !== "claude") throw new Error("--target must be agy or claude");
      target = v;
    } else if (a === "--out") {
      out = args[++i] ?? null;
      if (!out) throw new Error("--out requires a directory");
    } else if (a === "--help" || a === "-h") {
      console.log("usage: deno task plugin:sync [--target agy|claude] [--out <dir>]");
      Deno.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE");
  if (!out) {
    if (!home) throw new Error("HOME is not set; pass --out <dir>");
    out = target === "agy"
      ? join(home, ".gemini", "config", "plugins", "fleet")
      : join(home, ".claude", "plugins", "fleet");
  }
  return { target, out: resolve(out) };
}

if (import.meta.main) {
  const { target, out } = parseArgs(Deno.args);
  const staging = `${out}.staging-${Date.now()}`;
  const backup = `${out}.prev-${Date.now()}`;
  try {
    const cmd = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        join(ROOT, "scripts", "plugin-tree.ts"),
        staging,
        "--bundle",
        ...(target === "agy" ? ["--target", "agy"] : []),
      ],
      cwd: ROOT,
      stdout: "inherit",
      stderr: "inherit",
    });
    const res = await cmd.output();
    if (!res.success) Deno.exit(res.code);

    let hadExisting = false;
    try {
      await Deno.stat(out);
      hadExisting = true;
    } catch { /* fresh install */ }

    await Deno.mkdir(resolve(out, ".."), { recursive: true });
    if (hadExisting) await Deno.rename(out, backup);
    try {
      await Deno.rename(staging, out);
    } catch (err) {
      if (hadExisting) await Deno.rename(backup, out).catch(() => {});
      throw err;
    }
    if (hadExisting) await Deno.remove(backup, { recursive: true }).catch(() => {});
    console.log(`Synced Fleet ${target} plugin -> ${out} (restart MCP servers to pick up changes).`);
  } catch (err) {
    await Deno.remove(staging, { recursive: true }).catch(() => {});
    throw err;
  }
}
