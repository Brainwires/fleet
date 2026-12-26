// The machines integration's machine side (lib/machines.ts has the model): the read token from its
// file, the live stream (one long HTTP response, reconnected with `since` so nothing is lost), a
// machine's history, and `machines.json` for agents. The token is read each time it is needed and
// never kept in the settings, a log, the snapshot or the agents' file.

import {
  isMachineRange,
  type MachineSeries,
  MachinesState,
  type MachinesView,
  parseSeries,
  sseFrames,
  TRAIL_MS,
} from "./machines.ts";
import { expandHome, type MachinesIntegration } from "./settings.ts";

/** What the stream needs from the machine. */
export interface MachinesDeps {
  /** The integration, as the settings have it now (`null`: off). */
  integration(): MachinesIntegration | null;
  home(): string | null;
  /** The token file's text, or `null` when it can't be read. */
  readFile(path: string): Promise<string | null>;
  fetch: typeof fetch;
  now(): number;
  /** The view changed (the page is told; the agents' file is rewritten). */
  onChange(view: MachinesView): void;
  /** A pause that ends early when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** A request to a Fleet Monitor hub's admin API (`/api/monitor/v1/*`, docs/contracts/monitor-api.md). */
export interface HubRequest {
  readonly method: "GET" | "POST" | "DELETE";
  /** The path from the origin (`/api/monitor/v1/...`). */
  readonly path: string;
  readonly body?: unknown;
  /** Who acts (`Fleet-Actor`, the hub's audit). */
  readonly actor: string;
}

/** The hub's answer: its JSON, or why not in plain words. */
export type HubAnswer =
  | { readonly ok: true; readonly json: unknown }
  | { readonly ok: false; readonly status: number; readonly message: string };

/** The running stream. */
export interface MachinesStream {
  view(): MachinesView;
  history(host: string, range: unknown): Promise<MachineSeries | { error: string }>;
  /** A request to the hub's admin API with the integration's token (a monitor hub only). */
  admin(req: HubRequest): Promise<HubAnswer>;
  /**
   * Re-read the integration settings immediately: aborts any active SSE stream / backoff sleep
   * and clears stale telemetry when the integration was disabled or pointed at another service.
   */
  reload?(): void;
  stop(): void;
}

const TOKEN = /^[A-Za-z0-9_-]{32,256}$/;

/** The service's token from its file, or why not (never the token in a message). */
export async function readToken(
  d: Pick<MachinesDeps, "home" | "readFile">,
  i: MachinesIntegration,
): Promise<{ token: string } | { error: string }> {
  const path = expandHome(i.tokenFile, d.home());
  if (!path) return { error: "The machines service's token file has no usable path." };
  const text = await d.readFile(path);
  if (text === null) {
    return {
      error:
        "The machines service's token file can't be read (is the service set up on this machine?).",
    };
  }
  const token = text.trim();
  return TOKEN.test(token)
    ? { token }
    : { error: "The machines service's token file doesn't hold a token." };
}

/** A failed request, in plain words. */
function failure(status: number): string {
  if (status === 401 || status === 403) return "The machines service refused Fleet's token.";
  if (status === 429) return "The machines service has too many live streams open.";
  return `The machines service answered ${status}.`;
}

/** Key identifying the configured machines integration (URL + token file). */
function integrationKey(i: MachinesIntegration | null): string {
  return i ? JSON.stringify([i.url, i.tokenFile]) : "";
}

/** Start the stream: it runs until `stop()`, reconnecting by itself. */
export function startMachinesStream(d: MachinesDeps): MachinesStream {
  const state = new MachinesState();
  const stop = new AbortController();
  let lastEmit = 0;
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  let activeKey = integrationKey(d.integration());
  let connAc: AbortController | null = null;
  let wakeAc: AbortController | null = null;

  const clearEmitTimer = () => {
    if (emitTimer !== null) {
      clearTimeout(emitTimer);
      emitTimer = null;
    }
  };

  const emitNow = () => {
    clearEmitTimer();
    if (stop.signal.aborted) return;
    lastEmit = d.now();
    d.onChange(state.view(d.integration() !== null));
  };

  const emit = (force = false) => {
    if (stop.signal.aborted) return;
    // The page redraws at most once a second (frames arrive in bursts of one per machine), with a
    // trailing-edge flush so the final update of a burst is never silently dropped.
    const now = d.now();
    const elapsed = now - lastEmit;
    if (force || lastEmit === 0 || elapsed >= 1000) {
      emitNow();
      return;
    }
    if (emitTimer === null) {
      emitTimer = setTimeout(() => {
        emitTimer = null;
        emitNow();
      }, Math.max(0, 1000 - elapsed));
    }
  };

  const fail = (why: string) => {
    const prev = state.phase;
    const changed = prev.status !== "disconnected" || prev.error !== why;
    state.setPhase({ status: "disconnected", error: why });
    if (changed) emit(true);
  };

  const reload = () => {
    if (stop.signal.aborted) return;
    const next = d.integration();
    const nextKey = integrationKey(next);
    if (nextKey === activeKey) return;
    activeKey = nextKey;
    // Abort any active SSE connection or backoff sleep immediately.
    connAc?.abort();
    wakeAc?.abort();
    // Clear stale doc/latest/trails/alerts from the previous or disabled endpoint.
    state.reset(next ? { status: "connecting" } : { status: "unconfigured" });
    emit(true);
  };

  const once = async (i: MachinesIntegration, expectedKey: string): Promise<boolean> => {
    if (state.phase.status === "unconfigured") state.setPhase({ status: "connecting" });
    const t = await readToken(d, i);
    if (stop.signal.aborted || activeKey !== expectedKey) return false;
    if ("error" in t) {
      fail(t.error);
      return true;
    }
    // What a reconnect missed; on the first connection the last minutes, so the sparklines start drawn.
    const since = state.newest() || d.now() - TRAIL_MS;
    const ac = new AbortController();
    connAc = ac;
    const onStop = () => ac.abort();
    stop.signal.addEventListener("abort", onStop, { once: true });
    // A stream that says nothing for 45 s is dead (the service sends the machines every 10 s).
    let idle = setTimeout(() => ac.abort(), 45_000);
    try {
      const res = await d.fetch(`${i.url}/api/telemetry/stream${since ? `?since=${since}` : ""}`, {
        headers: { authorization: `Bearer ${t.token}`, accept: "text/event-stream" },
        signal: ac.signal,
        redirect: "error",
      });
      if (stop.signal.aborted || activeKey !== expectedKey) {
        await res.body?.cancel().catch(() => {});
        return false;
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        fail(failure(res.status));
        return true;
      }
      state.setPhase({ status: "connected" });
      let buf = "";
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (stop.signal.aborted || activeKey !== expectedKey) {
          await reader.cancel().catch(() => {});
          return false;
        }
        clearTimeout(idle);
        idle = setTimeout(() => ac.abort(), 45_000);
        const { frames, rest } = sseFrames(buf + value);
        buf = rest;
        let changed = false, alerts = false;
        for (const f of frames) {
          const c = state.apply(f, d.now());
          changed = c || changed;
          // An alerts document is told at once (the OS notifications follow it), never throttled away.
          alerts = (c && f.event === "alerts") || alerts;
        }
        if (changed) emit(alerts);
      }
      if (stop.signal.aborted || activeKey !== expectedKey) return false;
      fail("The machines service closed the stream; reconnecting.");
      return true;
    } catch (err) {
      if (stop.signal.aborted || activeKey !== expectedKey) return false;
      const name = err instanceof Error ? err.name : "";
      fail(
        name === "AbortError"
          ? "The machines service went quiet; reconnecting."
          : name === "NotCapable" || name === "PermissionDenied"
          ? "This build of Fleet may not connect to the machines service (an internal build bakes its address)."
          : "The machines service can't be reached (is it running?).",
      );
      return true;
    } finally {
      clearTimeout(idle);
      if (connAc === ac) connAc = null;
      stop.signal.removeEventListener("abort", onStop);
    }
  };

