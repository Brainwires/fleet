// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// fleet-hub, the agent side of the protocol (docs/contracts/monitor-agent.md): a join token enrolls
// once and expires, a taken name and a bad key are refused, enrolls are rate-limited; a signed push
// is accepted, and refused for clock skew, a replayed nonce, a bad signature, a revoked or an unknown
// agent; samples outside the time window are dropped; bodies are capped; the machines document says
// who is online; the stream carries the frames. Injected clock, in-memory database.

import { assert, assertEquals, assertNotEquals } from "@std/assert";
import {
  ENROLL_PATH,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  MAX_BODY_BYTES,
  PUSH_PATH,
} from "../monitor/shared/protocol.ts";
import { b64url, fromB64url, generateAgentKeys, signRequest } from "../monitor/shared/sign.ts";
import {
  enroll,
  INFO,
  makeHub,
  push,
  readFrames,
  sample,
  signed,
  T0,
} from "./monitor-hub-helpers.ts";

const JSON_H = { "content-type": "application/json" };

Deno.test("enroll: a token works once, then it is invalid_token like an unknown one", async () => {
  const hub = makeHub();
  try {
    const token = await hub.mint();
    const a = await enroll(hub, "web-1", token);
    assertEquals(a.id, "web-1");
    assertEquals(hub.audit.at(-1)?.action, "enroll");
    // The same token again, for another name.
    const keys = await generateAgentKeys();
    const again = await hub.request("POST", ENROLL_PATH, {
      headers: JSON_H,
      body: JSON.stringify({ token, publicKey: keys.publicKey, name: "web-2", info: INFO }),
    });
    assertEquals(again.status, 401);
    const againBody = await again.json();
    assertEquals(againBody.error, "invalid_token");
    // An unknown token gets the very same answer.
    const unknown = await hub.request("POST", ENROLL_PATH, {
      headers: JSON_H,
      body: JSON.stringify({
        token: `fj_${"b".repeat(43)}`,
        publicKey: keys.publicKey,
        name: "web-2",
        info: INFO,
      }),
    });
    assertEquals(unknown.status, 401);
    assertEquals(await unknown.json(), againBody);
    // Only hashes are stored: the token itself is nowhere in the database.
    const rows = hub.store.db.prepare("SELECT hash FROM join_tokens").all() as { hash: string }[];
    assertEquals(rows.length, 1);
    assertNotEquals(rows[0].hash, token);
    assert(!rows[0].hash.includes(token.slice(3)));
  } finally {
    hub.close();
  }
});

Deno.test("enroll: an expired token is invalid_token; the token's fixed name wins", async () => {
  const hub = makeHub();
  try {
    const token = await hub.mint(null, 600);
    hub.now = T0 + 600_000;
    const keys = await generateAgentKeys();
    const res = await hub.request("POST", ENROLL_PATH, {
      headers: JSON_H,
      body: JSON.stringify({ token, publicKey: keys.publicKey, name: "web-1", info: INFO }),
    });
    assertEquals(res.status, 401);
    assertEquals((await res.json()).error, "invalid_token");
    const fixed = await hub.mint("db-1");
    const a = await enroll(hub, "whatever-i-say", fixed);
    assertEquals(a.id, "db-1");
  } finally {
    hub.close();
  }
});

