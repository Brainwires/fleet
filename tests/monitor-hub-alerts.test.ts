// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// fleet-hub's alert state machine: a threshold fires after `forS` of the condition holding and
// resolves after 60 s of it not holding; absence fires after `forS` without a push and resolves on
// the next one; flapping holds the notifications; silences match a rule and / or a host glob;
// disk alerts are keyed per volume; re-notification and acknowledgement; a removed rule resolves its
// alerts; a restart finds the firing alerts. In-memory database, injected clock, no channels.

import { assert, assertEquals } from "@std/assert";
import { AlertEngine, hostMatches, metricValue, type Notification } from "../monitor/hub/alerts.ts";
import type { Rule } from "../monitor/hub/config.ts";
import { type ActiveAgentRow, Store } from "../monitor/hub/store.ts";
import { sample, T0 } from "./monitor-hub-helpers.ts";

const S = 1000;

function engineOver(store: Store, rules: Rule[]) {
  const state = { now: T0, rules, notifications: [] as Notification[], changes: 0 };
  const engine = new AlertEngine({
    store,
    rules: () => state.rules,
    now: () => state.now,
    notify: (n) => state.notifications.push(n),
    onChange: () => state.changes++,
  });
  return { engine, state };
}

const cpuRule = (over: Partial<Rule> = {}): Rule => ({
  id: "cpu-high",
  kind: "threshold",
  metric: "cpu.pct",
  op: ">",
  value: 80,
  forS: 30,
  hosts: ["*"],
  severity: "warning",
  channels: ["ops"],
  renotifyS: null,
  ...over,
} as Rule);

const absenceRule = (over: Partial<Rule> = {}): Rule => ({
  id: "host-down",
  kind: "absence",
  forS: 120,
  hosts: ["*"],
  severity: "critical",
  channels: ["ops"],
  renotifyS: null,
  ...over,
} as Rule);

const agent = (id: string, lastAt: number): ActiveAgentRow => ({
  id,
  publicKey: "k",
  name: id,
  info: null,
  enrolledAt: T0,
  lastAt,
  revokedAt: null,
});

const cpu = (t: number, pct: number) => sample(t, { cpu: { pct, cores: [pct], load: [1, 1, 1] } });

Deno.test("threshold: fires after forS of the condition holding without a break", () => {
  const store = Store.open(":memory:");
  try {
    const { engine, state } = engineOver(store, [cpuRule()]);
    engine.ingest("web-1", cpu(T0, 90));
    engine.ingest("web-1", cpu(T0 + 20 * S, 50)); // a break
    engine.ingest("web-1", cpu(T0 + 40 * S, 90));
    engine.ingest("web-1", cpu(T0 + 60 * S, 95));
    assertEquals(state.notifications.length, 0, "only 20 s since the condition came back");
    engine.ingest("web-1", cpu(T0 + 70 * S, 91));
    assertEquals(state.notifications.map((n) => n.kind), ["firing"]);
    const a = state.notifications[0].alert;
    assertEquals([a.rule, a.host, a.key, a.state, a.severity, a.metric, a.value], [
      "cpu-high",
      "web-1",
      "web-1",
      "firing",
      "warning",
      "cpu.pct",
      91,
    ]);
    assertEquals(a.startedAt, T0 + 70 * S);
    assertEquals(a.message, "web-1: cpu.pct 91 > 80 for 30 s");
    assert(a.notifiedAt !== null);
    // Still firing: the value follows, nothing is sent again.
    engine.ingest("web-1", cpu(T0 + 80 * S, 99));
    assertEquals(store.firingAlerts()[0].value, 99);
    assertEquals(state.notifications.length, 1);
    assertEquals(engine.document().alerts.length, 1);
  } finally {
    store.close();
  }
});