  const sleepCancellable = async (ms: number): Promise<void> => {
    const ac = new AbortController();
    wakeAc = ac;
    const onStop = () => ac.abort();
    stop.signal.addEventListener("abort", onStop, { once: true });
    try {
      if (!stop.signal.aborted) await d.sleep(ms, ac.signal);
    } finally {
      if (wakeAc === ac) wakeAc = null;
      stop.signal.removeEventListener("abort", onStop);
    }
  };

  void (async () => {
    let backoff = 2_000;
    while (!stop.signal.aborted) {
      const i = d.integration();
      const key = integrationKey(i);
      if (key !== activeKey) {
        activeKey = key;
        state.reset(i ? { status: "connecting" } : { status: "unconfigured" });
        emit(true);
      }
      if (!i) {
        if (state.phase.status !== "unconfigured") {
          state.reset({ status: "unconfigured" });
          emit(true);
        }
        backoff = 2_000;
        await sleepCancellable(5_000);
        continue;
      }
      const began = d.now();
      const shouldBackoff = await once(i, key);
      if (stop.signal.aborted) return;
      if (!shouldBackoff) {
        backoff = 2_000;
        continue;
      }
      backoff = d.now() - began > 60_000 ? 2_000 : Math.min(backoff * 2, 30_000);
      await sleepCancellable(backoff);
    }
  })();

