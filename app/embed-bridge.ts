// Embedded tile bridge (`?mode=tile`) for hosting Fleet inside another desktop app (e.g. Qutty)
// over Fleet's authenticated loopback server (`lib/embed-server.ts`).
//
// Handshake:
// 1. Fleet boots with `?mode=tile` and posts `{ type: "fleet:embed-ready" }` to `window.parent`.
// 2. Host verifies `event.origin` and replies with `{ type: "fleet:embed-init", token, theme?, zoom? }`.
// 3. Token stays strictly in JS memory (never URL or storage) and authenticates `POST /ui/rpc/*`
//    and `GET /ui/events` via `Authorization: Bearer <token>`.
// 4. All GitHub / external link clicks are handed back to the host (`{ type: "fleet:open-url" }`)
//    so the host opens them as native tabs/tiles instead of navigating the iframe.

import type { Snapshot } from "../lib/model.ts";
import { CHANGED_EVENT } from "../lib/model.ts";
import { MACHINES_EVENT } from "../lib/machines.ts";

export interface EmbedHostConfig {
  theme?: "dark" | "light";
  zoom?: number;
}

export interface EmbedRpcError extends Error {
  code: string;
}

const HTTP_URL_RE = /^https?:\/\//i;

/** Whether Fleet is currently running inside an embedded tile (`?mode=tile`). */
export function isTileEmbed(): boolean {
  if (typeof location === "undefined") return false;
  try {
    return new URLSearchParams(location.search).get("mode") === "tile";
  } catch {
    return false;
  }
}

let embedToken: string | null = null;
let tokenWaiters: Array<(token: string) => void> = [];
let bridgeStarted = false;
let sseStarted = false;
let sseAbort: AbortController | null = null;
const eventListeners = new Map<string, Set<() => void>>();

function applyHostConfig(cfg: EmbedHostConfig): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (cfg.theme === "dark" || cfg.theme === "light") {
    root.dataset.theme = cfg.theme;
    root.style.colorScheme = cfg.theme;
  }
  if (typeof cfg.zoom === "number" && Number.isFinite(cfg.zoom) && cfg.zoom > 0) {
    const pct = Math.max(50, Math.min(300, Math.round(cfg.zoom * 100)));
    root.style.setProperty("--embed-zoom", String(pct / 100));
    (root.style as unknown as { zoom?: string }).zoom = `${pct}%`;
  }
}

function emitEvent(name: string): void {
  const set = eventListeners.get(name);
  if (!set) return;
  for (const cb of [...set]) {
    try {
      cb();
    } catch { /* isolate listener errors */ }
  }
}

function startSse(token: string): void {
  if (sseStarted || typeof fetch !== "function") return;
  sseStarted = true;
  const connect = async () => {
    while (embedToken) {
      const ac = new AbortController();
      sseAbort = ac;
      try {
        const res = await fetch("/ui/events", {
          headers: { authorization: `Bearer ${token}` },
          signal: ac.signal,
        });
        if (!res.ok || !res.body) {
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const evMatch = /^event:\s*(\S+)/m.exec(frame);
            const ev = evMatch?.[1];
            if (ev === "changed") emitEvent(CHANGED_EVENT);
            else if (ev === "machines") emitEvent(MACHINES_EVENT);
          }
        }
      } catch {
        // Reconnect after brief backoff unless aborted.
        if (ac.signal.aborted) return;
      }
      await new Promise((r) => setTimeout(r, 2500));
    }
  };
  void connect();
}

function postToParent(msg: Record<string, unknown>): void {
  try {
    const g = globalThis as unknown as {
      parent?: { postMessage?: (data: unknown, targetOrigin: string) => void };
    };
    if (g.parent && g.parent !== (globalThis as unknown)) {
      g.parent.postMessage?.(msg, "*");
    }
  } catch { /* ignore */ }
}

