// The live pool list: pools that share a runs-on label (win-amd64 and win-amd64-pc on
// denext-windows-x64) get one card each with their own slots, busy and state; runner names attribute
// to the right host; the list is rebuilt from the data (a pool leaves and joins on the next poll);
// a label with one pool behaves as before. No network.

import "./fixture-settings.ts";

import { assertEquals } from "@std/assert";
import { classifyJob } from "../lib/classify.ts";
import type { GhJob, GhRunner } from "../lib/github-types.ts";
import { type HealthState, parsePoolHealth } from "../lib/health.ts";
import { mergeLocalHealth } from "../lib/local-health.ts";
import type { JobRow } from "../lib/model.ts";
import {
  currentPools,
  derivePools,
  indexRunners,
  poolFromLabels,
  poolFromRunnerName,
  seedPools,
  setPools,
} from "../lib/pools.ts";
import { poolCards } from "../lib/snapshot.ts";

const NOW = Date.parse("2026-11-12T14:30:00Z");
const SECS = NOW / 1000 - 60;

const WIN_LABEL = "denext-windows-x64";

/** A variable value: label-merged `pools`, and `hosts` when given. */
function variable(hosts?: Record<string, unknown>): HealthState {
  return parsePoolHealth(
    JSON.stringify({
      v: 1,
      checked_at: SECS,
      pools: {
        [WIN_LABEL]: { ok: true, reason: "", since: 1, slots: 2, busy: 1, paused: false },
        "denext-macos-x64": { ok: true, reason: "", since: 1, slots: 1, busy: 1, paused: false },
      },
      ...(hosts ? { hosts } : {}),
    }),
    NOW,
  );
}

const HOSTS = {
  "mac-amd64": {
    label: "denext-macos-x64",
    ok: true,
    reason: "",
    since: 1,
    slots: 1,
    busy: 1,
    paused: false,
    runner_prefix: "denext-mac-amd64-",
  },
  "win-amd64": {
    label: WIN_LABEL,
    ok: true,
    reason: "",
    since: 1,
    slots: 1,
    busy: 1,
    paused: false,
    runner_prefix: "denext-win-amd64-",
  },
  "win-amd64-pc": {
    label: WIN_LABEL,
    ok: false,
    reason: "pc unreachable",
    since: 2,
    slots: 1,
    busy: 0,
    paused: false,
    runner_prefix: "denext-win-amd64-pc-",
  },
};

const runner = (name: string, busy: boolean, labels: string[] = []): GhRunner => ({
  id: name.length,
  name,
  status: "online",
  busy,
  labels: labels.map((name) => ({ name })),
});

const row = (
  pool: string,
  lane: "running" | "queued",
  runnerName: string | null = null,
): JobRow => ({
  id: Math.random(),
  name: "job",
  url: null,
  lane,
  target: "pool",
  pool,
  runner: runnerName,
  since: NOW - 60_000,
  usualMs: null,
});

const docOf = (h: HealthState) => (h.state === "ok" || h.state === "stale" ? h.doc : null);

/** Run `fn` with the pool list from `h`, then restore the static list. */
function withPools<T>(h: HealthState, runners: GhRunner[] | null, fn: () => T): T {
  const defs = derivePools(docOf(h), runners);
  if (defs) setPools(defs);
  indexRunners(null);
  try {
    return fn();
  } finally {
    setPools(seedPools());
    indexRunners(null);
  }
}

