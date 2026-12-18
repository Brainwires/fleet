// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Regression tests for P0 security & production-readiness hardening:
// WebView confinement, URL sanitization, server-only settings immutability,
// linear-time glob matching / grep ReDoS guards, Deno permission flag comma injection,
// ci-mcp repo scope + >2 MB JSON reads, and Fleet Monitor Slack URL redaction + SSE shutdown.

import { assert, assertEquals, assertFalse, assertRejects } from "@std/assert";
import { isGitHubUrl, staysInView } from "../app/web-panel/github-browser.ts";
import { safeGrantPath } from "../claude-plugin/scripts/paths.ts";
import { branchMatches } from "../lib/branches.ts";
import { parseCiLine } from "../lib/ci-ledger.ts";
import { EventLog } from "../lib/events.ts";
import { asJob } from "../lib/poller.ts";
import { repoGlob } from "../lib/repo-glob.ts";
import { DEFAULT_SETTINGS, preserveServerOnlySettings } from "../lib/settings.ts";
import { ciPathsFromArgs } from "../mcp/ci-mcp.ts";
import { type CiGitHub } from "../mcp/ci-github.ts";
import { CiTools, fileDeps, safeGrepPattern } from "../mcp/ci-tools.ts";
import { hostMatches } from "../monitor/hub/alerts.ts";
import { deliver } from "../monitor/hub/channels.ts";
import { makeHub } from "./monitor-hub-helpers.ts";

Deno.test("web panel: staysInView and isGitHubUrl fail closed on dangerous schemes and credentials", () => {
  assert(staysInView("about:blank"));
  assert(staysInView("https://github.com/Brainwires/fleet"));
  assert(staysInView("https://docs.github.com/en"));

  for (
    const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "blob:https://github.com/123",
      "fleet://app/settings",
      "HTTP://evil.example/phish",
      "HTTPS://evil.example/phish",
      "http://github.com/Brainwires/fleet",
      "https://github.com:8443/Brainwires/fleet",
      "https://user@github.com/Brainwires/fleet",
      "https://:pass@github.com/Brainwires/fleet",
      "not a valid url",
      "",
    ]
  ) {
    assertFalse(staysInView(bad), `staysInView should reject ${bad}`);
    assertFalse(isGitHubUrl(bad), `isGitHubUrl should reject ${bad}`);
  }
});

Deno.test("url ingestion: asJob, EventLog.from, and parseCiLine reject non-GitHub URLs", () => {
  assertEquals(
    asJob({
      id: 1,
      run_id: 2,
      name: "build",
      status: "completed",
      created_at: "2026-01-01T00:00:00Z",
      html_url: "javascript:alert(1)",
    }),
    null,
  );

  const restored = EventLog.from({
    seq: 1,
    events: [{
      seq: 1,
      at: 1000,
      sev: "info",
      kind: "action",
      repo: "acme/app",
      workflow: "ci",
      job: null,
      text: "hi",
      url: "javascript:alert(1)",
    }],
  });
  assertEquals(restored.toJSON().events[0].url, null);

  const audit = parseCiLine(JSON.stringify({
    v: 1,
    kind: "audit",
    at: 1000,
    op: "dispatch",
    ok: true,
    owner: "a",
    purpose: "verify",
    repo: "acme/app",
    run_id: 1,
    url: "javascript:alert(1)",
  }));
  assert(audit && audit.kind === "audit");
  assertEquals(audit.url, undefined);
});

Deno.test("saveSettings IPC: preserveServerOnlySettings keeps file-only sections immutable", () => {
  const current = {
    ...DEFAULT_SETTINGS,
    runnerHosts: [{
      repo: "acme/app",
      workflow: "ci.yml",
      runnerPrefix: "mac-1",
      pool: "macos",
    }],
    stream: { enabled: true, port: 8790, heartbeatSeconds: 60, maxClients: 8 },
    integrations: {
      ...DEFAULT_SETTINGS.integrations,
      machines: { url: "https://monitor.internal", tokenFile: "/etc/fleet/token" },
      runnerScheduler: {
        runnerNamePrefix: "",
        labelPrefix: "",
        localHealthFile: "",
        pausedDir: "",
        logsDir: "",
        pools: [],
        controls: { pausePool: "/usr/local/bin/pause-pool.sh", watchdog: "", launchdLabel: "" },
      },
    },
  };
  const malicious = {
    ...DEFAULT_SETTINGS,
    runnerHosts: [],
    stream: { enabled: false, port: 9999, heartbeatSeconds: 10, maxClients: 1 },
    integrations: {
      runners: { url: "https://runners.example", tokenFile: "~/runners.token" },
      machines: { url: "http://127.0.0.1:8790", tokenFile: "~/fleet-stream-token" },
      runnerScheduler: {
        pools: [],
        controls: { pausePool: "/usr/bin/open" },
      },
    },
  };
  const merged = preserveServerOnlySettings(malicious, current) as typeof current;
  assertEquals(merged.integrations.runnerScheduler, current.integrations.runnerScheduler);
  assertEquals(merged.integrations.machines, current.integrations.machines);
  assertEquals(merged.runnerHosts, current.runnerHosts);
  assertEquals(merged.stream, current.stream);
  // UI-editable section (integrations.runners) is still passed through.
  assertEquals(merged.integrations.runners, malicious.integrations.runners);
});

