// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Rollups, retention and history. Every minute the hub rebuilds the minute rollups of the last 70
// minutes from the raw samples (an agent may replay up to an hour of buffered samples, so a bucket
// can change after the fact) and the hour rollups of the last three hours from the minute ones.
// Hourly it applies the retention: raw samples past `rawHours`, minute rollups past `minuteDays`,
// hour rollups past `hourDays`, then the database's ceiling `maxDbMb` (the oldest raw hour goes
// first, then the oldest minute day). A history (machines API v1, docs/contracts/machines-api.md)
// comes from the table whose step fits the range: raw for 1 h, minute rollups for 24 h, minute
// rollups aggregated to 6-minute steps for 7 d (or the hour rollups when the minute retention is
// shorter than a week), always at most MAX_POINTS points. Pure except for the store calls.

import type { Retention } from "./config.ts";
import type { DiskRow, HistoryRow, Store } from "./store.ts";
import { MAX_SAMPLE_AGE_MS, SAMPLE_INTERVAL_S } from "../shared/protocol.ts";

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
/** The most points a history answers (what Fleet draws). */
export const MAX_POINTS = 2000;

/** How far back the minute rollups are rebuilt each run: the replay window plus a margin. */
const REBUILD_MINUTES_MS = MAX_SAMPLE_AGE_MS + 10 * MINUTE;
const REBUILD_HOURS_MS = 3 * HOUR;

export type Range = "1h" | "24h" | "7d";
export const RANGES: readonly Range[] = ["1h", "24h", "7d"];
export const isRange = (v: unknown): v is Range => v === "1h" || v === "24h" || v === "7d";
export const RANGE_MS: Readonly<Record<Range, number>> = { "1h": HOUR, "24h": DAY, "7d": 7 * DAY };

/** Rebuild the recent rollups (completed buckets only). */
export function runRollup(store: Store, now: number): void {
  const minuteEnd = Math.floor(now / MINUTE) * MINUTE;
  store.rollupMinutes(Math.floor((now - REBUILD_MINUTES_MS) / MINUTE) * MINUTE, minuteEnd);
  const hourEnd = Math.floor(now / HOUR) * HOUR;
  store.rollupHours(Math.floor((now - REBUILD_HOURS_MS) / HOUR) * HOUR, hourEnd);
}

export interface RetentionReport {
  readonly rawDropped: number;
  readonly minuteDropped: number;
  readonly hourDropped: number;
  /** Extra rows dropped to get under `maxDbMb`. */
  readonly forSize: number;
  readonly bytes: number;
}

/** Apply the retention and the size ceiling. */
export function runRetention(store: Store, r: Retention, now: number): RetentionReport {
  const rawDropped = store.deleteBefore("samples", now - r.rawHours * HOUR);
  const minuteDropped = store.deleteBefore("rollup_1m", now - r.minuteDays * DAY);
  const hourDropped = store.deleteBefore("rollup_1h", now - r.hourDays * DAY);
  let forSize = 0;
  const max = r.maxDbMb * 1024 * 1024;
  // The oldest raw hour at a time, then the oldest minute day; a bounded number of steps per run.
  for (let i = 0; i < 200 && store.dbBytes() > max; i++) {
    const raw = store.oldest("samples");
    if (raw !== null && raw < now - HOUR) {
      forSize += store.deleteBefore("samples", raw + HOUR);
      continue;
    }
    const minute = store.oldest("rollup_1m");
    if (minute !== null && minute < now - DAY) {
      forSize += store.deleteBefore("rollup_1m", minute + DAY);
      continue;
    }
    break;
  }
  return { rawDropped, minuteDropped, hourDropped, forSize, bytes: store.dbBytes() };
}

export interface HistorySource {
  readonly table: "raw" | "1m" | "1h";
  /** The source rows' own step. */
  readonly baseMs: number;
  /** The answer's step: the base, or a multiple that keeps the answer within MAX_POINTS. */
  readonly stepMs: number;
}

/** Which table serves a range, and at what step. */
export function historySource(range: Range, retention: Retention): HistorySource {
  const span = RANGE_MS[range];
  const pick = (table: HistorySource["table"], baseMs: number): HistorySource => ({
    table,
    baseMs,
    stepMs: baseMs * Math.max(1, Math.ceil(span / baseMs / MAX_POINTS)),
  });
  if (range === "1h") return pick("raw", SAMPLE_INTERVAL_S * 1000);
  if (range === "24h") return pick("1m", MINUTE);
  return retention.minuteDays * DAY >= span ? pick("1m", MINUTE) : pick("1h", HOUR);
}

/** A machine's history, as the machines API v1 answers it (columns aligned with `t`). */
export interface Series {
  host: string;
  range: Range;
  stepMs: number;
  from: number;
  to: number;
  t: number[];
  cpu: number[];
  cpuMax: number[];
  load1: (number | null)[];
  memUsedMb: number[];
  memTotalMb: number;
  swapUsedMb: number[];
  rxBps: number[];
  txBps: number[];
  tempMaxC: (number | null)[];
  gpu: (number | null)[];
  disk: Record<string, (number | null)[]>;
  pools: Record<string, never>;
}

interface Acc {
  n: number;
  sum: Record<string, number>;
  cnt: Record<string, number>;
  max: Record<string, number>;
}

const AVG_KEYS = ["cpu", "load1", "memUsed", "swapUsed", "rx", "tx", "tempMax", "gpu"] as const;

