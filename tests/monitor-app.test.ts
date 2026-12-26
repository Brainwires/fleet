// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// Fleet Monitor in the app: the stream's `event: alerts` parsed leniently into the machines state,
// the OS notifications (once per alert and state, across reconnects), Ack and Silence 1 h mapped to
// the hub's admin API with the dialog first, "Add a server"'s join token and its three lines, a
// monitor agent's samples with null CPU or memory, the admin request's headers, fleet_alerts'
// filters, the setting and the demo's alerts. No network: fakes throughout.

import { assert, assertEquals, assertFalse, assertThrows } from "@std/assert";
import {
  agentAlerts,
  alertApiRequest,
  alertNotifications,
  alertValueText,
  failedDeliveries,
  joinCommandList,
  type MonitorAlert,
  parseAlert,
  parseAlertRequest,
  parseAlertsDoc,
  parseJoinRequest,
  parseJoinToken,
  sortAlerts,
} from "../lib/alerts.ts";
import {
  type AlertControlDeps,
  hubActor,
  runAlertControl,
  runJoinToken,
} from "../lib/alert-runner.ts";
import { agentMachines, MachinesState, parseSample } from "../lib/machines.ts";
import { type HubRequest, startMachinesStream } from "../lib/deno-machines.ts";
import { DEFAULT_SETTINGS, validateSettings } from "../lib/settings.ts";
import { alertsResult, ArgError } from "../mcp/queries.ts";
import { demoFixture, demoMachinesStream } from "../lib/demo.ts";

const NOW = 1_800_000_000_000;
const TOKEN = "t".repeat(40);

const alert = (over: Record<string, unknown> = {}) => ({
  id: 7,
  rule: "disk-90",
  host: "web-1",
  key: "web-1/root",
  state: "firing",
  severity: "warning",
  metric: "disk.usedPct",
  value: 93.24,
  message: "web-1: disk root used % 93.2 > 90 for 300 s",
  startedAt: NOW,
  resolvedAt: null,
  ackedBy: null,
  ackedAt: null,
  flapping: false,
  notifiedAt: NOW,
  deliveries: [{ channel: "ops-slack", ok: true, at: NOW + 800 }],
  silenced: false,
  ...over,
});
const parsed = (over: Record<string, unknown> = {}) => parseAlert(alert(over))!;

// ---- parsing ----

Deno.test("alerts: the hub's document parsed leniently; a malformed alert is dropped", () => {
  const doc = parseAlertsDoc({
    at: NOW,
    alerts: [
      alert(),
      alert({ id: 8, state: "resolved", resolvedAt: NOW + 60_000, severity: "loud" }),
      alert({ id: "9" }), // not a number
      alert({ id: 10, host: "no spaces" }), // not an agent id
      alert({ id: 11, state: "pending" }), // no such state
      alert({ id: 12, startedAt: null }),
      "junk",
      alert({
        id: 13,
        message: "line\none\u0000",
        metric: null,
        value: 184,
        deliveries: [{ channel: "mail", ok: false, at: NOW, error: "smtp 550" }, { bad: 1 }],
        extra: "a field Fleet doesn't know",
      }),
    ],
  })!;
  assertEquals(doc.alerts.map((a) => a.id), [7, 8, 13]);
  assertEquals(doc.alerts[1].severity, "warning", "an unknown severity reads as a warning");
  const absence = doc.alerts[2];
  assertEquals(absence.message, "line one ");
  assertEquals(absence.deliveries, [{ channel: "mail", ok: false, at: NOW, error: "smtp 550" }]);
  assertEquals(parseAlertsDoc({ alerts: "no" }), null);
  assertEquals(parseAlertsDoc(null), null);
  assertEquals(parseAlertsDoc({ alerts: [] })?.alerts, []);
});