Deno.test("threshold: resolves after 60 s of hysteresis, a blip above restarts the count", () => {
  const store = Store.open(":memory:");
  try {
    const { engine, state } = engineOver(store, [cpuRule({ forS: 0 })]);
    engine.ingest("web-1", cpu(T0, 90));
    assertEquals(state.notifications.map((n) => n.kind), ["firing"]);
    engine.ingest("web-1", cpu(T0 + 10 * S, 50));
    engine.ingest("web-1", cpu(T0 + 50 * S, 50));
    engine.ingest("web-1", cpu(T0 + 55 * S, 85)); // a blip
    engine.ingest("web-1", cpu(T0 + 60 * S, 50));
    engine.ingest("web-1", cpu(T0 + 110 * S, 50));
    assertEquals(state.notifications.length, 1, "55 s below since the blip");
    engine.ingest("web-1", cpu(T0 + 120 * S, 50));
    assertEquals(state.notifications.map((n) => n.kind), ["firing", "resolved"]);
    const r = state.notifications[1].alert;
    assertEquals([r.state, r.resolvedAt, r.value, r.message], [
      "resolved",
      T0 + 120 * S,
      50,
      "web-1: cpu.pct back to 50",
    ]);
    assertEquals(store.firingAlerts(), []);
    // Resolved alerts stay in the document, after the firing ones.
    engine.ingest("web-1", cpu(T0 + 130 * S, 90));
    assertEquals(engine.document().alerts.map((a) => a.state), ["firing", "resolved"]);
    assertEquals(engine.list("resolved", 10).length, 1);
    assertEquals(engine.list("firing", 10).length, 1);
  } finally {
    store.close();
  }
});

Deno.test("threshold: an unreadable value leaves the state as it is; hosts globs pick the agents", () => {
  const store = Store.open(":memory:");
  try {
    const gpu: Rule = { ...cpuRule({ id: "gpu", forS: 0 }), metric: "gpu.pct", value: 50 } as Rule;
    const { engine, state } = engineOver(store, [
      gpu,
      cpuRule({ id: "web-only", forS: 0, hosts: ["web-*"] }),
    ]);
    engine.ingest("web-1", sample(T0, { gpu: { pct: 90 } }));
    assertEquals(state.notifications.length, 1);
    engine.ingest("web-1", sample(T0 + 120 * S, { gpu: null }));
    assertEquals(state.notifications.length, 1, "null is no information");
    engine.ingest("db-1", cpu(T0, 99));
    assertEquals(state.notifications.length, 1, "db-1 is not web-*");
    engine.ingest("web-2", cpu(T0, 99));
    assertEquals(state.notifications.length, 2);
    assert(hostMatches(["web-*", "db-?"], "db-1"));
    assert(!hostMatches(["web-*"], "xweb-1"));
    assert(hostMatches(["*"], "anything.at+all"));
    assertEquals(metricValue("mem.usedPct", sample(T0)), 50);
    assertEquals(
      metricValue("swap.usedPct", sample(T0, { swap: { usedMb: 512, totalMb: 2048 } })),
      25,
    );
    assertEquals(
      metricValue("temp.maxC", sample(T0, { temps: [{ name: "a", c: 40 }, { name: "b", c: 71 }] })),
      71,
    );
    assertEquals(
      metricValue("load1", sample(T0, { cpu: { pct: 1, cores: [], load: null } })),
      null,
    );
  } finally {
    store.close();
  }
});

Deno.test("absence: fires after forS without a push, resolves on the next push", () => {
  const store = Store.open(":memory:");
  try {
    const { engine, state } = engineOver(store, [absenceRule()]);
    const agents = [agent("web-1", T0), agent("db-1", T0 - 300 * S)];
    state.now = T0 + 119 * S;
    engine.tick(agents);
    assertEquals(state.notifications.map((n) => n.alert.host), ["db-1"]);
    assertEquals(state.notifications[0].alert.message, "db-1: no sample for 419 s");
    state.now = T0 + 120 * S;
    engine.tick(agents);
    assertEquals(state.notifications.map((n) => n.alert.host), ["db-1", "web-1"]);
    assertEquals(state.notifications[1].alert.value, 120);
    // db-1 pushes: resolved at once, before any tick; the firing one's value keeps counting.
    state.now = T0 + 130 * S;
    engine.ingest("db-1", cpu(state.now, 1));
    assertEquals(state.notifications.map((n) => `${n.kind} ${n.alert.host}`), [
      "firing db-1",
      "firing web-1",
      "resolved db-1",
    ]);
    engine.tick([agent("web-1", T0), agent("db-1", state.now)]);
    assertEquals(store.firingAlerts().map((a) => [a.host, a.value]), [["web-1", 130]]);
    // A revoked agent's alert resolves and no absence fires for it.
    engine.tick([
      {
        ...agent("web-1", T0),
        publicKey: "",
        revokedAt: state.now,
        auth: { status: "revoked", revokedAt: state.now },
      },
      agent("db-1", state.now),
    ]);
    assertEquals(store.firingAlerts(), []);
    assertEquals(state.notifications.at(-1)?.alert.message, "web-1: agent revoked");
  } finally {
    store.close();
  }
});

