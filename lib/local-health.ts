// Where the runner scheduler runs, its watchdog's own health file (the runner scheduler
// integration's `localHealthFile`) is local and fresher than the org variable it publishes: when it
// is newer, its pools' health wins (paused from the scheduler's paused-<pool> files); slots and busy
// stay the variable's. Its `pools` keys are the scheduler's pool names (each with its label, slots
// and runner prefix from a current watchdog): they become the doc's per-pool `hosts`, which the pool
// list and the per-host cards read. The label-keyed `pools` entry merges every local pool on that
// label the way the watchdog publishes it (ok while any is).
// Pure: the files come in as values.

import {
  type HealthState,
  type HostHealth,
  parseExtraLabels,
  type PoolHealth,
  type PoolHealthDoc,
} from "./health.ts";
import type { PoolStart } from "./pool-state.ts";
import { seedPools } from "./pools.ts";
import { settings } from "./settings.ts";

type LocalPool = {
  healthy?: unknown;
  reason?: unknown;
  since_epoch?: unknown;
  label?: unknown;
  labels?: unknown;
  extra_labels?: unknown;
  slots?: unknown;
  runner_prefix?: unknown;
  degraded?: unknown;
} | null;

const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** The state with each host's start state (and fresh scheduler `busy` count) attached; unchanged with none. */
export function withStarts(
  state: HealthState,
  starts: Readonly<Record<string, PoolStart>>,
): HealthState {
  if (state.state !== "ok" && state.state !== "stale") return state;
  if (Object.keys(starts).length === 0) return state;
  const hosts: Record<string, HostHealth> = {};
  for (const [id, h] of Object.entries(state.doc.hosts)) {
    const st = starts[id] ?? null;
    hosts[id] = {
      ...h,
      busy: st?.busy ?? h.busy,
      start: st,
    };
  }
  const byLabel = new Map<string, HostHealth[]>();
  for (const h of Object.values(hosts)) {
    const labels = [h.label ?? "", ...(h.extraLabels ?? [])].filter(Boolean);
    for (const label of labels) byLabel.set(label, [...(byLabel.get(label) ?? []), h]);
  }
  const pools: Record<string, PoolHealth> = { ...state.doc.pools };
  for (const [label, hs] of byLabel) {
    const prev = pools[label];
    if (!prev) continue;
    if (hs.some((h) => h.start?.busy != null) && hs.every((h) => h.busy !== null)) {
      pools[label] = { ...prev, busy: hs.reduce((n, h) => n + (h.busy ?? 0), 0) };
    }
  }
  return { state: state.state, doc: { ...state.doc, hosts, pools } };
}

/**
 * Overlay local `paused-<pool>` files onto an already-newer variable state so local pauses are
 * never silently dropped when the org variable's `checkedAt` is newer than the local health file.
 */
function applyLocalPaused(state: HealthState, paused: ReadonlySet<string>): HealthState {
  if (paused.size === 0 || (state.state !== "ok" && state.state !== "stale")) return state;
  const hosts: Record<string, HostHealth> = {};
  let hostsChanged = false;
  for (const [id, h] of Object.entries(state.doc.hosts)) {
    if (paused.has(id) && !h.paused) {
      hosts[id] = { ...h, paused: true, degraded: false };
      hostsChanged = true;
    } else {
      hosts[id] = h;
    }
  }
  const pools: Record<string, PoolHealth> = { ...state.doc.pools };
  let poolsChanged = false;
  const hostEntries = Object.values(hosts);
  if (hostEntries.length > 0) {
    const byLabel = new Map<string, HostHealth[]>();
    for (const h of hostEntries) {
      const labels = [h.label ?? "", ...(h.extraLabels ?? [])].filter(Boolean);
      for (const label of labels) byLabel.set(label, [...(byLabel.get(label) ?? []), h]);
    }
    for (const [label, hs] of byLabel) {
      const prev = pools[label];
      if (!prev) continue;
      const allPaused = hs.every((h) => h.paused);
      if (allPaused && !prev.paused) {
        pools[label] = { ...prev, paused: true, degraded: false };
        poolsChanged = true;
      }
    }
  } else {
    const seed = seedPools();
    for (const [label, prev] of Object.entries(pools)) {
      const onLabel = seed.filter((p) => p.label === label);
      if (onLabel.length > 0 && onLabel.every((p) => paused.has(p.id)) && !prev.paused) {
        pools[label] = { ...prev, paused: true, degraded: false };
        poolsChanged = true;
      }
    }
  }
  if (!hostsChanged && !poolsChanged) return state;
  return { state: state.state, doc: { ...state.doc, hosts, pools } };
}

