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
import {
  type ActiveAgentRow,
  agentAuthStatus,
  type AgentRow,
  type AlertRow,
  type Delivery,
  type FiringAlertRow,
  type Store,
  usedPct,
} from "./store.ts";
import type { Sample } from "../shared/sample.ts";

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
export type AlertView = AlertRow & {
  readonly silenced: boolean;
};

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

/** Explicit lifecycle state of one threshold (rule, key) pair. */
export type RuleTrack =
  | { readonly state: "ok" }
  | { readonly state: "pending-fire"; readonly since: number }
  | { readonly state: "firing" }
  | { readonly state: "pending-resolve"; readonly since: number };

const trackKey = (rule: string, key: string): string => `${rule}\u0000${key}`;
const keyMatchesHost = (k: string, host: string): boolean => {
  const sep = k.indexOf("\u0000");
  if (sep < 0) return false;
  const key = k.slice(sep + 1);
  return key === host || key.startsWith(`${host}/`);
};

export class AlertEngine {
  /** Firing alerts by rule + key (kept strictly synchronized with SQLite). */
  private readonly firing = new Map<string, FiringAlertRow>();
  private readonly tracks = new Map<string, RuleTrack>();
  /** State-change times per rule + key, for flapping. */
  private readonly changes = new Map<string, number[]>();
  /** Last seen active agent generation (`enrolledAt:publicKey`) per host id. */
  private readonly agentGens = new Map<string, string>();

  constructor(private readonly d: AlertDeps) {
    const now = d.now();
    for (let a of d.store.firingAlerts()) {
      if (a.flapping && now - a.startedAt >= FLAP_WINDOW_MS) {
        d.store.setAlertFlapping(a.id, false);
        const fresh = d.store.alert(a.id);
        if (fresh && fresh.state === "firing") a = fresh;
        else a = { ...a, flapping: false };
      }
      const k = trackKey(a.rule, a.key);
      this.firing.set(k, a);
      this.tracks.set(k, { state: "firing" });
    }
  }

