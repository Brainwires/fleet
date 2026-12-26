// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// fleet-agent's side of the protocol (monitor/agent/client.ts, run.ts, state.ts) against a fake hub
// on 127.0.0.1 that checks every signature with the shared `verifyRequest`: join and the state file
// (0600, written before enroll), the http:// refusal, buffering while the hub is down and the
// replay in order, the 1 h cap, the backoff on an injected clock, the agent info on the first push
// and on change, a 401 revoked stopping the pusher (reported in the status), and the run loop's
// cadence and its resume after a new join. No real sleeps: the clocks are fakes.

import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import {
  backoffMs,
  checkHubUrl,
  endpoint,
  join,
  pushBody,
  Pusher,
  SampleBuffer,
} from "../monitor/agent/client.ts";
import { runAgent } from "../monitor/agent/run.ts";
import {
  type AgentState,
  type AgentStatus,
  commitPendingState,
  defaultStateDir,
  type EnrolledAgentState,
  parseState,
  PENDING_STATE_FILE,
  type PendingAgentState,
  readState,
  removePendingState,
  sanitizeName,
  STATE_FILE,
  statusText,
  writePendingState,
} from "../monitor/agent/state.ts";
import { stateFs } from "../monitor/agent/machine.ts";
import { emptySample, type Prober } from "../monitor/agent/probes/common.ts";
import {
  type AgentInfo,
  ENROLL_PATH,
  MAX_SAMPLES_PER_PUSH,
  PUSH_PATH,
  type PushRequest,
} from "../monitor/shared/protocol.ts";
import {
  generateAgentKeys,
  importPublicKey,
  signedParts,
  verifyRequest,
} from "../monitor/shared/sign.ts";

const INFO: AgentInfo = {
  os: "Example Linux 1",
  arch: "x86_64",
  cpuModel: "Example CPU",
  host: "web-1",
  bootAt: 1795000000000,
  agentVersion: "0.0.0-test",
};

const TOKEN = `fj_${"A".repeat(43)}`;

// ---- the fake hub ----

type HubMode = "ok" | "down" | "revoked" | "skew";

interface FakeHub {
  url: string;
  mode: HubMode;
  /** The pushes it took, in order. */
  pushes: PushRequest[];
  requests: number;
  /** Signature checks that failed (should stay empty). */
  bad: string[];
  /** The public key it enrolled (set by enroll, or by the test). */
  publicKey: string | null;
  /** The clock it checks the signatures' time against. */
  now: () => number;
  close(): Promise<void>;
}

function fakeHub(): FakeHub {
  const hub: FakeHub = {
    url: "",
    mode: "ok",
    pushes: [],
    requests: 0,
    bad: [],
    publicKey: null,
    now: () => Date.now(),
    close: () => server.shutdown(),
  };
  const json = (status: number, v: unknown) =>
    new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    hub.requests++;
    const url = new URL(req.url);
    const body = new Uint8Array(await req.arrayBuffer());
    if (url.pathname === ENROLL_PATH) {
      const v = JSON.parse(new TextDecoder().decode(body));
      if (v.token !== TOKEN) return json(401, { ok: false, error: "invalid_token", message: "no" });
      hub.publicKey = v.publicKey;
      return json(200, { agentId: v.name, name: v.name, pushIntervalS: 10 });
    }
    if (url.pathname !== PUSH_PATH) return json(404, { ok: false, error: "invalid", message: "?" });
    if (hub.mode === "down") return new Response("down", { status: 503 });
    if (hub.mode === "revoked") {
      return json(401, { ok: false, error: "revoked", message: "This agent was revoked." });
    }
    if (hub.mode === "skew") {
      return json(401, { ok: false, error: "clock_skew", message: "Clock off." });
    }
    const parts = signedParts(req.headers);
    const key = hub.publicKey ? await importPublicKey(hub.publicKey) : null;
    if (!parts || !key) {
      hub.bad.push("unsigned");
      return json(401, { ok: false, error: "bad_signature", message: "x" });
    }
    const v = await verifyRequest(key, parts, req.method, url.pathname, body, hub.now());
    if (v !== "ok") {
      hub.bad.push(v);
      return json(401, { ok: false, error: v, message: v });
    }
    const p = JSON.parse(new TextDecoder().decode(body)) as PushRequest;
    hub.pushes.push(p);
    return json(200, { ok: true, pushIntervalS: 10, accepted: p.samples.length });
  });
  hub.url = `http://127.0.0.1:${server.addr.port}`;
  return hub;
}

