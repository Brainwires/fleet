// Fleet's backend as a desktop extension (`desktop.capabilities.extensions`): it runs in the app's
// Deno process, holds the GitHub token, polls, and answers the page through denext's token-gated
// bridge (`desktopExtension("fleet")`, wrapped by app/fleet-client.ts). The page only ever gets the
// Snapshot (lib/model.ts): no token, no headers. desktop.ts drives the tray from the same instance.

import {
  defineDesktopExtension,
  type DesktopCapabilityMethod,
  DesktopCapError,
  type DesktopExtensionHost,
} from "denext/desktop";
import pkg from "../deno.json" with { type: "json" };
import {
  createEmbedServer,
  EMBED_RPC_METHODS,
  type EmbedRpcHandler,
  type EmbedServer,
  resolveOutDir,
} from "../lib/embed-server.ts";
import {
  appendJournal,
  ghToken,
  journalLastSeq,
  loadHistory,
  loadLog,
  loadSettingsFiles,
  loadState,
  loadZoom,
  postNotification,
  readJournal,
  registerNotifierHelper,
  saveAgentMachines,
  saveAgentSnapshot,
  saveHistory,
  saveLog,
  saveSettings,
  saveState,
  saveZoom,
} from "../lib/deno-host.ts";
import { createZoomStore, ZOOM_DEFAULT, ZOOM_EVENT, type ZoomStore } from "../lib/zoom.ts";
import { CHANGED_EVENT, type Snapshot } from "../lib/model.ts";
import type { FleetEvent } from "../lib/events.ts";
import { createStream, type FleetStream, replayFrom, statusMessage } from "../lib/stream.ts";
import {
  ensureStreamToken,
  listenStream,
  type StreamListener,
  writeStreamState,
} from "../lib/deno-stream.ts";
import { createFleetService, type FleetService, type ServiceDeps } from "../lib/service.ts";
import {
  type ControlDeps,
  listWorkflows,
  runControl,
  runHostControl,
  runPoolControl,
} from "../lib/control-runner.ts";
import { home, localHealthReader, localPoolPaths, runProgram } from "../lib/deno-pools.ts";
import { ciLedgerDir, ciLedgersReader } from "../lib/ci-ledger.ts";
import {
  ensureConfigToken,
  localConfigHelper,
  localRoutingHelper,
  runProgramJson,
} from "../lib/deno-config.ts";
import {
  configCheck,
  type ConfigDeps,
  configHistory,
  configSchema,
  configShow,
  configStatus,
  runConfigApply,
  runConfigRevert,
} from "../lib/config-runner.ts";
import {
  hooksUnavailable,
  readHookSecret,
  readSpoolSince,
  type Receiver,
  recentSpoolIds,
  spoolDirOf,
  startReceiver,
  tailSpool,
} from "../lib/deno-hooks.ts";
import { expandHome, preserveServerOnlySettings, settings } from "../lib/settings.ts";
import { agentMachines, MACHINES_EVENT, type MachinesView } from "../lib/machines.ts";
import { type MachinesStream, startMachinesStream } from "../lib/deno-machines.ts";
import { alertNotifications } from "../lib/alerts.ts";
import { type AlertControlDeps, runAlertControl, runJoinToken } from "../lib/alert-runner.ts";
import {
  routingApiRequest,
  routingCheck,
  type RoutingDeps,
  routingLoad,
  runRoutingApply,
  runRoutingRevert,
} from "../lib/routing-runner.ts";
import { configApiRequest } from "../lib/runner-config.ts";
import {
  apiRunner,
  createRunnersClient,
  fetchLauncherLogs,
  fetchRunnerLog,
  poolStartsReader,
  readRunnersToken,
  type RunnersClient,
} from "../lib/runners-api.ts";
import type { FleetSettings } from "../lib/settings.ts";
import { watchdogNotifies } from "../lib/notifier.ts";
import { schedulerTargets, type StateWatch, watchState } from "../lib/state-watch.ts";
import type { PoolPaths } from "../lib/controls.ts";
import { asRange } from "../lib/pool-detail.ts";
import { createJobLogs, type JobLogs } from "../lib/logs.ts";
import { launcherForJob, listLauncherLogs, poolLogLines, runnerLogView } from "../lib/deno-logs.ts";
import { demoFixture, demoMachinesStream, demoServiceDeps, launchMode } from "../lib/demo.ts";

let service: FleetService | undefined;
let jobLogs: JobLogs | undefined;
let extHost: DesktopExtensionHost | undefined;
/** The window zoom every page shows (lib/zoom.ts), kept in the data folder's `fleet-view.json`. */
let zoom: ZoomStore | undefined;
/** The machines integration's live stream (lib/deno-machines.ts); idle until the settings name one. */
let machines: MachinesStream | undefined;
/** The pool commands the settings configure here (the runner scheduler integration), or `null`. */
const pools = (): PoolPaths | null => localPoolPaths(settings().integrations.runnerScheduler);

/** A file's text, or `null` when it can't be read (the runners API's token file). */
async function readTextOrNull(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch {
    return null;
  }
}

