#!/usr/bin/env -S deno run -A
// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
/**
 * Bundle each of the Claude Code plugin's servers (claude-plugin/scripts/server-script.ts SERVERS)
 * into one self-contained ES module in `claude-plugin/dist/<name>.js`, with `deno bundle`. The
 * plugin's launcher starts a bundle when it is there and the checkout's `mcp/<name>.ts` otherwise,
 * so the bundles are an optimization: the release workflow builds them into the plugin archive.
 *
 *   deno run -A scripts/bundle-mcp.ts [--out <dir>]
 *
 * Don't leave a dist/ in a checkout whose plugin is installed and still being edited: the launcher
 * would keep starting the bundles, not the edited sources.
 */

import { fromFileUrl } from "@std/path";
import { SERVERS } from "../claude-plugin/scripts/server-script.ts";

const ROOT = new URL("..", import.meta.url);
const args = [...Deno.args];
const outAt = args.indexOf("--out");
const outDir = outAt >= 0 ? args[outAt + 1] : "claude-plugin/dist";
if (!outDir) {
  console.error("usage: bundle-mcp.ts [--out <dir>]");
  Deno.exit(2);
}
const out = new URL(outDir.endsWith("/") ? outDir : `${outDir}/`, ROOT);
await Deno.mkdir(out, { recursive: true });

for (const name of Object.values(SERVERS)) {
  const target = new URL(`${name}.js`, out);
  const { code } = await new Deno.Command(Deno.execPath(), {
    args: [
      "bundle",
      "--no-config",
      "--platform",
      "deno",
      "--format",
      "esm",
      "--output",
      fromFileUrl(target),
      fromFileUrl(new URL(`mcp/${name}.ts`, ROOT)),
    ],
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  }).spawn().status;
  if (code !== 0) throw new Error(`deno bundle failed for mcp/${name}.ts (exit ${code})`);

  // Self-contained: no import left to resolve at run time, and one entry point (the bundler turns
  // the inlined modules' `import.meta.main` guards off).
  const text = await Deno.readTextFile(target);
  if (/^\s*import\s[^(]/m.test(text)) throw new Error(`${name}.js still imports a module`);
  const mains = text.match(/import\.meta\.main/g)?.length ?? 0;
  if (mains !== 1) throw new Error(`${name}.js has ${mains} import.meta.main guards, not 1`);
}

// The launcher imports the ci server's parser and command builder from the bundle.
const ci = await import(new URL(`${SERVERS.ci}.js`, out).href);
for (const fn of ["ciPathsFromArgs", "serverCommand"]) {
  if (typeof ci[fn] !== "function") throw new Error(`${SERVERS.ci}.js doesn't export ${fn}`);
}

console.log(`bundled ${Object.values(SERVERS).join(", ")} into ${fromFileUrl(out)}`);
