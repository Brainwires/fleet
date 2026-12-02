// Fleet under settings that aren't the fixtures' org: the owners' repos (an org's and a user's),
// pools grouped from the org's runners with no health variable read, a user owner's repos with no
// runner request, the snapshot naming the owners, and the MCP server's optional paths; and no file
// of the repo names one particular setup (hosts, home folders, private repos, LAN / tailnet
// addresses). No network.

import { assert, assertEquals, assertFalse } from "@std/assert";
import { withSettings } from "./fixture-settings.ts";
import { fakeFetch, NOW, type Route } from "./helpers.ts";
import { DEFAULT_SETTINGS, type FleetSettings } from "../lib/settings.ts";
import { createGitHubClient } from "../lib/github.ts";
import { Poller } from "../lib/poller.ts";
import { seedPools } from "../lib/pools.ts";
import { statusResult } from "../mcp/queries.ts";
import { buildAgentSnapshot } from "../lib/agent-snapshot.ts";
import { pathsFromArgs } from "../mcp/fleet-mcp.ts";
import { forgetDefaultBranches } from "../lib/branches.ts";

const SETTINGS: FleetSettings = {
  ...DEFAULT_SETTINGS,
  setupComplete: true,
  owners: [{ login: "acme", kind: "org" }, { login: "jo", kind: "user" }],
  repos: { allow: [], deny: ["acme/secret"], pinned: [] },
};

const empty = { body: { total_count: 0, workflow_runs: [] } };

function routes(): Record<string, Route> {
  const r: Record<string, Route> = {
    "/orgs/acme/repos?per_page=100&type=all": {
      body: [
        { full_name: "acme/web", default_branch: "main" },
        { full_name: "acme/secret", default_branch: "main" },
        { full_name: "acme/old", default_branch: "main", archived: true },
      ],
    },
    "/user/repos?per_page=100&affiliation=owner": {
      body: [{ full_name: "jo/dots", default_branch: "trunk", private: true }],
    },
    "/orgs/acme/actions/runners?per_page=100": {
      body: {
        total_count: 2,
        runners: [
          {
            id: 1,
            name: "gpu-1",
            status: "online",
            busy: true,
            labels: [{ name: "self-hosted", type: "read-only" }, { name: "gpu", type: "custom" }],
          },
          {
            id: 2,
            name: "gpu-2",
            status: "online",
            busy: false,
            labels: [{ name: "self-hosted", type: "read-only" }, { name: "gpu", type: "custom" }],
          },
        ],
      },
    },
  };
  for (const repo of ["acme/web", "jo/dots", "acme/secret"]) {
    for (const s of ["queued", "in_progress", "waiting"]) {
      r[`/repos/${repo}/actions/runs?status=${s}&per_page=100`] = empty;
    }
  }
  return r;
}

Deno.test("neutral: the owners' repos, pools from the runners, no health variable, owners named", async () => {
  forgetDefaultBranches();
  await withSettings(SETTINGS, async () => {
    const { fetch, seen } = fakeFetch(routes());
    const p = new Poller({
      client: createGitHubClient({ token: "x".repeat(40), fetch, now: () => NOW }),
      auth: "gh",
      now: () => NOW,
    });
    assertEquals(seedPools(), []);
    assert((await p.poll()).ok);
    const urls = seen.map((s) => s.url);
    assertFalse(urls.some((u) => u.includes("/actions/variables/")), "no variable configured");
    assertFalse(urls.some((u) => u.includes("/users/jo/repos")), "the user's own list sufficed");
    assertFalse(urls.some((u) => u.includes("acme/secret/actions")), "a denied repo isn't polled");
    assertFalse(urls.some((u) => u.includes("/repos/acme/old/")), "an archived repo isn't polled");
    assertEquals(p.repoNames().sort(), ["acme/web", "jo/dots"]);
    assertEquals(p.defaultBranch("jo/dots"), "trunk");
    const snap = p.snapshot();
    assertEquals(snap.owners, ["acme", "jo"]);
    const gpu = snap.pools.find((c) => c.id === "gpu")!;
    assertEquals([gpu.slots, gpu.busy, gpu.state], [2, 1, "ok"]);
    assertEquals(snap.health.message, "", "no 'unavailable' note without a variable");
    // The agents' snapshot and fleet_status name the owners.
    const agent = buildAgentSnapshot({
      now: NOW,
      updatedAt: NOW,
      source: "poll",
      snapshot: snap,
      hosts: {},
      runs: [],
      annotations: new Map(),
    });
    assertEquals(agent.owners, ["acme", "jo"]);
    assertEquals(
      (statusResult(agent, NOW, { watchdog: null, hooksSpoolAt: null }) as unknown as {
        owners: string[];
      })
        .owners,
      ["acme", "jo"],
    );
  });
  forgetDefaultBranches();
});