/**
 * Merge the local health file over the variable's state. `starts` (the scheduler's pool-state file,
 * by pool name) rides on each host, and its fresh `busy` count takes precedence over the variable's.
 */
export function mergeLocalHealth(
  variable: HealthState,
  localJson: unknown,
  paused: ReadonlySet<string>,
  now: number,
  starts: Readonly<Record<string, PoolStart>> = {},
): HealthState {
  const l = localJson as { checked_at_epoch?: unknown; pools?: Record<string, unknown> } | null;
  if (!l || typeof l.checked_at_epoch !== "number" || typeof l.pools !== "object" || !l.pools) {
    return applyLocalPaused(withStarts(variable, starts), paused);
  }
  const checkedAt = l.checked_at_epoch * 1000;
  const base = variable.state === "ok" || variable.state === "stale" ? variable.doc : null;
  if (base && base.checkedAt > checkedAt) {
    return applyLocalPaused(withStarts(variable, starts), paused);
  }
  const known = new Map(seedPools().map((p) => [p.id, p]));
  const prefix = settings().integrations.runnerScheduler?.runnerNamePrefix ?? "";
  const hosts: Record<string, HostHealth> = {};
  for (const [id, raw] of Object.entries(l.pools)) {
    const p = raw as LocalPool;
    if (!p || typeof p.healthy !== "boolean") continue;
    const label = text(p.label) ?? known.get(id)?.label ?? null;
    if (!label) continue;
    const prev = base?.hosts?.[id];
    const start = starts[id] ?? null;
    const isPaused = paused.has(id);
    const extraLabels = parseExtraLabels(p.labels, p.extra_labels, label);
    hosts[id] = {
      ok: p.healthy,
      reason: p.healthy && p.degraded !== true ? "" : text(p.reason) ?? "",
      degraded: p.healthy && !isPaused && p.degraded === true,
      since: typeof p.since_epoch === "number" ? p.since_epoch * 1000 : prev?.since ?? null,
      slots: typeof p.slots === "number" ? p.slots : prev?.slots ?? known.get(id)?.slots ?? null,
      busy: start?.busy ?? prev?.busy ?? null,
      paused: isPaused,
      label,
      ...(extraLabels.length ? { extraLabels } : {}),
      runnerPrefix: text(p.runner_prefix) ?? known.get(id)?.runnerPrefix ??
        (prefix ? `${prefix}${id}-` : null),
      start,
    };
  }
  const byLabel = new Map<string, HostHealth[]>();
  for (const h of Object.values(hosts)) {
    const labels = [h.label ?? "", ...(h.extraLabels ?? [])].filter(Boolean);
    for (const label of labels) {
      byLabel.set(label, [...(byLabel.get(label) ?? []), h]);
    }
  }
  const pools: Record<string, PoolHealth> = { ...(base?.pools ?? {}) };
  for (const [label, hs] of byLabel) {
    const prev = pools[label];
    const ok = hs.some((h) => h.ok);
    const since = hs.filter((h) => h.ok === ok).flatMap((h) => (h.since === null ? [] : [h.since]));
    const freshBusy = hs.some((h) => h.start?.busy != null) && hs.every((h) => h.busy !== null)
      ? hs.reduce((n, h) => n + (h.busy ?? 0), 0)
      : prev?.busy ?? null;
    pools[label] = {
      ok,
      reason: hs.filter((h) => !ok || h.degraded).map((h) => h.reason).filter(Boolean).join("; "),
      since: since.length ? Math.min(...since) : prev?.since ?? null,
      slots: prev?.slots ?? hs.reduce((n, h) => n + (h.slots ?? 0), 0),
      busy: freshBusy,
      paused: hs.every((h) => h.paused),
      degraded: ok && !hs.every((h) => h.paused) && hs.some((h) => h.degraded),
    };
  }
  const doc: PoolHealthDoc = {
    checkedAt,
    pools,
    hosts: Object.keys(hosts).length ? hosts : base?.hosts ?? {},
    alerts: base?.alerts ?? [],
  };
  return { state: now - checkedAt > 30 * 60_000 ? "stale" : "ok", doc };
}