  /** Current threshold track state for one (rule, key) pair (useful for inspection and tests). */
  trackState(rule: string, key: string): RuleTrack {
    const k = trackKey(rule, key);
    return this.tracks.get(k) ?? (this.firing.has(k) ? { state: "firing" } : { state: "ok" });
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

  /** Clear `flapping` in SQLite once the flap window has settled without new transitions. */
  private settleFlapping(alert: FiringAlertRow, k: string, now: number): FiringAlertRow {
    const raw = this.changes.get(k);
    let settled: boolean;
    if (raw !== undefined) {
      const recent = raw.filter((t) => t > now - FLAP_WINDOW_MS);
      if (recent.length > 0) this.changes.set(k, recent);
      else this.changes.delete(k);
      settled = recent.length <= FLAP_CHANGES;
    } else {
      settled = now - alert.startedAt >= FLAP_WINDOW_MS;
    }
    if (!alert.flapping || !settled) return alert;
    this.d.store.setAlertFlapping(alert.id, false);
    const fresh = this.d.store.alert(alert.id);
    const updated: FiringAlertRow = fresh && fresh.state === "firing"
      ? fresh
      : { ...alert, flapping: false };
    this.firing.set(k, updated);
    this.d.onChange();
    return updated;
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
    this.tracks.set(k, { state: "firing" });
    this.send("firing", alert, rule, flapping);
    this.d.onChange();
  }

  private resolve(
    rule: Rule | null,
    alert: FiringAlertRow,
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
    if (fresh.state === "firing") {
      const k = trackKey(fresh.rule, fresh.key);
      if (this.firing.get(k)?.id === fresh.id) this.firing.set(k, fresh);
    }
    this.d.notify({ kind, alert: fresh, rule });
  }

  /** The channels' answers, shown on the alert; keeps the firing cache in sync with SQLite. */
  recordDelivery(alertId: number, delivery: Delivery): void {
    this.d.store.addDelivery(alertId, delivery);
    const fresh = this.d.store.alert(alertId);
    if (fresh && fresh.state === "firing") {
      const k = trackKey(fresh.rule, fresh.key);
      if (this.firing.get(k)?.id === fresh.id) this.firing.set(k, fresh);
    }
    this.d.onChange();
  }

  /**
   * Immediately resolve all firing alerts and clear threshold / flap state for a revoked (or
   * newly re-enrolled) host so a subsequent re-enrollment with the same ID never inherits stale
   * alerts or pending timers.
   */
  revokeHost(host: string): void {
    const now = this.d.now();
    const byId = new Map(this.d.rules().map((r) => [r.id, r]));
    for (const alert of [...this.firing.values()]) {
      if (alert.host !== host) continue;
      this.resolve(byId.get(alert.rule) ?? null, alert, now, alert.value, `${host}: agent revoked`);
    }
    for (const k of [...this.tracks.keys()]) {
      if (keyMatchesHost(k, host)) this.tracks.delete(k);
    }
    for (const k of [...this.changes.keys()]) {
      if (keyMatchesHost(k, host)) this.changes.delete(k);
    }
    this.agentGens.delete(host);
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
    const cur: RuleTrack = this.tracks.get(k) ??
      (firing ? { state: "firing" } : { state: "ok" });
    const cond = value !== null && compare(value, rule.op, rule.value);
    if (cond) {
      if (firing) {
        this.tracks.set(k, { state: "firing" });
        if (firing.value !== value) {
          this.d.store.updateAlertValue(firing.id, value);
          this.firing.set(k, { ...firing, value });
        }
      } else {
        const since = cur.state === "pending-fire" && cur.since <= t ? cur.since : t;
        if (t - since >= rule.forS * 1000) {
          this.fire(
            rule,
            host,
            key,
            t,
            value,
            `${label} ${fmt(value!)} ${rule.op} ${fmt(rule.value)} for ${Math.round(rule.forS)} s`,
          );
        } else {
          this.tracks.set(k, { state: "pending-fire", since });
        }
      }
    } else {
      if (firing) {
        const since = cur.state === "pending-resolve" && cur.since <= t ? cur.since : t;
        if (t - since >= HYSTERESIS_MS) {
          this.resolve(
            rule,
            firing,
            t,
            value,
            value === null ? `${label} no longer reported` : `${label} back to ${fmt(value)}`,
          );
        } else {
          this.tracks.set(k, { state: "pending-resolve", since });
        }
      } else {
        this.tracks.delete(k);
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
    const live = new Map<string, ActiveAgentRow>();
    for (const a of agents) {
      const auth = agentAuthStatus(a);
      if (auth.status !== "active") continue;
      live.set(a.id, a as ActiveAgentRow);
      const gen = `${a.enrolledAt}:${auth.publicKey}`;
      const prevGen = this.agentGens.get(a.id);
      if (prevGen !== undefined && prevGen !== gen) {
        this.revokeHost(a.id);
      }
      this.agentGens.set(a.id, gen);
    }
    for (const a of live.values()) {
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
    for (const alert of [...this.firing.values()]) {
      const k = trackKey(alert.rule, alert.key);
      const stored = this.d.store.alert(alert.id);
      if (!stored || stored.state !== "firing") {
        this.firing.delete(k);
        this.tracks.delete(k);
        continue;
      }
      let current: FiringAlertRow = stored;
      this.firing.set(k, current);
      const rule = byId.get(current.rule);
      if (!rule) {
        this.resolve(null, current, now, current.value, `${current.message} (rule removed)`);
        continue;
      }
      const liveAgent = live.get(current.host);
      if (!liveAgent || liveAgent.enrolledAt > current.startedAt) {
        this.resolve(rule, current, now, current.value, `${current.host}: agent revoked`);
        for (const tk of [...this.tracks.keys()]) {
          if (keyMatchesHost(tk, current.host)) this.tracks.delete(tk);
        }
        continue;
      }
      current = this.settleFlapping(current, k, now);
      const since = current.notifiedAt ?? current.startedAt;
      if (
        rule.renotifyS !== null && current.ackedAt === null && !current.flapping &&
        now - since >= rule.renotifyS * 1000
      ) {
        this.send("renotify", current, rule, false);
      }
    }
    for (const id of [...this.agentGens.keys()]) {
      if (!live.has(id)) this.agentGens.delete(id);
    }
  }

  /** Acknowledge a firing alert (no more re-notifications); null when missing or already resolved. */
  ack(id: number, by: string): FiringAlertRow | null {
    const a = this.d.store.alert(id);
    if (!a || a.state !== "firing") return null;
    const acked = this.d.store.ackAlert(id, by, this.d.now());
    if (!acked) return null;
    this.firing.set(trackKey(acked.rule, acked.key), acked);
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