Deno.test("flapping: more than 4 state changes in 30 min hold the notifications", () => {
  const store = Store.open(":memory:");
  try {
    const { engine, state } = engineOver(store, [cpuRule({ forS: 0 })]);
    let t = T0;
    const cycle = () => {
      engine.ingest("web-1", cpu(t, 90)); // fires
      t += 10 * S;
      engine.ingest("web-1", cpu(t, 10));
      t += 60 * S;
      engine.ingest("web-1", cpu(t, 10)); // resolves (60 s)
      t += 10 * S;
    };
    cycle();
    cycle();
    assertEquals(state.notifications.length, 4);
    engine.ingest("web-1", cpu(t, 90)); // the fifth change in 30 min
    assertEquals(state.notifications.length, 4, "held");
    const held = store.firingAlerts()[0];
    assertEquals([held.flapping, held.notifiedAt], [true, null]);
    assert(engine.document().alerts[0].flapping);
    // Half an hour later the window has emptied: the next change is told.
    t += 31 * 60 * S;
    engine.ingest("web-1", cpu(t, 10));
    engine.ingest("web-1", cpu(t + 60 * S, 10));
    assertEquals(state.notifications.map((n) => n.kind).at(-1), "resolved");
    assertEquals(state.notifications.length, 5);
    assertEquals(store.alert(held.id)?.flapping, false);
  } finally {
    store.close();
  }
});

Deno.test("silences: a rule, a host glob, or both; expired ones don't count", () => {
  const store = Store.open(":memory:");
  try {
    const { engine, state } = engineOver(store, [cpuRule({ forS: 0 }), absenceRule({ forS: 60 })]);
    store.insertSilence({
      rule: "cpu-high",
      host: null,
      until: T0 + 600 * S,
      reason: "deploy",
      by: "jo",
      now: T0,
    });
    engine.ingest("web-1", cpu(T0, 90));
    assertEquals(state.notifications.length, 0, "silenced by rule");
    assertEquals(store.firingAlerts().length, 1, "the alert exists all the same");
    assertEquals(engine.list("firing", 10)[0].silenced, true);
    assertEquals(store.firingAlerts()[0].notifiedAt, null);
    // A host glob silence for every rule on db-*.
    store.insertSilence({
      rule: null,
      host: "db-*",
      until: T0 + 600 * S,
      reason: "maintenance",
      by: "jo",
      now: T0,
    });
    state.now = T0 + 100 * S;
    engine.tick([agent("db-1", T0), agent("web-2", T0)]);
    assertEquals(
      state.notifications.map((n) => n.alert.host),
      ["web-2"],
      "db-1's absence is silenced",
    );
    // Once the silences expire, the next change is told and `silenced` is false.
    state.now = T0 + 601 * S;
    assertEquals(engine.list("firing", 10).every((a) => !a.silenced), true);
    engine.ingest("web-3", cpu(state.now, 90));
    assertEquals(state.notifications.at(-1)?.alert.host, "web-3");
    assertEquals(store.silences(state.now), []);
  } finally {
    store.close();
  }
});

Deno.test("disk: one alert per volume, keyed host/volume; a vanished volume resolves", () => {
  const store = Store.open(":memory:");
  try {
    const disk: Rule = {
      ...cpuRule({ id: "disk-90", forS: 0 }),
      metric: "disk.usedPct",
      value: 90,
    } as Rule;
    const { engine, state } = engineOver(store, [disk]);
    const disks = (root: number, data: number) => [
      { name: "root", mount: "/", totalGb: 100, freeGb: 100 - root },
      { name: "data", mount: "/data", totalGb: 1000, freeGb: 1000 - 10 * data },
    ];
    engine.ingest("web-1", sample(T0, { disk: disks(95, 50) }));
    assertEquals(state.notifications.map((n) => n.alert.key), ["web-1/root"]);
    assertEquals(state.notifications[0].alert.message, "web-1: disk root used % 95 > 90 for 0 s");
    engine.ingest("web-1", sample(T0 + 10 * S, { disk: disks(95, 92) }));
    assertEquals(state.notifications.map((n) => n.alert.key), ["web-1/root", "web-1/data"]);
    // root is freed: it resolves alone after 60 s; data keeps firing.
    engine.ingest("web-1", sample(T0 + 20 * S, { disk: disks(50, 92) }));
    engine.ingest("web-1", sample(T0 + 80 * S, { disk: disks(50, 92) }));
    assertEquals(store.firingAlerts().map((a) => a.key), ["web-1/data"]);
    // data is unmounted: no longer reported counts as false, so it resolves after 60 s too.
    engine.ingest("web-1", sample(T0 + 90 * S, { disk: disks(50, 0).slice(0, 1) }));
    engine.ingest("web-1", sample(T0 + 150 * S, { disk: disks(50, 0).slice(0, 1) }));
    assertEquals(store.firingAlerts(), []);
    assertEquals(
      state.notifications.at(-1)?.alert.message,
      "web-1: disk data used % no longer reported",
    );
    // Another host's root is its own key.
    engine.ingest("db-1", sample(T0 + 150 * S, { disk: disks(99, 0) }));
    assertEquals(store.firingAlerts().map((a) => a.key), ["db-1/root"]);
  } finally {
    store.close();
  }
});