Deno.test("alerts: firing first by severity, values in plain words, failed deliveries", () => {
  const sorted = sortAlerts([
    parsed({ id: 1, state: "resolved", resolvedAt: NOW + 10 }),
    parsed({ id: 2, severity: "info" }),
    parsed({ id: 3, state: "resolved", resolvedAt: NOW + 20 }),
    parsed({ id: 4, severity: "critical", startedAt: NOW - 5 }),
    parsed({ id: 5, severity: "critical", startedAt: NOW }),
  ]);
  assertEquals(sorted.map((a) => a.id), [5, 4, 2, 3, 1]);
  assertEquals(alertValueText(parsed()), "93.2%");
  assertEquals(alertValueText(parsed({ metric: null, value: 184 })), "silent 3m");
  assertEquals(alertValueText(parsed({ metric: "temp.maxC", value: 81.04 })), "81°C");
  assertEquals(alertValueText(parsed({ metric: "load1", value: 12.345 })), "12.3");
  assertEquals(alertValueText(parsed({ value: null })), "—");
  // A channel that failed, then delivered, is fine; one whose newest try failed is reported.
  const a = parsed({
    deliveries: [
      { channel: "ops-slack", ok: false, at: NOW, error: "HTTP 500" },
      { channel: "ops-slack", ok: true, at: NOW + 5 },
      { channel: "mail", ok: true, at: NOW },
      { channel: "mail", ok: false, at: NOW + 5, error: "smtp 550" },
    ],
  });
  assertEquals(failedDeliveries(a).map((d) => [d.channel, d.error]), [["mail", "smtp 550"]]);
});

Deno.test("alerts: the stream's event: alerts lands in the machines view; unknown events ignored", () => {
  const st = new MachinesState();
  assertEquals(st.view(true).alerts, null, "no alerts until the service sends some");
  assertFalse(st.apply({ event: "alerts", data: "{not json" }, NOW));
  assertFalse(st.apply({ event: "alerts", data: JSON.stringify({ alerts: 3 }) }, NOW));
  assertFalse(st.apply({ event: "rules", data: "{}" }, NOW));
  assert(
    st.apply({
      event: "alerts",
      data: JSON.stringify({
        at: NOW,
        alerts: [alert({ id: 1, state: "resolved", resolvedAt: NOW }), alert({ id: 2 })],
      }),
    }, NOW),
  );
  assertEquals(st.view(true).alerts?.map((a) => a.id), [2, 1], "firing first");
  // The agents' file carries them, snake_case, in seconds, with the failed channels.
  const file = agentMachines(st.view(true), NOW);
  const rows = file.alerts as Record<string, unknown>[];
  assertEquals([rows[0].id, rows[0].started_at, rows[0].failed_deliveries], [
    2,
    NOW / 1000,
    [],
  ]);
  assertEquals(agentAlerts(null), null);
});

// ---- notifications ----

Deno.test("alerts: one notification per alert and state, none again after a reconnect", () => {
  const seen = new Map<string, number>();
  const started = NOW - 1000;
  const firing = [
    parsed({ id: 1 }),
    parsed({ id: 2, severity: "critical", key: "db-1", host: "db-1" }),
  ];
  const first = alertNotifications(firing, seen, started, NOW, true);
  assertEquals(first.map((n) => n.key), ["monitor:1:firing", "monitor:2:firing"]);
  assertEquals(first[0].title, "disk-90 on web-1/root");
  assertEquals(first[1].title, "Critical: disk-90 on db-1");
  // The reconnect's fresh document: the same alerts, nothing new.
  assertEquals(alertNotifications(firing.map((a) => ({ ...a })), seen, started, NOW + 5, true), []);
  // Resolved: told once.
  const resolved = [parsed({ id: 1, state: "resolved", resolvedAt: NOW + 60_000 }), firing[1]];
  const r = alertNotifications(resolved, seen, started, NOW + 60_000, true);
  assertEquals(r.map((n) => [n.key, n.title]), [[
    "monitor:1:resolved",
    "Resolved: disk-90 on web-1/root",
  ]]);
  assertEquals(alertNotifications(resolved, seen, started, NOW + 61_000, true), []);
});