Deno.test("enroll: name_taken, a bad key, a bad name, a bad body", async () => {
  const hub = makeHub();
  try {
    await enroll(hub, "web-1");
    const keys = await generateAgentKeys();
    const token = await hub.mint();
    const taken = await hub.request("POST", ENROLL_PATH, {
      headers: JSON_H,
      body: JSON.stringify({ token, publicKey: keys.publicKey, name: "web-1", info: INFO }),
    });
    assertEquals(taken.status, 409);
    assertEquals((await taken.json()).error, "name_taken");
    // The token survived the refusal: it is still usable.
    const ok = await enroll(hub, "web-2", token);
    assertEquals(ok.id, "web-2");
    const badKey = await hub.request("POST", ENROLL_PATH, {
      headers: JSON_H,
      body: JSON.stringify({
        token: await hub.mint(),
        publicKey: "AAAA",
        name: "web-3",
        info: INFO,
      }),
    });
    assertEquals(badKey.status, 400);
    assertEquals((await badKey.json()).error, "invalid");
    const badName = await hub.request("POST", ENROLL_PATH, {
      headers: JSON_H,
      body: JSON.stringify({
        token: await hub.mint(),
        publicKey: keys.publicKey,
        name: "-bad name",
        info: INFO,
      }),
    });
    assertEquals(badName.status, 400);
    const notJson = await hub.request("POST", ENROLL_PATH, { headers: JSON_H, body: "{" });
    assertEquals(notJson.status, 400);
    // A revoked id can be enrolled again with a new key.
    assert(hub.store.revoke("web-1", hub.now));
    const back = await enroll(hub, "web-1");
    assertEquals(back.id, "web-1");
    assertEquals(hub.store.agent("web-1")?.revokedAt, null);
  } finally {
    hub.close();
  }
});

Deno.test("enroll: 10 attempts a minute per remote address, then 429 until the window passes", async () => {
  const hub = makeHub();
  try {
    const keys = await generateAgentKeys();
    const attempt = (remote: string) =>
      hub.request("POST", ENROLL_PATH, {
        headers: JSON_H,
        body: JSON.stringify({
          token: `fj_${"c".repeat(43)}`,
          publicKey: keys.publicKey,
          name: "x",
          info: INFO,
        }),
        remote,
      });
    for (let i = 0; i < 10; i++) assertEquals((await attempt("198.51.100.1")).status, 401);
    const limited = await attempt("198.51.100.1");
    assertEquals(limited.status, 429);
    assertEquals((await limited.json()).error, "rate_limited");
    assertEquals((await attempt("198.51.100.2")).status, 401, "another address is not limited");
    hub.now += 60_001;
    assertEquals((await attempt("198.51.100.1")).status, 401, "the window passed");
  } finally {
    hub.close();
  }
});

Deno.test("bodies: over 1 MiB is 413, by the header and by the bytes", async () => {
  const hub = makeHub();
  try {
    const declared = await hub.request("POST", ENROLL_PATH, {
      headers: { ...JSON_H, "content-length": String(MAX_BODY_BYTES + 1) },
      body: "{}",
    });
    assertEquals(declared.status, 413);
    const big = new Uint8Array(MAX_BODY_BYTES + 1).fill(32);
    const streamed = await hub.request("POST", ENROLL_PATH, { headers: JSON_H, body: big });
    assertEquals(streamed.status, 413);
    assertEquals((await streamed.json()).error, "too_large");
  } finally {
    hub.close();
  }
});

Deno.test("push: a signed push is accepted, stored, broadcast; info is kept", async () => {
  const hub = makeHub();
  try {
    const a = await enroll(hub, "web-1");
    const frames: unknown[] = [];
    hub.bus.subscribe((f) => frames.push(f));
    const res = await signed(hub, a, {
      info: { ...INFO, agentVersion: "9.9.9" },
      samples: [sample(T0 - 10_000), sample(T0)],
    });
    assertEquals(res.status, 200);
    assertEquals(await res.json(), { ok: true, pushIntervalS: 10, accepted: 2 });
    assertEquals(hub.store.latestSample("web-1")?.t, T0);
    assertEquals(hub.store.agent("web-1")?.info?.agentVersion, "9.9.9");
    assertEquals(hub.store.agent("web-1")?.lastAt, T0);
    assertEquals((frames[0] as { event: string }).event, "samples");
    // The same samples again (a replayed buffer) are not duplicated.
    assertEquals((await push(hub, a, [sample(T0)])).accepted, 1);
    assertEquals(hub.store.count("samples"), 2);
  } finally {
    hub.close();
  }
});