/**
 * The runners API client when the settings name a runners service (`integrations.runners`), or
 * `null`. When there is one it wins over the runner scheduler's helpers and files.
 */
function runnersClient(s: FleetSettings = settings()): RunnersClient | null {
  const i = s.integrations.runners ?? null;
  if (!i) return null;
  return createRunnersClient({
    url: i.url,
    token: () => readRunnersToken(i, home(), readTextOrNull),
  });
}

/**
 * With the runners API, the stdin token the helpers check is never sent (the API's bearer token
 * authenticates): the runners only need a non-empty stand-in.
 */
const API_CALLER = "runners-api";

/** Who acts, for the helpers' and the runners API's audit: `fleet-<user>`, else `fleet`. */
function fleetActor(): string {
  let user = "";
  try {
    user = (Deno.env.get("USER") ?? "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32);
  } catch {
    user = "";
  }
  return user ? `fleet-${user}` : "fleet";
}

/**
 * How this launch runs, from the environment at launch (lib/demo.ts): FLEET_CONTROLS_DRY_RUN=1
 * (test builds: controls show their dialogs and send nothing), FLEET_DEMO=1 (built-in demo data:
 * no token, no network, nothing written to the data folder, controls dry-run;
 * FLEET_DEMO_SCREEN=machines opens the Machines screen).
 */
const MODE = launchMode((name) => {
  try {
    return Deno.env.get(name);
  } catch {
    return undefined;
  }
});
const DRY_RUN = MODE.dryRun;
/** Demo mode (desktop.ts shows the window at launch in it). */
export const DEMO = MODE.demo;
const waiting: ((s: FleetService) => void)[] = [];

/** Start the service once the extension's host (secure store, data folder) is known. */
function start(host: DesktopExtensionHost): void {
  if (service) return;
  extHost = host;
  const dir = host.appSupportDir;
  // Demo mode keeps the zoom in memory: nothing goes to the data folder.
  zoom = createZoomStore({
    load: () => (MODE.writesDataDir ? loadZoom(dir) : Promise.resolve(ZOOM_DEFAULT)),
    save: (pct) => (MODE.writesDataDir ? saveZoom(dir, pct) : Promise.resolve()),
    onChange: (pct) => {
      try {
        host.emit(ZOOM_EVENT, { zoom: pct });
      } catch {
        // No page subscribed: each reads the level when it opens.
      }
    },
  });
  // Demo mode: the built-in fixture behind the same service (lib/demo.ts), for this launch's clock.
  const demo = MODE.demo ? demoFixture(Date.now()) : null;
  // The embedded Fleet Notifier, registered with LaunchServices once per build (a ditto install
  // doesn't), then asked for its notification permission (the prompt shows at Fleet's launch).
  if (MODE.interactiveSetup) void registerNotifierHelper(dir);
  service = createFleetService(demo ? demoServiceDeps(demo) : hostDeps(host, dir));
  jobLogs = createJobLogs({ github: () => service?.github() ?? null });
  service.onChange(() => {
    embedServer?.notify("changed");
    try {
      host.emit(CHANGED_EVENT, null);
    } catch {
      // No page subscribed yet: events are replayed, nothing to do.
    }
  });
  for (const fn of waiting.splice(0)) fn(service);
  service.start().catch((err) => console.error("fleet: start failed:", errName(err)));
  // Demo mode: no webhooks, event stream, scheduler files or machines service (the fixture's).
  if (demo) machines = demoMachinesStream(demo);
  else startLive(service, host, dir);
  host.onAppQuit(async () => {
    appQuitting = true;
    hooksGen++;
    streamGen++;
    service?.stop();
    machines?.stop();
    clearTimeout(machinesPending);
    stopSpool?.();
    stopSpool = undefined;
    streamUnsub?.();
    streamUnsub = undefined;
    stateWatch?.stop();
    const r = receiver;
    receiver = null;
    const sl = streamListener;
    streamListener = null;
    stream = null;
    embedServer?.stop();
    embedServer = null;
    await Promise.all([r?.stop(), service?.flushHistory(), sl?.stop()]);
  });
}

/** The service's machine access: the token lookup, the data folder, notifications, the scheduler. */
function hostDeps(host: DesktopExtensionHost, dir: string): ServiceDeps {
  return {
    ghToken: () => ghToken(),
    secrets: host.secureStore,
    notify: (n) => postNotification(n),
    // The watchdog's alerts reach the user through Fleet Notifier when this bundle embeds it.
    watchdogNotifies: () =>
      watchdogNotifies(
        Deno.execPath(),
        settings().integrations.runnerScheduler !== null,
        (p) => Deno.statSync(p).isFile,
      ),
    load: () => loadState(dir),
    save: (s) => saveState(dir, s),
    loadLog: () => loadLog(dir),
    saveLog: (d) => saveLog(dir, d),
    // For agents (mcp/fleet-mcp.ts reads these, read-only): the snapshot and the event journal.
    saveAgentSnapshot: (snap) => saveAgentSnapshot(dir, snap),
    // …and the loopback event stream (lib/stream.ts) pushes each appended event to its clients.
    appendJournal: async (events) => {
      try {
        await appendJournal(dir, events);
      } finally {
        publishToStream(events);
      }
    },
    journalLastSeq: () => journalLastSeq(dir),
    // What happened while Fleet was closed: the receiver's spool, read once at startup.
    readSpool: (since) => readSpoolSince(since, spoolDirOf(settings().webhooks, dir)),
    // The runner scheduler integration's local health file, when the settings name one.
    // With the runners API, each pool's start state comes from `GET /api/v1/state` instead.
    localHealthFor: (s) => {
      const api = runnersClient(s);
      return localHealthReader(
        s.integrations.runnerScheduler,
        api ? poolStartsReader(api) : undefined,
      );
    },
    loadSettings: () => loadSettingsFiles(dir),
    saveSettings: (s) => saveSettings(dir, s),
    // The usage history per pool (the detail screens, fleet_pool_history), and its first-run
    // back-fill from the event journal (and the spool, above).
    loadHistory: () => loadHistory(dir),
    saveHistory: (doc) => saveHistory(dir, doc),
    readJournal: () => readJournal(dir),
    // The `ci` MCP server's ledger: beside the scheduler's health file, or in the data folder
    // (a ci server started without the scheduler's folder): events and run owners.
    readCiLedger: ciLedgersReader(() => [
      ciLedgerDir(settings().integrations.runnerScheduler?.localHealthFile, home()),
      dir,
    ]),
  };
}

/** The machines stream's pending write of the agents' file (cleared on quit). */
let machinesPending: ReturnType<typeof setTimeout> | undefined;

/** Set true once `onAppQuit` starts so in-flight async startup (hooks/stream) closes immediately. */
let appQuitting = false;

/**
 * What a normal launch runs beside the service: webhooks, the event stream, the scheduler's state
 * files and the machines stream. All four live-reload on `service.onSettings(...)` without restart.
 */
function startLive(service: FleetService, host: DesktopExtensionHost, dir: string): void {
  // Webhooks, loopback stream, and scheduler file watch start once startup settings load, and
  // live-reload whenever settings change.
  void service.settingsReady().then(() => {
    if (appQuitting) return;
    void syncHooks(service, dir);
    void syncStream(service, dir);
    startStateWatch(service);
    service.onSettings((next, previous) => {
      if (appQuitting) return;
      startStateWatch(service);
      if (JSON.stringify(next.webhooks) !== JSON.stringify(previous.webhooks)) {
        void syncHooks(service, dir);
      }
      if (JSON.stringify(next.stream) !== JSON.stringify(previous.stream)) {
        void syncStream(service, dir);
      }
      if (
        JSON.stringify(next.integrations.machines ?? null) !==
          JSON.stringify(previous.integrations.machines ?? null)
      ) {
        machines?.reload?.();
      }
    });
  }, () => {});
  // Machines (hardware telemetry per machine): the stream follows the settings as they are now, so
  // setting the integration up needs no restart. The page is told of each change; agents read
  // `machines.json`, rewritten at most every 10 s.
  let machinesSaved = 0;
  // Fleet Monitor's alerts as OS notifications (settings `notifications.monitorAlerts`): once per
  // alert and state for this run of Fleet, so a reconnect's fresh alerts document repeats nothing.
  const alertSeen = new Map<string, number>();
  const alertsSince = Date.now();
  const saveMachines = (view: MachinesView) => {
    machinesSaved = Date.now();
    void saveAgentMachines(dir, agentMachines(view, Date.now())).catch(() => {});
  };
  machines = startMachinesStream({
    integration: () => settings().integrations.machines ?? null,
    home,
    readFile: async (path) => {
      try {
        return await Deno.readTextFile(path);
      } catch {
        return null;
      }
    },
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(t);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const t = setTimeout(done, ms);
        signal.addEventListener("abort", done, { once: true });
      }),
    onChange: (view) => {
      embedServer?.notify("machines");
      try {
        host.emit(MACHINES_EVENT, null);
      } catch {
        // No page subscribed: it reads the view when it opens.
      }
      if (!view.configured) {
        clearTimeout(machinesPending);
        if (machinesSaved > 0) saveMachines(view);
        return;
      }
      if (view.alerts) {
        // Paused in the tray: marked seen all the same, so resuming doesn't replay them.
        const on = settings().notifications.monitorAlerts !== false &&
          !service.notificationsPaused;
        for (const n of alertNotifications(view.alerts, alertSeen, alertsSince, Date.now(), on)) {
          void postNotification(n).catch(() => {});
        }
      }
      clearTimeout(machinesPending);
      const wait = 10_000 - (Date.now() - machinesSaved);
      if (wait <= 0) saveMachines(view);
      else machinesPending = setTimeout(() => saveMachines(machines!.view()), wait);
    },
  });
}

