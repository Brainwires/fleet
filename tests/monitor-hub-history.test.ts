// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// fleet-hub's rollups, retention and history: minute rollups average and keep maxima per host and
// per volume, hour rollups weight by sample count, late (replayed) samples are folded in; retention
// drops by age and the size ceiling drops the oldest raw hour first; a history comes from the right
// table per range with at most 2,000 points. In-memory database, injected clock.

import { assert, assertEquals } from "@std/assert";
import {
  DAY,
  downsample,
  history,
  historySource,
  HOUR,
  MAX_POINTS,
  MINUTE,
  runRetention,
  runRollup,
} from "../monitor/hub/rollup.ts";
import { DEFAULT_CONFIG } from "../monitor/hub/config.ts";
import { Store } from "../monitor/hub/store.ts";
import { sample, T0 } from "./monitor-hub-helpers.ts";

const R = DEFAULT_CONFIG.retention;
const T = Math.floor(T0 / HOUR) * HOUR; // on the hour

Deno.test("rollups: a minute averages, keeps maxima, counts; the hour weights by count", () => {
  const store = Store.open(":memory:");
  try {
    // Six samples in one minute, cpu 10..60; a second minute with one sample, cpu 100.
    const m0 = T - 10 * MINUTE;
    store.insertSamples(
      "web-1",
      Array.from({ length: 6 }, (_, i) =>
        sample(m0 + i * 10_000, {
          cpu: { pct: (i + 1) * 10, cores: [(i + 1) * 10, 5], load: [i, 0, 0] },
          disk: [{ name: "root", mount: "/", totalGb: 100, freeGb: 50 - i }],
        })),
    );
    store.insertSamples("web-1", [
      sample(m0 + MINUTE, { cpu: { pct: 100, cores: [100], load: null } }),
    ]);
    runRollup(store, T);
    const rows = store.rollupRows("1m", "web-1", m0, m0 + 2 * MINUTE - 1);
    assertEquals(rows.length, 2);
    assertEquals([rows[0].n, rows[0].cpu, rows[0].cpuMax, rows[0].load1], [6, 35, 60, 2.5]);
    assertEquals([rows[1].n, rows[1].cpu, rows[1].load1], [1, 100, null]);
    const disks = store.rollupDiskRows("1m", "web-1", m0, m0 + MINUTE - 1);
    assertEquals(disks, [{ t: m0, volume: "root", usedPct: 52.5, freeGbMin: 45 }]);
    // The hour: (6 * 35 + 1 * 100) / 7.
    const hours = store.rollupRows("1h", "web-1", T - HOUR, T - 1);
    assertEquals(hours.length, 1);
    assertEquals([hours[0].n, Math.round(hours[0].cpu! * 100) / 100, hours[0].cpuMax], [
      7,
      44.29,
      100,
    ]);
    // A late sample for the first minute changes it on the next run.
    store.insertSamples("web-1", [sample(m0 + 5_000, { cpu: { pct: 70, cores: [], load: null } })]);
    runRollup(store, T + MINUTE);
    const again = store.rollupRows("1m", "web-1", m0, m0 + MINUTE - 1);
    assertEquals([again[0].n, again[0].cpu, again[0].cpuMax], [7, 40, 70]);
    // The running minute is not rolled up yet.
    store.insertSamples("web-1", [sample(T + 30_000)]);
    runRollup(store, T + 40_000);
    assertEquals(store.rollupRows("1m", "web-1", T, T + MINUTE), []);
  } finally {
    store.close();
  }
});

Deno.test("retention: by age, then the oldest raw hour for the size ceiling", () => {
  const store = Store.open(":memory:");
  try {
    const old = T - 49 * HOUR, mid = T - 47 * HOUR;
    store.insertSamples("web-1", [sample(old), sample(mid), sample(T - 60_000)]);
    store.rollupMinutes(T - 40 * DAY, T);
    store.insertSamples("web-1", [sample(T - 31 * DAY)]);
    store.rollupMinutes(T - 32 * DAY, T - 30 * DAY);
    store.rollupHours(T - 400 * DAY, T);
    assert(store.count("rollup_1m") >= 3);
    const r = runRetention(store, R, T);
    assertEquals(r.rawDropped, 2, "the 49 h and the 31 d old samples");
    assertEquals(store.count("samples"), 2);
    assert(r.minuteDropped >= 1, "the 31 d old minute");
    assertEquals(store.rollupRows("1m", "web-1", 0, T).every((x) => x.t >= T - 30 * DAY), true);
    // A ceiling below the current size: the oldest raw hour goes, then minutes, never today's.
    for (let i = 0; i < 300; i++) store.insertSamples("db-1", [sample(T - 5 * HOUR + i * 10_000)]);
    // The config floor is 16 MB; a 0 MB ceiling here exercises the branch on a small database.
    const before = store.count("samples");
    const r2 = runRetention(store, { ...R, maxDbMb: 0 }, T);
    assert(r2.forSize > 0, "rows were dropped for size");
    assert(store.count("samples") < before);
    // Everything older than an hour went (in oldest-hour steps); the last hour is never dropped for size.
    assertEquals(store.rawRows("db-1", 0, T).length, 0, "db-1's samples were all 4 to 5 hours old");
    assertEquals(store.rawRows("web-1", T - 60_000, T).length, 1);
    assertEquals(
      store.count("samples"),
      1,
      "web-1's 47 h old sample went with the oldest hours too",
    );
  } finally {
    store.close();
  }
});