Deno.test("alerts: no notification for the past, a silenced or flapping alert, or while off", () => {
  const started = NOW;
  const seen = new Map<string, number>();
  const old = parsed({ id: 1, startedAt: NOW - 3600_000 });
  const silenced = parsed({ id: 2, silenced: true });
  const flapping = parsed({ id: 3, flapping: true });
  assertEquals(alertNotifications([old, silenced, flapping], seen, started, NOW, true), []);
  // Only the pre-startup alert is permanently marked seen; silenced/flapping stay eligible once lifted.
  assertEquals(seen.size, 1);
  // Once silence expires or flapping clears while still firing, the desktop notification fires once.
  const lifted = alertNotifications(
    [parsed({ id: 2, silenced: false }), parsed({ id: 3, flapping: false })],
    seen,
    started,
    NOW + 60_000,
    true,
  );
  assertEquals(lifted.map((n) => n.key), ["monitor:2:firing", "monitor:3:firing"]);
  assertEquals(
    alertNotifications(
      [parsed({ id: 2, silenced: false }), parsed({ id: 3, flapping: false })],
      seen,
      started,
      NOW + 61_000,
      true,
    ),
    [],
  );
  // Off: marked seen, so turning it back on doesn't replay them.
  const seen2 = new Map<string, number>();
  const fresh = parsed({ id: 4 });
  assertEquals(alertNotifications([fresh], seen2, started, NOW, false), []);
  assertEquals(alertNotifications([fresh], seen2, started, NOW, true), []);
  // A key whose alert left the document is forgotten a day later.
  alertNotifications([], seen2, started, NOW + 25 * 3600_000, true);
  assertEquals(seen2.size, 0);
});

// ---- Ack and Silence 1 h ----

function fakeDeps(answer: { ok: boolean; message?: string }, confirm = 0) {
  const sent: HubRequest[] = [];
  const logged: Record<string, unknown>[] = [];
  const dialogs: { message: string; buttons: string[]; defaultId: number }[] = [];
  const deps: AlertControlDeps = {
    confirm: (o) => {
      dialogs.push(o);
      return Promise.resolve(confirm);
    },
    log: (e) => {
      logged.push(e as Record<string, unknown>);
      return Promise.resolve();
    },
    hub: (req) => {
      sent.push(req);
      return Promise.resolve(
        answer.ok
          ? { ok: true, json: { ok: true } }
          : { ok: false, status: 404, message: answer.message ?? "no" },
      );
    },
    actor: "fleet-jo",
  };
  return { deps, sent, logged, dialogs };
}

Deno.test("alert controls: Ack and Silence 1 h map to the admin API as Fleet's actor", async () => {
  assertEquals(
    alertApiRequest({ kind: "ack", id: 7, rule: "disk-90", host: "web-1" }, "fleet-jo"),
    {
      method: "POST",
      path: "/api/monitor/v1/alerts/7/ack",
      body: { by: "fleet-jo" },
    },
  );
  const silence = alertApiRequest({ kind: "silence", rule: "disk-90", host: "web-1" }, "fleet-jo");
  assertEquals([
    silence.path,
    silence.body.rule,
    silence.body.host,
    silence.body.forS,
    silence.body.by,
  ], [
    "/api/monitor/v1/silences",
    "disk-90",
    "web-1",
    3600,
    "fleet-jo",
  ]);
  assert(typeof silence.body.reason === "string" && silence.body.reason.length > 0);

  const ack = fakeDeps({ ok: true });
  const r = await runAlertControl(ack.deps, { kind: "ack", id: 7, rule: "disk-90", host: "web-1" });
  assertEquals(r, { ok: true, message: "disk-90 on web-1: acknowledged." });
  assertEquals(ack.sent, [{
    method: "POST",
    path: "/api/monitor/v1/alerts/7/ack",
    body: { by: "fleet-jo" },
    actor: "fleet-jo",
  }]);
  assertEquals(ack.dialogs[0].buttons, ["Acknowledge", "Don't"]);
  assertEquals(ack.dialogs[0].defaultId, 1, "the safe choice is the default");
  assertEquals([ack.logged[0].workflow, ack.logged[0].sev, ack.logged[0].text], [
    "alert disk-90 on web-1",
    "info",
    "acknowledged",
  ]);

  const sil = fakeDeps({ ok: true });
  await runAlertControl(sil.deps, { kind: "silence", rule: "disk-90", host: "web-1", forS: 99 });
  assertEquals((sil.sent[0].body as { forS: number }).forS, 3600, "the page can't pick the length");
  assertEquals(sil.dialogs[0].buttons[0], "Silence 1 h");
});