Deno.test("renotify and ack: told again every renotifyS until acknowledged", () => {
  const store = Store.open(":memory:");
  try {
    const { engine, state } = engineOver(store, [cpuRule({ forS: 0, renotifyS: 600 })]);
    engine.ingest("web-1", cpu(T0, 90));
    state.now = T0 + 599 * S;
    engine.tick([agent("web-1", state.now)]);
    assertEquals(state.notifications.length, 1);
    state.now = T0 + 600 * S;
    engine.tick([agent("web-1", state.now)]);
    assertEquals(state.notifications.map((n) => n.kind), ["firing", "renotify"]);
    state.now = T0 + 1200 * S;
    const id = store.firingAlerts()[0].id;
    const acked = engine.ack(id, "jo");
    assertEquals([acked?.ackedBy, acked?.ackedAt], ["jo", state.now]);
    engine.tick([agent("web-1", state.now)]);
    assertEquals(state.notifications.length, 2, "acknowledged: no more re-notifications");
    assertEquals(engine.ack(999, "jo"), null);
    // Deliveries recorded by the sender show on the alert, newest kept.
    engine.recordDelivery(id, { channel: "ops", ok: false, at: state.now, error: "HTTP 500" });
    engine.recordDelivery(id, { channel: "ops", ok: true, at: state.now + 1 });
    assertEquals(store.alert(id)?.deliveries.map((d) => d.ok), [false, true]);
  } finally {
    store.close();
  }
});

Deno.test("rules change live: a removed rule's alert resolves quietly; a restart finds the firing", () => {
  const store = Store.open(":memory:");
  try {
    const { engine, state } = engineOver(store, [cpuRule({ forS: 0 })]);
    engine.ingest("web-1", cpu(T0, 90));
    state.rules = [];
    state.now = T0 + 10 * S;
    engine.tick([agent("web-1", state.now)]);
    assertEquals(store.firingAlerts(), []);
    assertEquals(state.notifications.length, 1, "no 'resolved' for a rule that is gone");
    assert(store.alert(1)?.message.endsWith("(rule removed)"));
    // Fire again, then a fresh engine over the same database resolves it.
    state.rules = [cpuRule({ forS: 0 })];
    engine.ingest("web-1", cpu(state.now, 90));
    const second = engineOver(store, [cpuRule({ forS: 0 })]);
    second.state.now = state.now + 100 * S;
    second.engine.ingest("web-1", cpu(second.state.now, 10));
    second.engine.ingest("web-1", cpu(second.state.now + 60 * S, 10));
    assertEquals(store.firingAlerts(), []);
    assertEquals(second.state.notifications.map((n) => n.kind), ["resolved"]);
  } finally {
    store.close();
  }
});

Deno.test("B-5: RuleTrack transitions, ack disallowed on resolved, and delivery cache sync", () => {
  const store = Store.open(":memory:");
  try {
    const { engine, state } = engineOver(store, [cpuRule({ forS: 30, renotifyS: 600 })]);
    assertEquals(engine.trackState("cpu-high", "web-1"), { state: "ok" });
    engine.ingest("web-1", cpu(T0, 90));
    assertEquals(engine.trackState("cpu-high", "web-1"), { state: "pending-fire", since: T0 });
    engine.ingest("web-1", cpu(T0 + 10 * S, 50));
    assertEquals(engine.trackState("cpu-high", "web-1"), { state: "ok" });
    engine.ingest("web-1", cpu(T0 + 20 * S, 90));
    engine.ingest("web-1", cpu(T0 + 50 * S, 92));
    assertEquals(engine.trackState("cpu-high", "web-1"), { state: "firing" });

    const id = store.firingAlerts()[0].id;
    engine.recordDelivery(id, { channel: "ops", ok: true, at: T0 + 51 * S });
    // Trigger a renotify and verify the delivery recorded earlier is still present on the alert.
    state.now = T0 + 700 * S;
    engine.tick([agent("web-1", state.now)]);
    assertEquals(state.notifications.at(-1)?.kind, "renotify");
    assertEquals(state.notifications.at(-1)?.alert.deliveries.length, 1);

    // Move to pending-resolve, then resolve.
    engine.ingest("web-1", cpu(T0 + 710 * S, 10));
    assertEquals(engine.trackState("cpu-high", "web-1"), {
      state: "pending-resolve",
      since: T0 + 710 * S,
    });
    engine.ingest("web-1", cpu(T0 + 770 * S, 10));
    assertEquals(engine.trackState("cpu-high", "web-1"), { state: "ok" });
    assertEquals(store.alert(id)?.state, "resolved");

    // Resolved alerts cannot be acknowledged (engine and store both refuse).
    assertEquals(engine.ack(id, "jo"), null);
    assertEquals(store.ackAlert(id, "jo", state.now), null);
    assertEquals(store.alert(id)?.ackedBy, null);
    assertEquals(store.alert(id)?.ackedAt, null);
  } finally {
    store.close();
  }
});

