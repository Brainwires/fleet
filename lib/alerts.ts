// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Fleet Monitor's alerts in the app: the hub's `event: alerts` document (docs/contracts/monitor-api.md)
// parsed leniently (another program's word: every number clamped, every text stripped of control
// characters, a malformed alert dropped), the OS notifications it calls for (once per alert and
// state), the Ack and "Silence 1 h" controls (their dialog and the admin API request), the join
// token "Add a server" mints, and the alerts in the agents' `machines.json`. Pure: no I/O
// (lib/deno-machines.ts talks to the hub; lib/alert-runner.ts runs the controls).

import type { FleetNotification, SeenKeys } from "./notify.ts";

/** One delivery of an alert's notification to one of the hub's channels. */
export interface AlertDelivery {
  readonly channel: string;
  readonly ok: boolean;
  readonly at: number;
  readonly error: string | null;
}

export type AlertState = "firing" | "resolved";
export type AlertSeverity = "info" | "warning" | "critical";

/** One alert, as the hub's alerts document has it. */
export interface MonitorAlert {
  readonly id: number;
  readonly rule: string;
  readonly host: string;
  /** `host`, or `host/volume` for a per-volume metric. */
  readonly key: string;
  readonly state: AlertState;
  readonly severity: AlertSeverity;
  /** `null` for an absence rule. */
  readonly metric: string | null;
  /** The latest value (seconds without a sample, for absence). */
  readonly value: number | null;
  readonly message: string;
  readonly startedAt: number;
  readonly resolvedAt: number | null;
  readonly ackedBy: string | null;
  readonly ackedAt: number | null;
  readonly flapping: boolean;
  readonly silenced: boolean;
  readonly deliveries: readonly AlertDelivery[];
}

export interface AlertsDoc {
  readonly at: number;
  readonly alerts: readonly MonitorAlert[];
}

/** Caps on what Fleet keeps from the hub (the stream sends at most 200 alerts). */
export const MAX_ALERTS = 200;
export const MAX_DELIVERIES = 20;

const obj = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {};
const list = (v: unknown, max: number): unknown[] => Array.isArray(v) ? v.slice(0, max) : [];
const time = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, 1e14) : null;
const text = (v: unknown, max: number): string =>
  // deno-lint-ignore no-control-regex
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max) : "";

/** An agent id (the hub's `AGENT_ID`). */
export const AGENT_ID = /^[A-Za-z0-9][\w.+-]{0,99}$/;
/** A rule id (the hub's `RULE_ID`). */
export const RULE_ID = /^[A-Za-z0-9][\w.-]{0,63}$/;

function parseDelivery(raw: unknown): AlertDelivery | null {
  const r = obj(raw);
  const channel = text(r.channel, 64);
  const at = time(r.at);
  if (!channel || typeof r.ok !== "boolean" || at === null) return null;
  return { channel, ok: r.ok, at, error: r.ok ? null : text(r.error, 200) || "failed" };
}

/** One alert from the hub, or `null` when it isn't one. */
export function parseAlert(raw: unknown): MonitorAlert | null {
  const r = obj(raw);
  const id = r.id;
  const host = text(r.host, 100);
  const rule = text(r.rule, 64);
  const startedAt = time(r.startedAt);
  if (
    typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || !AGENT_ID.test(host) ||
    !RULE_ID.test(rule) || startedAt === null || (r.state !== "firing" && r.state !== "resolved")
  ) {
    return null;
  }
  const value = typeof r.value === "number" && Number.isFinite(r.value)
    ? Math.min(1e12, Math.max(-1e12, r.value))
    : null;
  return {
    id,
    rule,
    host,
    key: text(r.key, 240) || host,
    state: r.state,
    severity: r.severity === "critical" || r.severity === "info" ? r.severity : "warning",
    metric: typeof r.metric === "string" ? text(r.metric, 32) : null,
    value,
    message: text(r.message, 400),
    startedAt,
    resolvedAt: time(r.resolvedAt),
    ackedBy: typeof r.ackedBy === "string" ? text(r.ackedBy, 64) : null,
    ackedAt: time(r.ackedAt),
    flapping: r.flapping === true,
    silenced: r.silenced === true,
    deliveries: list(r.deliveries, MAX_DELIVERIES).map(parseDelivery).filter((
      d,
    ): d is AlertDelivery => d !== null),
  };
}

/** The hub's alerts document, or `null` when it isn't one (each malformed alert is dropped). */
export function parseAlertsDoc(raw: unknown): AlertsDoc | null {
  const r = obj(raw);
  if (!Array.isArray(r.alerts)) return null;
  return {
    at: time(r.at) ?? 0,
    alerts: list(r.alerts, MAX_ALERTS).map(parseAlert).filter((a): a is MonitorAlert => a !== null),
  };
}