  return {
    view: () => state.view(d.integration() !== null),
    reload,
    async history(host, range) {
      const i = d.integration();
      if (!i) return { error: "The machines integration isn't set up." };
      if (typeof host !== "string" || !/^[\w.+-]{1,100}$/.test(host) || !isMachineRange(range)) {
        return { error: "No such machine or range." };
      }
      const t = await readToken(d, i);
      if ("error" in t) return { error: t.error };
      try {
        const res = await d.fetch(
          `${i.url}/api/telemetry/history?host=${encodeURIComponent(host)}&range=${range}`,
          {
            headers: { authorization: `Bearer ${t.token}` },
            signal: AbortSignal.timeout(20_000),
            redirect: "error",
          },
        );
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return { error: failure(res.status) };
        }
        return parseSeries(await res.json()) ??
          { error: "The machines service's history wasn't understood." };
      } catch {
        return { error: "The machines service can't be reached (is it running?)." };
      }
    },
    async admin(req) {
      const i = d.integration();
      if (!i) return { ok: false, status: 0, message: "The machines integration isn't set up." };
      if (!req.path.startsWith("/api/monitor/v1/")) {
        return { ok: false, status: 0, message: "Not a monitor admin path." };
      }
      const t = await readToken(d, i);
      if ("error" in t) return { ok: false, status: 0, message: t.error };
      try {
        const res = await d.fetch(`${i.url}${req.path}`, {
          method: req.method,
          headers: {
            authorization: `Bearer ${t.token}`,
            "fleet-actor": req.actor,
            ...(req.body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
          signal: AbortSignal.timeout(20_000),
          redirect: "error",
        });
        let json: unknown = null;
        try {
          json = await res.json();
        } catch {
          json = null;
        }
        if (res.ok) return { ok: true, json };
        const said = (json as { message?: unknown } | null)?.message;
        const words = typeof said === "string"
          // deno-lint-ignore no-control-regex
          ? said.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200)
          : "";
        return {
          ok: false,
          status: res.status,
          message: res.status === 404 && !words
            ? "The machines service isn't a Fleet Monitor hub."
            : words
            ? `${failure(res.status)} ${words}`
            : failure(res.status),
        };
      } catch {
        return {
          ok: false,
          status: 0,
          message: "The machines service can't be reached (is it running?).",
        };
      }
    },
    stop: () => {
      clearEmitTimer();
      stop.abort();
      connAc?.abort();
      wakeAc?.abort();
    },
  };
}