Deno.test("neutral: no owners and nothing pinned polls nothing", async () => {
  await withSettings(DEFAULT_SETTINGS, async () => {
    const { fetch, seen } = fakeFetch({});
    const p = new Poller({
      client: createGitHubClient({ token: "x".repeat(40), fetch, now: () => NOW }),
      auth: "gh",
      now: () => NOW,
    });
    assert((await p.poll()).ok);
    assertEquals(seen.map((s) => s.url), []);
    assertEquals(p.snapshot().pools.map((c) => c.id), ["github"]);
  });
});

Deno.test("mcp: the spool, the health file, the logs and runners folders are optional", () => {
  assertEquals(pathsFromArgs(["--data-dir", "/d"]), {
    dataDir: "/d",
    hooksDir: null,
    healthFile: null,
    logsDir: null,
    runnersDir: null,
  });
  assertEquals(pathsFromArgs(["--data-dir=/d", "--hooks-dir", "/h", "--health-file", "/f"]), {
    dataDir: "/d",
    hooksDir: "/h",
    healthFile: "/f",
    logsDir: null,
    runnersDir: null,
  });
  assertEquals(pathsFromArgs(["--data-dir", "/d", "--logs-dir", "/l"]), {
    dataDir: "/d",
    hooksDir: null,
    healthFile: null,
    logsDir: "/l",
    runnersDir: null,
  });
});

// ---- nobody's infrastructure anywhere in the repo ----

/** What names one particular setup: never in a file of this public repo (this file excepted). */
const FORBIDDEN: readonly RegExp[] = [
  /nightness/,
  /biscuits/i,
  /denext-internal/i,
  /ops\/runners/,
  /\b192\.168\.\d{1,3}\.\d{1,3}\b/,
  // The tailnet range, 100.64.0.0/10.
  /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
  /\.ts\.net\b/i,
];

/** Never read: build output, caches, local-only notes, VCS internals. */
const SKIP_DIRS = new Set([".git", "out", "dist", ".deno", ".denext", "plans", "node_modules"]);
const SKIP_FILES = new Set(["CLAUDE.md"]);
const SELF = "tests/neutral.test.ts";
const isLicense = (path: string) => /(^|\/)LICENSE[^/]*$/.test(path);

const ROOT = new URL("../", import.meta.url);

/** The repo's files, relative: git's tracked and not-ignored ones, else a walk of the tree. */
async function repoFiles(): Promise<string[]> {
  try {
    const out = await new Deno.Command("git", {
      args: ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      cwd: ROOT,
      stdout: "piped",
      stderr: "null",
    }).output();
    if (out.success) {
      return [...new Set(new TextDecoder().decode(out.stdout).split("\0").filter(Boolean))];
    }
  } catch {
    // No git here (or not allowed to run it): walk the tree instead.
  }
  const files: string[] = [];
  const walk = async (rel: string) => {
    for await (const e of Deno.readDir(new URL(rel || ".", ROOT))) {
      const path = rel + e.name;
      if (e.isDirectory) {
        if (!SKIP_DIRS.has(e.name)) await walk(`${path}/`);
      } else if (e.isFile && !SKIP_FILES.has(path)) files.push(path);
    }
  };
  await walk("");
  return files;
}

Deno.test("neutral: no file of the repo names one particular setup", async () => {
  const files = (await repoFiles()).filter((f) =>
    f !== SELF && !isLicense(f) && !SKIP_FILES.has(f) && !SKIP_DIRS.has(f.split("/")[0])
  );
  assert(files.length > 50, `only ${files.length} files found`);
  const hits: string[] = [];
  for (const f of files) {
    let bytes: Uint8Array;
    try {
      bytes = await Deno.readFile(new URL(f, ROOT));
    } catch {
      continue; // deleted in the working tree, or not a file
    }
    if (bytes.subarray(0, 8000).includes(0)) continue; // binary
    const text = new TextDecoder().decode(bytes);
    for (const re of FORBIDDEN) {
      const m = re.exec(text);
      if (m) hits.push(`${f}: ${m[0]}`);
    }
  }
  assertEquals(hits, []);
});
