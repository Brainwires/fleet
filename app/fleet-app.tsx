"use client";
// The page's state: the snapshot from the backend (refreshed on its `changed` event, and every few
// seconds while visible, which also tells the backend to poll GitHub at the visible rate), a 1 s
// clock for the ticking times (stopped while the window is hidden), the first-run wizard until
// Fleet is set up, the token screen when a set-up Fleet has no token, and the Settings view (the
// header's button, or the tray's Settings…). GitHub links from the main view open in the in-app
// GitHub browser (app/web-panel/) where this window hosts web views, else in the system browser.

import { type ReactNode, useCallback, useEffect, useRef, useState } from "denext";
import { onDesktopEvent } from "denext/desktop/client";
import { closeWindow } from "denext/desktop/window";
import { onAppMenuItem, setAppMenu } from "denext/desktop/app";
import { openExternal } from "denext/mobile";
import { type FleetEvent, LOG_LIMIT, mergeEvents } from "../lib/events.ts";
import type { Snapshot } from "../lib/model.ts";
import { linkStatus } from "../lib/link-status.ts";
import {
  CHANGED_EVENT,
  errorText,
  fleet,
  MACHINES_EVENT,
  subscribeFleetEvent,
} from "./fleet-client.ts";
import { ensureEmbedBridge, isTileEmbed, notifyHostStatus, openUrlInHost } from "./embed-bridge.ts";
import { type MachinesApi, MachinesView } from "./machines-view.tsx";
import type { RoutingApi } from "./routing-form.tsx";
import type { MachinesView as MachinesViewData } from "../lib/machines.ts";
import { FleetView } from "./fleet-view.tsx";
import { DispatchPanel, useControlState } from "./controls.tsx";
import { hostStates } from "../lib/pool-state.ts";
import { TokenScreen } from "./token-screen.tsx";
import { type MachineInfo, type SettingsApi, SettingsView, SetupWizard } from "./settings-view.tsx";
import type { FleetSettings } from "../lib/settings.ts";
import { visibleClock } from "./visible-clock.ts";
import { browserShortcut, windowShortcut } from "../lib/shortcuts.ts";
import { ZOOM_EVENT, ZoomController, zoomShortcut } from "../lib/zoom.ts";
import { watchZoom } from "./zoom-dom.ts";
import { GitHubBrowser, isGitHubUrl } from "./web-panel/github-browser.ts";
import { GitHubPanel } from "./web-panel/github-panel.tsx";
import { connectBrowserMenu } from "./web-panel/browser-menu.ts";
import {
  captureScroll,
  type DetailTab,
  type PanelOrigin,
  restoreOrigin,
  type ScrollRoot,
} from "./web-panel/origin.ts";
import { type LogsApi, PoolDetailView } from "./pool-detail.tsx";
import type { ConfigApi } from "./runner-config-form.tsx";
import type { PoolDetail } from "../lib/pool-detail.ts";
import type { HistoryRange } from "../lib/history.ts";

/** Explicit top-level snapshot boot / ready lifecycle. */
export type BootState =
  | { readonly phase: "booting" }
  | { readonly phase: "boot-error"; readonly error: string }
  | { readonly phase: "ready"; readonly snap: Snapshot; readonly refreshError: string | null };

/** Single mutually-exclusive navigation route (no route can shadow another). */
export type AppRoute =
  | { readonly kind: "dashboard" }
  | {
    readonly kind: "pool";
    readonly pool: string;
    readonly range: HistoryRange;
    readonly tab: DetailTab;
  }
  | { readonly kind: "machines" }
  | { readonly kind: "settings" }
  | { readonly kind: "wizard" };

/** Explicit asynchronous data-loading state. */
export type AsyncData<T> =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: T }
  | { readonly status: "error"; readonly error: string };

type ConfigBundle = { readonly settings: FleetSettings; readonly machine: MachineInfo };

