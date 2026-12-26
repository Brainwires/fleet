// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// fleet-hub's admin API (docs/contracts/monitor-api.md): the bearer admin token compared in constant
// time, 401 before anything else; health without a token; join tokens minted with the three join
// lines and audited without the token; agents listed without their keys and revoked; alerts listed
// and acknowledged; silences; the effective rules; the config check; the install scripts; and the
// hub as main.ts wires it, started on a loopback port and shut down.

import { assert, assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import { JOIN_TOKEN } from "../monitor/shared/protocol.ts";
import { openStore, parseArgs, parseTtl, restrictDbFiles, startHub } from "../monitor/hub/main.ts";
import { timingSafeEqual } from "../monitor/hub/server.ts";
import { ADMIN_TOKEN, enroll, makeHub, ORIGIN, push, sample, T0 } from "./monitor-hub-helpers.ts";

Deno.test("admin auth: constant-time compare; 401 without, with a wrong, or with no configured token", async () => {
  assert(timingSafeEqual("abc", "abc"));
  assert(!timingSafeEqual("abc", "abd"));
  assert(!timingSafeEqual("abc", "abcd"));
  assert(!timingSafeEqual("", "a"));
  assert(timingSafeEqual("", ""));
  const hub = makeHub();
  try {
    for (
      const path of ["/api/monitor/v1/agents", "/api/monitor/v1/rules", "/api/telemetry/machines"]
    ) {
      assertEquals((await hub.request("GET", path)).status, 401, path);
      assertEquals(
        (await hub.request("GET", path, { headers: { authorization: `Bearer ${"b".repeat(43)}` } }))
          .status,
        401,
      );
      assertEquals(
        (await hub.request("GET", path, { headers: { authorization: `Bearer ${ADMIN_TOKEN}x` } }))
          .status,
        401,
      );
      assertEquals(
        (await hub.request("GET", path, { headers: { authorization: `Basic ${ADMIN_TOKEN}` } }))
          .status,
        401,
      );
      assertEquals(
        (await hub.request("GET", path, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }))
          .status,
        200,
      );
    }
    const r = await hub.request("GET", "/api/monitor/v1/agents");
    assertEquals(await r.json(), {
      ok: false,
      error: "unauthorized",
      message: "a valid admin token is required",
    });
    // No token file yet: nobody gets in, health still answers.
    hub.adminToken = null;
    assertEquals((await hub.admin("GET", "/api/monitor/v1/agents")).status, 401);
    const health = await hub.request("GET", "/api/monitor/v1/health");
    assertEquals(health.status, 200);
    assertEquals(await health.json(), { ok: true, version: "0.0.0-test" });
    assertEquals((await hub.request("GET", "/nope")).status, 404);
    assertEquals(
      (await hub.request("POST", "/api/monitor/v1/health")).status,
      401,
      "only GET health is open",
    );
  } finally {
    hub.close();
  }
});