let stateWatch: StateWatch | null = null;
/** The folders the state watch was armed for (a settings change that keeps them keeps it). */
let stateWatchKey = "";

/**
 * Watch the runner scheduler's files (its health file's folder: the health file, pool-state.json,
 * health-published; its paused folder: paused-<pool>), as the settings name them now. Each burst
 * of writes re-merges them into the pools at once (lib/state-watch.ts debounces the bursts).
 */
function startStateWatch(s: FleetService): void {
  const sched = settings().integrations.runnerScheduler;
  const targets = schedulerTargets({
    healthFile: sched?.localHealthFile ? expandHome(sched.localHealthFile, home()) : null,
    pausedDir: sched?.pausedDir ? expandHome(sched.pausedDir, home()) : null,
  });
  const key = JSON.stringify(targets);
  if (key === stateWatchKey && stateWatch) return;
  // Stopping reports "not watching" (the status line drops the watch from its sources).
  stateWatch?.stop();
  stateWatch = null;
  stateWatchKey = key;
  if (targets.length === 0) return;
  stateWatch = watchState({
    targets,
    onChange: () => void s.localStateChanged(),
    onWatching: (n) => s.setWatching(n > 0),
  });
  s.setWatching(stateWatch.watching > 0);
}

let receiver: Receiver | null = null;
let stopSpool: (() => void) | undefined;
let hooksGen = 0;
let hooksCfgKey = "";