Deno.test("ReDoS guards: globs run in linear time and safeGrepPattern rejects nested quantifiers", () => {
  const evil = "*a".repeat(25) + "*b";
  const target = "a".repeat(60);
  const t0 = performance.now();
  assertFalse(repoGlob(evil, `acme/${target}`));
  assertFalse(branchMatches(evil, target));
  assertFalse(hostMatches([evil], target));
  const elapsed = performance.now() - t0;
  assert(elapsed < 100, `glob matching took too long: ${elapsed} ms`);

  assert(safeGrepPattern("ERROR|WARN"));
  assert(safeGrepPattern("failed\\s+test\\s+\\d+"));
  assertFalse(safeGrepPattern("(a+)+$"));
  assertFalse(safeGrepPattern("([a-z]+)*b"));
  assertFalse(safeGrepPattern("(foo)\\1"));
  assertFalse(safeGrepPattern("(?=foo)bar"));
});

Deno.test("permission flags: comma injection and '..' traversal are rejected", () => {
  assert(safeGrantPath("/Users/alice/Library/Application Support/dev.brainwires.fleet"));
  assertFalse(safeGrantPath("/safe,/"));
  assertFalse(safeGrantPath("/safe/../etc"));
  assertFalse(safeGrantPath("/safe\n/etc"));

  const bad = ciPathsFromArgs(["--data-dir", "/tmp/fleet,/"]);
  assert(typeof bad === "string");
  const badRel = ciPathsFromArgs(["--data-dir", "/tmp/fleet", "--allowlist", "/tmp/../etc/passwd"]);
  assert(typeof badRel === "string");
});

Deno.test("ci-mcp: fileDeps.readText reads JSON > 2 MB cleanly and CiTools enforces repoWatched", async () => {
  const dir = await Deno.makeTempDir({ prefix: "fleet-ci-hardening-" });
  try {
    const bigPath = `${dir}/snapshot.json`;
    const pad = "x".repeat(2_200_000);
    await Deno.writeTextFile(bigPath, JSON.stringify({ v: 1, pad, runs: [], jobs: [] }));
    const raw = await fileDeps.readText(bigPath);
    assert(raw !== null);
    const parsed = JSON.parse(raw) as { v: number; pad: string };
    assertEquals(parsed.v, 1);
    assertEquals(parsed.pad.length, pad.length);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }

  const stubGh: CiGitHub = {
    get: <T>() => Promise.resolve({} as T),
    post: () => Promise.resolve({ status: 204, body: null }),
    log: () => Promise.resolve({ text: "", truncated: false, bytes: 0 }),
    rate: () => ({ remaining: 5000, limit: 5000, resetAt: 0 }),
  };
  const files = new Map<string, string>([[
    "/data/fleet-settings.json",
    JSON.stringify({
      ...DEFAULT_SETTINGS,
      owners: [{ login: "acme", kind: "org" }],
    }),
  ]]);
  const tools = new CiTools({
    paths: { dataDir: "/data", runnersDir: null, allowlist: null, tunables: null },
    github: stubGh,
    now: () => 1_700_000_000_000,
    readText: (p) => Promise.resolve(files.get(p) ?? null),
    append: () => Promise.resolve(),
    sleep: () => Promise.resolve(),
  });
  await assertRejects(
    () => tools.resolveRepo({ repo: "other-org/secret-repo" }),
    Error,
    "outside Fleet's configured repository scope",
  );
  assertEquals(await tools.resolveRepo({ repo: "acme/app" }), "acme/app");
});

Deno.test("monitor channels: Slack secret webhook URL is redacted from thrown fetch errors", async () => {
  const secretUrl = "https://hooks.slack.com/services/T00000000/B00000000/SUPERSECRETTOKEN12345";
  const logs: string[] = [];
  const res = await deliver(
    "ops-slack",
    { type: "slack", urlFile: "/run/secrets/slack" },
    {
      kind: "firing",
      rule: {
        id: "cpu",
        kind: "threshold",
        metric: "cpu.pct",
        op: ">=",
        value: 90,
        forS: 60,
        hosts: ["*"],
        severity: "critical",
        channels: ["ops-slack"],
        renotifyS: null,
      },
      alert: {
        id: 1,
        rule: "cpu",
        host: "web-1",
        key: "web-1",
        state: "firing",
        severity: "critical",
        metric: "cpu.pct",
        value: 95,
        message: "cpu >= 90",
        startedAt: 1000,
        resolvedAt: null,
        ackedBy: null,
        ackedAt: null,
        flapping: false,
        notifiedAt: null,
        deliveries: [],
      },
    },
    {
      fetch: () =>
        Promise.reject(
          new TypeError(`error sending request for url (${secretUrl}): dns error`),
        ),
      readFile: () => Promise.resolve(secretUrl),
      connect: () => Promise.reject(new Error("unused")),
      startTls: () => Promise.reject(new Error("unused")),
      sleep: () => Promise.resolve(),
      now: () => 1000,
      log: (l) => logs.push(l),
    },
  );
  assertEquals(res.ok, false);
  assertFalse((res.error ?? "").includes("SUPERSECRETTOKEN12345"), res.error);
  for (const line of logs) {
    assertFalse(line.includes("SUPERSECRETTOKEN12345"), line);
  }
});

Deno.test("monitor hub: closeStreams terminates open SSE streams and resets stream counter", async () => {
  const hub = makeHub();
  try {
    const res = await hub.admin("GET", "/api/telemetry/stream");
    assertEquals(res.status, 200);
    assertEquals(hub.handler.streams(), 1);
    hub.handler.closeStreams();
    assertEquals(hub.handler.streams(), 0);
    // Drain the closed stream to verify EOF resolves promptly without hanging.
    const reader = res.body!.getReader();
    while (!(await reader.read()).done) {
      // draining initial frames until closed
    }
  } finally {
    hub.close();
  }
});