/** The detail screen's loaders (the backend's log methods). */
const LOGS: LogsApi = {
  runnerLogList: (pool) => fleet.runnerLogList({ pool }),
  poolLogLines: (pool) => fleet.poolLogLines({ pool }),
  runnerLog: (pool, file, opts) => fleet.runnerLog({ pool, file, ...opts }),
  runnerLogForJob: (jobId) => fleet.runnerLogForJob({ jobId }),
  jobLog: (repo, jobId) => fleet.jobLog({ repo, jobId }),
};

/** How often the page reads the (in-process) snapshot while visible. */
const READ_MS = 5000;

/** Open a github.com URL in the system browser (or hand off to the host app in tile mode). */
function openInBrowser(url: string, background = false): void {
  if (!isGitHubUrl(url)) return;
  if (isTileEmbed()) {
    openUrlInHost(url, background);
    return;
  }
  void openExternal(url).catch((err) => console.error("fleet: open:", errorText(err)));
}

const isMac = () => typeof navigator !== "undefined" && /Mac/.test(navigator.userAgent);

/** The Machines screen's loaders. */
const MACHINES_API: MachinesApi = {
  history: (host, range) => fleet.machineHistory({ host, range }),
};
/** The routing form's calls. */
const ROUTING_API: RoutingApi = {
  load: () => fleet.routingLoad(),
  check: (draft) => fleet.routingCheck({ draft }),
  apply: (generation, draft) => fleet.routingApply({ generation, draft }),
  revert: (id, generation) => fleet.routingRevert({ id, generation }),
};

/** The view lost the keyboard: focus the panel when nothing of Fleet's took it, so keys reach us. */
function takeKeyboardBack(): void {
  if (typeof document === "undefined") return;
  const active = document.activeElement;
  if (active && active !== document.body) return;
  document.querySelector<HTMLElement>(".webpanel")?.focus();
}

/** Run `fn` once the page has laid out again (two animation frames). Returns a cancel function. */
function afterLayout(fn: () => void): () => void {
  if (typeof requestAnimationFrame !== "function") {
    const t = setTimeout(fn, 0);
    return () => clearTimeout(t);
  }
  let cancelled = false;
  let id2: number | null = null;
  const id1 = requestAnimationFrame(() => {
    if (cancelled) return;
    id2 = requestAnimationFrame(() => {
      if (!cancelled) fn();
    });
  });
  return () => {
    cancelled = true;
    cancelAnimationFrame(id1);
    if (id2 !== null) cancelAnimationFrame(id2);
  };
}

/** The page's scrollers a link's origin keeps: the document's and the main view's. */
function scrollRoots(): (ScrollRoot | null)[] {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return [];
  return [
    document.scrollingElement as ScrollRoot | null,
    document.querySelector<HTMLElement>(".main-host") as ScrollRoot | null,
  ];
}

/** Whether the window shows: visible, or focused (insurance for an engine slow to flip visibility). */
const visibleNow = () =>
  typeof document === "undefined" || document.visibilityState === "visible" ||
  document.hasFocus?.() === true;

/**
 * Whether a screen the GitHub panel doesn't show over replaces the dashboard / pool screens: the
 * loading screen, the wizard, the token screen, Settings, or Machines (FleetApp's render order).
 */
export function panelCovered(
  snap: Pick<Snapshot, "auth" | "setupComplete"> | null,
  route: AppRoute,
): boolean {
  if (!snap || snap.setupComplete === false || route.kind === "wizard") return true;
  if (snap.auth === "pending" || snap.auth === "needs-token" || snap.auth === "invalid") {
    return true;
  }
  return route.kind === "settings" || route.kind === "machines";
}

