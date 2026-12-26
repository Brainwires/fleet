// The pool-health variable: an org Actions variable a runner watchdog publishes (settings
// `pools.healthVariable`; the schema is documented in docs/pool-health.md). Schema v1: {"v":1,"checked_at":epoch,"pools":{"<label>":{ok,reason,since,slots,busy,paused}},
// "hosts":{"<pool>":{label,ok,reason,since,slots,busy,paused,runner_prefix}},"alerts":[{at,pool,msg}]}.
// `pools` merges the pools that share a label; `hosts` (newer watchdogs) keeps each pool apart. The variable may be missing (404), garbage, or stale (the watchdog
// down); every case parses to a result the UI can show, never a throw.

import type { PoolStart } from "./pool-state.ts";

/** One pool's health as published. */
export interface PoolHealth {
  readonly ok: boolean;
  readonly reason: string;
  /** When `ok` last flipped, epoch ms. */
  readonly since: number | null;
  readonly slots: number | null;
  readonly busy: number | null;
  readonly paused: boolean;
  /**
   * Healthy, but jobs wait behind a gate past their spill threshold (a VM limit with a free slot):
   * the watchdog's `degraded`, with `reason` saying why. Absent in older documents: false.
   */
  readonly degraded?: boolean;
}

/** One pool (host) as published, unmerged: the `hosts` map, or the watchdog's local health file. */
export interface HostHealth extends PoolHealth {
  /** The runs-on label (`null` when the source doesn't say). */
  readonly label: string | null;
  /** Extra runs-on labels this pool's runners also carry (aliases), when reported. */
  readonly extraLabels?: readonly string[];
  /** The runner-name prefix (`acme-win-amd64-b-`), `null` when the source doesn't say. */
  readonly runnerPrefix: string | null;
  /** Whether the pool can START jobs and why not (the scheduler's pool-state file); absent without one. */
  readonly start?: PoolStart | null;
}

/** One alert line. */
export interface HealthAlert {
  /** Epoch ms. */
  readonly at: number;
  /** A pool's short name, or `fleet`. */
  readonly pool: string;
  readonly msg: string;
}

/** The parsed variable. */
export interface PoolHealthDoc {
  /** Epoch ms of the watchdog's check. */
  readonly checkedAt: number;
  /** By runs-on label. */
  readonly pools: Readonly<Record<string, PoolHealth>>;
  /** By pool name (`win-amd64-pc`), in the watchdog's order; empty from an older watchdog. */
  readonly hosts: Readonly<Record<string, HostHealth>>;
  readonly alerts: readonly HealthAlert[];
}

/** What Fleet knows about pool health. */
export type HealthState =
  | { readonly state: "ok"; readonly doc: PoolHealthDoc }
  | { readonly state: "stale"; readonly doc: PoolHealthDoc }
  | { readonly state: "unavailable"; readonly message: string }
  | { readonly state: "invalid"; readonly message: string };

/** Older than this, the variable is stale (the watchdog's own rule: 30 min). */
export const HEALTH_STALE_MS = 30 * 60_000;

const num = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) ? v : null;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Epoch seconds to ms (null stays null). */
const ms = (secs: number | null): number | null => (secs === null ? null : secs * 1000);

/** Extra runs-on labels from a host entry's `labels` / `extra_labels` arrays, excluding `primary`. */
export function parseExtraLabels(
  labels: unknown,
  extraLabels: unknown,
  primary: string | null,
): string[] {
  const seen = new Set<string>();
  if (primary) seen.add(primary.toLowerCase());
  const out: string[] = [];
  for (const list of [labels, extraLabels]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item !== "string" || !item) continue;
      const key = item.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

/**
 * Parse the variable's value.
 *
 * @param raw The variable's `value` string; `null` when the variable doesn't exist.
 * @param now Epoch ms, for staleness.
 */
export function parsePoolHealth(raw: string | null, now: number): HealthState {
  if (raw === null) return { state: "unavailable", message: "pool health unavailable" };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { state: "invalid", message: "pool health is not JSON" };
  }
  if (!isObj(data)) return { state: "invalid", message: "pool health is not an object" };
  if (data.v !== 1) return { state: "invalid", message: `pool health schema v${String(data.v)}` };
  const checked = num(data.checked_at);
  if (checked === null) return { state: "invalid", message: "pool health has no checked_at" };
  const pools: Record<string, PoolHealth> = {};
  if (isObj(data.pools)) {
    for (const [label, p] of Object.entries(data.pools)) {
      if (!isObj(p) || typeof p.ok !== "boolean") continue;
      const paused = p.paused === true;
      pools[label] = {
        ok: p.ok,
        reason: str(p.reason),
        since: ms(num(p.since)),
        slots: num(p.slots),
        busy: num(p.busy),
        paused,
        degraded: p.ok && !paused && p.degraded === true,
      };
    }
  }
  const hosts: Record<string, HostHealth> = {};
  if (isObj(data.hosts)) {
    for (const [id, p] of Object.entries(data.hosts)) {
      if (!isObj(p) || typeof p.ok !== "boolean") continue;
      const label = str(p.label) || null;
      const extraLabels = parseExtraLabels(p.labels, p.extra_labels, label);
      const paused = p.paused === true;
      hosts[id] = {
        ok: p.ok,
        reason: str(p.reason),
        since: ms(num(p.since)),
        slots: num(p.slots),
        busy: num(p.busy),
        paused,
        degraded: p.ok && !paused && p.degraded === true,
        label,
        ...(extraLabels.length ? { extraLabels } : {}),
        runnerPrefix: str(p.runner_prefix) || null,
      };
    }
  }
  const alerts: HealthAlert[] = [];
  if (Array.isArray(data.alerts)) {
    for (const a of data.alerts) {
      if (!isObj(a)) continue;
      const at = num(a.at);
      const msg = str(a.msg);
      if (at === null || !msg) continue;
      alerts.push({ at: at * 1000, pool: str(a.pool) || "fleet", msg });
    }
  }
  alerts.sort((a, b) => b.at - a.at);
  const doc: PoolHealthDoc = { checkedAt: checked * 1000, pools, hosts, alerts };
  return { state: now - doc.checkedAt > HEALTH_STALE_MS ? "stale" : "ok", doc };
}