Deno.test("B-5: flapping clears in SQLite once settled and resumes re-notifications (including across restart)", () => {
  const store = Store.open(":memory:");
  try {
    const rule = cpuRule({ forS: 0, renotifyS: 600 });
    const { engine, state } = engineOver(store, [rule]);
    let t = T0;
    const cycle = () => {
      engine.ingest("web-1", cpu(t, 90));
      t += 10 * S;
      engine.ingest("web-1", cpu(t, 10));
      t += 60 * S;
      engine.ingest("web-1", cpu(t, 10));
      t += 10 * S;
    };
    cycle();
    cycle();
    engine.ingest("web-1", cpu(t, 90)); // 5th change -> flapping = true, held
    const held = store.firingAlerts()[0];
    assertEquals([held.flapping, held.notifiedAt], [true, null]);
    const beforeCount = state.notifications.length;

    // Advance past FLAP_WINDOW_MS (30 min) without resolving: tick clears flapping and resumes renotify.
    state.now = t + 31 * 60 * S;
    engine.tick([agent("web-1", state.now)]);
    assertEquals(store.alert(held.id)?.flapping, false);
    assertEquals(state.notifications.length, beforeCount + 1);
    assertEquals(state.notifications.at(-1)?.kind, "renotify");

    // Simulate a hub restart with stale flapping=1 left in SQLite.
    store.setAlertFlapping(held.id, true);
    const restarted = new AlertEngine({
      store,
      rules: () => [rule],
      now: () => state.now,
      notify: (n) => state.notifications.push(n),
      onChange: () => state.changes++,
    });
    assertEquals(store.alert(held.id)?.flapping, false, "stale DB flapping cleared on startup");
    assertEquals(restarted.list("firing", 10)[0].flapping, false);
  } finally {
    store.close();
  }
});

Deno.test("B-5: revokeHost and re-enroll same-ID generation prevent inheriting stale alerts", () => {
  const store = Store.open(":memory:");
  try {
    const { engine, state } = engineOver(store, [cpuRule({ forS: 30 })]);
    // Prime a firing alert and a pending-fire track on web-1.
    engine.ingest("web-1", cpu(T0, 95));
    engine.ingest("web-1", cpu(T0 + 30 * S, 95));
    assertEquals(store.firingAlerts().length, 1);

    // Immediate revocation resolves open alerts and clears tracks without waiting for tick().
    state.now = T0 + 35 * S;
    engine.revokeHost("web-1");
    assertEquals(store.firingAlerts(), []);
    assertEquals(engine.trackState("cpu-high", "web-1"), { state: "ok" });
    assertEquals(state.notifications.at(-1)?.alert.message, "web-1: agent revoked");

    // Also test out-of-band revoke + re-enroll same ID detected on tick() via enrolledAt/key generation.
    engine.ingest("web-1", cpu(T0 + 40 * S, 95));
    engine.ingest("web-1", cpu(T0 + 70 * S, 95));
    assertEquals(store.firingAlerts().length, 1);
    state.now = T0 + 75 * S;
    engine.tick([agent("web-1", state.now)]);
    assertEquals(store.firingAlerts().length, 1);
    // Re-enrolled with a new key & newer enrolledAt (even without a revoked tick in between).
    state.now = T0 + 76 * S;
    engine.tick([{
      ...agent("web-1", state.now),
      publicKey: "new-key",
      enrolledAt: state.now,
    }]);
    assertEquals(store.firingAlerts(), []);
  } finally {
    store.close();
  }
});
