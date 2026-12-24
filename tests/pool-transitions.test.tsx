// Pool & scheduler transitioning states in the UI: watchdog pass shows Checking… / Refreshing…
// and awaits state refresh; Pause / Resume / Drain show per-pool transitioning badges, disable
// duplicate clicks, immediately refresh on completion, clear stale error banners on success, and
// unmanaged synthetic pool cards never render broken Pause / Resume buttons.

import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { useState } from "denext";
import { render, type TestElement } from "denext/testing";
import { type HostRequest, type PoolRequest, useControlState } from "../app/controls.tsx";
import { FleetView } from "../app/fleet-view.tsx";
import { PoolDetailView } from "../app/pool-detail.tsx";
import type { ControlResult } from "../lib/control-runner.ts";
import { HistoryStore } from "../lib/history.ts";
import type { PoolCard, Snapshot } from "../lib/model.ts";
import { poolDetail } from "../lib/pool-detail.ts";
import type { HostState, PoolStart } from "../lib/pool-state.ts";

const NOW = Date.parse("2026-11-12T14:30:00Z");

function walk(root: TestElement): TestElement[] {
  const out: TestElement[] = [];
  const go = (el: TestElement) => {
    for (const c of el.children) {
      out.push(c);
      go(c);
    }
  };
  go(root);
  return out;
}

const allClass = (root: TestElement, cls: string) =>
  walk(root).filter((el) => (el.getAttribute("class") ?? "").split(/\s+/).includes(cls));

const button = (root: TestElement, text: string) =>
  walk(root).find((el) => el.localName === "button" && (el.textContent ?? "").trim() === text);

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const HOST: HostState = {
  id: "pc-box",
  pools: ["win-amd64-pc"],
  release: null,
  releaseWanted: null,
  draining: { since: NOW - 60_000, reason: "maintenance", actor: "fleet-op" },
};

const PAUSED_DRAINING_START: PoolStart = {
  state: "paused",
  code: "draining",
  reason: "paused for maintenance",
  detail: null,
  stateSince: NOW - 60_000,
  reasonSince: NOW - 60_000,
  slots: 1,
  busy: 0,
  free: 1,
  queued: 0,
  blockedJobs: [],
  slotStates: [],
  draining: { by: "host", since: NOW - 60_000 },
  hostState: HOST,
};

function makeSnapshot(pools: PoolCard[]): Snapshot {
  return {
    at: NOW,
    clockOffsetMs: 0,
    auth: "gh",
    poll: {
      ok: true,
      message: "",
      lastSuccessAt: NOW - 5_000,
      intervalMs: 15_000,
      backoffUntil: null,
      slow: null,
    },
    rate: { remaining: 4900, limit: 5000, resetAt: NOW + 3600_000 },
    health: { state: "ok", checkedAt: NOW - 5_000, message: "" },
    pools,
    running: [],
    queued: [],
    finished: [],
    alerts: [],
    summary: { running: 0, queued: 0, severity: "ok", reasons: [] },
    repos: [],
    owners: ["acme"],
    eventSeq: 0,
    notificationsPaused: false,
    hooks: { state: "off", lastDeliveryAt: null },
  };
}

const PAUSED_CARD: PoolCard = {
  id: "win-amd64-pc",
  title: "win-amd64-pc",
  label: "acme-windows-x64",
  slots: 1,
  busy: 0,
  running: 0,
  queued: 0,
  state: "paused",
  reason: "paused for maintenance",
  since: NOW - 60_000,
  oldestQueuedSince: null,
  start: PAUSED_DRAINING_START,
};

const OK_CARD: PoolCard = {
  ...PAUSED_CARD,
  state: "ok",
  reason: "",
  start: { ...PAUSED_DRAINING_START, state: "healthy", code: "", reason: "", draining: null },
};

