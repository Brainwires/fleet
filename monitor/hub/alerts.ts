// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The alert state machine (docs/monitor.md "Alerts"). Threshold rules are evaluated on every sample
// in sample time: the condition true without a break for `forS` fires the alert; false without a
// break for HYSTERESIS_MS resolves it (a value that can't be read leaves the state as it is, except a
// volume that stopped being reported, which counts as false). Absence rules are evaluated on the
// hub's clock every tick: no push for `forS` fires; the next push resolves. A rule's `hosts` globs
// pick the agents. A notification goes out on firing and on resolved (and again every `renotifyS`
// while firing, when set and not acknowledged), unless a silence matches or the alert is flapping
// (more than FLAP_CHANGES state changes in FLAP_WINDOW_MS: the change is recorded, the message held).
// Alert keys: `host` for a machine metric, `host/volume` for `disk.usedPct`. The store holds the
// alerts; this class holds the per-key timers (rebuilt from the samples after a restart) and emits
// notifications through an injected callback, so the tests need no channel and no clock.

import type { Rule, ThresholdRule } from "./config.ts";
import type { AgentRow, AlertRow, Delivery, Store } from "./store.ts";
import type { Sample } from "../shared/sample.ts";
import { usedPct } from "./store.ts";

export const HYSTERESIS_MS = 60_000;
export const FLAP_WINDOW_MS = 30 * 60_000;
export const FLAP_CHANGES = 4;
/** Resolved alerts stay in the alerts document this long. */
export const RESOLVED_SHOWN_MS = 24 * 3_600_000;
export const DOC_MAX_ALERTS = 200;

export type NotificationKind = "firing" | "resolved" | "renotify";

export interface Notification {
  readonly kind: NotificationKind;
  readonly alert: AlertRow;
  readonly rule: Rule;
}

/** An alert as the API and the stream show it. */
export interface AlertView extends AlertRow {
  readonly silenced: boolean;
}

export interface AlertsDoc {
  readonly at: number;
  readonly alerts: readonly AlertView[];
}

export interface AlertDeps {
  readonly store: Store;
  /** The rules in force now (the live config's). */
  rules(): readonly Rule[];
  now(): number;
  /** Send this (the engine records the deliveries the caller reports back). */
  notify(n: Notification): void;
  /** The alerts document changed. */
  onChange(): void;
}