Deno.test("pools: runner names attribute to the host, the longest prefix winning", () => {
  assertEquals(poolFromRunnerName("denext-win-amd64-1-1794493083"), "win-amd64");
  assertEquals(poolFromRunnerName("denext-win-amd64-pc-1-1794493083"), "win-amd64-pc");
  // A queued job's label names the FIRST pool on it.
  assertEquals(poolFromLabels(["self-hosted", WIN_LABEL]), "win-amd64");
  // A running job: its runner's name wins over the shared label.
  const running = (runner_name: string): GhJob => ({
    id: 1,
    run_id: 2,
    name: "j",
    status: "in_progress",
    labels: [WIN_LABEL],
    runner_name,
    created_at: "2026-11-12T14:00:00Z",
    started_at: "2026-11-12T14:01:00Z",
  });
  assertEquals(classifyJob(running("denext-win-amd64-pc-1-17944"))?.pool, "win-amd64-pc");
  assertEquals(classifyJob(running("denext-win-amd64-1-17944"))?.pool, "win-amd64");
});

Deno.test("pools: two pools on one label → two cards with their own slots, busy and state", () => {
  const h = variable(HOSTS);
  const cards = withPools(h, null, () =>
    poolCards(
      [row("win-amd64", "running", "denext-win-amd64-1-1")],
      [row("win-amd64", "queued")],
      h,
      [runner("denext-win-amd64-1-1", true)],
    ));
  const win = cards.find((c) => c.id === "win-amd64")!;
  const pc = cards.find((c) => c.id === "win-amd64-pc")!;
  assertEquals(cards.map((c) => c.id), ["mac-amd64", "win-amd64", "win-amd64-pc", "github"]);
  assertEquals([win.slots, win.busy, win.state, win.queued], [1, 1, "ok", 1]);
  assertEquals([pc.slots, pc.busy, pc.state, pc.reason], [
    1,
    0,
    "unhealthy",
    "pc unreachable",
  ]);
  assertEquals([pc.label, pc.queued], [WIN_LABEL, 0]);
});

Deno.test("pools: live running jobs override stale variable busy counts (hooksLive and poll-only)", () => {
  const h = variable({
    "linux-x64": {
      ok: true,
      reason: "",
      since: 10,
      slots: 3,
      busy: 1,
      paused: false,
      label: "denext-linux-x64",
      runner_prefix: "denext-linux-x64-",
    },
    "mac-arm": {
      ok: true,
      reason: "",
      since: 10,
      slots: 2,
      busy: 0,
      paused: false,
      label: "denext-macos-arm64",
      runner_prefix: "denext-mac-arm-",
    },
  });
  const liveJobs = [
    row("linux-x64", "running", "denext-linux-x64-1-1"),
    row("linux-x64", "running", "denext-linux-x64-2-2"),
    row("linux-x64", "running", "denext-linux-x64-3-3"),
    row("mac-arm", "running", "denext-mac-arm-1-1"),
  ];
  // With webhooks live: tiles follow live `run` immediately on both starts and completions.
  const hooksCards = withPools(
    h,
    null,
    () => poolCards(liveJobs, [], h, null, { hooksLive: true }),
  );
  assertEquals(hooksCards.find((c) => c.id === "linux-x64")!.busy, 3);
  assertEquals(hooksCards.find((c) => c.id === "mac-arm")!.busy, 1);
  const afterDone = withPools(h, null, () => poolCards([], [], h, null, { hooksLive: true }));
  assertEquals(afterDone.find((c) => c.id === "linux-x64")!.busy, 0);
  // Poll-only mode: never under-report below live running jobs when the variable lags.
  const pollCards = withPools(h, null, () => poolCards(liveJobs, [], h, null));
  assertEquals(pollCards.find((c) => c.id === "linux-x64")!.busy, 3);
  assertEquals(pollCards.find((c) => c.id === "mac-arm")!.busy, 1);
});