export function FleetApp() {
  const embedded = isTileEmbed();
  const [boot, setBoot] = useState<BootState>({ phase: "booting" });
  const [route, setRoute] = useState<AppRoute>({ kind: "dashboard" });
  const [preferredRange, setPreferredRange] = useState<HistoryRange>("24h");
  const [now, setNow] = useState(() => Date.now());
  const [refreshing, setRefreshing] = useState(false);
  const [events, setEvents] = useState<FleetEvent[]>([]);
  const [pools, setPools] = useState<
    {
      pools: boolean;
      restart?: boolean;
      watchdog?: boolean;
      drain?: boolean;
      config?: boolean;
      routing?: boolean;
      machines?: boolean;
    }
  >({
    pools: false,
  });
  const [machinesState, setMachinesState] = useState<AsyncData<MachinesViewData>>({
    status: "idle",
  });
  const [configState, setConfigState] = useState<AsyncData<ConfigBundle>>({ status: "idle" });
  const [detailState, setDetailState] = useState<AsyncData<PoolDetail>>({ status: "idle" });
  const [dispatching, setDispatching] = useState(false);
  const [repos, setRepos] = useState<string[]>([]);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const snap = boot.phase === "ready" ? boot.snap : null;
  /** The latest snapshot, for the panel's reopen rule (a link's run / job status). */
  const snapNow = useRef<Snapshot | null>(null);
  snapNow.current = snap;

  const cancelRestoreRef = useRef<(() => void) | null>(null);

  /** The in-app GitHub browser (one web view for the page's life) and what its panel shows. Back
   * from a link's first page (or Esc, or the Fleet button) restores the screen the link came from. */
  const [browser] = useState(() =>
    new GitHubBrowser<PanelOrigin>({
      openExternal,
      onViewBlur: takeKeyboardBack,
      linkStatus: (url) => linkStatus(snapNow.current, url),
      onReturn: (origin) => {
        cancelRestoreRef.current?.();
        let nextRange = origin.range;
        let nextTab = origin.tab;
        cancelRestoreRef.current = restoreOrigin(
          origin,
          {
            setRange: (r) => {
              nextRange = r;
              setPreferredRange(r);
            },
            setTab: (t) => {
              nextTab = t;
            },
            setPool: (p) => {
              setRoute(
                p === null
                  ? { kind: "dashboard" }
                  : { kind: "pool", pool: p, range: nextRange, tab: nextTab },
              );
            },
          },
          afterLayout,
        );
      },
    })
  );
  const [web, setWeb] = useState(browser.state);

  /** The window zoom (lib/zoom.ts): the backend keeps it for every window; CSS zoom shows it here,
   * the GitHub view's own page zoom there. View menu items and Cmd/Ctrl + = - 0 change it. */
  const zoomView = useRef<{ update(): void } | null>(null);
  const [zoom] = useState(() =>
    new ZoomController({
      apply: (pct) => {
        zoomView.current?.update();
        browser.setZoom(pct / 100);
      },
      save: (pct) => fleet.setZoom({ zoom: pct }),
    })
  );
  useEffect(() => {
    if (embedded) {
      ensureEmbedBridge();
      // Intercept any modified or middle-click on external/GitHub anchors so navigation opens as a
      // tab in the host app (e.g. Qutty) rather than navigating the iframe.
      const onAnchorClick = (e: MouseEvent) => {
        const target = e.target as Element | null;
        const a = target?.closest?.("a[href]") as HTMLAnchorElement | null;
        if (!a) return;
        const href = a.href;
        if (!/^https?:\/\//i.test(href)) return;
        const isAux = e.type === "auxclick";
        if (isAux && e.button !== 1) return;
        const bg = isAux || e.metaKey || e.ctrlKey;
        if (bg) {
          e.preventDefault();
          e.stopPropagation();
          openUrlInHost(href, true);
        }
      };
      document.addEventListener("click", onAnchorClick, true);
      document.addEventListener("auxclick", onAnchorClick, true);
      return () => {
        document.removeEventListener("click", onAnchorClick, true);
        document.removeEventListener("auxclick", onAnchorClick, true);
      };
    }
    let live = true;
    let sawEvent = false;
    const view = watchZoom(() => zoom.level);
    zoomView.current = view;
    const stop = onDesktopEvent<{ zoom?: unknown } | null>(
      "fleet",
      ZOOM_EVENT,
      (d) => {
        sawEvent = true;
        zoom.set(d?.zoom);
      },
    );
    void fleet.zoom().then((pct) => {
      if (live && !sawEvent) zoom.set(pct);
    }, () => {});
    return () => {
      live = false;
      stop();
      view.stop();
      zoomView.current = null;
    };
  }, [embedded, zoom]);

  useEffect(() => {
    if (embedded) return;
    const stop = browser.subscribe(setWeb);
    const stopMenu = connectBrowserMenu(browser, { setAppMenu, onAppMenuItem }, isMac(), zoom);
    return () => {
      cancelRestoreRef.current?.();
      cancelRestoreRef.current = null;
      stop();
      stopMenu();
      browser.dispose();
    };
  }, [browser, embedded, zoom]);

  /** The screen showing now: a link's origin. */
  const routeRef = useRef(route);
  routeRef.current = route;
  const preferredRangeRef = useRef(preferredRange);
  /** A GitHub link from the main view: host tab in tile mode, else Fleet's in-app panel. */
  const openUrl = useCallback(
    (url: string) => {
      if (embedded) {
        openUrlInHost(url, false);
        return;
      }
      const r = routeRef.current;
      const origin: PanelOrigin = r.kind === "pool"
        ? {
          pool: r.pool,
          range: r.range,
          tab: r.tab,
          scroll: captureScroll(scrollRoots()),
        }
        : {
          pool: null,
          range: preferredRangeRef.current,
          tab: "usage",
          scroll: captureScroll(scrollRoots()),
        };
      void browser.open(url, origin);
    },
    [browser, embedded],
  );

  // U-2: Coalescing incremental event log pull with unmount guard.
  const lastSeq = useRef(0);
  const fetchingEvents = useRef(false);
  const pendingEventsAgain = useRef(false);

  /** New events since the last one held (all of them after a restart of the backend's log). */
  const pullEvents = useCallback(async () => {
    if (fetchingEvents.current) {
      pendingEventsAgain.current = true;
      return;
    }
    fetchingEvents.current = true;
    try {
      do {
        pendingEventsAgain.current = false;
        const r = await fleet.events({ after: lastSeq.current });
        if (!mounted.current) return;
        const reset = r.lastSeq < lastSeq.current ||
          (r.events.length > 0 && r.events[0].seq <= lastSeq.current);
        lastSeq.current = r.lastSeq;
        // By time: back-filled lines (from while Fleet was closed) land at their real times.
        setEvents((prev) => mergeEvents(reset ? [] : prev, r.events).slice(-LOG_LIMIT));
      } while (pendingEventsAgain.current && mounted.current);
    } catch {
      // The next snapshot tries again.
    } finally {
      fetchingEvents.current = false;
    }
  }, []);

  // U-3: Monotonic request sequencing for snapshot reads & manual refreshes so slow older
  // responses can never regress `snap`.
  const snapSeq = useRef(0);
  const appliedSnapSeq = useRef(0);

  const applySnapshot = useCallback((reqId: number, s: Snapshot) => {
    if (!mounted.current || reqId <= appliedSnapSeq.current) return;
    appliedSnapSeq.current = reqId;
    setBoot({ phase: "ready", snap: s, refreshError: null });
    if (embedded) notifyHostStatus(s);
    if (s.eventSeq !== lastSeq.current) void pullEvents();
  }, [embedded, pullEvents]);

  const read = useCallback(async () => {
    const reqId = ++snapSeq.current;
    try {
      const s = await fleet.snapshot({ visible: visibleNow() });
      applySnapshot(reqId, s);
    } catch (err) {
      if (!mounted.current || reqId <= appliedSnapSeq.current) return;
      const msg = errorText(err);
      setBoot((cur) =>
        cur.phase === "ready" ? { ...cur, refreshError: msg } : { phase: "boot-error", error: msg }
      );
    }
  }, [applySnapshot]);

  useEffect(() => {
    void fleet.capabilities().then((c) => {
      if (!mounted.current) return;
      setPools(c);
      // Demo mode's first screen (the screenshots).
      if (c.screen === "machines") setRoute({ kind: "machines" });
    }).catch(() => {});
  }, []);

  // The detail screen's data: on open, on a range change, and with every snapshot change.
  const detailSeq = useRef(0);
  const loadDetail = useCallback(async (pool: string, r: HistoryRange) => {
    const reqId = ++detailSeq.current;
    setDetailState((cur) =>
      cur.status === "ready" && cur.data.pool === pool && cur.data.range === r
        ? cur
        : { status: "loading" }
    );
    try {
      const d = await fleet.poolDetail({ pool, range: r });
      // A late answer for another pool, range, or superseded request is dropped.
      const curRoute = routeRef.current;
      if (
        !mounted.current || detailSeq.current !== reqId || curRoute.kind !== "pool" ||
        curRoute.pool !== pool || curRoute.range !== r
      ) {
        return;
      }
      setDetailState({ status: "ready", data: d });
    } catch (err) {
      const curRoute = routeRef.current;
      if (
        !mounted.current || detailSeq.current !== reqId || curRoute.kind !== "pool" ||
        curRoute.pool !== pool || curRoute.range !== r
      ) {
        return;
      }
      setDetailState({ status: "error", error: errorText(err) });
    }
  }, []);

  const refreshAfterControl = useCallback(async () => {
    await read();
    const curRoute = routeRef.current;
    if (curRoute.kind === "pool") {
      await loadDetail(curRoute.pool, curRoute.range);
    }
  }, [read, loadDetail]);

  const controls = useControlState({
    control: (c) => fleet.control(c),
    poolControl: (c) => fleet.poolControl(c),
    hostControl: (c) => fleet.hostControl(c),
    alertControl: (c) => fleet.alertControl(c),
    onAfterSuccess: refreshAfterControl,
    formatError: errorText,
  });

  const navigate = useCallback((next: AppRoute) => {
    setRoute(next);
    if (next.kind !== "dashboard") setDispatching(false);
    if (next.kind !== "pool") {
      detailSeq.current++;
      setDetailState({ status: "idle" });
    }
    if (next.kind !== "settings" && next.kind !== "wizard") {
      setConfigState({ status: "idle" });
    }
    if (next.kind !== "machines") {
      setMachinesState({ status: "idle" });
    }
    controls.clearMessage();
  }, [controls.clearMessage]);

  const poolRoutePool = route.kind === "pool" ? route.pool : null;
  const poolRouteRange = route.kind === "pool" ? route.range : null;

  useEffect(() => {
    if (poolRoutePool === null || poolRouteRange === null) return;
    void loadDetail(poolRoutePool, poolRouteRange);
  }, [poolRoutePool, poolRouteRange, snap?.at, loadDetail]);

  const configSeq = useRef(0);
  const loadConfig = useCallback(async () => {
    const reqId = ++configSeq.current;
    setConfigState({ status: "loading" });
    try {
      const data = await fleet.settings();
      if (!mounted.current || configSeq.current !== reqId) return;
      setConfigState({ status: "ready", data });
    } catch (err) {
      if (!mounted.current || configSeq.current !== reqId) return;
      setConfigState({ status: "error", error: errorText(err) });
    }
  }, []);

  // The wizard (not set up yet) and the Settings view read fresh settings when they open.
  const needsSetup = !embedded && snap?.setupComplete === false;
  const needsConfig = !embedded &&
    (needsSetup || route.kind === "settings" || route.kind === "wizard");
  useEffect(() => {
    if (needsConfig) {
      void loadConfig();
    } else {
      configSeq.current++;
      setConfigState({ status: "idle" });
    }
  }, [needsConfig, loadConfig]);

  // The tray's Settings…: switch route cleanly to `settings` (even from a pool detail screen).
  useEffect(() => {
    if (embedded || !snap?.settingsRequested) return;
    if (!needsSetup) navigate({ kind: "settings" });
    void fleet.settingsShown().catch(() => {});
  }, [embedded, snap?.settingsRequested, needsSetup, navigate]);

  // Cmd+W and Cmd+Q close the window (macOS): an accessory app has no menu bar to own them, and a
  // quit Fleet didn't ask for closes to the tray anyway (lib/quit-guard.ts). While the GitHub panel
  // shows, Cmd+[ / Cmd+] (Ctrl off macOS) go back / forward and Esc returns to Fleet's view: these
  // reach the page only while the keyboard is in Fleet's HTML (the app menu carries back / forward
  // while the web view has it: app/web-panel/browser-menu.ts).
  useEffect(() => {
    if (embedded) return;
    const mac = /Mac/.test(navigator.userAgent);
    const onKey = (e: KeyboardEvent) => {
      // Zoom first, and handled here (preventDefault) so the View menu's accelerator for the same
      // press doesn't step it again (ZoomController drops such an echo too).
      const z = zoomShortcut(e, mac);
      if (z) {
        e.preventDefault();
        zoom.zoom(z, "page");
        return;
      }
      const nav = browser.showing ? browserShortcut(e, mac) : null;
      if (nav) {
        e.preventDefault();
        browser.command(nav, "page");
        return;
      }
      const shortcut = windowShortcut(e, mac);
      if (!shortcut) return;
      e.preventDefault();
      void closeWindow().catch((err) => console.error("fleet: shortcut:", errorText(err)));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [browser, embedded, zoom]);

  // The native web view draws above all HTML: hidden while a screen the panel doesn't show over
  // (loading, the wizard, the token screen, Settings, Machines) replaces dashboard / pool screens.
  const covered = panelCovered(snap, route);
  useEffect(() => {
    if (!embedded) browser.setCovered(covered);
  }, [browser, covered, embedded]);

  useEffect(() => {
    void read();
    const poll = setInterval(() => {
      if (visibleNow()) void read();
    }, READ_MS);
    // The 1 s clock runs only while the window shows: hidden, nothing ticks (or re-renders).
    const clock = visibleClock(setNow, { visible: visibleNow });
    const onVis = () => {
      const visible = visibleNow();
      clock.update();
      void fleet.visibility({ visible }).catch(() => {});
      if (visible) void read();
    };
    document.addEventListener("visibilitychange", onVis);
    // Insurance: the window coming to the front, or a page restored from the back-forward cache,
    // reads the current state too (a read is an in-process call).
    const onShow = () => {
      if (visibleNow()) onVis();
    };
    globalThis.addEventListener?.("focus", onShow);
    globalThis.addEventListener?.("pageshow", onShow);
    const stop = subscribeFleetEvent(CHANGED_EVENT, () => void read());
    return () => {
      clearInterval(poll);
      clock.stop();
      document.removeEventListener("visibilitychange", onVis);
      globalThis.removeEventListener?.("focus", onShow);
      globalThis.removeEventListener?.("pageshow", onShow);
      stop();
    };
  }, [read]);

  // The Machines screen: its view on open and on every machines event while it shows.
  const machinesSeq = useRef(0);
  const loadMachines = useCallback(() => {
    const reqId = ++machinesSeq.current;
    setMachinesState((cur) => (cur.status === "ready" ? cur : { status: "loading" }));
    void fleet.machines().then(
      (v) => {
        if (!mounted.current || machinesSeq.current !== reqId) return;
        setMachinesState({ status: "ready", data: v });
      },
      (err) => {
        if (!mounted.current || machinesSeq.current !== reqId) return;
        setMachinesState((cur) =>
          cur.status === "ready" ? cur : { status: "error", error: errorText(err) }
        );
      },
    );
  }, []);

  useEffect(() => {
    if (route.kind !== "machines") return;
    loadMachines();
    const stop = subscribeFleetEvent(MACHINES_EVENT, loadMachines);
    return () => {
      machinesSeq.current++;
      stop();
    };
  }, [route.kind, loadMachines]);

  if (boot.phase === "boot-error") {
    return (
      <div class="signin">
        <div class="signin-card">
          <h1 class="signin-title">Fleet</h1>
          <p class="signin-lead" role="alert">{boot.error}</p>
          <button type="button" class="btn btn-primary" onClick={() => void read()}>Retry</button>
        </div>
      </div>
    );
  }
  if (boot.phase === "booting" || boot.snap.auth === "pending") {
    return <div class="loading" aria-busy="true">Looking for a GitHub token…</div>;
  }

  const activeSnap = boot.snap;
  const signIn = {
    submit: async (token: string) => {
      const r = await fleet.setToken({ token });
      await read();
      return r;
    },
    retryGh: async () => {
      const ok = await fleet.retryGh();
      await read();
      return ok;
    },
    usePublic: async () => {
      await fleet.usePublic();
      await read();
    },
  };
  const configApi: ConfigApi = {
    configLoad: () => fleet.configLoad(),
    configCheck: (a) => fleet.configCheck(a),
    configApply: (a) => fleet.configApply(a),
    configRevert: (a) => fleet.configRevert(a),
    configStatus: (a) => fleet.configStatus(a),
  };
  const settingsApi: SettingsApi = {
    save: async (settings) => {
      const r = await fleet.saveSettings({ settings });
      if (r.ok) {
        setConfigState((c) =>
          c.status === "ready" ? { status: "ready", data: { ...c.data, settings: r.settings } } : c
        );
      }
      await read();
      return r;
    },
    tokenInfo: () => fleet.tokenInfo(),
    ownerRepos: (owner, kind) => fleet.ownerRepos({ owner, kind }),
    onOpen: openInBrowser,
    joinToken: (name) => fleet.joinToken({ name }),
  };

  if (needsSetup || route.kind === "wizard") {
    if (configState.status === "error") {
      return (
        <div class="signin">
          <div class="signin-card">
            <h1 class="signin-title">Set up Fleet</h1>
            <p class="signin-lead" role="alert">{configState.error}</p>
            <button type="button" class="btn btn-primary" onClick={() => void loadConfig()}>
              Retry
            </button>
          </div>
        </div>
      );
    }
    if (configState.status !== "ready") {
      return <div class="loading" aria-busy="true">Loading the settings…</div>;
    }
    return (
      <SetupWizard
        settings={configState.data.settings}
        machine={configState.data.machine}
        auth={activeSnap.auth}
        api={settingsApi}
        signIn={signIn}
        onDone={() => navigate({ kind: "dashboard" })}
      />
    );
  }
  if (activeSnap.auth === "needs-token" || activeSnap.auth === "invalid") {
    return <TokenScreen auth={activeSnap.auth} {...signIn} onOpen={openInBrowser} />;
  }

  // The GitHub panel shows over the dashboard and the pool screens in standalone Fleet.
  // In embedded tile mode, links open directly as tabs in the host app (no nested panel).
  const withPanel = (content: ReactNode) =>
    embedded ? <div class="main-host">{content}</div> : (
      <>
        {web.open ? <GitHubPanel browser={browser} state={web} mac={isMac()} /> : null}
        <div class="main-host" hidden={web.open}>{content}</div>
      </>
    );

  if (route.kind === "pool") {
    const activeDetail = detailState.status === "ready" && detailState.data.pool === route.pool
      ? detailState.data
      : null;
    const detailError = detailState.status === "error" ? detailState.error : "";
    return withPanel(
      <PoolDetailView
        key={route.pool}
        pool={route.pool}
        initialTab={route.tab}
        onTab={(tab) =>
          setRoute((cur) => (cur.kind === "pool" && cur.tab !== tab ? { ...cur, tab } : cur))}
        config={pools.config ? configApi : null}
        detail={activeDetail}
        range={route.range}
        onRange={(r) => {
          setPreferredRange(r);
          setRoute((cur) => (cur.kind === "pool" ? { ...cur, range: r } : cur));
        }}
        onBack={() => navigate({ kind: "dashboard" })}
        onOpen={openUrl}
        now={now + (activeSnap.clockOffsetMs ?? 0)}
        error={detailError}
        onRetry={() => void loadDetail(route.pool, route.range)}
        logs={LOGS}
        controls={pools.pools
          ? {
            onControl: controls.onControl,
            onPool: controls.onPool,
            ...(pools.drain ? { onHost: controls.onHost } : {}),
            busy: controls.busy,
            pendingPools: controls.pendingPools,
            pendingHosts: controls.pendingHosts,
            pendingScheduler: controls.pendingScheduler,
            message: controls.message,
          }
          : { onControl: controls.onControl, busy: controls.busy, message: controls.message }}
      />,
    );
  }

  if (route.kind === "machines") {
    return (
      <MachinesView
        view={machinesState.status === "ready" ? machinesState.data : null}
        error={machinesState.status === "error" ? machinesState.error : null}
        onRetry={loadMachines}
        now={now}
        api={MACHINES_API}
        routing={pools.routing ? ROUTING_API : null}
        initialTab={pools.machines ? "machines" : "routing"}
        onBack={() => navigate({ kind: "dashboard" })}
        hosts={hostStates(activeSnap.pools.map((p) => p.start))}
        onAlert={controls.onAlert}
        busy={controls.busy}
        message={controls.message}
      />
    );
  }

  if (route.kind === "settings") {
    if (configState.status === "error") {
      return (
        <div class="signin">
          <div class="signin-card">
            <h1 class="signin-title">Settings</h1>
            <p class="signin-lead" role="alert">{configState.error}</p>
            <div class="settings-actions">
              <button type="button" class="btn" onClick={() => navigate({ kind: "dashboard" })}>
                Close
              </button>
              <button type="button" class="btn btn-primary" onClick={() => void loadConfig()}>
                Retry
              </button>
            </div>
          </div>
        </div>
      );
    }
    if (configState.status !== "ready") {
      return <div class="loading" aria-busy="true">Loading the settings…</div>;
    }
    return (
      <SettingsView
        settings={configState.data.settings}
        machine={configState.data.machine}
        auth={activeSnap.auth}
        api={settingsApi}
        signIn={signIn}
        onClose={() => navigate({ kind: "dashboard" })}
        onRerun={() => navigate({ kind: "wizard" })}
        runnerConfig={pools.config ? configApi : null}
      />
    );
  }

  const main = (
    <FleetView
      snapshot={activeSnap}
      now={now}
      onOpen={openUrl}
      refreshing={refreshing}
      refreshError={boot.refreshError}
      events={events}
      onSettings={embedded ? undefined : () => navigate({ kind: "settings" })}
      onMachines={pools.machines || pools.routing
        ? () => navigate({ kind: "machines" })
        : undefined}
      onPoolDetail={(pool) => navigate({ kind: "pool", pool, range: preferredRange, tab: "usage" })}
      controls={{
        onControl: controls.onControl,
        busy: controls.busy,
        ...(pools.pools
          ? {
            onPool: controls.onPool,
            scheduler: { restart: pools.restart !== false, watchdog: pools.watchdog !== false },
            pendingPools: controls.pendingPools,
            pendingHosts: controls.pendingHosts,
            pendingScheduler: controls.pendingScheduler,
          }
          : {}),
        onDispatch: () => {
          setDispatching(true);
          void fleet.repos().then((r) => {
            if (mounted.current) setRepos(r);
          }).catch(() => {});
        },
        message: controls.message,
      }}
      dispatchPanel={dispatching
        ? (
          <DispatchPanel
            api={{
              repos,
              workflows: (r) => fleet.workflows({ repo: r }),
              submit: controls.onControl,
              close: () => setDispatching(false),
              busy: controls.busy,
            }}
          />
        )
        : null}
      onRefresh={async () => {
        const reqId = ++snapSeq.current;
        setRefreshing(true);
        try {
          const s = await fleet.refresh();
          applySnapshot(reqId, s);
          controls.clearError();
        } catch (err) {
          if (mounted.current && reqId > appliedSnapSeq.current) {
            const msg = errorText(err);
            setBoot((cur) => cur.phase === "ready"
              ? { ...cur, refreshError: msg }
              : { phase: "boot-error", error: msg }
            );
          }
        } finally {
          if (mounted.current) setRefreshing(false);
        }
      }}
    />
  );
  return withPanel(main);
}