/** Initialize the parent-window `postMessage` handshake (idempotent). */
export function ensureEmbedBridge(): void {
  if (bridgeStarted || typeof globalThis.addEventListener !== "function") return;
  bridgeStarted = true;
  if (typeof document !== "undefined") {
    document.documentElement.dataset.embed = "tile";
  }
  globalThis.addEventListener("message", (ev: MessageEvent) => {
    const data = ev.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return;
    if (data.type === "fleet:embed-init" && typeof data.token === "string" && data.token) {
      embedToken = data.token;
      applyHostConfig({
        theme: data.theme === "dark" || data.theme === "light" ? data.theme : undefined,
        zoom: typeof data.zoom === "number" ? data.zoom : undefined,
      });
      const waiters = tokenWaiters;
      tokenWaiters = [];
      for (const resolve of waiters) resolve(data.token);
      startSse(data.token);
      emitEvent(CHANGED_EVENT);
      return;
    }
    if (data.type === "fleet:embed-config") {
      applyHostConfig({
        theme: data.theme === "dark" || data.theme === "light" ? data.theme : undefined,
        zoom: typeof data.zoom === "number" ? data.zoom : undefined,
      });
    }
  });
  postToParent({ type: "fleet:embed-ready" });
}

function waitForToken(timeoutMs = 15_000): Promise<string> {
  ensureEmbedBridge();
  if (embedToken) return Promise.resolve(embedToken);
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      tokenWaiters = tokenWaiters.filter((fn) => fn !== onToken);
      const err = new Error("Timed out waiting for host authentication") as EmbedRpcError;
      err.code = "unavailable";
      reject(err);
    }, timeoutMs);
    const onToken = (t: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(t);
    };
    tokenWaiters.push(onToken);
    // Re-poke parent in case iframe booted before parent listener attached.
    postToParent({ type: "fleet:embed-ready" });
  });
}

/** Invoke an allowlisted Fleet RPC method over `POST /ui/rpc/<method>`. */
export async function callEmbedRpc<T = unknown>(
  method: string,
  args?: unknown,
): Promise<T> {
  const token = await waitForToken();
  const res = await fetch(`/ui/rpc/${encodeURIComponent(method)}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: args === undefined ? "{}" : JSON.stringify(args),
  });
  let payload: { ok?: boolean; result?: T; code?: string; message?: string } | null = null;
  try {
    payload = await res.json();
  } catch {
    const err = new Error(`Fleet RPC ${method} returned HTTP ${res.status}`) as EmbedRpcError;
    err.code = res.status === 401 ? "unauthorized" : "error";
    throw err;
  }
  if (!res.ok || !payload?.ok) {
    const err = new Error(
      payload?.message || `Fleet RPC ${method} failed (${res.status})`,
    ) as EmbedRpcError;
    err.code = payload?.code || (res.status === 401 ? "unauthorized" : "error");
    throw err;
  }
  return payload.result as T;
}

/** Subscribe to a live push event (`CHANGED_EVENT` or `MACHINES_EVENT`) in tile mode. */
export function subscribeEmbedEvent(event: string, cb: () => void): () => void {
  ensureEmbedBridge();
  let set = eventListeners.get(event);
  if (!set) {
    set = new Set();
    eventListeners.set(event, set);
  }
  set.add(cb);
  return () => {
    set?.delete(cb);
  };
}

/** Hand an external / GitHub URL off to the host app so it opens as a native tab/tile. */
export function openUrlInHost(url: string, background = false): void {
  if (!HTTP_URL_RE.test(url)) return;
  postToParent({ type: "fleet:open-url", url, background });
}

/** Report live Fleet summary counts to the host app for its tile header / tab chip. */
export function notifyHostStatus(snap: Snapshot): void {
  postToParent({
    type: "fleet:status",
    running: snap.summary.running,
    queued: snap.summary.queued,
    severity: snap.summary.severity,
    reasons: snap.summary.reasons,
    owners: snap.owners ?? [],
    pollOk: snap.poll.ok,
  });
}

/** Tear down SSE stream (for tests). */
export function stopEmbedBridge(): void {
  sseAbort?.abort();
  sseAbort = null;
  sseStarted = false;
  embedToken = null;
}