Deno.test("push: clock skew, replay, bad signature, revoked, unknown, malformed headers", async () => {
  const hub = makeHub();
  try {
    const a = await enroll(hub, "web-1");
    const body = { samples: [sample(T0)] };
    const code = async (res: Response, status: number) => {
      assertEquals(res.status, status);
      return (await res.json()).error;
    };
    assertEquals(await code(await signed(hub, a, body, { time: T0 - 300_001 }), 401), "clock_skew");
    assertEquals(await code(await signed(hub, a, body, { time: T0 + 300_001 }), 401), "clock_skew");
    assertEquals(
      (await signed(hub, a, body, { time: T0 - 299_000 })).status,
      200,
      "inside the window",
    );
    // Replay: the same headers twice.
    let kept: Record<string, string> = {};
    assertEquals((await signed(hub, a, body, { alter: (h) => (kept = { ...h }) })).status, 200);
    const replay = await hub.request("POST", PUSH_PATH, {
      headers: { ...kept, ...JSON_H },
      body: JSON.stringify(body),
    });
    assertEquals(await code(replay, 401), "replay");
    // A bad signature does not burn its nonce: the same nonce verifies afterwards.
    let nonce = "";
    const tampered = await signed(hub, a, body, {
      alter: (h) => {
        nonce = h[HEADER_NONCE];
        const sig = fromB64url(h[HEADER_SIGNATURE])!;
        sig[10] ^= 0x55;
        h[HEADER_SIGNATURE] = b64url(sig);
      },
    });
    assertEquals(await code(tampered, 401), "bad_signature");
    assert(
      hub.store.burnNonce("web-1", nonce, hub.now),
      "the nonce of a bad signature was not burnt",
    );
    // A body altered after signing, and a signature made for another path.
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const h1 = await signRequest(a.id, a.keys.privateKey, "POST", PUSH_PATH, bytes, hub.now);
    const altered = await hub.request("POST", PUSH_PATH, {
      headers: { ...h1, ...JSON_H },
      body: JSON.stringify({ samples: [] }),
    });
    assertEquals(await code(altered, 401), "bad_signature");
    const h2 = await signRequest(a.id, a.keys.privateKey, "POST", ENROLL_PATH, bytes, hub.now);
    const other = await hub.request("POST", PUSH_PATH, {
      headers: { ...h2, ...JSON_H },
      body: bytes,
    });
    assertEquals(await code(other, 401), "bad_signature");
    const missing = await hub.request("POST", PUSH_PATH, {
      headers: JSON_H,
      body: JSON.stringify(body),
    });
    assertEquals(await code(missing, 401), "bad_signature");
    // Unknown and revoked.
    const ghost = { id: "ghost", keys: await generateAgentKeys() };
    assertEquals(await code(await signed(hub, ghost, body), 401), "unknown_agent");
    assert(hub.store.revoke("web-1", hub.now));
    assertEquals(await code(await signed(hub, a, body), 401), "revoked");
    assertEquals(hub.store.agent("web-1")?.publicKey, "", "the key is deleted");
  } finally {
    hub.close();
  }
});

Deno.test("push: samples outside [now - 1 h, now + 5 s] are dropped and counted, not an error", async () => {
  const hub = makeHub();
  try {
    const a = await enroll(hub, "web-1");
    const r = await push(hub, a, [
      sample(T0 - 3_600_001), // too old
      sample(T0 - 3_599_000), // just inside
      sample(T0 + 5_000), // the edge, inside
      sample(T0 + 5_001), // ahead
      sample(T0),
    ]);
    assertEquals(r.accepted, 3);
    assertEquals(hub.store.count("samples"), 3);
    assert(hub.logs.some((l) => l.includes("2 sample(s) outside the time window")));
    // Limits: more than 360 samples, a sample without a time.
    const many = Array.from({ length: 361 }, (_, i) => sample(T0 - i * 1000));
    assertEquals((await signed(hub, a, { samples: many })).status, 400);
    assertEquals((await signed(hub, a, { samples: [{ cpu: {} }] })).status, 400);
    assertEquals((await signed(hub, a, { nope: 1 })).status, 400);
  } finally {
    hub.close();
  }
});