Deno.test("join tokens: minted with the join lines, audited without the token, validated", async () => {
  const hub = makeHub();
  try {
    const res = await hub.admin("POST", "/api/monitor/v1/join-tokens", {
      ttlS: 600,
      name: "web-1",
    });
    assertEquals(res.status, 200);
    const b = await res.json();
    assertMatch(b.token, JOIN_TOKEN);
    assertEquals([b.expiresAt, b.name], [T0 + 600_000, "web-1"]);
    assertEquals(
      b.commands.sh,
      `curl -fsSL ${ORIGIN}/install.sh | sudo sh -s -- --hub ${ORIGIN} --join ${b.token}`,
    );
    assertEquals(
      b.commands.powershell,
      `iwr -useb ${ORIGIN}/install.ps1 | iex; Install-FleetAgent -Hub ${ORIGIN} -Join ${b.token}`,
    );
    assertStringIncludes(
      b.commands.docker,
      `ghcr.io/brainwires/fleet-agent:0.0.0-test --root /host --hub ${ORIGIN} --join ${b.token}`,
    );
    assertStringIncludes(b.commands.docker, "--pid host --network host -v /:/host:ro");
    const audit = hub.audit.at(-1)!;
    assertEquals([audit.action, audit.actor, audit.name], ["join-token", "admin", "web-1"]);
    assert(!JSON.stringify(hub.audit).includes(b.token));
    assert(!hub.logs.join("\n").includes(b.token));
    // It enrolls (as web-1, whatever the agent says).
    const a = await enroll(hub, "other", b.token);
    assertEquals(a.id, "web-1");
    // Defaults and refusals.
    const dflt = await (await hub.admin("POST", "/api/monitor/v1/join-tokens", {})).json();
    assertEquals([dflt.expiresAt, dflt.name], [T0 + 3_600_000, null]);
    assertEquals(
      (await hub.admin("POST", "/api/monitor/v1/join-tokens", { ttlS: 30 })).status,
      400,
    );
    assertEquals(
      (await hub.admin("POST", "/api/monitor/v1/join-tokens", { ttlS: 86_401 })).status,
      400,
    );
    assertEquals((await hub.admin("POST", "/api/monitor/v1/join-tokens", { ttl: 60 })).status, 400);
    assertEquals(
      (await hub.admin("POST", "/api/monitor/v1/join-tokens", { name: "bad name" })).status,
      400,
    );
    const actor = await hub.request("POST", "/api/monitor/v1/join-tokens", {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "fleet-actor": "fleet-jo" },
      body: "{}",
    });
    assertEquals(actor.status, 200);
    assertEquals(hub.audit.at(-1)!.actor, "fleet-jo");
  } finally {
    hub.close();
  }
});

Deno.test("agents: listed without keys, revoked with an audit line", async () => {
  const hub = makeHub();
  try {
    const a = await enroll(hub, "web-1");
    await enroll(hub, "db-1");
    await push(hub, a, [sample(T0)]);
    hub.now = T0 + 30_000;
    const list = await (await hub.admin("GET", "/api/monitor/v1/agents")).json();
    assertEquals(
      list.agents.map((
        x: { id: string; online: boolean; version: string },
      ) => [x.id, x.online, x.version]),
      [
        ["db-1", true, "0.0.0-test"],
        ["web-1", true, "0.0.0-test"],
      ],
    );
    assertEquals(Object.keys(list.agents[0]).sort(), [
      "enrolledAt",
      "id",
      "info",
      "lastAt",
      "name",
      "online",
      "revokedAt",
      "version",
    ]);
    assert(!JSON.stringify(list).includes(a.keys.publicKey));
    const del = await hub.request("DELETE", "/api/monitor/v1/agents/db-1", {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "fleet-actor": "fleet-jo" },
    });
    assertEquals(del.status, 200);
    const body = await del.json();
    assertEquals([body.ok, body.id, body.changed, body.revokedAt], [true, "db-1", true, hub.now]);
    assertEquals(hub.audit.at(-1), {
      at: hub.now,
      actor: "fleet-jo",
      action: "revoke",
      agent: "db-1",
    });
    const again = await (await hub.admin("DELETE", "/api/monitor/v1/agents/db-1")).json();
    assertEquals(again.changed, false);
    assertEquals((await hub.admin("DELETE", "/api/monitor/v1/agents/nobody")).status, 404);
    const after = await (await hub.admin("GET", "/api/monitor/v1/agents")).json();
    assertEquals(after.agents[0].online, false);
    assertEquals(after.agents[0].revokedAt, hub.now);
  } finally {
    hub.close();
  }
});