Deno.test("watchdog pass: shows Checking… / Refreshing…, awaits refresh, clears stale error", async () => {
  const firstFail = deferred<ControlResult>();
  const watchdogCall = deferred<ControlResult>();
  const refreshCall = deferred<void>();
  let callCount = 0;
  let refreshed = 0;

  function Harness() {
    const [snap, setSnap] = useState(() => makeSnapshot([PAUSED_CARD]));
    const controls = useControlState({
      control: () => Promise.resolve({ ok: true, message: "ok" }),
      poolControl: (c: PoolRequest) => {
        callCount++;
        if (callCount === 1) return firstFail.promise;
        assertEquals(c, { kind: "watchdog-pass" });
        return watchdogCall.promise;
      },
      hostControl: () => Promise.resolve({ ok: true, message: "ok" }),
      onAfterSuccess: async () => {
        refreshed++;
        await refreshCall.promise;
        setSnap(makeSnapshot([OK_CARD]));
      },
    });
    return (
      <FleetView
        snapshot={snap}
        now={NOW}
        onOpen={() => {}}
        onRefresh={() => {}}
        controls={{
          onControl: controls.onControl,
          onPool: controls.onPool,
          scheduler: { restart: true, watchdog: true },
          pendingPools: controls.pendingPools,
          pendingHosts: controls.pendingHosts,
          pendingScheduler: controls.pendingScheduler,
          message: controls.message,
        }}
      />
    );
  }

  const screen = await render(<Harness />);
  // Seed a stale error banner from an earlier failed action.
  await screen.fireEvent.click(button(screen.container, "Resume")!);
  await screen.act(async () => {
    firstFail.resolve({ ok: false, message: 'unknown pool "bad-alias"' });
    await Promise.resolve();
  });
  assertStringIncludes(screen.html(), 'unknown pool "bad-alias"');
  assertStringIncludes(screen.html(), "banner-warn");

  // Click "Run watchdog pass now": stale error clears, button shows Checking… and Refreshing… chip appears.
  await screen.fireEvent.click(button(screen.container, "Run watchdog pass now")!);
  const checkingBtn = button(screen.container, "Checking…");
  assert(checkingBtn !== undefined, "watchdog button shows Checking…");
  assertEquals(checkingBtn.getAttribute("disabled"), "");
  assertStringIncludes(screen.html(), "Refreshing…");
  assertFalse(screen.html().includes('unknown pool "bad-alias"'));

  // Watchdog finishes, but refresh is still in flight: indicator stays until refresh finishes.
  await screen.act(async () => {
    watchdogCall.resolve({ ok: true, message: "Run watchdog pass: done." });
    await Promise.resolve();
  });
  assertEquals(refreshed, 1);
  assert(button(screen.container, "Checking…") !== undefined);

  // Refresh completes: transitioning clears and updated pool state renders immediately.
  await screen.act(async () => {
    refreshCall.resolve();
    await Promise.resolve();
  });
  assertEquals(button(screen.container, "Checking…"), undefined);
  assert(button(screen.container, "Run watchdog pass now") !== undefined);
  assertFalse(screen.html().includes("Refreshing…"));
  assertStringIncludes(screen.html(), "Run watchdog pass: done.");
  assertStringIncludes(screen.html(), "banner-ok");
  assertEquals(allClass(screen.container, "chip-ok").length, 1);
  assertEquals(allClass(screen.container, "chip-paused").length, 0);
  await screen.unmount();
});

Deno.test("pool resume & pause: shows per-pool transitioning badge and immediately updates state", async () => {
  const resumeCall = deferred<ControlResult>();
  const pauseCall = deferred<ControlResult>();
  const asked: PoolRequest[] = [];

  function Harness() {
    const [snap, setSnap] = useState(() => makeSnapshot([PAUSED_CARD]));
    const controls = useControlState({
      control: () => Promise.resolve({ ok: true, message: "ok" }),
      poolControl: (c: PoolRequest) => {
        asked.push(c);
        return c.kind === "resume" ? resumeCall.promise : pauseCall.promise;
      },
      hostControl: () => Promise.resolve({ ok: true, message: "ok" }),
      onAfterSuccess: () => {
        setSnap((prev) => makeSnapshot([prev.pools[0].state === "paused" ? OK_CARD : PAUSED_CARD]));
        return Promise.resolve();
      },
    });
    return (
      <FleetView
        snapshot={snap}
        now={NOW}
        onOpen={() => {}}
        onRefresh={() => {}}
        controls={{
          onControl: controls.onControl,
          onPool: controls.onPool,
          pendingPools: controls.pendingPools,
          pendingHosts: controls.pendingHosts,
          pendingScheduler: controls.pendingScheduler,
          message: controls.message,
        }}
      />
    );
  }

  const screen = await render(<Harness />);
  // Initially displays Paused and draining chips.
  assertStringIncludes(screen.html(), ">Paused<");
  assertStringIncludes(screen.html(), ">draining<");

  // Click Resume: card immediately shows Resuming… badge (replacing stale Paused / draining).
  await screen.fireEvent.click(button(screen.container, "Resume")!);
  assertEquals(asked, [{ kind: "resume", pool: "win-amd64-pc" }]);
  const chips = allClass(screen.container, "chip-transitioning");
  assertEquals(chips.length, 1);
  assertEquals(chips[0].textContent, "Resuming…");
  assertFalse(screen.html().includes(">Paused<"));
  assertFalse(screen.html().includes(">draining<"));
  assertEquals(button(screen.container, "Resuming…")?.getAttribute("disabled"), "");

  // Complete resume: pool card updates immediately to ok.
  await screen.act(async () => {
    resumeCall.resolve({ ok: true, message: "Resume pool: done." });
    await Promise.resolve();
  });
  assertEquals(allClass(screen.container, "chip-transitioning").length, 0);
  assertEquals(allClass(screen.container, "chip-ok").length, 1);
  assertStringIncludes(screen.html(), "Resume pool: done.");

  // Click Pause: card shows Pausing… badge and disables Pause + duration controls.
  await screen.fireEvent.click(button(screen.container, "Pause")!);
  assertEquals(allClass(screen.container, "chip-transitioning")[0]?.textContent, "Pausing…");
  assertEquals(button(screen.container, "Pausing…")?.getAttribute("disabled"), "");
  assertEquals(button(screen.container, "3m")?.getAttribute("disabled"), "");

  // Dismissing the dialog clears the badge without refreshing or showing an error banner.
  await screen.act(async () => {
    pauseCall.resolve({ ok: false, cancelled: true, message: "Not done." });
    await Promise.resolve();
  });
  assertEquals(allClass(screen.container, "chip-transitioning").length, 0);
  assertEquals(allClass(screen.container, "chip-ok").length, 1);
  assertFalse(screen.html().includes("banner-warn"));
  await screen.unmount();
});

