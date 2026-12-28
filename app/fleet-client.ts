// The page's typed handle on the `fleet` desktop extension (desktop/fleet.ts). Outside a Deno
// Desktop window (`denext task dev` in a browser) every call rejects with code `unavailable`.

import { desktopExtension, onDesktopEvent } from "denext/desktop/client";
import { callEmbedRpc, isTileEmbed, subscribeEmbedEvent } from "./embed-bridge.ts";
import type { FleetEvent } from "../lib/events.ts";
import type { ControlResult, DispatchWorkflow } from "../lib/control-runner.ts";
import type { ControlRequest, HostRequest, PoolRequest } from "./controls.tsx";
import type { Snapshot } from "../lib/model.ts";
export { CHANGED_EVENT } from "../lib/model.ts";
import type { TokenCheck } from "../lib/service.ts";
import type { FleetSettings, SettingsResult } from "../lib/settings.ts";
import type { RepoChoice, TokenInfo } from "../lib/discover.ts";
import type { MachineInfo } from "./settings-view.tsx";
import type { HistoryRange } from "../lib/history.ts";
import type { PoolDetail } from "../lib/pool-detail.ts";
import type { LogError, LogView } from "../lib/logs.ts";
import type { LauncherLog } from "../lib/runner-logs.ts";
import type { ChangeRecord, ConfigSchema, ConfigShow, ValueChange } from "../lib/runner-config.ts";
import type { ConfigResult } from "../lib/config-runner.ts";

import type { MachineSeries, MachinesView } from "../lib/machines.ts";
import type { AlertRequest, JoinToken } from "../lib/alerts.ts";
export { MACHINES_EVENT } from "../lib/machines.ts";
import type { RoutingPreview, RoutingRules } from "../lib/routing.ts";
import type { RoutingLoad, RoutingResult } from "../lib/routing-runner.ts";

/** The runner settings' first load. */
export type ConfigLoad =
  | { ok: true; schema: ConfigSchema; show: ConfigShow; history: ChangeRecord[] }
  | { ok: false; message: string };

/** What the page can ask the backend. */
export interface FleetClient {
  snapshot(args: { visible: boolean }): Promise<Snapshot>;
  events(args: { after: number }): Promise<{ events: FleetEvent[]; lastSeq: number }>;
  visibility(args: { visible: boolean }): Promise<null>;
  capabilities(
    args?: Record<never, never>,
  ): Promise<
    {
      pools: boolean;
      restart?: boolean;
      watchdog?: boolean;
      /** Drain host / Resume host (the runners API, or the scheduler's drain helper). */
      drain?: boolean;
      config?: boolean;
      routing?: boolean;
      machines?: boolean;
      /** Demo mode's first screen (FLEET_DEMO_SCREEN=machines). */
      screen?: "machines";
    }
  >;
  /** Machines: each machine's newest reading, its pools and jobs, and the sparklines' trails. */
  machines(args?: Record<never, never>): Promise<MachinesView>;
  machineHistory(args: { host: string; range: string }): Promise<MachineSeries | { error: string }>;
  /** Fleet Monitor: Ack or Silence 1 h on an alert (the OS dialog, then the hub). */
  alertControl(args: AlertRequest): Promise<ControlResult>;
  /** Fleet Monitor: "Add a server", a join token for an hour and its join lines. */
  joinToken(
    args: { name: string | null },
  ): Promise<{ ok: true; token: JoinToken } | { ok: false; message: string }>;
  routingLoad(args?: Record<never, never>): Promise<RoutingLoad>;
  routingCheck(args: { draft: RoutingRules }): Promise<RoutingPreview>;
  routingApply(args: { generation: string; draft: RoutingRules }): Promise<RoutingResult>;
  routingRevert(args: { id: string; generation: string }): Promise<RoutingResult>;
  configLoad(args?: Record<never, never>): Promise<ConfigLoad>;
  configCheck(
    args: { changes: ValueChange[] },
  ): Promise<{ ok: boolean; errors: string[]; warnings: string[] }>;
  configApply(args: { generation: string; changes: ValueChange[] }): Promise<ConfigResult>;
  configRevert(args: { id: string; generation: string }): Promise<ConfigResult>;
  configStatus(args: { id: string }): Promise<ChangeRecord | null>;
  settings(args?: Record<never, never>): Promise<{ settings: FleetSettings; machine: MachineInfo }>;
  saveSettings(args: { settings: FleetSettings }): Promise<SettingsResult>;
  tokenInfo(args?: Record<never, never>): Promise<TokenInfo>;
  ownerRepos(args: { owner: string; kind: "org" | "user" }): Promise<RepoChoice[]>;
  settingsShown(args?: Record<never, never>): Promise<null>;
  repos(args?: Record<never, never>): Promise<string[]>;
  workflows(args: { repo: string }): Promise<DispatchWorkflow[]>;
  control(args: ControlRequest): Promise<ControlResult>;
  poolControl(args: PoolRequest): Promise<ControlResult>;
  hostControl(args: HostRequest): Promise<ControlResult>;
  refresh(args?: Record<never, never>): Promise<Snapshot>;
  setToken(args: { token: string }): Promise<TokenCheck>;
  retryGh(args?: Record<never, never>): Promise<boolean>;
  clearToken(args?: Record<never, never>): Promise<null>;
  usePublic(args?: Record<never, never>): Promise<null>;
  poolDetail(args: { pool: string; range: HistoryRange }): Promise<PoolDetail>;
  runnerLogList(args: { pool: string }): Promise<{ configured: boolean; logs: LauncherLog[] }>;
  poolLogLines(
    args: { pool: string },
  ): Promise<{ configured: boolean; scheduler: string[]; alerts: string[] }>;
  runnerLog(
    args: { pool: string; file: string; after?: number; before?: number },
  ): Promise<LogView | LogError>;
  runnerLogForJob(args: { jobId: number }): Promise<LogView | LogError>;
  jobLog(args: { repo: string; jobId: number }): Promise<LogView | LogError>;
  /** The window zoom (percent, lib/zoom.ts) every page shows. */
  zoom(args?: Record<never, never>): Promise<number>;
  /** Keep a new window zoom; answers the level kept (clamped). */
  setZoom(args: { zoom: number }): Promise<number>;
}

const nativeFleet = desktopExtension("fleet") as unknown as FleetClient;

const embedFleet = new Proxy({} as FleetClient, {
  get(_target, prop) {
    if (typeof prop !== "string") return undefined;
    return (args?: unknown) => callEmbedRpc(prop, args);
  },
});

/** The backend (Denext desktop bridge in standalone Fleet; loopback RPC in `?mode=tile`). */
export const fleet: FleetClient = new Proxy({} as FleetClient, {
  get(_target, prop) {
    const impl = isTileEmbed() ? embedFleet : nativeFleet;
    return (impl as unknown as Record<PropertyKey, unknown>)[prop];
  },
});

/** Subscribe to a live push event from Fleet (desktop event or tile SSE). */
export function subscribeFleetEvent<T = unknown>(
  event: string,
  cb: (data?: T) => void,
): () => void {
  if (isTileEmbed()) {
    return subscribeEmbedEvent(event, () => cb(undefined));
  }
  return onDesktopEvent<T>("fleet", event, cb);
}

/** A bridge error's message, for the page. */
export function errorText(err: unknown): string {
  const e = err as { code?: unknown; message?: unknown } | null;
  if (e?.code === "unavailable") {
    return isTileEmbed()
      ? "Waiting for Fleet background service…"
      : "Fleet's backend runs only in the desktop app.";
  }
  return typeof e?.message === "string" ? e.message : String(err);
}