/** Stop any active webhook listener or spool tail cleanly. */
async function stopHooksRuntime(): Promise<void> {
  stopSpool?.();
  stopSpool = undefined;
  const r = receiver;
  receiver = null;
  if (r) await r.stop().catch(() => {});
}

/**
 * GitHub webhooks, when the settings turn them on and this machine has what they need (the secret;
 * the endpoint's launchd job when one is required): deliveries feed the same state and log as
 * polling, which then only reconciles. Live-reloads when webhook settings change and guards
 * against app quit racing async startup.
 */
async function syncHooks(s: FleetService, dataDir: string): Promise<void> {
  const cfg = s.settings().webhooks;
  const key = JSON.stringify(cfg);
  if (key === hooksCfgKey && (receiver || stopSpool || !cfg.enabled)) return;
  const gen = ++hooksGen;
  hooksCfgKey = key;
  await stopHooksRuntime();
  if (appQuitting || gen !== hooksGen) return;
  if (!cfg.enabled) {
    s.setHooksEnabled(false);
    return;
  }
  const why = await hooksUnavailable(cfg, extHost?.secureStore);
  if (appQuitting || gen !== hooksGen) return;
  if (why) {
    console.warn(`fleet: hooks: off (${why})`);
    s.setHooksEnabled(false);
    return;
  }
  const secret = await readHookSecret(cfg, extHost?.secureStore);
  if (appQuitting || gen !== hooksGen) return;
  if (!secret) {
    console.warn("fleet: hooks: the webhook secret is unreadable or shorter than 32 characters");
    s.setHooksEnabled(false);
    return;
  }
  const spoolDir = spoolDirOf(cfg, dataDir);
  // The ids already spooled: a replay of one after a restart is still a duplicate.
  const seen = await recentSpoolIds(spoolDir).catch(() => []);
  if (appQuitting || gen !== hooksGen) return;
  const started = startReceiver(secret, {
    onDelivery: (d) => void s.applyHook(d),
    onVerified: (_event, at) => s.hookVerified(at),
    onReject: (why) => console.warn(`fleet: hooks: rejected ${why}`),
  }, {
    seen,
    port: cfg.port,
    spoolDir,
    clockOffset: () => s.github()?.client.clockOffset() ?? 0,
  });
  if (started) {
    if (appQuitting || gen !== hooksGen) {
      await started.stop().catch(() => {});
      return;
    }
    receiver = started;
    s.setHooksEnabled(true, "listener");
    return void s.backfill();
  }
  // The port is held by the standalone receiver (a service, or `denext task hooks`): read its spool.
  const tail = await tailSpool((d) => void s.applyHook(d), spoolDir, undefined, seen);
  if (appQuitting || gen !== hooksGen) {
    tail?.stop();
    return;
  }
  if (tail) {
    stopSpool = tail.stop;
    // Start from the spool's newest delivery, not "no delivery yet": the receiver has been live
    // all along, Fleet just started.
    if (tail.lastDeliveryAt !== null) s.hookVerified(tail.lastDeliveryAt);
    s.setHooksEnabled(true, "spool");
    void s.backfill();
  } else {
    console.warn(
      `fleet: hooks: 127.0.0.1:${cfg.port} is taken and there is no spool; polling only`,
    );
    s.setHooksEnabled(false);
  }
}

let stream: FleetStream | null = null;
let embedServer: EmbedServer | null = null;
let streamListener: StreamListener | null = null;
let streamUnsub: (() => void) | undefined;
let streamGen = 0;
let streamCfgKey = "";
/** The last event `seq` handed to the stream. */
let streamSeq = 0;

/** Newly journaled events to the stream's clients (none before it starts). */
function publishToStream(events: readonly FleetEvent[]): void {
  for (const e of events) streamSeq = Math.max(streamSeq, e.seq);
  stream?.publish(events);
}

/** Stop any active loopback event stream cleanly. */
async function stopStreamRuntime(): Promise<void> {
  streamUnsub?.();
  streamUnsub = undefined;
  stream = null;
  embedServer?.stop();
  embedServer = null;
  const sl = streamListener;
  streamListener = null;
  if (sl) await sl.stop().catch(() => {});
}