/** Linear-time `*` and `?` wildcard matcher (no regex backtracking). */
function globMatch(pattern: string, text: string): boolean {
  let pi = 0, ti = 0, star = -1, match = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === text[ti])) {
      pi++;
      ti++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      star = pi++;
      match = ti;
    } else if (star !== -1) {
      pi = star + 1;
      ti = ++match;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

/** `*` and `?` globs over an agent id, case-sensitive. */
export function hostMatches(globs: readonly string[], host: string): boolean {
  return globs.some((g) => globMatch(g, host));
}

const pct = (used: number, total: number): number | null =>
  total > 0 ? Math.max(0, Math.min(100, 100 * used / total)) : null;

/** A sample's value of a machine metric (not `disk.usedPct`), or null when it can't be read. */
export function metricValue(metric: ThresholdRule["metric"], s: Sample): number | null {
  switch (metric) {
    case "cpu.pct":
      return s.cpu.pct;
    case "mem.usedPct":
      return s.mem ? pct(s.mem.usedMb, s.mem.totalMb) : null;
    case "swap.usedPct":
      return s.swap ? pct(s.swap.usedMb, s.swap.totalMb) : null;
    case "load1":
      return s.cpu.load ? s.cpu.load[0] : null;
    case "temp.maxC":
      return s.temps.length ? Math.max(...s.temps.map((t) => t.c)) : null;
    case "gpu.pct":
      return s.gpu ? s.gpu.pct : null;
    case "disk.usedPct":
      return null;
  }
}

export function compare(value: number, op: ThresholdRule["op"], target: number): boolean {
  switch (op) {
    case ">":
      return value > target;
    case ">=":
      return value >= target;
    case "<":
      return value < target;
    case "<=":
      return value <= target;
  }
}

const fmt = (v: number): string => (Number.isInteger(v) ? String(v) : v.toFixed(1));

interface Track {
  trueSince: number | null;
  falseSince: number | null;
}

const trackKey = (rule: string, key: string): string => `${rule}\u0000${key}`;

export class AlertEngine {
  /** Firing alerts by rule + key (what the store says, kept here to avoid a query per sample). */
  private readonly firing = new Map<string, AlertRow>();
  private readonly tracks = new Map<string, Track>();
  /** State-change times per rule + key, for flapping. */
  private readonly changes = new Map<string, number[]>();

  constructor(private readonly d: AlertDeps) {
    for (const a of d.store.firingAlerts()) this.firing.set(trackKey(a.rule, a.key), a);
  }

  private silenced(a: AlertRow, now: number): boolean {
    return this.d.store.silences(now).some((s) =>
      (s.rule === null || s.rule === a.rule) && (s.host === null || hostMatches([s.host], a.host))
    );
  }

  /** Record a state change; true when the key is now flapping. */
  private recordChange(k: string, at: number): boolean {
    const list = (this.changes.get(k) ?? []).filter((t) => t > at - FLAP_WINDOW_MS);
    list.push(at);
    this.changes.set(k, list);
    return list.length > FLAP_CHANGES;
  }

  private fire(
    rule: Rule,
    host: string,
    key: string,
    at: number,
    value: number | null,
    message: string,
  ): void {
    const k = trackKey(rule.id, key);
    const flapping = this.recordChange(k, at);
    const alert = this.d.store.insertAlert({
      rule: rule.id,
      host,
      key,
      severity: rule.severity,
      metric: rule.kind === "threshold" ? rule.metric : null,
      value,
      message,
      startedAt: at,
      flapping,
    });
    this.firing.set(k, alert);
    this.send("firing", alert, rule, flapping);
    this.d.onChange();
  }

  private resolve(
    rule: Rule | null,
    alert: AlertRow,
    at: number,
    value: number | null,
    message: string,
  ): void {
    const k = trackKey(alert.rule, alert.key);
    const flapping = this.recordChange(k, at);
    this.d.store.resolveAlert(alert.id, at, value, message, flapping);
    this.firing.delete(k);
    this.tracks.delete(k);
    const resolved = this.d.store.alert(alert.id);
    if (rule && resolved) this.send("resolved", resolved, rule, flapping);
    this.d.onChange();
  }

  private send(kind: NotificationKind, alert: AlertRow, rule: Rule, flapping: boolean): void {
    const now = this.d.now();
    if (flapping || this.silenced(alert, now)) return;
    this.d.store.setAlertNotified(alert.id, now);
    const fresh = this.d.store.alert(alert.id) ?? alert;
    if (fresh.state === "firing") this.firing.set(trackKey(fresh.rule, fresh.key), fresh);
    this.d.notify({ kind, alert: fresh, rule });
  }

  /** The channels' answers, shown on the alert. */
  recordDelivery(alertId: number, delivery: Delivery): void {
    this.d.store.addDelivery(alertId, delivery);
    this.d.onChange();
  }

  private evaluate(
    rule: ThresholdRule,
    host: string,
    key: string,
    value: number | null,
    t: number,
    label: string,
  ): void {
    const k = trackKey(rule.id, key);
    const firing = this.firing.get(k);
    const track = this.tracks.get(k) ?? { trueSince: null, falseSince: null };
    this.tracks.set(k, track);
    const cond = value !== null && compare(value, rule.op, rule.value);
    if (cond) {
      track.falseSince = null;
      if (track.trueSince === null || track.trueSince > t) track.trueSince = t;
      if (firing) {
        if (firing.value !== value) {
          this.d.store.updateAlertValue(firing.id, value);
          this.firing.set(k, { ...firing, value });
        }
      } else if (t - track.trueSince >= rule.forS * 1000) {
        this.fire(
          rule,
          host,
          key,
          t,
          value,
          `${label} ${fmt(value!)} ${rule.op} ${fmt(rule.value)} for ${Math.round(rule.forS)} s`,
        );
      }
    } else {
      track.trueSince = null;
      if (track.falseSince === null || track.falseSince > t) track.falseSince = t;
      if (!firing && value === null) this.tracks.delete(k); // a vanished volume with nothing firing
      if (firing && t - track.falseSince >= HYSTERESIS_MS) {
        this.resolve(
          rule,
          firing,
          t,
          value,
          value === null ? `${label} no longer reported` : `${label} back to ${fmt(value)}`,
        );
      }
    }
  }

  /** One accepted sample of a host (in time order per host). Also resolves that host's absences. */
  ingest(host: string, s: Sample): void {
    const now = this.d.now();
    const t = s.t;
    for (const rule of this.d.rules()) {
      if (!hostMatches(rule.hosts, host)) continue;
      if (rule.kind === "absence") {
        const firing = this.firing.get(trackKey(rule.id, host));
        if (firing) this.resolve(rule, firing, now, 0, `${host}: reporting again`);
        continue;
      }
      if (rule.metric === "disk.usedPct") {
        const seen = new Set<string>();
        for (const d of s.disk) {
          if (seen.has(d.name)) continue;
          seen.add(d.name);
          this.evaluate(
            rule,
            host,
            `${host}/${d.name}`,
            usedPct(d),
            t,
            `${host}: disk ${d.name} used %`,
          );
        }
        // A tracked volume this sample doesn't report counts as false (an unmounted disk resolves).
        const prefix = trackKey(rule.id, `${host}/`);
        for (const k of [...this.tracks.keys(), ...this.firing.keys()]) {
          if (!k.startsWith(prefix)) continue;
          const vol = k.slice(prefix.length);
          if (!seen.has(vol)) {
            this.evaluate(rule, host, `${host}/${vol}`, null, t, `${host}: disk ${vol} used %`);
          }
        }
        continue;
      }
      const value = metricValue(rule.metric, s);
      if (value === null) continue;
      this.evaluate(rule, host, host, value, t, `${host}: ${rule.metric}`);
    }
  }

  /** The hub's clock ticked: absences, re-notifications, rules that went away, revoked agents. */
  tick(agents: readonly AgentRow[]): void {
    const now = this.d.now();
    const rules = this.d.rules();
    const byId = new Map(rules.map((r) => [r.id, r]));
    for (const a of agents) {
      if (a.revokedAt !== null) continue;
      for (const rule of rules) {
        if (rule.kind !== "absence" || !hostMatches(rule.hosts, a.id)) continue;
        const k = trackKey(rule.id, a.id);
        const firing = this.firing.get(k);
        const silentS = Math.floor((now - a.lastAt) / 1000);
        if (silentS >= rule.forS) {
          if (!firing) {
            this.fire(rule, a.id, a.id, now, silentS, `${a.id}: no sample for ${silentS} s`);
          } else if (silentS !== firing.value) {
            this.d.store.updateAlertValue(firing.id, silentS);
            this.firing.set(k, { ...firing, value: silentS });
          }
        } else if (firing) this.resolve(rule, firing, now, silentS, `${a.id}: reporting again`);
      }
    }
    const live = new Set(agents.filter((a) => a.revokedAt === null).map((a) => a.id));
    for (const alert of [...this.firing.values()]) {
      const rule = byId.get(alert.rule);
      if (!rule) {
        this.resolve(null, alert, now, alert.value, `${alert.message} (rule removed)`);
        continue;
      }
      if (!live.has(alert.host)) {
        this.resolve(rule, alert, now, alert.value, `${alert.host}: agent revoked`);
        continue;
      }
      if (
        rule.renotifyS !== null && alert.ackedAt === null && alert.notifiedAt !== null &&
        now - alert.notifiedAt >= rule.renotifyS * 1000
      ) {
        const fresh = this.d.store.alert(alert.id);
        if (fresh && !fresh.flapping) {
          this.send("renotify", fresh, rule, false);
          this.firing.set(trackKey(alert.rule, alert.key), this.d.store.alert(alert.id) ?? fresh);
        }
      }
    }
  }

  /** Acknowledge a firing alert (no more re-notifications); null when there is no such alert. */
  ack(id: number, by: string): AlertRow | null {
    const a = this.d.store.alert(id);
    if (!a) return null;
    const acked = this.d.store.ackAlert(id, by, this.d.now());
    if (acked && acked.state === "firing") this.firing.set(trackKey(acked.rule, acked.key), acked);
    this.d.onChange();
    return acked;
  }

  /** Alerts as the API lists them, with whether a silence covers each now. */
  list(state: "firing" | "resolved" | "all", limit: number): AlertView[] {
    const now = this.d.now();
    const silences = this.d.store.silences(now);
    return this.d.store.alerts(state, limit, now - RESOLVED_SHOWN_MS).map((a) => ({
      ...a,
      silenced: silences.some((s) =>
        (s.rule === null || s.rule === a.rule) && (s.host === null || hostMatches([s.host], a.host))
      ),
    }));
  }

  /** The alerts document: firing first, then the recently resolved. */
  document(): AlertsDoc {
    return { at: this.d.now(), alerts: this.list("all", DOC_MAX_ALERTS) };
  }
}
