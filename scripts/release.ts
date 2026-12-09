#!/usr/bin/env -S deno run -A
// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
/**
 * Cut a release commit and tag (docs/releasing.md):
 *
 *   deno run -A scripts/release.ts <x.y.z> [--dry-run] [--push]
 *
 * On a clean master: sets the version in deno.json, both MCP servers and fleet-hub
 * (`SERVER_VERSION`), the
 * plugin's manifest and both marketplace files; rolls CHANGELOG.md's Unreleased section into
 * `[x.y.z] - YYYY-MM-DD` under a new, empty Unreleased; commits "release: vX.Y.Z" and tags vX.Y.Z
 * (annotated). Pushes master and the tag only with --push; the tag's push starts the release workflow (.github/workflows/release.yml).
 * --dry-run checks and prints what it would do, and changes nothing.
 */

import { rollUnreleased } from "./changelog.ts";

const ROOT = new URL("..", import.meta.url);
const VERSIONED = [
  "deno.json",
  "claude-plugin/.claude-plugin/plugin.json",
  "claude-plugin/.claude-plugin/marketplace.json",
  ".claude-plugin/marketplace.json",
  "agy-plugin/plugin.json",
];
// The MCP servers report the release in `initialize` (serverInfo.version); fleet-hub reports it in
// `/health` and its install scripts download the agent of that release. fleet-agent reads its
// version from deno.json, which is bumped above.
const SERVERS = ["mcp/fleet-mcp.ts", "mcp/ci-mcp.ts", "monitor/hub/version.ts"];
const CHANGELOG = "CHANGELOG.md";

const args = Deno.args.filter((a) => !a.startsWith("--"));
const dryRun = Deno.args.includes("--dry-run");
const push = Deno.args.includes("--push");
const unknown = Deno.args.filter((a) => a.startsWith("--") && a !== "--dry-run" && a !== "--push");
const version = args[0]?.replace(/^v/, "");
if (!version || args.length !== 1 || unknown.length) {
  console.error("usage: release.ts <x.y.z> [--dry-run] [--push]");
  Deno.exit(2);
}
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`not a semver version: ${version}`);
  Deno.exit(2);
}
const tag = `v${version}`;

function die(msg: string): never {
  console.error(`release: ${msg}`);
  Deno.exit(1);
}

async function git(...a: string[]): Promise<string> {
  const r = await new Deno.Command("git", { args: a, cwd: ROOT, stderr: "inherit" }).output();
  if (!r.success) die(`git ${a.join(" ")} failed`);
  return new TextDecoder().decode(r.stdout).trim();
}

/** The file with its one `"version": "…"` set to `version`; throws unless there is exactly one. */
function setVersion(file: string, text: string): string {
  const re = /("version"\s*:\s*")[^"]*(")/g;
  const n = text.match(re)?.length ?? 0;
  if (n !== 1) throw new Error(`${file}: ${n} "version" fields, expected exactly 1`);
  return text.replace(re, `$1${version}$2`);
}

/** The server source with its one `const SERVER_VERSION = "…"` set to `version`. */
function setServerVersion(file: string, text: string): string {
  const re = /(const SERVER_VERSION = ")[^"]*(")/g;
  const n = text.match(re)?.length ?? 0;
  if (n !== 1) throw new Error(`${file}: ${n} SERVER_VERSION constants, expected exactly 1`);
  return text.replace(re, `$1${version}$2`);
}

// Preconditions.
const branch = await git("rev-parse", "--abbrev-ref", "HEAD");
if (branch !== "master") die(`on ${branch}, not master`);
if (await git("status", "--porcelain")) die("the working tree isn't clean");
if (await git("tag", "--list", tag)) die(`tag ${tag} already exists`);

// The new contents, all computed before anything is written.
const changes = new Map<string, string>();
for (const f of VERSIONED) {
  changes.set(f, setVersion(f, await Deno.readTextFile(new URL(f, ROOT))));
}
for (const f of SERVERS) {
  changes.set(f, setServerVersion(f, await Deno.readTextFile(new URL(f, ROOT))));
}
const today = new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local time
try {
  changes.set(
    CHANGELOG,
    rollUnreleased(await Deno.readTextFile(new URL(CHANGELOG, ROOT)), version, today),
  );
} catch (err) {
  die(err instanceof Error ? err.message : String(err));
}

const steps = [
  ...[...changes.keys()].map((f) => `update ${f}`),
  `git commit -m "release: ${tag}"`,
  `git tag -a ${tag} -m "Fleet ${tag}"`,
  push
    ? `git push --atomic origin master ${tag}`
    : `(not pushed: rerun with --push, or push yourself)`,
];
if (dryRun) {
  console.log(`release ${tag} (dry run): would`);
  for (const s of steps) console.log(`  ${s}`);
  Deno.exit(0);
}

for (const [f, text] of changes) await Deno.writeTextFile(new URL(f, ROOT), text);
await git("add", "--", ...changes.keys());
await git("commit", "-m", `release: ${tag}`);
await git("tag", "-a", tag, "-m", `Fleet ${tag}`);
if (push) {
  await git("push", "--atomic", "origin", "master", tag);
  console.log(`pushed master and ${tag}: the release workflow builds the draft release`);
} else {
  console.log(`committed and tagged ${tag}. Push with: git push --atomic origin master ${tag}`);
}
