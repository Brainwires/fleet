// Loopback UI & JSON-RPC server for embedding Fleet inside host apps (e.g. Qutty tiles) without
// bundling Fleet into the host. Mounted alongside `lib/stream.ts` on 127.0.0.1:<port> and gated
// by Fleet's existing 0600 per-install `fleet-stream-token`.
//
// Security invariants:
// - Host header must be loopback (`127.0.0.1`, `localhost`, `[::1]`).
// - API endpoints (`/ui/health`, `/ui/rpc/*`, `/ui/events`) require `Authorization: Bearer <token>`
//   compared in constant time, and reject non-loopback `Origin` headers.
// - Credentials and app-wide settings (`setToken`, `clearToken`, `saveSettings`, `usePublic`,
//   `settings`, `settingsShown`) are NOT exposed over `/ui/rpc/*`; those stay in standalone Fleet.
// - Static UI assets (`out/`) carry a `frame-ancestors` CSP restricting framing to loopback and
//   local desktop app origins (`app:`, `qutty:`, `fleet:`).

import { fromFileUrl } from "@std/path";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const DESKTOP_ORIGIN_SCHEMES = new Set(["app:", "qutty:", "fleet:"]);
const FRAME_ANCESTORS_CSP =
  "frame-ancestors 'self' http://127.0.0.1:* http://localhost:* http://[::1]:* https://localhost:* app: qutty: fleet:";

/** Methods an embedded Fleet tile may invoke over `POST /ui/rpc/<method>`. */
export const EMBED_RPC_METHODS: ReadonlySet<string> = new Set([
  "snapshot",
  "events",
  "visibility",
  "capabilities",
  "machines",
  "machineHistory",
  "alertControl",
  "joinToken",
  "routingLoad",
  "routingCheck",
  "routingApply",
  "routingRevert",
  "configLoad",
  "configCheck",
  "configApply",
  "configRevert",
  "configStatus",
  "repos",
  "workflows",
  "control",
  "poolControl",
  "hostControl",
  "refresh",
  "poolDetail",
  "runnerLogList",
  "poolLogLines",
  "runnerLog",
  "runnerLogForJob",
  "jobLog",
  "zoom",
  "setZoom",
]);

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

const enc = new TextEncoder();

function hostName(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end === -1 ? h : h.slice(1, end);
  }
  const colon = h.indexOf(":");
  return colon === -1 ? h : h.slice(0, colon);
}

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin || origin === "null") return true;
  try {
    const u = new URL(origin);
    if (DESKTOP_ORIGIN_SCHEMES.has(u.protocol)) return true;
    if (u.protocol === "http:" || u.protocol === "https:") {
      return LOOPBACK_HOSTS.has(hostName(u.host));
    }
    return false;
  } catch {
    return false;
  }
}

/** Constant-time string comparison for bearer tokens. */
function timingSafeEqual(a: string, b: string): boolean {
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

function bearerToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return m ? m[1] : null;
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function textResponse(
  status: number,
  body: string,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin");
  if (!origin || !isAllowedOrigin(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "vary": "Origin",
  };
}

function mimeForPath(path: string): string {
  const dot = path.lastIndexOf(".");
  if (dot === -1) return "application/octet-stream";
  return MIME_BY_EXT[path.slice(dot).toLowerCase()] ??
    "application/octet-stream";
}

function normalizePath(p: string): string {
  const parts = p.replaceAll("\\", "/").split("/");
  const leadingSlash = p.startsWith("/");
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!leadingSlash) out.push("..");
    } else {
      out.push(part);
    }
  }
  return (leadingSlash ? "/" : "") + out.join("/");
}

/** Resolve Fleet's static `out/` directory from a `file:` URL or filesystem path. */
export function resolveOutDir(baseUrl: string): string {
  const u = new URL("../out", baseUrl);
  return u.protocol === "file:" ? fromFileUrl(u) : u.pathname;
}

export type EmbedRpcHandler = (args: unknown) => unknown | Promise<unknown>;

export interface EmbedServerDeps {
  /** Per-install 0600 stream token (`fleet-stream-token`). */
  readonly token: string;
  /** Fleet app version string reported by `/ui/health`. */
  readonly version: string;
  /** Filesystem directory holding Fleet's static export (`out/`). */
  readonly outDir: string;
  /** RPC handlers keyed by method name (filtered by `EMBED_RPC_METHODS`). */
  readonly rpc: Readonly<Record<string, EmbedRpcHandler>>;
  /** Optional custom file reader for unit tests. */
  readonly readFile?: (path: string) => Promise<Uint8Array>;
  /** Maximum concurrent `/ui/events` SSE clients (default 16). */
  readonly maxClients?: number;
}

export interface EmbedServer {
  handler(req: Request): Promise<Response>;
  /** Push a lightweight invalidation event (`changed` or `machines`) to embedded tiles. */
  notify(event: "changed" | "machines"): void;
  /** Close all open `/ui/events` SSE connections. */
  stop(): void;
}