Deno.test("machines: the document has every agent not revoked, online within offlineAfterS", async () => {
  const hub = makeHub({ offlineAfterS: 60 });
  try {
    const a = await enroll(hub, "web-1");
    const b = await enroll(hub, "db-1");
    await push(hub, a, [
      sample(T0, { disk: [{ name: "root", mount: "/", totalGb: 100, freeGb: 7 }] }),
    ]);
    await push(hub, b, [sample(T0)]);
    hub.now = T0 + 59_000;
    await push(hub, a, [sample(hub.now)]);
    hub.now = T0 + 61_000;
    const res = await hub.admin("GET", "/api/telemetry/machines");
    assertEquals(res.status, 200);
    const doc = await res.json();
    assertEquals(doc.at, hub.now);
    assertEquals(
      doc.machines.map((
        m: { id: string; online: boolean; source: string },
      ) => [m.id, m.online, m.source]),
      [
        ["db-1", false, "agent"],
        ["web-1", true, "agent"],
      ],
    );
    assertEquals(doc.machines[1].latest.t, T0 + 59_000);
    assertEquals(doc.machines[1].lastAt, T0 + 59_000);
    assertEquals(doc.machines[1].info.os, INFO.os);
    assertEquals(doc.machines[1].pools, []);
    hub.store.revoke("db-1", hub.now);
    const after = await (await hub.admin("GET", "/api/telemetry/machines")).json();
    assertEquals(after.machines.map((m: { id: string }) => m.id), ["web-1"]);
    // No token, wrong token: 401 with nothing else.
    assertEquals((await hub.request("GET", "/api/telemetry/machines")).status, 401);
    assertEquals(
      (await hub.request("GET", "/api/telemetry/machines", {
        headers: { authorization: `Bearer ${"b".repeat(43)}` },
      })).status,
      401,
    );
  } finally {
    hub.close();
  }
});

Deno.test("stream: machines and alerts at once, a replay for since, then live samples", async () => {
  const hub = makeHub();
  try {
    const a = await enroll(hub, "web-1");
    await push(hub, a, [sample(T0 - 20_000), sample(T0 - 10_000), sample(T0)]);
    const res = await hub.admin("GET", `/api/telemetry/stream?since=${T0 - 15_000}`);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("content-type"), "text/event-stream");
    assertEquals(hub.handler.streams(), 1);
    const framesP = readFrames(res, 4);
    // A live push while the stream is open.
    hub.now = T0 + 10_000;
    await push(hub, a, [sample(T0 + 10_000)]);
    const frames = await framesP;
    assertEquals(frames.map((f) => f.event), ["machines", "samples", "alerts", "samples"]);
    const replay = frames[1].data as { host: string; samples: { t: number }[] };
    assertEquals(replay.host, "web-1");
    assertEquals(replay.samples.map((s) => s.t), [T0 - 10_000, T0]);
    assertEquals((frames[3].data as { samples: { t: number }[] }).samples[0].t, T0 + 10_000);
    assertEquals(hub.handler.streams(), 0, "cancelled streams are released");
  } finally {
    hub.close();
  }
});

Deno.test("history: a known host and a valid range, else 400 / 404", async () => {
  const hub = makeHub();
  try {
    const a = await enroll(hub, "web-1");
    await push(hub, a, [sample(T0 - 30_000), sample(T0 - 20_000), sample(T0 - 10_000)]);
    const res = await hub.admin("GET", "/api/telemetry/history?host=web-1&range=1h");
    assertEquals(res.status, 200);
    const s = await res.json();
    assertEquals([s.host, s.range, s.stepMs, s.t.length], ["web-1", "1h", 10_000, 3]);
    assertEquals(s.cpu, [12.5, 12.5, 12.5]);
    assertEquals(s.disk.root, [40, 40, 40]);
    assertEquals(s.memTotalMb, 16384);
    assertEquals(
      (await hub.admin("GET", "/api/telemetry/history?host=web-1&range=2h")).status,
      400,
    );
    assertEquals(
      (await hub.admin("GET", "/api/telemetry/history?host=nobody&range=1h")).status,
      404,
    );
  } finally {
    hub.close();
  }
});