Deno.test("alerts and silences through the API", async () => {
  const hub = makeHub({}, [
    {
      id: "cpu",
      kind: "threshold",
      metric: "cpu.pct",
      op: ">",
      value: 50,
      forS: 0,
      hosts: ["*"],
      severity: "warning",
      channels: [],
      renotifyS: null,
    },
  ]);
  try {
    const a = await enroll(hub, "web-1");
    const frames: string[] = [];
    hub.bus.subscribe((f) => frames.push(f.event));
    await push(hub, a, [sample(T0, { cpu: { pct: 90, cores: [90], load: null } })]);
    assert(frames.includes("alerts"), "the stream is told of the new alert");
    const firing = await (await hub.admin("GET", "/api/monitor/v1/alerts")).json();
    assertEquals(firing.alerts.length, 1);
    const id = firing.alerts[0].id;
    assertEquals([firing.alerts[0].state, firing.alerts[0].silenced, firing.alerts[0].deliveries], [
      "firing",
      false,
      [],
    ]);
    assertEquals((await hub.admin("GET", "/api/monitor/v1/alerts?state=nope")).status, 400);
    assertEquals((await hub.admin("GET", "/api/monitor/v1/alerts?limit=0")).status, 400);
    assertEquals(
      (await (await hub.admin("GET", "/api/monitor/v1/alerts?state=resolved")).json()).alerts,
      [],
    );
    // Ack.
    assertEquals((await hub.admin("POST", `/api/monitor/v1/alerts/${id}/ack`, {})).status, 400);
    assertEquals(
      (await hub.admin("POST", `/api/monitor/v1/alerts/999/ack`, { by: "jo" })).status,
      404,
    );
    const ack =
      await (await hub.admin("POST", `/api/monitor/v1/alerts/${id}/ack`, { by: "jo@example.com" }))
        .json();
    assertEquals([ack.ok, ack.alert.ackedBy, ack.alert.ackedAt], [true, "jo@example.com", hub.now]);
    assertEquals(hub.audit.at(-1)!.action, "ack");
    // Silences.
    const bad = await hub.admin("POST", "/api/monitor/v1/silences", {
      rule: "nope",
      forS: 60,
      reason: "x",
      by: "jo",
    });
    assertEquals(bad.status, 404);
    assertEquals(
      (await hub.admin("POST", "/api/monitor/v1/silences", {
        forS: 8 * 86_400,
        reason: "x",
        by: "jo",
      })).status,
      400,
    );
    assertEquals(
      (await hub.admin("POST", "/api/monitor/v1/silences", { forS: 60, by: "jo" })).status,
      400,
    );
    assertEquals(
      (await hub.admin("POST", "/api/monitor/v1/silences", {
        forS: 60,
        reason: "x",
        by: "jo",
        extra: 1,
      })).status,
      400,
    );
    const made = await (await hub.admin("POST", "/api/monitor/v1/silences", {
      host: "web-*",
      forS: 3600,
      reason: "deploy",
      by: "jo",
    })).json();
    assertEquals([
      made.ok,
      made.silence.rule,
      made.silence.host,
      made.silence.until,
      made.silence.by,
    ], [true, null, "web-*", T0 + 3_600_000, "jo"]);
    const silenced = await (await hub.admin("GET", "/api/monitor/v1/alerts?state=all")).json();
    assertEquals(silenced.alerts[0].silenced, true);
    const list = await (await hub.admin("GET", "/api/monitor/v1/silences")).json();
    assertEquals(list.silences.length, 1);
    assertEquals(
      (await hub.admin("DELETE", `/api/monitor/v1/silences/${made.silence.id}`)).status,
      200,
    );
    assertEquals(
      (await hub.admin("DELETE", `/api/monitor/v1/silences/${made.silence.id}`)).status,
      404,
    );
    assertEquals(hub.audit.map((e) => e.action).slice(-2), ["silence", "unsilence"]);
    // Rules and the config check.
    const rules = await (await hub.admin("GET", "/api/monitor/v1/rules")).json();
    assertEquals(rules.rules.map((r: { id: string }) => r.id), ["cpu"]);
    const check = await (await hub.admin("GET", "/api/monitor/v1/config/check")).json();
    assertEquals(check.ok, true);
    // Resolving an alert forbids subsequent ack (409).
    hub.now = T0 + 10_000;
    await push(hub, a, [sample(hub.now, { cpu: { pct: 10, cores: [10], load: null } })]);
    hub.now = T0 + 70_000;
    await push(hub, a, [sample(hub.now, { cpu: { pct: 10, cores: [10], load: null } })]);
    const ackResolved = await hub.admin("POST", `/api/monitor/v1/alerts/${id}/ack`, { by: "jo" });
    assertEquals(ackResolved.status, 409);
    assertEquals((await ackResolved.json()).error, "invalid");
  } finally {
    hub.close();
  }
});