/**
 * The loopback event stream for agents and monitors (settings `stream`): 127.0.0.1 only, the
 * per-install token in the data folder, `fleet-stream.json` saying the port. A taken port leaves
 * Fleet running without it. Live-reloads when stream settings change and guards against app quit.
 */
async function syncStream(s: FleetService, dataDir: string): Promise<void> {
  const cfg = s.settings().stream;
  const key = JSON.stringify(cfg);
  if (key === streamCfgKey && (stream || !cfg.enabled)) return;
  const gen = ++streamGen;
  streamCfgKey = key;
  await stopStreamRuntime();
  if (appQuitting || gen !== streamGen) return;
  if (!cfg.enabled) return;
  let token: string;
  try {
    token = await ensureStreamToken(dataDir);
  } catch (err) {
    console.warn(`fleet: stream: off (the token file: ${errName(err)})`);
    return;
  }
  if (appQuitting || gen !== streamGen) return;
  const lastSeq = () => Math.max(streamSeq, s.snapshot().eventSeq);
  const st = createStream({
    token,
    lastSeq,
    replay: (since) => replayFrom(s.events(since), since, () => readJournal(dataDir)),
    status: () => statusMessage(s.snapshot(), lastSeq(), Date.now()),
    heartbeatMs: cfg.heartbeatSeconds * 1000,
    maxClients: cfg.maxClients,
  });
  const rpc: Record<string, EmbedRpcHandler> = {};
  for (const name of EMBED_RPC_METHODS) {
    const entry = (extensionMethods as Record<string, { handler: EmbedRpcHandler }>)[name];
    if (entry) rpc[name] = entry.handler;
  }
  const embed = createEmbedServer({
    token,
    version: pkg.version,
    outDir: resolveOutDir(import.meta.url),
    rpc,
  });
  const listener = listenStream(st, cfg.port, embed.handler);
  if (!listener) {
    embed.stop();
    console.warn(`fleet: stream: 127.0.0.1:${cfg.port} is taken; no event stream`);
    return;
  }
  if (appQuitting || gen !== streamGen) {
    embed.stop();
    await listener.stop().catch(() => {});
    return;
  }
  stream = st;
  embedServer = embed;
  streamListener = listener;
  await writeStreamState(dataDir, {
    port: listener.port,
    pid: Deno.pid,
    started_at: new Date().toISOString(),
  }).catch((err) => console.warn(`fleet: stream: fleet-stream.json: ${errName(err)}`));
  if (appQuitting || gen !== streamGen) return;
  // Webhook state changes (live / stale / off) are stream messages too (not journaled).
  let hooksWas = s.snapshot().hooks?.state ?? "off";
  streamUnsub = s.onChange((snap) => {
    const now = snap.hooks?.state ?? "off";
    if (now === hooksWas) return;
    st.publishHooks(now, hooksWas);
    hooksWas = now;
  });
}

/** An error's name only: a message could, in principle, echo a request. */
function errName(err: unknown): string {
  return err instanceof Error ? err.name : "error";
}

/** The service, for desktop.ts's tray (resolves once the extension's setup ran). */
export function fleetService(): Promise<FleetService> {
  return service ? Promise.resolve(service) : new Promise((resolve) => waiting.push(resolve));
}

function svc(): FleetService {
  if (!service) throw new DesktopCapError("unavailable", "Fleet's backend is starting");
  return service;
}

/** The page's snapshot: the service's, marked in demo mode (the status line says so). */
function pageSnapshot(s: FleetService): Snapshot {
  return MODE.demo ? { ...s.snapshot(), demo: true } : s.snapshot();
}

/** The controls' machine access: the token's client, the OS dialog, the event log, pool scripts. */
function controlDeps(): ControlDeps {
  const s = svc();
  return {
    github: () => s.github(),
    confirm: async (o) => {
      if (!extHost) throw new DesktopCapError("unavailable", "no desktop host");
      // Never act without the OS's confirmation: a runtime without native message boxes refuses.
      return await extHost.confirm(o);
    },
    log: (e) => s.logAction(e),
    poolPaths: pools(),
    uid: Deno.uid() ?? -1,
    runProgram,
    // The runners API, when configured, takes pool controls instead of the scripts.
    runners: runnersClient(),
    actor: fleetActor(),
    onStateChanged: async (kind) => {
      const hasLocal = !!settings().integrations.runnerScheduler?.localHealthFile ||
        !!settings().integrations.runners;
      if (hasLocal) await s.localStateChanged();
      else if (kind === "watchdog-pass") await s.refresh();
    },
    dryRun: DRY_RUN,
  };
}

/** Fleet Monitor's controls' machine access: the OS dialog, the event log, the hub's admin API. */
function alertDeps(): AlertControlDeps {
  const s = svc();
  const m = machines;
  return {
    confirm: async (o) => {
      if (!extHost) throw new DesktopCapError("unavailable", "no desktop host");
      return await extHost.confirm(o);
    },
    log: (e) => s.logAction(e),
    hub: m && (MODE.demo || settings().integrations.machines) ? (req) => m.admin(req) : null,
    actor: fleetActor(),
    dryRun: DRY_RUN,
  };
}