Deno.test("history source: raw for 1 h, minutes for 24 h, 6-minute buckets or hours for 7 d", () => {
  assertEquals(historySource("1h", R), { table: "raw", baseMs: 10_000, stepMs: 10_000 });
  assertEquals(historySource("24h", R), { table: "1m", baseMs: MINUTE, stepMs: MINUTE });
  assertEquals(historySource("7d", R), { table: "1m", baseMs: MINUTE, stepMs: 6 * MINUTE });
  assertEquals(historySource("7d", { ...R, minuteDays: 3 }), {
    table: "1h",
    baseMs: HOUR,
    stepMs: HOUR,
  });
  for (const range of ["1h", "24h", "7d"] as const) {
    const s = historySource(range, R);
    const span = range === "1h" ? HOUR : range === "24h" ? DAY : 7 * DAY;
    assert(span / s.stepMs <= MAX_POINTS, `${range}: ${span / s.stepMs} points`);
  }
});

Deno.test("downsample: buckets weight by count, keep maxima, pass rows at the step through", () => {
  const rows = [
    {
      t: 0,
      n: 1,
      cpu: 10,
      cpuMax: 20,
      load1: 1,
      memUsed: 100,
      memTotal: 1000,
      swapUsed: 0,
      rx: 10,
      tx: 1,
      tempMax: 40,
      gpu: null,
    },
    {
      t: 60_000,
      n: 3,
      cpu: 50,
      cpuMax: 90,
      load1: null,
      memUsed: 300,
      memTotal: 1000,
      swapUsed: 0,
      rx: 30,
      tx: 3,
      tempMax: 60,
      gpu: 5,
    },
    {
      t: 120_000,
      n: 1,
      cpu: 30,
      cpuMax: 30,
      load1: 3,
      memUsed: 200,
      memTotal: 2000,
      swapUsed: 0,
      rx: 20,
      tx: 2,
      tempMax: null,
      gpu: 7,
    },
  ];
  const out = downsample(rows, 120_000, 0);
  assertEquals(out.length, 2);
  assertEquals([out[0].t, out[0].n, out[0].cpu, out[0].cpuMax, out[0].load1, out[0].gpu], [
    0,
    4,
    40,
    90,
    1,
    5,
  ]);
  assertEquals([out[1].t, out[1].memTotal, out[1].tempMax], [120_000, 2000, null]);
  assertEquals(downsample(rows, 60_000, 0), rows);
});

Deno.test("history: ≤ 2,000 points from a dense 1 h, the right columns, per-volume free GB", () => {
  const store = Store.open(":memory:");
  try {
    // A machine sampling every second for an hour: 3,600 raw rows.
    const from = T - HOUR;
    const batch = [];
    for (let i = 0; i < 3600; i++) {
      batch.push(sample(from + i * 1000, {
        cpu: { pct: i % 100, cores: [i % 100], load: [1, 1, 1] },
        disk: [
          { name: "root", mount: "/", totalGb: 100, freeGb: 50 - (i % 10) },
          { name: "data", mount: "/data", totalGb: 1000, freeGb: 900 },
        ],
      }));
      if (batch.length === 360) {
        store.insertSamples("web-1", batch.splice(0));
      }
    }
    const s = history(store, "web-1", "1h", R, T);
    assert(s.t.length <= MAX_POINTS, `${s.t.length} points`);
    assertEquals(s.stepMs, 20_000, "two 10 s steps per bucket to fit 3,600 rows");
    assertEquals(s.t.length, 180);
    assertEquals(s.t[1] - s.t[0], 20_000);
    assertEquals(Object.keys(s.disk), ["data", "root"]);
    assertEquals(s.disk.root[0], 41, "the least free in the bucket");
    assertEquals(s.disk.data[0], 900);
    assertEquals(s.memTotalMb, 16384);
    assertEquals(s.cpuMax[0] >= s.cpu[0], true);
    assertEquals(s.pools, {});
    assertEquals(s.load1[0], 1);
    // 24 h comes from the minute rollups.
    runRollup(store, T);
    const day = history(store, "web-1", "24h", R, T);
    assertEquals(day.stepMs, MINUTE);
    assert(day.t.length >= 59 && day.t.length <= 60, `${day.t.length} minutes`);
    assertEquals(day.disk.root[0], 41);
    // 7 d: 6-minute buckets from the minutes.
    const week = history(store, "web-1", "7d", R, T);
    assertEquals(week.stepMs, 6 * MINUTE);
    assertEquals(week.t.length, 10);
    assertEquals(week.t.every((t) => t % (6 * MINUTE) === 0), true);
    // A host without samples: an empty series, not an error.
    const none = history(store, "db-1", "1h", R, T);
    assertEquals([none.t, none.cpu, none.memTotalMb], [[], [], 0]);
  } finally {
    store.close();
  }
});