Deno.test("pools: a shared label without per-host data never shows the merged numbers", () => {
  // An older watchdog: only the label-merged entry (slots 2, busy 1); the pc's runner is busy.
  const h = variable();
  const runners = [runner("denext-win-amd64-pc-1-9", true, ["self-hosted", WIN_LABEL])];
  const cards = withPools(
    h,
    runners,
    () => poolCards([row("win-amd64-pc", "running", "denext-win-amd64-pc-1-9")], [], h, runners),
  );
  const win = cards.find((c) => c.id === "win-amd64")!;
  const pc = cards.find((c) => c.id === "win-amd64-pc")!;
  assertEquals([win.slots, win.busy, win.state], [1, 0, "ok"]);
  assertEquals([pc.slots, pc.busy, pc.running, pc.state], [1, 1, 1, "ok"]);
  // A label with one pool: exactly as before (the variable's slots and busy).
  const mac = cards.find((c) => c.id === "mac-amd64")!;
  assertEquals([mac.slots, mac.busy, mac.state], [1, 1, "ok"]);
});

Deno.test("pools: the list follows the data — a pool leaves, a new one joins", () => {
  const { "win-amd64-pc": _gone, ...rest } = HOSTS;
  const before = derivePools(docOf(variable(HOSTS)), null)!.map((p) => p.id);
  assertEquals(before, ["mac-amd64", "win-amd64", "win-amd64-pc"]);
  const fewer = derivePools(docOf(variable(rest)), null)!.map((p) => p.id);
  assertEquals(fewer, ["mac-amd64", "win-amd64"]);
  const more = derivePools(
    docOf(variable({
      ...HOSTS,
      "win-amd64-other": { ...HOSTS["win-amd64"], runner_prefix: "denext-win-amd64-other-" },
    })),
    null,
  )!;
  assertEquals(more.at(-1), {
    id: "win-amd64-other",
    label: WIN_LABEL,
    runnerPrefix: "denext-win-amd64-other-",
    slots: 1,
  });
  // No data yet: keep the current list (the static one at first).
  assertEquals(derivePools(null, null), null);
  assertEquals(currentPools(), seedPools());
  // Once set, lookups follow it: a pool gone from the list is no runner's pool any more.
  withPools(variable(rest), null, () => {
    assertEquals(poolFromRunnerName("denext-win-amd64-pc-1-17944"), "win-amd64");
    assertEquals(poolFromRunnerName("denext-mac-aarch64-1-17944"), null);
  });
});

Deno.test("pools: an older variable's labels plus the registered runners' names", () => {
  const defs = derivePools(docOf(variable()), [
    runner("denext-win-amd64-new-1-5", false, ["self-hosted", WIN_LABEL]),
    runner("GitHub Actions 7", true, ["ubuntu-latest"]),
  ])!;
  assertEquals(defs.map((d) => [d.id, d.label, d.slots]), [
    ["mac-amd64", "denext-macos-x64", 1],
    ["win-amd64", WIN_LABEL, 1],
    ["win-amd64-pc", WIN_LABEL, 1],
    ["win-amd64-new", WIN_LABEL, null],
  ]);
});

Deno.test("local health: the mac-box's health.json keys hosts by pool, merging a shared label", () => {
  const base = variable();
  const local = {
    checked_at_epoch: NOW / 1000,
    pools: {
      "win-amd64": {
        healthy: true,
        reason: "ok",
        since_epoch: 10,
        label: WIN_LABEL,
        slots: 1,
        runner_prefix: "denext-win-amd64-",
      },
      // No label from an older watchdog: the static list knows it.
      "win-amd64-pc": { healthy: false, reason: "pc unreachable", since_epoch: 20 },
    },
  };
  const m = mergeLocalHealth(base, local, new Set(["win-amd64-pc"]), NOW);
  const doc = docOf(m)!;
  assertEquals(Object.keys(doc.hosts), ["win-amd64", "win-amd64-pc"]);
  assertEquals(doc.hosts["win-amd64"].ok, true);
  assertEquals(doc.hosts["win-amd64-pc"].label, WIN_LABEL);
  assertEquals(doc.hosts["win-amd64-pc"].runnerPrefix, "denext-win-amd64-pc-");
  assertEquals([doc.hosts["win-amd64-pc"].ok, doc.hosts["win-amd64-pc"].paused], [false, true]);
  // The label entry: ok while any host is, slots and busy the variable's.
  assertEquals(doc.pools[WIN_LABEL].ok, true);
  assertEquals([doc.pools[WIN_LABEL].slots, doc.pools[WIN_LABEL].busy], [2, 1]);
  const cards = withPools(m, null, () => poolCards([], [], m, []));
  assertEquals(
    cards.filter((c) => c.label === WIN_LABEL).map((c) => [c.id, c.slots, c.state]),
    // Paused by hand: its badge is Paused whatever else the watchdog says (lib/pool-status.ts).
    [["win-amd64", 1, "ok"], ["win-amd64-pc", 1, "paused"]],
  );
});