/**
 * The runner settings' machine access: the runners API when configured, else the configuration
 * helper here; `null` when neither.
 */
function configDeps(): ConfigDeps | null {
  if (!extHost) return null;
  const api = runnersClient();
  const helper = api ? null : localConfigHelper(settings().integrations.runnerScheduler);
  if (!api && !helper) return null;
  const dir = extHost.appSupportDir;
  return {
    run: api
      ? apiRunner(api, configApiRequest)
      : (args, input) => runProgramJson(helper!, args, input),
    token: () => api ? API_CALLER : ensureConfigToken(dir),
    confirm: async (o) => {
      if (!extHost) throw new DesktopCapError("unavailable", "no desktop host");
      return await extHost.confirm(o);
    },
    log: (e) => svc().logAction(e),
    actor: fleetActor(),
    dryRun: DRY_RUN,
  };
}

const NO_CONFIG = "Runner settings need the scheduler's configuration helper on this machine.";
const NO_ROUTING = "Routing rules need the scheduler's routing helper on this machine.";

/**
 * The routing rules' machine access: the runners API when configured, else the routing helper
 * here; `null` when neither.
 */
function routingDeps(): RoutingDeps | null {
  if (!extHost) return null;
  const api = runnersClient();
  const helper = api ? null : localRoutingHelper(settings().integrations.runnerScheduler);
  if (!api && !helper) return null;
  const dir = extHost.appSupportDir;
  return {
    run: api
      ? apiRunner(api, routingApiRequest)
      : (args, input) => runProgramJson(helper!, args, input),
    token: () => api ? API_CALLER : ensureConfigToken(dir),
    confirm: async (o) => {
      if (!extHost) throw new DesktopCapError("unavailable", "no desktop host");
      return await extHost.confirm(o);
    },
    log: (e) => svc().logAction(e),
    actor: fleetActor(),
    dryRun: DRY_RUN,
  };
}

function obj(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
}

/** The runner scheduler's log folder on this machine (settings), or `null`. */
function logsDir(): string | null {
  const dir = settings().integrations.runnerScheduler?.logsDir;
  return dir ? expandHome(dir, home()) : null;
}

/** A pool id from a request (a name the cards could show), or `""`. */
function poolArg(raw: unknown): string {
  const p = obj(raw).pool;
  return typeof p === "string" && /^[\w.+-]{1,100}$/.test(p) ? p : "";
}