Deno.test("alert controls: refused before the dialog, nothing sent when declined or dry", async () => {
  const bad = fakeDeps({ ok: true });
  for (
    const raw of [
      { kind: "ack", id: 0, rule: "disk-90", host: "web-1" },
      { kind: "ack", id: 7, rule: "../x", host: "web-1" },
      { kind: "silence", rule: "disk-90", host: "web 1" },
      { kind: "delete", rule: "disk-90", host: "web-1" },
    ]
  ) {
    assertEquals((await runAlertControl(bad.deps, raw)).ok, false);
  }
  assertEquals([bad.dialogs.length, bad.sent.length], [0, 0]);

  const no = fakeDeps({ ok: true }, 1);
  const r = await runAlertControl(no.deps, { kind: "silence", rule: "disk-90", host: "web-1" });
  assertEquals(r, { ok: false, cancelled: true, message: "Not done." });
  assertEquals(no.sent.length, 0);

  const dry = fakeDeps({ ok: true });
  dry.deps.dryRun = true;
  assertEquals(
    (await runAlertControl(dry.deps, { kind: "ack", id: 7, rule: "disk-90", host: "web-1" }))
      .message,
    "Dry run: nothing was sent.",
  );
  assertEquals(dry.sent.length, 0);

  const failed = fakeDeps({ ok: false, message: "no such alert" });
  const f = await runAlertControl(failed.deps, {
    kind: "ack",
    id: 7,
    rule: "disk-90",
    host: "web-1",
  });
  assertEquals(f.ok, false);
  assertEquals(failed.logged[0].sev, "bad");

  const noHub = fakeDeps({ ok: true });
  noHub.deps.hub = null;
  assertEquals(
    (await runAlertControl(noHub.deps, { kind: "ack", id: 7, rule: "disk-90", host: "web-1" })).ok,
    false,
  );
  assertEquals([hubActor("fleet-jo"), hubActor("bad actor"), hubActor(undefined)], [
    "fleet-jo",
    "fleet",
    "fleet",
  ]);
  assertEquals(parseAlertRequest({ kind: "silence", rule: "host-down", host: "db-1" }), {
    kind: "silence",
    rule: "host-down",
    host: "db-1",
  });
});

// ---- Add a server ----

const JOIN = {
  token: "fj_" + "a".repeat(43),
  expiresAt: NOW + 3600_000,
  name: "web-2",
  commands: {
    sh:
      "curl -fsSL https://monitor.example.com/install.sh | sudo sh -s -- --hub https://monitor.example.com --join fj_x",
    powershell:
      "iwr -useb https://monitor.example.com/install.ps1 | iex; Install-FleetAgent -Hub https://monitor.example.com -Join fj_x",
    docker:
      "docker run -d --name fleet-agent ghcr.io/brainwires/fleet-agent:1 --root /host --hub https://monitor.example.com --join fj_x",
  },
};

Deno.test("join tokens: the hub's answer, the three lines in order, the name checked", async () => {
  const t = parseJoinToken(JOIN)!;
  assertEquals(joinCommandList(t).map((c) => [c.key, c.command]), [
    ["sh", JOIN.commands.sh],
    ["powershell", JOIN.commands.powershell],
    ["docker", JOIN.commands.docker],
  ]);
  assertEquals(parseJoinToken({ ...JOIN, token: "nope" }), null);
  assertEquals(parseJoinToken({ ...JOIN, commands: { sh: "x" } }), null);
  assertEquals(parseJoinToken({ ...JOIN, name: "bad name" })?.name, null);
  assertEquals(parseJoinRequest({}), { name: null });
  assertEquals(parseJoinRequest({ name: "" }), { name: null });
  assertEquals(parseJoinRequest({ name: "web-2.example" }), { name: "web-2.example" });
  assertEquals(parseJoinRequest({ name: "-web" }), false);
  assertEquals(parseJoinRequest({ name: "a".repeat(101) }), false);

  const sent: HubRequest[] = [];
  const logged: string[] = [];
  const deps = {
    hub: (req: HubRequest) => {
      sent.push(req);
      return Promise.resolve({ ok: true as const, json: JOIN });
    },
    log: (e: { text: string }) => {
      logged.push(e.text);
      return Promise.resolve();
    },
    actor: "fleet-jo",
  };
  const r = await runJoinToken(deps, { name: "web-2" });
  assert(r.ok);
  assertEquals(sent, [{
    method: "POST",
    path: "/api/monitor/v1/join-tokens",
    body: { ttlS: 3600, name: "web-2" },
    actor: "fleet-jo",
  }]);
  await runJoinToken(deps, {});
  assertEquals(sent[1].body, { ttlS: 3600 });
  assertFalse(logged.some((l) => l.includes(JOIN.token)), "the token is never logged");
  assertEquals((await runJoinToken(deps, { name: "no spaces" })).ok, false);
  assertEquals(sent.length, 2);
  assertEquals((await runJoinToken({ ...deps, dryRun: true }, {})).ok, false);
  assertEquals(sent.length, 2);
});