/**
 * Rows into buckets of `stepMs` from `from`: averages weighted by each row's sample count, the
 * maxima kept as maxima. Rows already at the step pass through unchanged (one per bucket).
 */
export function downsample(
  rows: readonly HistoryRow[],
  stepMs: number,
  from: number,
): HistoryRow[] {
  const buckets = new Map<number, Acc>();
  for (const r of rows) {
    const t = from + Math.floor((r.t - from) / stepMs) * stepMs;
    let a = buckets.get(t);
    if (!a) {
      a = { n: 0, sum: {}, cnt: {}, max: {} };
      buckets.set(t, a);
    }
    a.n += r.n;
    for (const k of AVG_KEYS) {
      const v = r[k];
      if (v === null) continue;
      a.sum[k] = (a.sum[k] ?? 0) + v * r.n;
      a.cnt[k] = (a.cnt[k] ?? 0) + r.n;
    }
    for (const [k, v] of [["cpuMax", r.cpuMax], ["memTotal", r.memTotal]] as const) {
      if (v !== null) a.max[k] = Math.max(a.max[k] ?? -Infinity, v);
    }
  }
  const avg = (a: Acc, k: string): number | null => (a.cnt[k] ? a.sum[k] / a.cnt[k] : null);
  return [...buckets.entries()].sort((x, y) => x[0] - y[0]).map(([t, a]) => ({
    t,
    n: a.n,
    cpu: avg(a, "cpu"),
    cpuMax: a.max.cpuMax ?? avg(a, "cpu"),
    load1: avg(a, "load1"),
    memUsed: avg(a, "memUsed"),
    memTotal: a.max.memTotal ?? null,
    swapUsed: avg(a, "swapUsed"),
    rx: avg(a, "rx"),
    tx: avg(a, "tx"),
    tempMax: avg(a, "tempMax"),
    gpu: avg(a, "gpu"),
  }));
}

/** Disk rows into the same buckets: per volume, the least free space in each. */
export function downsampleDisks(
  rows: readonly DiskRow[],
  stepMs: number,
  from: number,
): Map<string, Map<number, number | null>> {
  const out = new Map<string, Map<number, number | null>>();
  for (const r of rows) {
    const t = from + Math.floor((r.t - from) / stepMs) * stepMs;
    let vol = out.get(r.volume);
    if (!vol) {
      vol = new Map();
      out.set(r.volume, vol);
    }
    const prev = vol.get(t);
    vol.set(
      t,
      prev === undefined || prev === null
        ? r.freeGbMin
        : r.freeGbMin === null
        ? prev
        : Math.min(prev, r.freeGbMin),
    );
  }
  return out;
}

const r1 = (v: number): number => Math.round(v * 10) / 10;
const r1n = (v: number | null): number | null => (v === null ? null : r1(v));

/** The series from bucketed rows (the gaps between buckets are simply absent points). */
export function buildSeries(
  host: string,
  range: Range,
  stepMs: number,
  from: number,
  to: number,
  rows: readonly HistoryRow[],
  disks: Map<string, Map<number, number | null>>,
): Series {
  const t = rows.map((r) => r.t);
  const disk: Record<string, (number | null)[]> = {};
  for (
    const [vol, byT] of [...disks.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 8)
  ) {
    disk[vol] = t.map((x) => r1n(byT.get(x) ?? null));
  }
  let memTotal = 0;
  for (const r of rows) if (r.memTotal !== null) memTotal = Math.max(memTotal, r.memTotal);
  return {
    host,
    range,
    stepMs,
    from,
    to,
    t,
    cpu: rows.map((r) => r1(r.cpu ?? 0)),
    cpuMax: rows.map((r) => r1(r.cpuMax ?? r.cpu ?? 0)),
    load1: rows.map((r) => (r.load1 === null ? null : Math.round(r.load1 * 100) / 100)),
    memUsedMb: rows.map((r) => Math.round(r.memUsed ?? 0)),
    memTotalMb: Math.round(memTotal),
    swapUsedMb: rows.map((r) => Math.round(r.swapUsed ?? 0)),
    rxBps: rows.map((r) => Math.round(r.rx ?? 0)),
    txBps: rows.map((r) => Math.round(r.tx ?? 0)),
    tempMaxC: rows.map((r) => r1n(r.tempMax)),
    gpu: rows.map((r) => r1n(r.gpu)),
    disk,
    pools: {},
  };
}

/** One machine's history over `range`, ending now. */
export function history(
  store: Store,
  host: string,
  range: Range,
  retention: Retention,
  now: number,
): Series {
  const src = historySource(range, retention);
  const to = now;
  // Buckets aligned to the step, so a reload draws the same points.
  const from = Math.floor((to - RANGE_MS[range]) / src.stepMs) * src.stepMs;
  const rows = src.table === "raw"
    ? store.rawRows(host, from, to)
    : store.rollupRows(src.table, host, from, to);
  const diskRows = src.table === "raw"
    ? store.rawDiskRows(host, from, to)
    : store.rollupDiskRows(src.table, host, from, to);
  // An agent sampling faster than the nominal interval has more raw rows than points: widen the step.
  const stepMs = src.stepMs * Math.max(1, Math.ceil(rows.length / MAX_POINTS));
  const bucketed = downsample(rows, stepMs, from).slice(-MAX_POINTS);
  return buildSeries(
    host,
    range,
    stepMs,
    from,
    to,
    bucketed,
    downsampleDisks(diskRows, stepMs, from),
  );
}