const SEVERITY_RANK: Readonly<Record<AlertSeverity, number>> = { critical: 0, warning: 1, info: 2 };

/** Firing first (the most severe, then the newest), then the resolved, newest first. */
export function sortAlerts(alerts: readonly MonitorAlert[]): MonitorAlert[] {
  return [...alerts].sort((a, b) => {
    if (a.state !== b.state) return a.state === "firing" ? -1 : 1;
    if (a.state === "firing") {
      return SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.startedAt - a.startedAt;
    }
    return (b.resolvedAt ?? b.startedAt) - (a.resolvedAt ?? a.startedAt);
  });
}

/** The channels whose newest delivery of this alert failed, with why. */
export function failedDeliveries(a: MonitorAlert): AlertDelivery[] {
  const newest = new Map<string, AlertDelivery>();
  for (const d of a.deliveries) {
    const prev = newest.get(d.channel);
    if (!prev || d.at >= prev.at) newest.set(d.channel, d);
  }
  return [...newest.values()].filter((d) => !d.ok);
}

/** The alert's value in plain words ("93.2%", "silent 3m", "71°C"). */
export function alertValueText(a: MonitorAlert): string {
  if (a.value === null) return "—";
  const v = Math.round(a.value * 10) / 10;
  if (a.metric === null) {
    const s = Math.round(a.value);
    return `silent ${s < 90 ? `${s}s` : `${Math.round(s / 60)}m`}`;
  }
  if (/usedPct$|\.pct$/.test(a.metric)) return `${v}%`;
  if (a.metric === "temp.maxC") return `${v}°C`;
  return String(v);
}

// ---- notifications ----

/** A started or resolved alert older than this before Fleet started is old news. */
export const ALERT_NEWS_MS = 60_000;
/** A seen key whose alert left the document is forgotten after this long. */
export const ALERT_FORGET_MS = 24 * 3600_000;

/**
 * The OS notifications the alerts call for that `seen` hasn't had: one when an alert fires and one
 * when it resolves, keyed by alert id and state, so a reconnect's fresh document (the same alerts)
 * repeats nothing. Marked seen without a notice: the past (before Fleet started), and every alert
 * while `on` is false (turning the setting back on doesn't replay them). Silenced or flapping
 * alerts are NOT marked seen while suppressed — if the silence expires or flapping settles while
 * the alert is still firing, the desktop notification fires then.
 */
export function alertNotifications(
  alerts: readonly MonitorAlert[],
  seen: SeenKeys,
  startedAt: number,
  now: number,
  on: boolean,
): FleetNotification[] {
  const out: FleetNotification[] = [];
  // Forget an alert a day after it left the document (the hub shows the resolved for 24 h).
  const live = new Set(alerts.map((a) => `monitor:${a.id}:${a.state}`));
  for (const [k, t] of seen) {
    if (k.startsWith("monitor:") && !live.has(k) && now - t > ALERT_FORGET_MS) seen.delete(k);
  }
  for (const a of alerts) {
    const key = `monitor:${a.id}:${a.state}`;
    if (seen.has(key)) continue;
    const at = a.state === "firing" ? a.startedAt : a.resolvedAt ?? a.startedAt;
    if (!on || at < startedAt - ALERT_NEWS_MS) {
      seen.set(key, now);
      continue;
    }
    // Temporarily suppressed: leave out of `seen` so expiry / un-flapping notifies while firing.
    if (a.silenced || a.flapping) continue;
    seen.set(key, now);
    const where = a.key === a.host ? a.host : a.key;
    out.push(
      a.state === "firing"
        ? {
          key,
          title: `${a.severity === "critical" ? "Critical: " : ""}${a.rule} on ${where}`,
          body: a.message || `${a.rule} fired (${alertValueText(a)}).`,
        }
        : {
          key,
          title: `Resolved: ${a.rule} on ${where}`,
          body: a.message || `${a.rule} is back to normal.`,
        },
    );
  }
  return out;
}

// ---- the controls (Ack, Silence 1 h) ----

/** What the page asks: acknowledge one alert, or silence a rule on a host for an hour. */
export type AlertRequest =
  | { readonly kind: "ack"; readonly id: number; readonly rule: string; readonly host: string }
  | { readonly kind: "silence"; readonly rule: string; readonly host: string };

/** How long "Silence 1 h" silences. */
export const SILENCE_S = 3600;