// ---- the hub request ----

Deno.test("hub requests: the token, the actor, JSON; the hub's message on a refusal", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const stream = startMachinesStream({
    integration: () => ({ url: "https://monitor.example.com", tokenFile: "~/hub.token" }),
    home: () => "/home/jo",
    readFile: (p) => Promise.resolve(p === "/home/jo/hub.token" ? `${TOKEN}\n` : null),
    fetch: (input, init) => {
      const url = String(input);
      if (url.includes("/api/telemetry/stream")) return Promise.reject(new Error("offline"));
      seen.push({ url, init: init ?? {} });
      return Promise.resolve(
        url.endsWith("/ack")
          ? new Response(
            JSON.stringify({ ok: false, error: "not_found", message: "no such alert" }),
            {
              status: 404,
            },
          )
          : new Response(JSON.stringify(JOIN), { status: 200 }),
      );
    },
    now: () => NOW,
    sleep: (_ms, signal) =>
      new Promise((r) => signal.addEventListener("abort", () => r(), { once: true })),
    onChange: () => {},
  });
  try {
    const ok = await stream.admin({
      method: "POST",
      path: "/api/monitor/v1/join-tokens",
      body: { ttlS: 3600 },
      actor: "fleet-jo",
    });
    assert(ok.ok);
    const h = new Headers(seen[0].init.headers);
    assertEquals([seen[0].url, h.get("authorization"), h.get("fleet-actor"), seen[0].init.body], [
      "https://monitor.example.com/api/monitor/v1/join-tokens",
      `Bearer ${TOKEN}`,
      "fleet-jo",
      JSON.stringify({ ttlS: 3600 }),
    ]);
    const no = await stream.admin({
      method: "POST",
      path: "/api/monitor/v1/alerts/7/ack",
      body: { by: "fleet-jo" },
      actor: "fleet-jo",
    });
    assertEquals(no, {
      ok: false,
      status: 404,
      message: "The machines service answered 404. no such alert",
    });
    const off = await stream.admin({ method: "GET", path: "/etc/passwd", actor: "fleet-jo" });
    assertFalse(off.ok);
    assertEquals(seen.length, 2, "only admin paths go out");
  } finally {
    stream.stop();
  }
});

// ---- null fields ----

Deno.test("machines: a monitor agent's sample with null CPU or memory is kept and shown", () => {
  const raw = {
    t: NOW,
    cpu: { pct: null, cores: [], load: null },
    mem: null,
    swap: null,
    disk: [{ name: "root", mount: "/", totalGb: 100, freeGb: 50 }],
    net: null,
    temps: [],
    gpu: null,
  };
  const s = parseSample(raw)!;
  assertEquals([s.cpu.pct, s.mem, s.disk.length], [null, null, 1]);
  const st = new MachinesState();
  st.apply({
    event: "machines",
    data: JSON.stringify({
      at: NOW,
      machines: [{ id: "web-1", name: "web-1", online: true, lastAt: NOW, latest: raw, pools: [] }],
    }),
  }, NOW);
  st.apply({
    event: "samples",
    data: JSON.stringify({
      host: "web-1",
      samples: [{
        ...raw,
        t: NOW + 10_000,
        cpu: { pct: 12, cores: [12], load: null },
        mem: { totalMb: 1000, usedMb: 500, availMb: 500, pressure: null },
      }],
    }),
  }, NOW + 10_000);
  const v = st.view(true);
  assertEquals(v.machines[0].latest?.cpu.pct, 12);
  assertEquals(v.trails["web-1"].t, [NOW + 10_000], "only complete readings join the trail");
  // The agents' file says null, never a made-up zero.
  const nullOnly = new MachinesState();
  nullOnly.apply({
    event: "machines",
    data: JSON.stringify({
      at: NOW,
      machines: [{ id: "web-1", name: "web-1", online: true, lastAt: NOW, latest: raw, pools: [] }],
    }),
  }, NOW);
  const m = (agentMachines(nullOnly.view(true), NOW).machines as Record<string, unknown>[])[0];
  const stats = m.stats as Record<string, unknown>;
  assertEquals([stats.cpu_pct, stats.mem_total_mb, stats.mem_used_mb], [null, null, null]);
});

