// fleet-stream (mcp/fleet-stream.ts): arguments, one line per event from a real 127.0.0.1 stream,
// reconnecting with since_seq after a drop (nothing missed, nothing twice), the exit codes (2: no
// token file or a bad filter, 3: the token refused, 0 otherwise), waiting out a Fleet that isn't
// running, and the script itself under exactly --allow-read=<data dir> --allow-net=127.0.0.1.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { FleetEvent } from "../lib/events.ts";
import { createStream } from "../lib/stream.ts";
import { listenStream, writeStreamState } from "../lib/deno-stream.ts";
import { AGENT_SNAPSHOT_FILE, STREAM_TOKEN_FILE } from "../lib/agent-files.ts";
import {
  type CliIo,
  cliPasses,
  parseCliArgs,
  parseDurationMs,
  runStreamCli,
  streamUrl,
  TIMEOUT_EXIT_CODE,
} from "../mcp/fleet-stream.ts";
import type { WireStatus } from "../lib/stream-format.ts";
import { NOW } from "./helpers.ts";

const TOKEN = "k".repeat(43);

const ev = (seq: number, over: Partial<FleetEvent> = {}): FleetEvent => ({
  seq,
  at: NOW + seq * 1000,
  sev: "info",
  kind: "started",
  repo: "Brainwires/denext",
  workflow: "CI",
  job: `job-${seq}`,
  text: "started on linux-amd64",
  url: null,
  ...over,
});

const STATUS: WireStatus = {
  type: "status",
  at: new Date(NOW).toISOString(),
  running: 0,
  queued: 0,
  severity: "ok",
  reasons: [],
  pools: [],
  hooks: "off",
  auth: "gh",
  poll_ok: true,
  last_seq: 0,
};