Deno.test("B-5: DELETE /agents/:id immediately resolves alerts so same-ID re-enroll never inherits them", async () => {
  const hub = makeHub({}, [
    {
      id: "cpu",
      kind: "threshold",
      metric: "cpu.pct",
      op: ">",
      value: 50,
      forS: 0,
      hosts: ["*"],
      severity: "warning",
      channels: [],
      renotifyS: null,
    },
  ]);
  try {
    const a1 = await enroll(hub, "web-1");
    await push(hub, a1, [sample(T0, { cpu: { pct: 95, cores: [95], load: null } })]);
    assertEquals(hub.store.firingAlerts().length, 1);

    // Revoke and immediately re-enroll with the same ID before any 10s tick runs.
    const rev = await hub.admin("DELETE", "/api/monitor/v1/agents/web-1");
    assertEquals(rev.status, 200);
    assertEquals(hub.store.firingAlerts(), [], "revoke resolves open alerts immediately");

    const a2 = await enroll(hub, "web-1");
    await push(hub, a2, [sample(T0 + 1000, { cpu: { pct: 10, cores: [10], load: null } })]);
    assertEquals(hub.store.firingAlerts(), [], "re-enrolled agent inherits no stale alerts");
  } finally {
    hub.close();
  }
});

Deno.test("install scripts: served without a token, they download the hub's release and verify it", async () => {
  const hub = makeHub();
  try {
    const sh = await hub.request("GET", "/install.sh");
    assertEquals(sh.status, 200);
    assertEquals(sh.headers.get("content-type"), "text/x-shellscript; charset=utf-8");
    const shText = await sh.text();
    assertStringIncludes(shText, "#!/bin/sh");
    assertStringIncludes(shText, 'VERSION="0.0.0-test"');
    assertStringIncludes(shText, "https://github.com/Brainwires/fleet/releases/download/v$VERSION");
    assertStringIncludes(shText, "SHA256SUMS");
    assertStringIncludes(shText, "join --hub");
    assertStringIncludes(shText, "install --yes");
    // The release's asset names (release.yml): fleet-agent-<linux|macos>-<x64|arm64>.
    assertStringIncludes(shText, 'ASSET="fleet-agent-$OS-$ARCH"');
    assertStringIncludes(shText, "ARCH=x64");
    assertStringIncludes(shText, "ARCH=arm64");
    assert(!shText.includes("bash"), "POSIX sh only");
    const ps = await hub.request("GET", "/install.ps1");
    assertEquals(ps.status, 200);
    const psText = await ps.text();
    assertStringIncludes(psText, "function Install-FleetAgent");
    assertStringIncludes(psText, "Get-FileHash -Algorithm SHA256");
    assertStringIncludes(psText, "fleet-agent-windows-x64.exe");
    assertStringIncludes(psText, '$Version = "0.0.0-test"');
    // The shell script parses (when a sh is around to ask).
    try {
      const check = await new Deno.Command("sh", {
        args: ["-n"],
        stdin: "piped",
        stdout: "null",
        stderr: "piped",
      }).spawn();
      const w = check.stdin.getWriter();
      await w.write(new TextEncoder().encode(shText));
      await w.close();
      const out = await check.output();
      assert(out.success, new TextDecoder().decode(out.stderr));
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound || e instanceof Deno.errors.NotCapable)) throw e;
    }
  } finally {
    hub.close();
  }
});