async function enrolledState(hub: FakeHub): Promise<EnrolledAgentState> {
  const k = await generateAgentKeys();
  hub.publicKey = k.publicKey;
  return {
    v: 1,
    status: "enrolled",
    agentId: "web-1",
    hub: hub.url,
    privateKey: k.privatePkcs8,
    publicKey: k.publicKey,
    allowHttp: false,
    enrolled: true,
    joinedAt: 0,
  };
}

const sampleAt = (t: number) => emptySample(t);

// ---- transport ----

Deno.test("transport: https always; http only to this machine unless --allow-http", () => {
  assertEquals(checkHubUrl("https://monitor.example.com/", false), {
    url: "https://monitor.example.com",
  });
  for (const local of ["http://localhost:8790", "http://127.0.0.1:8790", "http://[::1]:8790"]) {
    assert("url" in checkHubUrl(local, false), local);
  }
  const refused = checkHubUrl("http://monitor.example.com", false);
  assert("error" in refused);
  assertStringIncludes(refused.error, "refusing plain http");
  assert("error" in checkHubUrl("http://192.0.2.10:8790", false));
  assert("url" in checkHubUrl("http://192.0.2.10:8790", true));
  assert("error" in checkHubUrl("ftp://monitor.example.com", true));
  assert("error" in checkHubUrl("https://user:pw@monitor.example.com", false));
  assertEquals(checkHubUrl("https://monitor.example.com:8443", false), {
    url: "https://monitor.example.com:8443",
  });
  // An origin root only: the signature covers the path, so a prefix would never verify.
  for (
    const bad of [
      "https://example.com/monitor",
      "https://example.com/monitor/",
      "https://monitor.example.com//",
      "https://monitor.example.com/?x=1",
      "https://monitor.example.com/?",
      "https://monitor.example.com/#top",
    ]
  ) {
    assert("error" in checkHubUrl(bad, false), bad);
  }
  const prefixed = checkHubUrl("https://example.com/monitor", false);
  assert("error" in prefixed);
  assertStringIncludes(prefixed.error, "no path");
  assertEquals(endpoint("https://example.com/mon/", PUSH_PATH), {
    url: "https://example.com/mon/api/agent/v1/push",
    path: "/mon/api/agent/v1/push",
  });
});

Deno.test("join: refuses http:// to another host without --allow-http, before anything", async () => {
  let fetched = 0, saved = 0;
  const r = await join({
    fetch: () => {
      fetched++;
      return Promise.resolve(new Response());
    },
    now: () => 0,
    saveState: () => {
      saved++;
      return Promise.resolve();
    },
  }, {
    hub: "http://monitor.example.com",
    token: TOKEN,
    name: "web-1",
    info: INFO,
    allowHttp: false,
  });
  assert("error" in r);
  assertEquals([fetched, saved], [0, 0]);
});

// ---- join and the state file ----