async function dataDir(token = TOKEN): Promise<string> {
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${dir}/${STREAM_TOKEN_FILE}`, token + "\n", { mode: 0o600 });
  return dir;
}

function io(signal?: AbortSignal) {
  const out: string[] = [];
  const err: string[] = [];
  const waiters: (() => void)[] = [];
  const io: CliIo = {
    out: (l) => {
      out.push(l);
      waiters.splice(0).forEach((w) => w());
    },
    err: (l) => err.push(l),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    fetch,
    signal,
  };
  const until = async (pred: () => boolean, what: string) => {
    const deadline = Date.now() + 4000;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`timed out: ${what}; out=${out.join(" | ")}`);
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 25);
      });
    }
  };
  return { io, out, err, until };
}

Deno.test("args: filters, cursor, flags; usage errors", () => {
  const o = parseCliArgs(
    ["--data-dir", "/d", "--kinds=problems", "--repo", "denext", "--since-seq", "5", "--no-status"],
    null,
  );
  assert(typeof o !== "string");
  assertEquals([o.dataDir, o.kinds, o.repo, o.sinceSeq, o.status, o.json], [
    "/d",
    "problems",
    "denext",
    5,
    false,
    false,
  ]);
  assertEquals(
    streamUrl(o, 8790, 9),
    "http://127.0.0.1:8790/events?kinds=problems&repo=denext&since_seq=9",
  );
  const h = parseCliArgs(["--json"], "/Users/x", "darwin");
  assert(
    typeof h !== "string" &&
      h.dataDir === "/Users/x/Library/Application Support/dev.brainwires.fleet",
  );
  assertStringIncludes(parseCliArgs(["--bogus"], "/h") as string, "unknown argument");
  assertStringIncludes(parseCliArgs(["--since-seq", "x"], "/h") as string, "whole number");
  assertStringIncludes(parseCliArgs([], null) as string, "usage:");
});

Deno.test("cli: one line per event; after a drop it reconnects with since_seq and misses nothing", async () => {
  const journal: FleetEvent[] = [];
  const asked: number[] = [];
  const s = createStream({
    token: TOKEN,
    replay: (since) => {
      asked.push(since);
      return Promise.resolve(journal.filter((e) => e.seq > since));
    },
    lastSeq: () => journal.at(-1)?.seq ?? 0,
    status: () => STATUS,
    heartbeatMs: 60_000,
    maxClients: 4,
  });
  const l = listenStream(s, 0)!;
  const dir = await dataDir();
  await writeStreamState(dir, { port: l.port, pid: 1, started_at: "x" });
  const ac = new AbortController();
  const t = io(ac.signal);
  const publish = (...events: FleetEvent[]) => {
    journal.push(...events);
    s.publish(events);
  };
  try {
    const o = parseCliArgs(["--data-dir", dir, "--no-status"], null);
    assert(typeof o !== "string");
    const run = runStreamCli(o, t.io);
    await t.until(() => s.clientCount === 1, "connected");
    publish(ev(1), ev(2));
    await t.until(() => t.out.length === 2, "two lines");
    // The connection drops; events logged meanwhile come back through the replay.
    s.disconnectAll();
    publish(ev(3));
    await t.until(() => t.out.length === 3, "the replayed line");
    publish(ev(4));
    await t.until(() => t.out.length === 4, "a live line after the reconnect");
    assertEquals(t.out.map((line) => line.split(" ")[0]), ["#1", "#2", "#3", "#4"]);
    assertStringIncludes(t.out[0], "Brainwires/denext · CI / job-1: started on linux-amd64");
    assertEquals(asked, [2], "the reconnect asked for what came after the last line printed");
    assert(t.err.some((e) => e.includes("connected")));
    ac.abort();
    assertEquals(await run, 0);
  } finally {
    await l.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("cli: --json prints the messages; status lines unless --no-status", async () => {
  const s = createStream({
    token: TOKEN,
    replay: () => Promise.resolve([]),
    lastSeq: () => 0,
    status: () => STATUS,
    heartbeatMs: 60_000,
    maxClients: 4,
  });
  const l = listenStream(s, 0)!;
  const dir = await dataDir();
  const ac = new AbortController();
  const t = io(ac.signal);
  try {
    const o = parseCliArgs(["--data-dir", dir, "--json", "--port", String(l.port)], null);
    assert(typeof o !== "string");
    const run = runStreamCli(o, t.io);
    await t.until(() => t.out.length === 1, "the first status");
    assertEquals(JSON.parse(t.out[0]).type, "status");
    s.publish([ev(1, { sev: "bad", kind: "finished" })]);
    await t.until(() => t.out.length === 2, "the event");
    assertEquals(JSON.parse(t.out[1]).seq, 1);
    ac.abort();
    assertEquals(await run, 0);
  } finally {
    await l.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("cli: exits 3 when the token is refused, 2 without a token file or for a bad filter", async () => {
  const s = createStream({
    token: TOKEN,
    replay: () => Promise.resolve([]),
    lastSeq: () => 0,
    status: () => STATUS,
    heartbeatMs: 60_000,
    maxClients: 4,
  });
  const l = listenStream(s, 0)!;
  const wrong = await dataDir("w".repeat(43));
  const none = await Deno.makeTempDir();
  const good = await dataDir();
  try {
    const t = io();
    const o = parseCliArgs(["--data-dir", wrong, "--port", String(l.port)], null);
    assert(typeof o !== "string");
    assertEquals(await runStreamCli(o, t.io), 3);
    assert(t.err.some((e) => e.includes("refused the token")));

    const t2 = io();
    const o2 = parseCliArgs(["--data-dir", none, "--port", String(l.port)], null);
    assert(typeof o2 !== "string");
    assertEquals(await runStreamCli(o2, t2.io), 2);
    assert(t2.err.some((e) => e.includes(STREAM_TOKEN_FILE)));

    const t3 = io();
    const o3 = parseCliArgs(["--data-dir", good, "--port", String(l.port), "--kinds", "x"], null);
    assert(typeof o3 !== "string");
    assertEquals(await runStreamCli(o3, t3.io), 2);
    assert(t3.err.some((e) => e.includes("unknown kind")));
  } finally {
    await l.stop();
    for (const d of [wrong, none, good]) await Deno.remove(d, { recursive: true });
  }
});

Deno.test("cli: Fleet not running is waited out (a note, retries, exit 0 when stopped)", async () => {
  // A port with nothing listening: take one, then free it.
  const probe = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (probe.addr as Deno.NetAddr).port;
  probe.close();
  const dir = await dataDir();
  const ac = new AbortController();
  const t = io(ac.signal);
  try {
    const o = parseCliArgs(["--data-dir", dir, "--port", String(port)], null);
    assert(typeof o !== "string");
    const run = runStreamCli(o, t.io);
    const deadline = Date.now() + 3000;
    while (!t.err.some((e) => e.includes("isn't reachable")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert(t.err.some((e) => e.includes("isn't reachable")), t.err.join("\n"));
    assertEquals(t.err.length, 1, "the same note is said once");
    ac.abort();
    assertEquals(await run, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("cli script: runs with only --allow-read=<data dir> --allow-net=127.0.0.1", async () => {
  const s = createStream({
    token: TOKEN,
    replay: () => Promise.resolve([]),
    lastSeq: () => 0,
    status: () => STATUS,
    heartbeatMs: 60_000,
    maxClients: 4,
  });
  const l = listenStream(s, 0)!;
  const dir = await dataDir();
  await writeStreamState(dir, { port: l.port, pid: 1, started_at: "x" });
  const script = new URL("../mcp/fleet-stream.ts", import.meta.url).pathname;
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-config",
      "--no-prompt",
      `--allow-read=${dir}`,
      "--allow-net=127.0.0.1",
      script,
      "--data-dir",
      dir,
      "--kinds",
      "problems",
      "--no-status",
    ],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    env: { NO_COLOR: "1" },
  }).spawn();
  try {
    const deadline = Date.now() + 20_000;
    while (s.clientCount === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assertEquals(s.clientCount, 1, "the script connected");
    s.publish([ev(1), ev(2, { sev: "bad", kind: "finished", text: "finished: failure" })]);
    const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (!text.includes("\n") && Date.now() < deadline) {
      const r = await reader.read();
      if (r.done) break;
      text += r.value;
    }
    assertEquals(text.split("\n")[0].split(" ")[0], "#2", "only the problem, one line");
    reader.releaseLock();
  } finally {
    child.kill("SIGTERM");
    const out = await child.output().catch(() => null);
    const err = out ? new TextDecoder().decode(out.stderr) : "";
    assert(!/NotCapable|PermissionDenied|Requires .* access/.test(err), err);
    await l.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("cli: --repo / --exclude-repo repeat and take globs, --owner; the CLI filters again itself", () => {
  const o = parseCliArgs(
    [
      "--data-dir",
      "/d",
      "--repo",
      "Brainwires/thalora-*",
      "--repo=denext",
      "--exclude-repo",
      "thalora-web",
      "--owner",
      "agent-a",
      "--kinds",
      "problems,health",
    ],
    null,
  );
  assert(typeof o !== "string");
  assertEquals([o.repo, o.excludeRepo, o.owner], [
    "Brainwires/thalora-*,denext",
    "thalora-web",
    "agent-a",
  ]);
  const u = new URL(streamUrl(o, 8790, 12));
  assertEquals(u.searchParams.get("repo"), "Brainwires/thalora-*,denext");
  assertEquals(u.searchParams.get("exclude_repo"), "thalora-web");
  assertEquals(u.searchParams.get("owner"), "agent-a");
  assertEquals(u.searchParams.get("kinds"), "problems,health");
  const wire = (over: Partial<FleetEvent>) => ({
    type: "event" as const,
    ...ev(1, over),
    at: new Date(NOW).toISOString(),
  });
  // An older Fleet that ignores a filter still can't widen what the CLI prints.
  assert(cliPasses(o, wire({ repo: "Brainwires/thalora-core", owner: "agent-a" })));
  assert(!cliPasses(o, wire({ repo: "Brainwires/thalora-web", owner: "agent-a" })));
  assert(!cliPasses(o, wire({ repo: "Brainwires/thalora-core", owner: "agent-b" })));
  assert(!cliPasses(o, wire({ repo: "Brainwires/thalora-core" })), "no owner: not mine");
  assert(cliPasses(o, STATUS), "a heartbeat always passes");
  const bad = parseCliArgs(["--data-dir", "/d", "--owner", "has space"], null);
  assert(typeof bad === "string" && bad.includes("--owner"));
});

Deno.test("args: --once, --count, --run-id, --until, --timeout validation", () => {
  assertEquals(parseDurationMs("30s"), 30_000);
  assertEquals(parseDurationMs("15m"), 900_000);
  assertEquals(parseDurationMs("2h"), 7_200_000);
  assertEquals(parseDurationMs("500ms"), 500);
  assertEquals(parseDurationMs("45"), 45_000);
  assertEquals(parseDurationMs("0s"), null);
  assertEquals(parseDurationMs("-5m"), null);
  assertEquals(parseDurationMs("abc"), null);

  const once = parseCliArgs(["--data-dir", "/d", "--once", "--kinds", "problems"], null);
  assert(typeof once !== "string");
  assertEquals([once.count, once.status], [1, false]);

  const until = parseCliArgs(
    [
      "--data-dir",
      "/d",
      "--run-id",
      "10,20",
      "--run-id",
      "20",
      "--until",
      "any_failure",
      "--timeout",
      "10m",
    ],
    null,
  );
  assert(typeof until !== "string");
  assertEquals(until.runIds, [10, 20]);
  assertEquals(until.until, "any_failure");
  assertEquals(until.timeoutMs, 600_000);
  assertEquals(until.status, false);
  const u = new URL(streamUrl(until, 8790, null));
  assertEquals(u.searchParams.get("kinds"), "finished,run-completed,run-cancelled");

  assertStringIncludes(
    parseCliArgs(["--data-dir", "/d", "--until", "completed"], null) as string,
    "--until requires at least one --run-id",
  );
  assertStringIncludes(
    parseCliArgs(["--data-dir", "/d", "--run-id", "1", "--until", "bogus"], null) as string,
    "--until must be",
  );
  assertStringIncludes(
    parseCliArgs(["--data-dir", "/d", "--once", "--count", "2"], null) as string,
    "--once cannot be combined",
  );
  assertStringIncludes(
    parseCliArgs(["--data-dir", "/d", "--count", "0"], null) as string,
    "--count must be",
  );
  assertStringIncludes(
    parseCliArgs(["--data-dir", "/d", "--run-id", "abc"], null) as string,
    "--run-id must be",
  );
  assertStringIncludes(
    parseCliArgs(["--data-dir", "/d", "--timeout", "nope"], null) as string,
    "--timeout must be",
  );
  assertStringIncludes(
    parseCliArgs(
      ["--data-dir", "/d", "--run-id", "1", "--until", "any_failure", "--once"],
      null,
    ) as string,
    "--until cannot be combined",
  );
  assertStringIncludes(
    parseCliArgs(
      ["--data-dir", "/d", "--run-id", "1", "--until", "completed", "--count", "2"],
      null,
    ) as string,
    "--until cannot be combined",
  );
  assertEquals(once.stop, { kind: "count", limit: 1 });
  assertEquals(until.stop, { kind: "until", until: "any_failure", runIds: [10, 20] });
});

Deno.test("cli: --once / --count exits 0 after N matching events, ignoring status heartbeats", async () => {
  const s = createStream({
    token: TOKEN,
    replay: () => Promise.resolve([]),
    lastSeq: () => 0,
    status: () => STATUS,
    heartbeatMs: 25,
    maxClients: 4,
  });
  const l = listenStream(s, 0)!;
  const dir = await dataDir();
  await writeStreamState(dir, { port: l.port, pid: 1, started_at: "x" });
  const t = io();
  try {
    const o = parseCliArgs(["--data-dir", dir, "--once", "--run-id", "42"], null);
    assert(typeof o !== "string");
    const run = runStreamCli(o, t.io);
    await t.until(() => s.clientCount === 1, "connected");
    // Unrelated run id + heartbeat must NOT trigger exit.
    s.publish([ev(1, { run_id: 99 })]);
    await new Promise((r) => setTimeout(r, 60));
    assertEquals(t.out.length, 0);
    // Matching run id triggers immediate exit 0.
    s.publish([ev(2, { run_id: 42, sev: "bad", kind: "finished", text: "finished: failure" })]);
    assertEquals(await run, 0);
    assertEquals(t.out.length, 1);
    assertEquals(t.out[0].split(" ")[0], "#2");
  } finally {
    await l.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("cli: --until any_failure / completed exits on live events and snapshot pre-check", async () => {
  const s = createStream({
    token: TOKEN,
    replay: () => Promise.resolve([]),
    lastSeq: () => 0,
    status: () => STATUS,
    heartbeatMs: 60_000,
    maxClients: 4,
  });
  const l = listenStream(s, 0)!;
  const dir = await dataDir();
  await writeStreamState(dir, { port: l.port, pid: 1, started_at: "x" });
  try {
    // 1. Live: --until any_failure ignores passing jobs and exits 0 on the first failed job.
    {
      const t = io();
      const o = parseCliArgs(
        ["--data-dir", dir, "--run-id", "100,200", "--until", "any_failure"],
        null,
      );
      assert(typeof o !== "string");
      const run = runStreamCli(o, t.io);
      await t.until(() => t.err.some((e) => e.includes("connected")), "connected");
      s.publish([ev(1, { run_id: 100, sev: "ok", kind: "finished", text: "finished: success" })]);
      s.publish([
        ev(2, { run_id: 100, sev: "ok", kind: "run-completed", text: "completed: success" }),
      ]);
      await new Promise((r) => setTimeout(r, 40));
      assertEquals(t.out.length, 0, "run 200 still running and no failure yet");
      s.publish([ev(3, { run_id: 200, sev: "bad", kind: "finished", text: "finished: failure" })]);
      assertEquals(await run, 0);
      assertEquals(t.out.length, 1);
      assertEquals(t.out[0].split(" ")[0], "#3");
    }

    // 2. Live: --until completed waits until ALL watched runs finish.
    {
      const t = io();
      const o = parseCliArgs(
        ["--data-dir", dir, "--run-id", "300,301", "--until", "completed"],
        null,
      );
      assert(typeof o !== "string");
      const run = runStreamCli(o, t.io);
      await t.until(() => t.err.some((e) => e.includes("connected")), "connected");
      s.publish([ev(4, { run_id: 300, sev: "bad", kind: "finished", text: "finished: failure" })]);
      s.publish([
        ev(5, { run_id: 300, sev: "bad", kind: "run-completed", text: "completed: failure" }),
      ]);
      await new Promise((r) => setTimeout(r, 40));
      assertEquals(t.out.length, 0, "run 301 still pending");
      s.publish([
        ev(6, { run_id: 301, sev: "ok", kind: "run-completed", text: "completed: success" }),
      ]);
      assertEquals(await run, 0);
      assertEquals(t.out.length, 1);
      assertEquals(t.out[0].split(" ")[0], "#6");
    }

    // 3. Snapshot pre-check: already-failed run exits 0 immediately without waiting on SSE.
    await Deno.writeTextFile(
      `${dir}/${AGENT_SNAPSHOT_FILE}`,
      JSON.stringify({
        v: 1,
        written_at: new Date(NOW).toISOString(),
        runs: [{
          repo: "Brainwires/rtci",
          run_id: 555,
          workflow: "CI",
          title: "test",
          branch: "master",
          sha: "abc1234",
          event: "push",
          status: "in_progress",
          conclusion: null,
          attempt: 1,
          created_at: null,
          started_at: null,
          completed_at: null,
          html_url: "https://github.com/Brainwires/rtci/actions/runs/555",
        }],
        jobs: [{
          repo: "Brainwires/rtci",
          run_id: 555,
          job_id: 999,
          name: "interop",
          status: "completed",
          conclusion: "failure",
        }],
      }),
    );
    {
      const t = io();
      const o = parseCliArgs(
        ["--data-dir", dir, "--run-id", "555", "--until", "any_failure", "--json"],
        null,
      );
      assert(typeof o !== "string");
      assertEquals(await runStreamCli(o, t.io), 0);
      assertEquals(t.out.length, 1);
      const parsed = JSON.parse(t.out[0]);
      assertEquals(parsed.triggered, "failure");
      assertEquals(parsed.source, "snapshot");
      assertEquals(parsed.runs[0].failed_jobs, ["interop"]);
    }
  } finally {
    await l.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("cli: --timeout exits with code 8 when no matching event arrives", async () => {
  const s = createStream({
    token: TOKEN,
    replay: () => Promise.resolve([]),
    lastSeq: () => 0,
    status: () => STATUS,
    heartbeatMs: 60_000,
    maxClients: 4,
  });
  const l = listenStream(s, 0)!;
  const dir = await dataDir();
  await writeStreamState(dir, { port: l.port, pid: 1, started_at: "x" });
  const t = io();
  try {
    const o = parseCliArgs(["--data-dir", dir, "--once", "--timeout", "80ms"], null);
    assert(typeof o !== "string");
    assertEquals(await runStreamCli(o, t.io), TIMEOUT_EXIT_CODE);
    assertEquals(t.out.length, 0);
    assert(t.err.some((e) => e.includes("timed out")));
  } finally {
    await l.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("B-18: live --until any_failure aligns with snapshot on action_required and single-job cancellation", async () => {
  const s = createStream({
    token: TOKEN,
    replay: () => Promise.resolve([]),
    lastSeq: () => 0,
    status: () => STATUS,
    heartbeatMs: 60_000,
    maxClients: 4,
  });
  const l = listenStream(s, 0)!;
  const dir = await dataDir();
  await writeStreamState(dir, { port: l.port, pid: 1, started_at: "x" });
  try {
    // 1. action_required arrives with sev="warn", kind="finished".
    {
      const t = io();
      const o = parseCliArgs(
        ["--data-dir", dir, "--run-id", "700", "--until", "any_failure"],
        null,
      );
      assert(typeof o !== "string");
      const run = runStreamCli(o, t.io);
      await t.until(() => t.err.some((e) => e.includes("connected")), "connected");
      s.publish([
        ev(1, { run_id: 700, sev: "warn", kind: "finished", text: "finished: action_required" }),
      ]);
      assertEquals(await run, 0);
      assertEquals(t.out.length, 1);
      assertStringIncludes(t.out[0], "action_required");
    }
    // 2. Single-job cancellation arrives with sev="muted", kind="finished", text="finished: cancelled".
    {
      const t = io();
      const o = parseCliArgs(
        ["--data-dir", dir, "--run-id", "701", "--until", "any_failure"],
        null,
      );
      assert(typeof o !== "string");
      const run = runStreamCli(o, t.io);
      await t.until(() => t.err.some((e) => e.includes("connected")), "connected");
      s.publish([
        ev(2, { run_id: 701, sev: "muted", kind: "finished", text: "finished: cancelled" }),
      ]);
      assertEquals(await run, 0);
      assertEquals(t.out.length, 1);
      assertStringIncludes(t.out[0], "cancelled");
    }
  } finally {
    await l.stop();
    await Deno.remove(dir, { recursive: true });
  }
});