export function createEmbedServer(deps: EmbedServerDeps): EmbedServer {
  const readFile = deps.readFile ?? ((p: string) => Deno.readFile(p));
  const maxClients = deps.maxClients ?? 16;
  const outRoot = normalizePath(deps.outDir);
  const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  let stopped = false;

  function checkGuards(req: Request, requireAuth: boolean): Response | null {
    const host = req.headers.get("host");
    if (!host || !LOOPBACK_HOSTS.has(hostName(host))) {
      return textResponse(403, "forbidden: host");
    }
    const origin = req.headers.get("origin");
    if (origin && !isAllowedOrigin(origin)) {
      return textResponse(403, "forbidden: origin");
    }
    if (requireAuth) {
      const tok = bearerToken(req);
      if (!tok || !timingSafeEqual(tok, deps.token)) {
        return textResponse(401, "unauthorized", corsHeaders(req));
      }
    }
    return null;
  }

  function handleSse(req: Request): Response {
    if (stopped || sseClients.size >= maxClients) {
      return textResponse(503, "too many clients", corsHeaders(req));
    }
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      sseClients.delete(ctrl);
      try {
        ctrl.close();
      } catch { /* already closed */ }
    };
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
        sseClients.add(c);
        c.enqueue(enc.encode("retry: 2500\nevent: ready\ndata: {}\n\n"));
      },
      cancel: close,
    });
    req.signal?.addEventListener("abort", close, { once: true });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
        ...corsHeaders(req),
      },
    });
  }

  async function handleRpc(req: Request, method: string): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(req) });
    }
    const refused = checkGuards(req, true);
    if (refused) return refused;
    if (req.method !== "POST") {
      return textResponse(405, "method not allowed", {
        allow: "POST",
        ...corsHeaders(req),
      });
    }
    if (!EMBED_RPC_METHODS.has(method)) {
      return jsonResponse(
        403,
        { ok: false, code: "forbidden", message: `Method ${method} is not available in tile mode` },
        corsHeaders(req),
      );
    }
    const fn = deps.rpc[method];
    if (!fn) {
      return jsonResponse(
        404,
        { ok: false, code: "not_found", message: `Unknown method: ${method}` },
        corsHeaders(req),
      );
    }
    let args: unknown = undefined;
    try {
      const txt = await req.text();
      if (txt.trim()) args = JSON.parse(txt);
    } catch {
      return jsonResponse(
        400,
        { ok: false, code: "bad_request", message: "Invalid JSON body" },
        corsHeaders(req),
      );
    }
    try {
      const result = await fn(args);
      return jsonResponse(200, { ok: true, result }, corsHeaders(req));
    } catch (err) {
      const e = err as { code?: unknown; message?: unknown } | null;
      const code = typeof e?.code === "string" ? e.code : "error";
      const message = err instanceof Error ? err.message : String(err);
      return jsonResponse(
        200,
        { ok: false, code, message },
        corsHeaders(req),
      );
    }
  }

  async function handleStatic(req: Request, pathname: string): Promise<Response> {
    const refused = checkGuards(req, false);
    if (refused) return refused;
    if (req.method !== "GET" && req.method !== "HEAD") {
      return textResponse(405, "method not allowed", { allow: "GET, HEAD" });
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return textResponse(400, "bad path");
    }
    if (decoded.includes("\0")) return textResponse(400, "bad path");
    const rel = decoded === "/" || decoded === "/ui" || decoded === "/ui/"
      ? "index.html"
      : decoded.replace(/^\/+/, "");
    const resolved = normalizePath(`${outRoot}/${rel}`);
    // Strict prefix containment check against directory traversal.
    const prefix = outRoot.endsWith("/") ? outRoot : `${outRoot}/`;
    if (resolved !== outRoot && !resolved.startsWith(prefix)) {
      return textResponse(403, "forbidden");
    }
    try {
      const bytes = await readFile(resolved);
      const isHtml = resolved.endsWith(".html");
      return new Response(req.method === "HEAD" ? null : bytes as BodyInit, {
        status: 200,
        headers: {
          "content-type": mimeForPath(resolved),
          "cache-control": isHtml ? "no-store" : "public, max-age=300",
          "content-security-policy": FRAME_ANCESTORS_CSP,
          "x-content-type-options": "nosniff",
        },
      });
    } catch {
      return textResponse(404, "not found");
    }
  }

  async function handler(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === "/ui/health") {
      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders(req) });
      }
      const refused = checkGuards(req, true);
      if (refused) return refused;
      if (req.method !== "GET") {
        return textResponse(405, "method not allowed", { allow: "GET" });
      }
      return jsonResponse(
        200,
        {
          ok: true,
          mode: "tile",
          version: deps.version,
          methods: [...EMBED_RPC_METHODS],
        },
        corsHeaders(req),
      );
    }
    if (p === "/ui/events") {
      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders(req) });
      }
      const refused = checkGuards(req, true);
      if (refused) return refused;
      if (req.method !== "GET") {
        return textResponse(405, "method not allowed", { allow: "GET" });
      }
      return handleSse(req);
    }
    if (p.startsWith("/ui/rpc/")) {
      const method = p.slice("/ui/rpc/".length);
      return await handleRpc(req, method);
    }
    return await handleStatic(req, p);
  }

  return {
    handler,
    notify(event) {
      if (stopped || sseClients.size === 0) return;
      const chunk = enc.encode(`event: ${event}\ndata: {}\n\n`);
      for (const c of [...sseClients]) {
        try {
          c.enqueue(chunk);
        } catch {
          sseClients.delete(c);
        }
      }
    },
    stop() {
      stopped = true;
      for (const c of [...sseClients]) {
        try {
          c.close();
        } catch { /* already closed */ }
      }
      sseClients.clear();
    },
  };
}