Deno.test("extra labels: alias rows in health.pools never create duplicate unmanaged pool cards", () => {
  const FAST_LABEL = "denext-windows-x64-fast";
  // Variable has hosts (without labels) and pools (including the extra-label alias row).
  const varWithAlias = parsePoolHealth(
    JSON.stringify({
      v: 1,
      checked_at: SECS,
      pools: {
        [WIN_LABEL]: { ok: false, reason: "paused", since: 1, slots: 1, busy: 0, paused: true },
        [FAST_LABEL]: { ok: false, reason: "paused", since: 1, slots: 1, busy: 0, paused: true },
      },
      hosts: {
        "win-amd64-pc": {
          label: WIN_LABEL,
          ok: false,
          reason: "paused",
          since: 1,
          slots: 1,
          busy: 0,
          paused: true,
          runner_prefix: "denext-win-amd64-pc-",
        },
      },
    }),
    NOW,
  );
  // 1. Variable alone (no health.json): hosts is authoritative, so no bogus alias card is created.
  const fromVar = withPools(varWithAlias, null, () => poolCards([], [], varWithAlias, null));
  assertEquals(fromVar.map((c) => c.id), ["win-amd64-pc", "github"]);

  // 2. Variable + registered runner carrying the extra label: jobs on the extra label map to the owning pool.
  const r = [runner("denext-win-amd64-pc-1-42", false, ["self-hosted", WIN_LABEL, FAST_LABEL])];
  withPools(varWithAlias, r, () => {
    assertEquals(poolFromLabels(["self-hosted", FAST_LABEL]), "win-amd64-pc");
    const cards = poolCards([], [row("win-amd64-pc", "queued")], varWithAlias, r);
    assertEquals(cards.map((c) => c.id), ["win-amd64-pc", "github"]);
  });

  // 3. Same-second health.json with `labels` array merges live paused state + extraLabels.
  const localSameSec = {
    checked_at_epoch: SECS,
    pools: {
      "win-amd64-pc": {
        healthy: true,
        reason: "ok",
        since_epoch: SECS,
        label: WIN_LABEL,
        labels: [WIN_LABEL, FAST_LABEL],
        slots: 1,
        runner_prefix: "denext-win-amd64-pc-",
      },
    },
  };
  const merged = mergeLocalHealth(varWithAlias, localSameSec, new Set(), NOW);
  const doc = docOf(merged)!;
  assertEquals(doc.hosts["win-amd64-pc"].extraLabels, [FAST_LABEL]);
  assertEquals(doc.hosts["win-amd64-pc"].paused, false);
  assertEquals(doc.pools[FAST_LABEL].ok, true);
  assertEquals(doc.pools[FAST_LABEL].paused, false);
  const cards = withPools(merged, null, () => poolCards([], [], merged, null));
  assertEquals(cards.map((c) => c.id), ["win-amd64-pc", "github"]);
  assertEquals(cards[0].state, "ok");

  // 4. An orphaned queued job on a completely unknown label yields a non-controllable synthetic card.
  const orphan = withPools(
    merged,
    null,
    () => poolCards([], [row("denext-unknown-legacy", "queued")], merged, null),
  );
  const synth = orphan.find((c) => c.id === "denext-unknown-legacy")!;
  assertEquals(synth.controllable, false);
});