Deno.test("main: the hub as wired, on a loopback port: health, the token file, an audit line, shutdown", async () => {
  const dir = await Deno.makeTempDir({ prefix: "fleet-hub-test-" });
  try {
    const dataDir = `${dir}/data`;
    await Deno.writeTextFile(
      `${dir}/fleet-hub.json`,
      JSON.stringify({ dataDir, publicUrl: "http://127.0.0.1:1", offlineAfterS: 30, rules: [] }),
    );
    const hub = await startHub({
      configPath: `${dir}/fleet-hub.json`,
      listen: { hostname: "127.0.0.1", port: 0 },
    });
    try {
      assert(hub.addr.port > 0);
      const base = `http://127.0.0.1:${hub.addr.port}`;
      const health = await (await fetch(`${base}/api/monitor/v1/health`)).json();
      assertEquals(health.ok, true);
      assertMatch(health.version, /^\d+\.\d+\.\d+/);
      const token = (await Deno.readTextFile(`${dataDir}/admin-token`)).trim();
      assertMatch(token, /^[A-Za-z0-9_-]{43}$/);
      if (Deno.build.os !== "windows") {
        assertEquals((await Deno.stat(`${dataDir}/admin-token`)).mode! & 0o777, 0o600);
      }
      assertEquals((await fetch(`${base}/api/monitor/v1/agents`)).status, 401);
      const minted = await fetch(`${base}/api/monitor/v1/join-tokens`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "web-1" }),
      });
      assertEquals(minted.status, 200);
      const body = await minted.json();
      assertMatch(body.token, JOIN_TOKEN);
      assertStringIncludes(body.commands.sh, "--hub http://127.0.0.1:1 --join fj_");
      // The audit line is there (after the appender's write settles) and holds no token.
      for (let i = 0; i < 50; i++) {
        try {
          const text = await Deno.readTextFile(`${dataDir}/audit.jsonl`);
          if (text.includes("join-token")) break;
        } catch {
          // not yet
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      const audit = await Deno.readTextFile(`${dataDir}/audit.jsonl`);
      assertStringIncludes(audit, '"action":"join-token"');
      assert(!audit.includes(body.token));
      assert((await Deno.stat(`${dataDir}/hub.db`)).isFile);
      // Machines: empty and well-formed.
      const machines = await (await fetch(`${base}/api/telemetry/machines`, {
        headers: { authorization: `Bearer ${token}` },
      })).json();
      assertEquals(machines.machines, []);
    } finally {
      await hub.shutdown();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("cli parsing: flags and durations", () => {
  assertEquals(parseArgs(["join-token", "--ttl", "2h", "--name=web-1"]), {
    positional: ["join-token"],
    flags: { ttl: "2h", name: "web-1" },
  });
  assertEquals(parseArgs(["revoke", "web-1"]), { positional: ["revoke", "web-1"], flags: {} });
  assertEquals([
    parseTtl("1h"),
    parseTtl("30m"),
    parseTtl("90s"),
    parseTtl("3600"),
    parseTtl("1d"),
    parseTtl("soon"),
  ], [3600, 1800, 90, 3600, 86_400, null]);
});

Deno.test({
  name: "hub.db and its WAL files are 0600 once opened",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "fleet-hub-db-" });
    try {
      const db = `${dir}/hub.db`;
      // A database file left world-readable by an earlier run is restricted too.
      await Deno.writeFile(db, new Uint8Array(), { mode: 0o644 });
      await Deno.chmod(db, 0o644);
      const store = await openStore({ dataDir: dir });
      try {
        const files = [db, `${db}-wal`, `${db}-shm`];
        for (const f of files) {
          assertEquals((await Deno.stat(f)).mode! & 0o777, 0o600, f);
        }
      } finally {
        store.close();
      }
      // Missing -wal / -shm files are no error; Windows has nothing to do.
      await restrictDbFiles(`${dir}/none.db`);
      await restrictDbFiles(`${dir}/none.db`, "windows");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