// ---- fleet_alerts ----

Deno.test("fleet_alerts: firing by default, a host glob, a limit, freshness", () => {
  const st = new MachinesState();
  st.apply({ event: "machines", data: JSON.stringify({ at: NOW, machines: [] }) }, NOW);
  st.apply({
    event: "alerts",
    data: JSON.stringify({
      at: NOW,
      alerts: [
        alert({ id: 1 }),
        alert({ id: 2, host: "web-2", key: "web-2/root", severity: "critical" }),
        alert({ id: 3, host: "db-1", key: "db-1", rule: "host-down", metric: null }),
        alert({ id: 4, state: "resolved", resolvedAt: NOW + 5 }),
      ],
    }),
  }, NOW);
  st.connected = true;
  const file = agentMachines(st.view(true), NOW);
  const r = alertsResult(file, NOW + 2000, {});
  assertEquals([r.stale, r.monitor, r.firing, r.matched], [false, true, 3, 3]);
  assertEquals((r.alerts as { id: number }[]).map((a) => a.id), [2, 1, 3]);
  const web = alertsResult(file, NOW, { host: "web-*" });
  assertEquals((web.alerts as { id: number }[]).map((a) => a.id), [2, 1]);
  assertEquals(
    (alertsResult(file, NOW, { host: "web-?", state: "all" }).alerts as { id: number }[]).map((a) =>
      a.id
    ),
    [2, 1, 4],
  );
  assertEquals(
    (alertsResult(file, NOW, { state: "resolved" }).alerts as { id: number }[]).map((a) => a.id),
    [4],
  );
  assertEquals(alertsResult(file, NOW, { limit: 1 }).alerts.length, 1);
  assertThrows(() => alertsResult(file, NOW, { state: "open" }), ArgError);
  assertThrows(() => alertsResult(file, NOW, { host: "a b" }), ArgError);
  assertThrows(() => alertsResult(file, NOW, { limit: 0 }), ArgError);
  assertEquals(alertsResult(file, NOW + 5 * 60_000, {}).stale, true);
  // A machines service that sends no alerts, and no file at all.
  const plain = agentMachines(new MachinesState().view(true), NOW);
  assertEquals(alertsResult(plain, NOW, {}).monitor, false);
  assertEquals(alertsResult(null, NOW, {}).stale, true);
});

// ---- the setting, the demo ----

Deno.test("settings: notifications.monitorAlerts, on by default, a boolean", () => {
  assertEquals(DEFAULT_SETTINGS.notifications.monitorAlerts, true);
  const off = validateSettings({
    ...DEFAULT_SETTINGS,
    notifications: { ...DEFAULT_SETTINGS.notifications, monitorAlerts: false },
  });
  assert(off.ok);
  assertEquals(off.settings.notifications.monitorAlerts, false);
  const absent = validateSettings({
    ...DEFAULT_SETTINGS,
    notifications: { poolUnhealthy: true, queuedLong: true, protectedFailure: true },
  });
  assert(absent.ok);
  assertEquals(absent.settings.notifications.monitorAlerts, true);
  const bad = validateSettings({
    ...DEFAULT_SETTINGS,
    notifications: { ...DEFAULT_SETTINGS.notifications, monitorAlerts: "yes" },
  });
  assertFalse(bad.ok);
});

Deno.test("demo: one firing disk alert on a demo machine and one resolved, deterministic", () => {
  const a = demoMachinesStream(demoFixture(NOW)).view().alerts as MonitorAlert[];
  const b = demoMachinesStream(demoFixture(NOW)).view().alerts as MonitorAlert[];
  assertEquals(a, b);
  assertEquals(a.map((x) => [x.state, x.rule, x.key]), [
    ["firing", "disk-90", "build-linux-1/data"],
    ["resolved", "host-down", "build-win-1"],
  ]);
  assertEquals(failedDeliveries(a[0]).length, 1, "the panel's delivery warning shows");
  const linux = demoMachinesStream(demoFixture(NOW)).view().machines.find((m) =>
    m.id === "build-linux-1"
  )!;
  const data = linux.latest!.disk.find((d) => d.name === "data")!;
  assert((data.totalGb - data.freeGb) / data.totalGb > 0.9, "the volume the alert names is full");
});