/** The page's alert control, or `null` when it isn't valid. */
export function parseAlertRequest(raw: unknown): AlertRequest | null {
  const r = obj(raw);
  const rule = typeof r.rule === "string" && RULE_ID.test(r.rule) ? r.rule : null;
  const host = typeof r.host === "string" && AGENT_ID.test(r.host) ? r.host : null;
  if (!rule || !host) return null;
  if (r.kind === "ack") {
    const id = r.id;
    return typeof id === "number" && Number.isSafeInteger(id) && id > 0
      ? { kind: "ack", id, rule, host }
      : null;
  }
  return r.kind === "silence" ? { kind: "silence", rule, host } : null;
}

/** The OS dialog's question and its confirm button. */
export function alertDialog(c: AlertRequest): { message: string; confirmLabel: string } {
  return c.kind === "ack"
    ? {
      message: `Acknowledge ${c.rule} on ${c.host}? The hub stops repeating its notification.`,
      confirmLabel: "Acknowledge",
    }
    : {
      message:
        `Silence ${c.rule} on ${c.host} for 1 hour? Its alerts still show, but the hub sends no notifications.`,
      confirmLabel: "Silence 1 h",
    };
}

/** The admin API request for a control, acting as `actor` (monitor-api: `by`). */
export function alertApiRequest(
  c: AlertRequest,
  actor: string,
): { method: "POST"; path: string; body: Readonly<Record<string, unknown>> } {
  return c.kind === "ack"
    ? { method: "POST", path: `/api/monitor/v1/alerts/${c.id}/ack`, body: { by: actor } }
    : {
      method: "POST",
      path: "/api/monitor/v1/silences",
      body: {
        rule: c.rule,
        host: c.host,
        forS: SILENCE_S,
        reason: `silenced for 1 h from Fleet by ${actor}`,
        by: actor,
      },
    };
}

// ---- Add a server (join tokens) ----

/** A join token's name: the agent id it fixes. */
export const JOIN_NAME = AGENT_ID;
/** How long a join token from "Add a server" lives. */
export const JOIN_TTL_S = 3600;

/** A minted join token and its three join lines. */
export interface JoinToken {
  readonly token: string;
  readonly expiresAt: number;
  readonly name: string | null;
  readonly commands: { readonly sh: string; readonly powershell: string; readonly docker: string };
}

/** The page's join token request: an optional name (`null`), or `false` when the name is invalid. */
export function parseJoinRequest(raw: unknown): { name: string | null } | false {
  const n = obj(raw).name;
  if (n === undefined || n === null || n === "") return { name: null };
  return typeof n === "string" && JOIN_NAME.test(n) ? { name: n } : false;
}

/** The hub's join token answer, or `null`. */
export function parseJoinToken(raw: unknown): JoinToken | null {
  const r = obj(raw);
  const c = obj(r.commands);
  const token = typeof r.token === "string" && /^fj_[A-Za-z0-9_-]{8,200}$/.test(r.token)
    ? r.token
    : null;
  const expiresAt = time(r.expiresAt);
  if (!token || expiresAt === null) return null;
  const line = (v: unknown) => text(v, 2000);
  if (!line(c.sh) || !line(c.powershell) || !line(c.docker)) return null;
  return {
    token,
    expiresAt,
    name: typeof r.name === "string" && JOIN_NAME.test(r.name) ? r.name : null,
    commands: { sh: line(c.sh), powershell: line(c.powershell), docker: line(c.docker) },
  };
}

/** The three join lines as the page lists them. */
export function joinCommandList(
  t: JoinToken,
): { key: "sh" | "powershell" | "docker"; label: string; command: string }[] {
  return [
    { key: "sh", label: "Linux / macOS", command: t.commands.sh },
    {
      key: "powershell",
      label: "Windows (PowerShell, as Administrator)",
      command: t.commands.powershell,
    },
    { key: "docker", label: "Docker", command: t.commands.docker },
  ];
}

// ---- the agents' file ----

/** The alerts in `machines.json`, snake_case (`null`: the service sends no alerts). */
export function agentAlerts(alerts: readonly MonitorAlert[] | null): unknown[] | null {
  if (alerts === null) return null;
  const s = (t: number | null) => (t === null ? null : Math.round(t / 1000));
  return sortAlerts(alerts).map((a) => ({
    id: a.id,
    rule: a.rule,
    host: a.host,
    key: a.key,
    state: a.state,
    severity: a.severity,
    metric: a.metric,
    value: a.value,
    message: a.message,
    started_at: s(a.startedAt),
    resolved_at: s(a.resolvedAt),
    acked_by: a.ackedBy,
    acked_at: s(a.ackedAt),
    flapping: a.flapping,
    silenced: a.silenced,
    failed_deliveries: failedDeliveries(a).map((d) => ({ channel: d.channel, error: d.error })),
  }));
}