Deno.test("pool detail: host resume shows transitioning badge and unmanaged cards omit pool controls", async () => {
  const hostCall = deferred<ControlResult>();
  const asked: HostRequest[] = [];

  function Harness() {
    const [card, setCard] = useState<PoolCard>(PAUSED_CARD);
    const controls = useControlState({
      control: () => Promise.resolve({ ok: true, message: "ok" }),
      poolControl: () => Promise.resolve({ ok: true, message: "ok" }),
      hostControl: (c: HostRequest) => {
        asked.push(c);
        return hostCall.promise;
      },
      onAfterSuccess: () => {
        setCard({
          ...OK_CARD,
          start: {
            ...OK_CARD.start!,
            hostState: { ...HOST, draining: null },
          },
        });
        return Promise.resolve();
      },
    });
    const d = poolDetail({
      store: new HistoryStore(),
      snapshot: makeSnapshot([card]),
      events: [],
      pool: card.id,
      range: "1h",
      now: NOW,
    });
    return (
      <PoolDetailView
        pool={card.id}
        detail={d}
        range="1h"
        onRange={() => {}}
        onBack={() => {}}
        onOpen={() => {}}
        now={NOW}
        controls={{
          onControl: controls.onControl,
          onPool: controls.onPool,
          onHost: controls.onHost,
          pendingPools: controls.pendingPools,
          pendingHosts: controls.pendingHosts,
          message: controls.message,
        }}
      />
    );
  }

  const screen = await render(<Harness />);
  await screen.fireEvent.click(button(screen.container, "Resume host")!);
  assertEquals(asked, [{ kind: "resume", host: "pc-box" }]);
  assertEquals(allClass(screen.container, "chip-transitioning")[0]?.textContent, "Resuming…");
  assertEquals(button(screen.container, "Resuming host…")?.getAttribute("disabled"), "");
  assertEquals(button(screen.container, "Resuming…")?.getAttribute("disabled"), "");

  await screen.act(async () => {
    hostCall.resolve({ ok: true, message: "Resume host: done." });
    await Promise.resolve();
  });
  assertEquals(allClass(screen.container, "chip-transitioning").length, 0);
  assert(button(screen.container, "Drain host") !== undefined);
  await screen.unmount();

  // Synthetic unmanaged card (controllable: false) never renders Pause / Resume buttons.
  const unmanaged: PoolCard = {
    ...PAUSED_CARD,
    id: "acme-windows-x64-alias",
    title: "acme-windows-x64-alias",
    controllable: false,
  };
  const view = await render(
    <FleetView
      snapshot={makeSnapshot([unmanaged])}
      now={NOW}
      onOpen={() => {}}
      onRefresh={() => {}}
      controls={{ onControl: () => {}, onPool: () => {} }}
    />,
  );
  assertEquals(button(view.container, "Resume"), undefined);
  assertEquals(button(view.container, "Pause"), undefined);
  await view.unmount();
});
