// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The plugin launcher's server resolution (claude-plugin/scripts/server-script.ts): a release
// bundle in claude-plugin/dist/ first, else the checkout's mcp/ source, else nothing. A fake file
// test; no subprocess, no file system.

import { assertEquals } from "@std/assert";
import {
  resolveServer,
  serverCandidates,
  SERVERS,
} from "../claude-plugin/scripts/server-script.ts";

const LAUNCHER = "file:///home/u/fleet/claude-plugin/scripts/fleet-mcp-launch.ts";
const BUNDLE = "/home/u/fleet/claude-plugin/dist/ci-mcp.js";
const SOURCE = "/home/u/fleet/mcp/ci-mcp.ts";

const only = (...paths: string[]) => (p: string) => paths.includes(p);

Deno.test("the launcher's modes and their programs", () => {
  assertEquals(SERVERS, { fleet: "fleet-mcp", ci: "ci-mcp", stream: "fleet-stream" });
});

Deno.test("candidates: the bundle next to the plugin, then the checkout's source", () => {
  assertEquals(serverCandidates("stream", LAUNCHER).map((u) => u.href), [
    "file:///home/u/fleet/claude-plugin/dist/fleet-stream.js",
    "file:///home/u/fleet/mcp/fleet-stream.ts",
  ]);
});

Deno.test("without dist/ the checkout's source runs, as before bundles", () => {
  const r = resolveServer("ci", LAUNCHER, "linux", only(SOURCE));
  assertEquals(r && { path: r.path, bundled: r.bundled, href: r.url.href }, {
    path: SOURCE,
    bundled: false,
    href: `file://${SOURCE}`,
  });
});

Deno.test("a bundle in dist/ wins over the source", () => {
  const r = resolveServer("ci", LAUNCHER, "linux", only(BUNDLE, SOURCE));
  assertEquals(r?.path, BUNDLE);
  assertEquals(r?.bundled, true);
});

Deno.test("a bundle alone is enough", () => {
  const r = resolveServer("ci", LAUNCHER, "darwin", only(BUNDLE));
  assertEquals(r?.bundled, true);
});

Deno.test("one mode's bundle doesn't pick the bundle for another", () => {
  const r = resolveServer(
    "fleet",
    LAUNCHER,
    "linux",
    only(BUNDLE, "/home/u/fleet/mcp/fleet-mcp.ts"),
  );
  assertEquals(r?.path, "/home/u/fleet/mcp/fleet-mcp.ts");
  assertEquals(r?.bundled, false);
});

Deno.test("neither there: null, so the launcher fails with the install line", () => {
  assertEquals(resolveServer("fleet", LAUNCHER, "linux", () => false), null);
});

Deno.test("Windows paths lose the URL's leading slash", () => {
  const base = "file:///C:/src/fleet/claude-plugin/scripts/fleet-mcp-launch.ts";
  const tried: string[] = [];
  resolveServer("stream", base, "windows", (p) => (tried.push(p), false));
  assertEquals(tried, [
    "C:/src/fleet/claude-plugin/dist/fleet-stream.js",
    "C:/src/fleet/mcp/fleet-stream.ts",
  ]);
});

Deno.test("paths with spaces are decoded", () => {
  const base = "file:///Users/a%20b/fleet/claude-plugin/scripts/fleet-mcp-launch.ts";
  const r = resolveServer("fleet", base, "darwin", () => true);
  assertEquals(r?.path, "/Users/a b/fleet/claude-plugin/dist/fleet-mcp.js");
});