const optNum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const extensionMethods = {
  /** The snapshot; `visible` says whether the calling page is on screen (poll rate). */
  snapshot: {
    handler: (raw: unknown): Snapshot => {
      const s = svc();
      const v = obj(raw).visible;
      if (typeof v === "boolean") s.visibility(v);
      return pageSnapshot(s);
    },
  },
  /** The event log after `after` (the page keeps its own copy and asks for what's new). */
  events: {
    handler: (raw: unknown) => {
      const after = Number(obj(raw).after);
      return svc().events(Number.isFinite(after) && after >= 0 ? after : 0);
    },
  },
  visibility: {
    handler: (raw: unknown) => {
      svc().visibility(obj(raw).visible === true);
      return null;
    },
  },
  refresh: {
    timeoutMs: 120_000,
    handler: async () => {
      await svc().refresh();
      return pageSnapshot(svc());
    },
  },
  /** A pasted token: checked against GitHub, then kept in the extension's own secure store. */
  setToken: {
    handler: (raw: unknown) => svc().setToken(String(obj(raw).token ?? "")),
  },
  retryGh: { handler: () => svc().retryGh() },
  /** What the page may offer: GitHub controls (always; a token is checked on confirm), pools here. */
  capabilities: {
    handler: () => {
      // The runners API, when configured, offers pause / resume, settings and routing (no
      // scheduler restart or watchdog pass).
      const api = settings().integrations.runners ?? null;
      const p = api ? null : pools();
      return {
        pools: api !== null || p !== null,
        restart: !!p?.launchdLabel,
        watchdog: !!p?.watchdog,
        // Drain host / Resume host: the API, else the scheduler's drain helper.
        drain: api !== null || !!p?.drainHost,
        config: api !== null ||
          localConfigHelper(settings().integrations.runnerScheduler) !== null,
        routing: api !== null ||
          localRoutingHelper(settings().integrations.runnerScheduler) !== null,
        machines: MODE.demo || (settings().integrations.machines ?? null) !== null,
        // Demo mode's first screen (FLEET_DEMO_SCREEN), for the screenshots.
        ...(MODE.demo && MODE.screen !== "main" ? { screen: MODE.screen } : {}),
      };
    },
  },
  /** The settings, and what the Settings view shows about this machine. */
  settings: {
    handler: () => {
      const s = svc().settings();
      const dir = extHost?.appSupportDir ?? "";
      const sched = s.integrations.runnerScheduler;
      const healthFile = sched?.localHealthFile ? expandHome(sched.localHealthFile, home()) : null;
      return {
        settings: s,
        machine: {
          dataDir: dir,
          spoolDir: s.webhooks.enabled ? spoolDirOf(s.webhooks, dir) : null,
          healthFile,
          logsDir: logsDir(),
          os: Deno.build.os,
        },
      };
    },
  },
  /** New settings: validated, saved (0600) and applied; the problems when they don't validate. */
  saveSettings: {
    timeoutMs: 60_000,
    handler: (raw: unknown) => {
      const s = svc();
      return s.saveSettings(preserveServerOnlySettings(obj(raw).settings, s.settings()));
    },
  },
  /** The token's account, scopes and organizations (the wizard's sign-in step). */
  tokenInfo: { timeoutMs: 60_000, handler: () => svc().tokenInfo() },
  /** An owner's repos with their default branches (the wizard's repo step). */
  ownerRepos: {
    timeoutMs: 120_000,
    handler: (raw: unknown) => {
      const r = obj(raw);
      const owner = typeof r.owner === "string" ? r.owner : "";
      return svc().ownerRepos(owner, r.kind === "user" ? "user" : "org");
    },
  },
  /** The page showed the Settings view the tray asked for. */
  settingsShown: {
    handler: () => {
      svc().settingsShown();
      return null;
    },
  },
  /** The watched repos, for the dispatch form. */
  repos: { handler: () => svc().github()?.poller.repoNames() ?? [] },
  /** A repo's dispatchable workflows and their inputs (from the workflow YAML). */
  workflows: {
    timeoutMs: 60_000,
    handler: (raw: unknown) => listWorkflows(controlDeps(), obj(raw).repo),
  },
  /** A GitHub control: guardrails, the OS confirm dialog, then the request. */
  control: { timeoutMs: false, handler: (raw: unknown) => runControl(controlDeps(), raw) },
  /** A pool control (the runner scheduler integration): guardrails, the OS dialog, the script. */
  poolControl: {
    timeoutMs: false,
    handler: (raw: unknown) => runPoolControl(controlDeps(), raw),
  },
  /** A host control (drain / resume): guardrails, the OS dialog, the runners API or the helper. */
  hostControl: {
    timeoutMs: false,
    handler: (raw: unknown) => runHostControl(controlDeps(), raw),
  },
  /** Runner settings: the helper's schema, the live values and the newest changes. */
  configLoad: {
    timeoutMs: 90_000,
    handler: async () => {
      const d = configDeps();
      if (!d) return { ok: false, message: NO_CONFIG };
      const [schema, show, history] = await Promise.all([
        configSchema(d),
        configShow(d),
        configHistory(d),
      ]);
      if (!schema.ok) return { ok: false, message: schema.message };
      if (!show.ok) return { ok: false, message: show.message };
      return { ok: true, schema: schema.schema, show: show.show, history };
    },
  },
  /** Runner settings: the helper's check of a change (nothing written). */
  configCheck: {
    timeoutMs: 90_000,
    handler: (raw: unknown) => {
      const d = configDeps();
      return d ? configCheck(d, raw) : { ok: false, errors: [NO_CONFIG], warnings: [] };
    },
  },
  /** Runner settings: apply a change (guardrails, the OS dialog, the helper). */
  configApply: {
    timeoutMs: false,
    handler: (raw: unknown) => {
      const d = configDeps();
      return d ? runConfigApply(d, raw) : { ok: false, message: NO_CONFIG };
    },
  },
  /** Runner settings: revert the newest change (the OS dialog, the helper). */
  configRevert: {
    timeoutMs: false,
    handler: (raw: unknown) => {
      const d = configDeps();
      return d ? runConfigRevert(d, raw) : { ok: false, message: NO_CONFIG };
    },
  },
  /** Runner settings: one change's status while the helper verifies it. */
  configStatus: {
    timeoutMs: 30_000,
    handler: (raw: unknown) => {
      const d = configDeps();
      return d ? configStatus(d, raw) : null;
    },
  },
  /** A pool's detail (or `github`): its usage history over a range, recent jobs and events. */
  poolDetail: {
    handler: (raw: unknown) => svc().poolDetail(poolArg(raw), asRange(obj(raw).range)),
  },
  /** A pool's launcher logs (newest first), when the runner scheduler's logs are configured. */
  runnerLogList: {
    timeoutMs: 30_000,
    handler: async (raw: unknown) => {
      const pool = poolArg(raw);
      const api = runnersClient();
      if (api && pool) {
        return { configured: true, logs: (await fetchLauncherLogs(api, pool)) ?? [] };
      }
      const dir = logsDir();
      if (!dir || !pool) return { configured: false, logs: [] };
      return { configured: true, logs: await listLauncherLogs(dir, pool) };
    },
  },
  /** The scheduler's and the watchdog's lines about a pool (their files' tails), redacted. */
  poolLogLines: {
    handler: async (raw: unknown) => {
      const dir = logsDir();
      const pool = poolArg(raw);
      if (!dir || !pool) return { configured: false, scheduler: [], alerts: [] };
      const [sched, alerts] = await Promise.all([
        poolLogLines(dir, pool, "scheduler"),
        poolLogLines(dir, pool, "alerts"),
      ]);
      return { configured: true, scheduler: sched.lines, alerts: alerts.lines };
    },
  },
  /** One launcher log: its tail, or the lines after / before an offset; redacted. */
  runnerLog: {
    handler: async (raw: unknown) => {
      const dir = logsDir();
      const r = obj(raw);
      const file = typeof r.file === "string" ? r.file : "";
      const api = runnersClient();
      if (api) {
        const v = await fetchRunnerLog(api, poolArg(raw), file, {
          after: optNum(r.after),
          before: optNum(r.before),
        });
        return v ?? { error: "That log isn't one of this pool's launcher logs." };
      }
      const view = dir
        ? await runnerLogView(dir, poolArg(raw), file, {
          after: optNum(r.after),
          before: optNum(r.before),
        })
        : null;
      return view ?? { error: "That log isn't one of this pool's launcher logs." };
    },
  },
  /** The launcher log that took a job (the scheduler's records say which), as above. */
  runnerLogForJob: {
    handler: async (raw: unknown) => {
      const dir = logsDir();
      const jobId = optNum(obj(raw).jobId);
      if (!dir || !jobId) return { error: "No runner logs are configured here." };
      const found = await launcherForJob(dir, jobId);
      const view = found ? await runnerLogView(dir, found.pool, found.file) : null;
      return view ?? { error: "The scheduler's logs don't name a launcher log for that job." };
    },
  },
  /** A job's GitHub log, fetched on demand (budgeted, cached), redacted. */
  jobLog: {
    timeoutMs: 120_000,
    handler: (raw: unknown) => {
      const r = obj(raw);
      const jobId = optNum(r.jobId) ?? 0;
      const rec = svc().history().job(jobId);
      const repo = typeof r.repo === "string" ? r.repo : rec?.repo ?? "";
      const title = rec ? `${rec.workflow} · ${rec.name}` : `job ${jobId}`;
      return jobLogs!.get(repo, jobId, title, rec !== undefined);
    },
  },
  /** Machines: the live view (each machine's newest reading, its pools and jobs, the trails). */
  machines: {
    handler: () => {
      if (!machines) throw new DesktopCapError("unavailable", "Fleet's backend is starting");
      return machines.view();
    },
  },
  /** A machine's history over a range (1h, 24h, 7d), from the machines service. */
  machineHistory: {
    timeoutMs: 30_000,
    handler: (raw: unknown) => {
      if (!machines) throw new DesktopCapError("unavailable", "Fleet's backend is starting");
      const r = obj(raw);
      return machines.history(String(r.host ?? ""), r.range);
    },
  },
  /** Fleet Monitor: acknowledge an alert, or silence its rule on its host for 1 h (the OS dialog). */
  alertControl: {
    timeoutMs: false,
    handler: (raw: unknown) => runAlertControl(alertDeps(), raw),
  },
  /** Fleet Monitor: "Add a server", a join token for an hour and its three join lines. */
  joinToken: {
    timeoutMs: 30_000,
    handler: (raw: unknown) => runJoinToken(alertDeps(), raw),
  },
  /** Routing rules: the helper's schema, the rules in force, their preview and history. */
  routingLoad: {
    timeoutMs: 90_000,
    handler: async () => {
      const d = routingDeps();
      return d ? await routingLoad(d) : { ok: false, message: NO_ROUTING };
    },
  },
  /** A draft checked by the helper, with where each class's next job would go. */
  routingCheck: {
    timeoutMs: 60_000,
    handler: async (raw: unknown) => {
      const d = routingDeps();
      if (!d) return { ok: false, errors: [NO_ROUTING], warnings: [], classes: [] };
      return await routingCheck(d, raw);
    },
  },
  /** Save a draft: the helper's check, the OS dialog, then the helper (audited). */
  routingApply: {
    timeoutMs: false,
    handler: async (raw: unknown) => {
      const d = routingDeps();
      return d ? await runRoutingApply(d, raw) : { ok: false, message: NO_ROUTING };
    },
  },
  /** Revert the newest routing change: the OS dialog, then the helper. */
  routingRevert: {
    timeoutMs: false,
    handler: async (raw: unknown) => {
      const d = routingDeps();
      return d ? await runRoutingRevert(d, raw) : { ok: false, message: NO_ROUTING };
    },
  },
  /** The window zoom (percent) every page shows. */
  zoom: {
    handler: async () => {
      if (!zoom) throw new DesktopCapError("unavailable", "Fleet's backend is starting");
      await zoom.ready();
      return zoom.level();
    },
  },
  /** A new window zoom: clamped, saved, pushed to every page; answers the level kept. */
  setZoom: {
    handler: (raw: unknown) => {
      if (!zoom) throw new DesktopCapError("unavailable", "Fleet's backend is starting");
      return zoom.set(obj(raw).zoom);
    },
  },
  clearToken: {
    handler: async () => {
      await svc().clearToken();
      return null;
    },
  },
  usePublic: {
    timeoutMs: 120_000,
    handler: async () => {
      await svc().usePublic();
      return null;
    },
  },
} satisfies Readonly<Record<string, DesktopCapabilityMethod>>;

export default defineDesktopExtension({
  name: "fleet",
  events: [CHANGED_EVENT, ZOOM_EVENT, MACHINES_EVENT],
  setup: start,
  methods: extensionMethods,
});