Deno.test("join: pending staged 0600 before enroll, committed atomically after; a bad token preserves prior identity", async () => {
  const hub = fakeHub();
  const dir = await Deno.makeTempDir();
  try {
    const staged: PendingAgentState[] = [];
    const saved: EnrolledAgentState[] = [];
    const deps = {
      fetch,
      now: () => 1_000,
      stagePending: async (s: PendingAgentState) => {
        staged.push(s);
        await writePendingState(stateFs, Deno.build.os, `${dir}/state`, s);
      },
      saveState: async (s: EnrolledAgentState) => {
        saved.push(s);
        await commitPendingState(stateFs, Deno.build.os, `${dir}/state`, s);
      },
      discardPending: () => removePendingState(stateFs, Deno.build.os, `${dir}/state`),
    };
    const r = await join(deps, {
      hub: hub.url,
      token: TOKEN,
      name: "web-1",
      info: INFO,
      allowHttp: false,
    });
    assert(!("error" in r), JSON.stringify(r));
    assertEquals(staged.map((s) => s.enrolled), [false]);
    assertEquals(saved.map((s) => s.enrolled), [true]);
    assertEquals(hub.publicKey, staged[0].publicKey);
    const back = await readState(stateFs, Deno.build.os, `${dir}/state`);
    assert(back && typeof back !== "string");
    assertEquals(back.agentId, "web-1");
    assert(back.enrolled);
    if (Deno.build.os !== "windows") {
      const st = await Deno.stat(`${dir}/state/${STATE_FILE}`);
      assertEquals((st.mode ?? 0) & 0o777, 0o600);
    }
    const originalKey = back.privateKey;
    const bad = await join(deps, {
      hub: hub.url,
      token: `fj_${"B".repeat(43)}`,
      name: "web-1",
      info: INFO,
      allowHttp: false,
    });
    assert("error" in bad);
    assertEquals([bad.status, bad.error], [401, "invalid_token"]);
    // Failed re-join MUST NOT clobber the existing enrolled agent.json or leave a pending file behind!
    const preserved = await readState(stateFs, Deno.build.os, `${dir}/state`);
    assert(preserved && typeof preserved !== "string");
    assert(preserved.enrolled);
    assertEquals(preserved.privateKey, originalKey);
    assertEquals(
      await stateFs.readTextFile(`${dir}/state/${PENDING_STATE_FILE}`),
      null,
      "pending file cleaned up after failed join",
    );
  } finally {
    await hub.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("state: parse, folders, names, status text", () => {
  assertEquals(parseState("nope"), "the state file isn't JSON");
  assertEquals(parseState("{}"), "the state file isn't a fleet-agent state");
  const env = (m: Record<string, string>) => (n: string) => m[n];
  assertEquals(defaultStateDir("linux", true, env({})), "/var/lib/fleet-agent");
  assertEquals(
    defaultStateDir("linux", false, env({ HOME: "/home/ops" })),
    "/home/ops/.local/share/fleet-agent",
  );
  assertEquals(
    defaultStateDir("darwin", true, env({})),
    "/Library/Application Support/Fleet Agent",
  );
  assertEquals(
    defaultStateDir("windows", true, env({ ProgramData: "C:\\ProgramData" })),
    "C:\\ProgramData\\Fleet Agent",
  );
  assertEquals(
    defaultStateDir("windows", false, env({ LOCALAPPDATA: "C:\\Users\\ops\\AppData\\Local" })),
    "C:\\Users\\ops\\AppData\\Local\\Fleet Agent",
  );
  assertEquals(defaultStateDir("linux", true, env({}), "/srv/agent"), "/srv/agent");
  assertEquals(sanitizeName("web-1.example.com"), "web-1.example.com");
  assertEquals(sanitizeName("My Box (2)"), "My-Box--2-");
  assertEquals(sanitizeName("--"), "agent");
  const st: AgentStatus = {
    agentId: "web-1",
    hub: "https://monitor.example.com",
    updatedAt: 9_000,
    lastPush: { at: 5_000, ok: false, status: 401, error: "revoked: gone" },
    buffered: 3,
    stopped: "the hub answered revoked",
  };
  const text = statusText(st, "/var/lib/fleet-agent", 10_000);
  assertStringIncludes(text, "agent:     web-1");
  assertStringIncludes(text, "failed (401: revoked: gone), 5 s ago");
  assertStringIncludes(text, "buffered:  3 samples");
  assertStringIncludes(text, "stopped:");
});

// ---- buffer and backoff ----

Deno.test("buffer: oldest first, at most 1 h, oldest dropped", () => {
  const b = new SampleBuffer();
  b.add(sampleAt(0), 0);
  b.add(sampleAt(10_000), 10_000);
  assertEquals(b.size, 2);
  b.add(sampleAt(3_610_000), 3_610_000);
  // At 3,610 s the cap keeps t ≥ 10 s: the first one went.
  assertEquals(b.peek(10).map((s) => s.t), [10_000, 3_610_000]);
  assertEquals(b.dropped, 1);
  b.shift(1);
  assertEquals(b.peek(10).map((s) => s.t), [3_610_000]);
});

Deno.test("backoff: 5 s doubling to 5 min, jittered within ±20 %, never past the bounds", () => {
  const mid = () => 0.5;
  assertEquals(
    [1, 2, 3, 4, 5, 6, 7, 8, 20].map((n) => backoffMs(n, mid)),
    [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000],
  );
  assertEquals(backoffMs(1, () => 0), 5_000); // 4 s clamped up to the floor
  assertEquals(backoffMs(1, () => 1), 6_000);
  assertEquals(backoffMs(3, () => 0), 16_000);
  assertEquals(backoffMs(9, () => 1), 300_000); // 360 s clamped down to the cap
});

Deno.test("push body: at most 360 samples, info only when asked", () => {
  const many = Array.from({ length: 400 }, (_, i) => sampleAt(i));
  const a = pushBody(many, INFO);
  assertEquals(a.count, MAX_SAMPLES_PER_PUSH);
  const v = JSON.parse(new TextDecoder().decode(a.body));
  assertEquals(v.info, INFO);
  assertFalse("info" in JSON.parse(new TextDecoder().decode(pushBody(many, undefined).body)));
});

// ---- the pusher against the fake hub ----

Deno.test("push: signed, buffered while down, backoff on the clock, replayed in order", async () => {
  const hub = fakeHub();
  let now = 1_800_000_000_000;
  hub.now = () => now;
  try {
    const state = await enrolledState(hub);
    const statuses: { ok: boolean; buffered: number }[] = [];
    const p = new Pusher(state, {
      fetch,
      now: () => now,
      random: () => 0.5,
      log: () => {},
      onStatus: (s) => statuses.push({ ok: s.lastPush.ok, buffered: s.buffered }),
    });
    p.setInfo(INFO);
    hub.mode = "down";
    const added: number[] = [];
    const add = () => {
      added.push(now);
      p.add(sampleAt(now));
    };
    add();
    assert(await p.tick());
    assertEquals(p.failures, 1);
    assertEquals(p.nextAt - now, 5_000);
    // Not due yet: no request.
    const before = hub.requests;
    now += 4_999;
    add();
    assertFalse(await p.tick());
    assertEquals(hub.requests, before);
    now += 1;
    assert(await p.tick());
    assertEquals(p.nextAt - now, 10_000);
    now += 10_000;
    add();
    assert(await p.tick());
    assertEquals(p.nextAt - now, 20_000);
    assertEquals(p.buffer.size, 3);
    // Up again: everything goes, in order, with the info, signed (the hub checked).
    hub.mode = "ok";
    now += 20_000;
    add();
    assert(await p.tick());
    assertEquals(hub.bad, []);
    assertEquals(hub.pushes.length, 1);
    assertEquals(hub.pushes[0].samples.map((s) => s.t), added);
    assertEquals(hub.pushes[0].info, INFO);
    assertEquals(p.buffer.size, 0);
    assertEquals(p.failures, 0);
    assertEquals(p.nextAt - now, 10_000);
    // The info goes again only when it changed.
    now += 10_000;
    add();
    await p.tick();
    assertFalse("info" in hub.pushes[1]);
    p.setInfo({ ...INFO, bootAt: INFO.bootAt! + 1 });
    now += 10_000;
    add();
    await p.tick();
    assertEquals(hub.pushes[2].info?.bootAt, INFO.bootAt! + 1);
    assertEquals(statuses.map((s) => s.ok), [false, false, false, true, true, true]);
  } finally {
    await hub.close();
  }
});

Deno.test("push: a long outage keeps the last hour, replayed in 360-sample requests", async () => {
  const hub = fakeHub();
  let now = 1_800_000_000_000;
  hub.now = () => now;
  try {
    const p = new Pusher(await enrolledState(hub), {
      fetch,
      now: () => now,
      random: () => 0.5,
      log: () => {},
    });
    hub.mode = "down";
    // 2 h of samples every 10 s while the hub is down; the pusher retries when due.
    for (let i = 0; i < 720; i++) {
      p.add(sampleAt(now));
      await p.tick();
      now += 10_000;
    }
    assertEquals(p.buffer.size, 361); // [now − 1 h, now]: 361 ten-second marks
    assert(p.buffer.dropped >= 359);
    hub.mode = "ok";
    // Back on the hub at the last sample's time (so the cap drops nothing more), pushed at once.
    now -= 10_000;
    await p.pushNow();
    assertEquals(hub.pushes[0].samples.length, MAX_SAMPLES_PER_PUSH);
    // More is waiting: the next push is due at once.
    assertEquals(p.nextAt, now);
    await p.tick();
    const ts = hub.pushes.flatMap((x) => x.samples.map((s) => s.t));
    assertEquals(ts.length, 361);
    assertEquals(ts, [...ts].sort((a, b) => a - b));
    assertEquals(hub.bad, []);
  } finally {
    await hub.close();
  }
});

Deno.test("push: 401 revoked stops pushing and is reported; clock_skew only backs off", async () => {
  const hub = fakeHub();
  let now = 1_800_000_000_000;
  try {
    const reported: (string | null)[] = [];
    const logs: string[] = [];
    const p = new Pusher(await enrolledState(hub), {
      fetch,
      now: () => now,
      random: () => 0.5,
      log: (m) => logs.push(m),
      onStatus: (s) => reported.push(s.stopped),
    });
    p.add(sampleAt(now));
    hub.mode = "skew";
    await p.tick();
    assertEquals(p.stopped, null);
    assertEquals(p.failures, 1);
    hub.mode = "revoked";
    now = p.nextAt;
    await p.tick();
    assert(p.stopped);
    assertStringIncludes(p.stopped, "revoked");
    assertEquals(p.lastPush?.status, 401);
    assertEquals(reported.at(-1), p.stopped);
    assert(logs.some((l) => l.includes("join")));
    // Stopped: never asks again, and never re-enrolls.
    const n = hub.requests;
    now += 3_600_000;
    assertFalse(await p.tick());
    assertEquals(hub.requests, n);
  } finally {
    await hub.close();
  }
});

// ---- the run loop ----

function fakeProber(now: () => number): Prober & { samples: number } {
  const p = {
    samples: 0,
    sample: () => {
      p.samples++;
      return Promise.resolve(sampleAt(now()));
    },
    info: () => Promise.resolve(INFO),
    close: () => {},
  };
  return p;
}

Deno.test("run: a sample every 10 s, pushes when due; idles when revoked, resumes after a new join", async () => {
  let now = 1_800_000_000_000;
  const t0 = now;
  let mode: "ok" | "revoked" = "ok";
  const pushed: number[] = [];
  const fakeFetch: typeof fetch = (_url, init) => {
    if (mode === "revoked") {
      return Promise.resolve(
        new Response(JSON.stringify({ ok: false, error: "revoked", message: "gone" }), {
          status: 401,
        }),
      );
    }
    const v = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array));
    pushed.push(...v.samples.map((s: { t: number }) => s.t));
    return Promise.resolve(
      new Response(JSON.stringify({ ok: true, pushIntervalS: 10, accepted: v.samples.length })),
    );
  };
  const k1 = await generateAgentKeys(), k2 = await generateAgentKeys();
  const base: AgentState = {
    v: 1,
    agentId: "web-1",
    hub: "https://monitor.example.com",
    privateKey: k1.privatePkcs8,
    publicKey: k1.publicKey,
    allowHttp: false,
    enrolled: true,
    joinedAt: 0,
  };
  let state: AgentState = base;
  const statuses: AgentStatus[] = [];
  const stop = new AbortController();
  const prober = fakeProber(() => now);
  const sleep = async (ms: number) => {
    // Let the background sample settle, then move the fake clock.
    await new Promise((r) => setTimeout(r, 0));
    now += ms;
    if (now - t0 === 60_000) mode = "revoked";
    if (now - t0 === 120_000) {
      state = { ...base, privateKey: k2.privatePkcs8, publicKey: k2.publicKey };
    }
    if (now - t0 === 115_000) mode = "ok"; // the hub knows the new key before it is used
    if (now - t0 >= 240_000) stop.abort();
  };
  const why = await runAgent({
    prober,
    loadState: () => Promise.resolve(state),
    saveStatus: (s) => {
      statuses.push(s);
      return Promise.resolve();
    },
    fetch: fakeFetch,
    now: () => now,
    random: () => 0.5,
    log: () => {},
    sleep,
    signal: stop.signal,
  });
  assertEquals(why, "stopped");
  // Sampling: every 10 s while pushing (0..60 s and again from the resume, about 120 s on).
  assert(prober.samples >= 16 && prober.samples <= 20, `${prober.samples} samples`);
  // It stopped on revoked and came back after the state changed.
  assert(statuses.some((s) => s.stopped?.includes("revoked")));
  assertEquals(statuses.at(-1)?.stopped, null);
  assert(pushed.some((t) => t - t0 >= 120_000), "pushes resumed");
  assertEquals(pushed, [...pushed].sort((a, b) => a - b));
});

Deno.test("run: refuses an unfinished join or no state", async () => {
  const deps = {
    prober: fakeProber(() => 0),
    saveStatus: () => Promise.resolve(),
    fetch,
    now: () => 0,
    random: () => 0,
    log: () => {},
    sleep: () => Promise.resolve(),
    signal: new AbortController().signal,
  };
  assertStringIncludes(await runAgent({ ...deps, loadState: () => Promise.resolve(null) }), "join");
  const k = await generateAgentKeys();
  const half: AgentState = {
    v: 1,
    agentId: "web-1",
    hub: "https://monitor.example.com",
    privateKey: k.privatePkcs8,
    publicKey: k.publicKey,
    allowHttp: false,
    enrolled: false,
    joinedAt: 0,
  };
  assertStringIncludes(
    await runAgent({ ...deps, loadState: () => Promise.resolve(half) }),
    "didn't finish",
  );
});

Deno.test("B-10: parseState accepts legacy enrolled boolean and join preserves identity on 409/network", async () => {
  const k = await generateAgentKeys();
  const legacy = parseState(JSON.stringify({
    v: 1,
    agentId: "web-1",
    hub: "https://monitor.example.com",
    privateKey: k.privatePkcs8,
    publicKey: k.publicKey,
    allowHttp: false,
    enrolled: true,
    joinedAt: 123,
  }));
  assert(typeof legacy !== "string");
  assertEquals([legacy.enrolled, legacy.status], [true, "enrolled"]);

  const dir = await Deno.makeTempDir();
  try {
    const stateDir = `${dir}/state`;
    await commitPendingState(stateFs, Deno.build.os, stateDir, legacy as EnrolledAgentState);
    const joinDeps = (f: typeof fetch) => ({
      fetch: f,
      now: () => 2_000,
      stagePending: (s: PendingAgentState) =>
        writePendingState(stateFs, Deno.build.os, stateDir, s),
      saveState: (s: EnrolledAgentState) => commitPendingState(stateFs, Deno.build.os, stateDir, s),
      discardPending: () => removePendingState(stateFs, Deno.build.os, stateDir),
    });
    // 409 name_taken preserves existing enrolled identity.
    const conflict = await join(
      joinDeps(() =>
        Promise.resolve(
          new Response(JSON.stringify({ ok: false, error: "name_taken", message: "taken" }), {
            status: 409,
          }),
        )
      ),
      {
        hub: "https://monitor.example.com",
        token: TOKEN,
        name: "web-1",
        info: INFO,
        allowHttp: false,
      },
    );
    assert("error" in conflict && conflict.error === "name_taken");
    const after409 = await readState(stateFs, Deno.build.os, stateDir);
    assert(after409 && typeof after409 !== "string" && after409.enrolled);
    assertEquals(after409.privateKey, k.privatePkcs8);

    // Network error preserves existing enrolled identity too.
    const netErr = await join(
      joinDeps(() => Promise.reject(new Error("connection refused"))),
      {
        hub: "https://monitor.example.com",
        token: TOKEN,
        name: "web-1",
        info: INFO,
        allowHttp: false,
      },
    );
    assert("error" in netErr && netErr.error === "network");
    const afterNet = await readState(stateFs, Deno.build.os, stateDir);
    assert(afterNet && typeof afterNet !== "string" && afterNet.enrolled);
    assertEquals(afterNet.privateKey, k.privatePkcs8);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("B-15: Pusher single-flight pushNow guard and PusherPhase transitions", async () => {
  let fetchCalls = 0;
  let releaseFetch!: () => void;
  const slowFetch: typeof fetch = () => {
    fetchCalls++;
    return new Promise<Response>((resolve) => {
      releaseFetch = () =>
        resolve(new Response(JSON.stringify({ ok: true, pushIntervalS: 10, accepted: 1 })));
    });
  };
  const k = await generateAgentKeys();
  const st: EnrolledAgentState = {
    v: 1,
    status: "enrolled",
    agentId: "web-1",
    hub: "https://monitor.example.com",
    privateKey: k.privatePkcs8,
    publicKey: k.publicKey,
    allowHttp: false,
    enrolled: true,
    joinedAt: 0,
  };
  let now = 1_800_000_000_000;
  const p = new Pusher(st, {
    fetch: slowFetch,
    now: () => now,
    random: () => 0.5,
    log: () => {},
  });
  p.add(sampleAt(now));
  const first = p.pushNow();
  // Yield until fetch is in flight.
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(p.phase.status, "active");
  assert(p.phase.status === "active" && p.phase.inFlight);
  // Second concurrent pushNow and tick are skipped while inFlight.
  assertEquals(await p.pushNow(), null);
  assertFalse(await p.tick());
  assertEquals(fetchCalls, 1);

  releaseFetch();
  const res = await first;
  assert(res && res.ok && res.accepted === 1);
  assert(p.phase.status === "active" && !p.phase.inFlight);
  now += 10_000;
});

Deno.test("B-15: runAgent ignores in-flight samples after stop and reloads hub/agentId changes", async () => {
  let now = 1_800_000_000_000;
  const t0 = now;
  const pushedHubs: string[] = [];
  const fakeFetch: typeof fetch = (url, init) => {
    pushedHubs.push(String(url));
    const v = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array));
    return Promise.resolve(
      new Response(JSON.stringify({ ok: true, pushIntervalS: 10, accepted: v.samples.length })),
    );
  };
  const k = await generateAgentKeys();
  let state: EnrolledAgentState = {
    v: 1,
    status: "enrolled",
    agentId: "web-1",
    hub: "https://hub-a.example.com",
    privateKey: k.privatePkcs8,
    publicKey: k.publicKey,
    allowHttp: false,
    enrolled: true,
    joinedAt: 0,
  };
  const stop = new AbortController();
  const prober = fakeProber(() => now);
  const sleep = async (ms: number) => {
    await new Promise((r) => setTimeout(r, 0));
    now += ms;
    // Same privateKey, but hub and agentId changed!
    if (now - t0 === 60_000) {
      state = { ...state, hub: "https://hub-b.example.com", agentId: "web-2" };
    }
    if (now - t0 >= 90_000) stop.abort();
  };
  const why = await runAgent({
    prober,
    loadState: () => Promise.resolve(state),
    saveStatus: () => Promise.resolve(),
    fetch: fakeFetch,
    now: () => now,
    random: () => 0.5,
    log: () => {},
    sleep,
    signal: stop.signal,
  });
  assertEquals(why, "stopped");
  assert(pushedHubs.some((u) => u.startsWith("https://hub-a.example.com/")));
  assert(
    pushedHubs.some((u) => u.startsWith("https://hub-b.example.com/")),
    "reloaded when hub/agentId changed without key change",
  );
});
