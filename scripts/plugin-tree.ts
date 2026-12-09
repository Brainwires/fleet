#!/usr/bin/env -S deno run -A
// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
/**
 * Stage the Claude Code plugin as one self-contained folder: what `claude plugin install` copies
 * into its cache is the plugin's folder alone, so the plugin can't reach the checkout's `lib/` and
 * `mcp/` through `../../`. This copies `claude-plugin/` (without a dist/ or backups) to `<outDir>`
 * with `lib/`, `mcp/`, the one app module `lib/` imports and the licenses beside it, and points the
 * staged `scripts/*.ts` at `../lib/` and `../mcp/`. The release workflow zips it and the
 * plugin-branch workflow commits it to the `plugin` branch, which the marketplace installs from.
 *
 *   deno run -A scripts/plugin-tree.ts <outDir> [--bundle]
 *
 * --bundle  also bundle the servers into `<outDir>/dist/` (scripts/bundle-mcp.ts), which the
 *           launcher then starts instead of the sources (claude-plugin/scripts/server-script.ts)
 *
 * <outDir> must be missing or empty.
 */

import { fromFileUrl, join, relative, resolve } from "@std/path";

const ROOT = fromFileUrl(new URL("..", import.meta.url));

/** Copied as is beside the plugin's own files: folders and files, relative to the checkout. */
const EXTRA = [
  "lib",
  "mcp",
  // lib/link-status.ts type-imports it through ../app/web-panel/.
  "app/web-panel/reopen-policy.ts",
  "LICENSE-MIT",
  "LICENSE-APACHE",
];

const isBackup = (name: string) => name.includes(".bak");

async function copyTree(from: string, to: string, skip: (name: string) => boolean): Promise<void> {
  const info = await Deno.stat(from);
  if (info.isFile) {
    await Deno.mkdir(resolve(to, ".."), { recursive: true });
    await Deno.copyFile(from, to);
    return;
  }
  await Deno.mkdir(to, { recursive: true });
  for await (const e of Deno.readDir(from)) {
    if (isBackup(e.name) || skip(e.name)) continue;
    await copyTree(join(from, e.name), join(to, e.name), () => false);
  }
}

/** The staged scripts' specifiers into the checkout, rewritten to the staged tree's. */
export function rewriteSpecifiers(text: string): string {
  return text.replaceAll("../../lib/", "../lib/").replaceAll("../../mcp/", "../mcp/");
}

/** Target plugin format: Claude Code (`claude`, default) or Antigravity (`agy`). */
export type PluginTarget = "claude" | "agy";

/** Build the tree at `outDir`; with `bundle`, the servers' bundles in `<outDir>/dist/` too. */
export async function buildPluginTree(
  outDir: string,
  bundle = false,
  target: PluginTarget = "claude",
): Promise<void> {
  const out = resolve(outDir);
  try {
    for await (const _ of Deno.readDir(out)) throw new Error(`${out} is not empty`);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }

  if (target === "agy") {
    await copyTree(join(ROOT, "agy-plugin"), out, (name) => name === "dist");
    await copyTree(join(ROOT, "claude-plugin", "scripts"), join(out, "scripts"), () => false);
  } else {
    await copyTree(join(ROOT, "claude-plugin"), out, (name) => name === "dist");
  }
  for (const rel of EXTRA) await copyTree(join(ROOT, rel), join(out, rel), () => false);

  const scripts = join(out, "scripts");
  for await (const e of Deno.readDir(scripts)) {
    if (!e.isFile || !e.name.endsWith(".ts")) continue;
    const path = join(scripts, e.name);
    const text = rewriteSpecifiers(await Deno.readTextFile(path));
    if (text.includes("../../")) {
      throw new Error(`scripts/${e.name} still references ../../ after the rewrite`);
    }
    await Deno.writeTextFile(path, text);
  }

  if (bundle) {
    const dist = relative(ROOT, join(out, "dist")).replaceAll("\\", "/");
    const { code } = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", "scripts/bundle-mcp.ts", "--out", dist],
      cwd: ROOT,
      stdout: "inherit",
      stderr: "inherit",
    }).spawn().status;
    if (code !== 0) throw new Error(`scripts/bundle-mcp.ts failed (exit ${code})`);
  }
}

if (import.meta.main) {
  let target: PluginTarget = "claude";
  let bundle = false;
  const positional: string[] = [];
  for (let i = 0; i < Deno.args.length; i++) {
    const a = Deno.args[i];
    if (a === "--bundle") bundle = true;
    else if (a === "--target") {
      const next = Deno.args[++i];
      if (next !== "claude" && next !== "agy") {
        console.error(`unknown --target ${next ?? ""}; expected claude or agy`);
        Deno.exit(2);
      }
      target = next;
    } else if (a.startsWith("--target=")) {
      const next = a.slice("--target=".length);
      if (next !== "claude" && next !== "agy") {
        console.error(`unknown --target ${next}; expected claude or agy`);
        Deno.exit(2);
      }
      target = next;
    } else {
      positional.push(a);
    }
  }
  if (positional.length !== 1 || positional[0].startsWith("--")) {
    console.error("usage: plugin-tree.ts <outDir> [--bundle] [--target claude|agy]");
    Deno.exit(2);
  }
  await buildPluginTree(positional[0], bundle, target);
  console.log(`staged the ${target} plugin in ${resolve(positional[0])}`);
}
