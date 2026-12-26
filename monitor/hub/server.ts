// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The hub's HTTP surface, as one handler over injected dependencies (main.ts binds it to a port):
//
// - the agent protocol v1 (docs/contracts/monitor-agent.md): `POST /api/agent/v1/enroll` (a
//   single-use join token for an Ed25519 public key, rate-limited per remote address) and
//   `POST /api/agent/v1/push` (samples, signed; the hub checks the signature with monitor/shared/sign.ts,
//   then the clock, then burns the nonce, and only then reads the body as JSON);
// - the machines API v1 (docs/contracts/machines-api.md) at `/api/telemetry/*`, bearer = the admin
//   token, so Fleet's `integrations.machines` points at the hub unchanged, plus `event: alerts` on
//   the stream;
// - the admin API v1 (docs/contracts/monitor-api.md) at `/api/monitor/v1/*`, same bearer;
// - `/install.sh`, `/install.ps1` and `GET /api/monitor/v1/health` without a token.
//
// Every body is capped before it is read (413 above the cap), every input is validated and bounded
// (texts stripped of control characters, lists cut), the admin token is compared in constant time,
// and no answer and no log line carries a token, a key or a secret. Errors are
// `{ ok: false, error: <code>, message }` on both APIs.

import {
  AGENT_ID,
  type AgentErrorCode,
  type AgentInfo,
  DEFAULT_PUSH_INTERVAL_S,
  ENROLL_PATH,
  type EnrollAnswer,
  type ErrorAnswer,
  JOIN_TOKEN,
  JOIN_TOKEN_DEFAULT_TTL_S,
  JOIN_TOKEN_MAX_TTL_S,
  MAX_AHEAD_MS,
  MAX_BODY_BYTES,
  MAX_CLOCK_SKEW_MS,
  MAX_SAMPLE_AGE_MS,
  MAX_SAMPLES_PER_PUSH,
  NONCE_WINDOW_MS,
  PUSH_PATH,
  type PushAnswer,
} from "../shared/protocol.ts";
import {
  importPublicKey,
  randomB64url,
  sha256Hex,
  signedParts,
  verifyRequest,
} from "../shared/sign.ts";
import type { Sample } from "../shared/sample.ts";
import type { AlertEngine, AlertsDoc } from "./alerts.ts";
import type { HubConfig } from "./config.ts";
import { HOST_GLOB, RULE_ID } from "./config.ts";
import type { ConfigCheck } from "./config.ts";
import { installPs1, installSh, joinCommands } from "./install-script.ts";
import { history, isRange } from "./rollup.ts";
import { agentAuthStatus, type AgentRow, type Store } from "./store.ts";

export const TELEMETRY_API = "/api/telemetry";
export const ADMIN_API = "/api/monitor/v1";

/** Enrolls allowed per remote address per minute. */
export const ENROLL_RATE = { max: 10, windowMs: 60_000 };
/** Admin request bodies are small. */
export const MAX_ADMIN_BODY = 64 * 1024;
/** Live streams open at once (Fleet reads 429 as "too many streams"). */
export const MAX_STREAMS = 32;
/** How often an open stream resends the machines document (Fleet gives up after 45 s of silence). */
export const STREAM_RESEND_MS = 20_000;
/** Samples replayed per host on a reconnect with `since`. */
export const REPLAY_MAX = 720;
/** Silences last at most a week. */
export const SILENCE_MAX_S = 7 * 86_400;

/** Who acts, from the `Fleet-Actor` header or an `ack` / silence body. */
export const ACTOR = /^[A-Za-z0-9][\w.@+-]{0,63}$/;
const ACTOR_HEADER = "Fleet-Actor";

export type AdminErrorCode = "unauthorized" | "not_found" | "invalid" | "too_large" | "internal";

export interface Frame {
  readonly event: string;
  readonly data: unknown;
}

/** Fan-out of stream frames to the open SSE connections. */
export class Broadcaster {
  private readonly subs = new Set<(f: Frame) => void>();

  subscribe(fn: (f: Frame) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  publish(f: Frame): void {
    for (const s of this.subs) s(f);
  }

  get size(): number {
    return this.subs.size;
  }
}

/** Requests per key in a sliding window. */
export class RateLimiter {
  private readonly seen = new Map<string, number[]>();

  constructor(private readonly max: number, private readonly windowMs: number) {}

  allow(key: string, now: number): boolean {
    const list = (this.seen.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (list.length >= this.max) {
      this.seen.set(key, list);
      return false;
    }
    list.push(now);
    this.seen.set(key, list);
    if (this.seen.size > 10_000) {
      for (const [k, v] of this.seen) {
        if (!v.some((t) => t > now - this.windowMs)) this.seen.delete(k);
      }
      // If >10,000 keys are all active within the window, evict oldest entries to bound memory/CPU.
      while (this.seen.size > 10_000) {
        const oldest = this.seen.keys().next().value;
        if (oldest === undefined) break;
        this.seen.delete(oldest);
      }
    }
    return true;
  }
}

export interface ServerDeps {
  readonly store: Store;
  config(): HubConfig;
  /** Validate the config file as it is now. */
  configCheck(): Promise<ConfigCheck>;
  /** The admin token (read from its file), or null when there is none yet. */
  adminToken(): Promise<string | null>;
  now(): number;
  readonly version: string;
  /** One audit line (JSON) for a change; the caller adds nothing. */
  audit(entry: Record<string, unknown>): void;
  log(line: string): void;
  readonly alerts: AlertEngine;
  readonly bus: Broadcaster;
  /** Shorter in tests. */
  readonly streamResendMs?: number;
}

export interface HubHandler {
  handle(req: Request, remoteAddr: string): Promise<Response>;
  /** Open live streams. */
  streams(): number;
  /** Close all open SSE streams (for clean server shutdown). */
  closeStreams(): void;
}

const enc = new TextEncoder();
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export function fail(
  status: number,
  error: AgentErrorCode | AdminErrorCode,
  message: string,
): Response {
  const body: ErrorAnswer | { ok: false; error: AdminErrorCode; message: string } = {
    ok: false,
    error,
    message,
  };
  return json(status, body);
}

/** Equal strings, in time that doesn't depend on where they differ. */
export function timingSafeEqual(a: string, b: string): boolean {
  const x = enc.encode(a), y = enc.encode(b);
  const n = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < n; i++) {
    diff |= (x[i % Math.max(1, x.length)] ?? 0) ^ (y[i % Math.max(1, y.length)] ?? 0);
  }
  return diff === 0 && x.length === y.length;
}

/** Maximum time to read a request body before aborting (mitigates slow-loris). */
const BODY_READ_TIMEOUT_MS = 10_000;

/** The request's body, at most `max` bytes (the header first, then the stream itself). */
export async function readBody(
  req: Request,
  max: number,
  timeoutMs = BODY_READ_TIMEOUT_MS,
): Promise<Uint8Array | "too_large"> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) return "too_large";
  if (!req.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void reader.cancel().catch(() => {});
      reject(new Error("body read timed out"));
    }, timeoutMs);
  });
  try {
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        return "too_large";
      }
      chunks.push(value);
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}

// ---- input shapes ----

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);
const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const clamp = (v: unknown, min: number, max: number): number | null =>
  fin(v) ? Math.min(max, Math.max(min, v)) : null;
const text = (v: unknown, max: number): string =>
  // deno-lint-ignore no-control-regex
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max) : "";

export function parseInfo(raw: unknown): AgentInfo | null {
  if (!isObj(raw)) return null;
  for (const k of ["os", "arch", "cpuModel", "host", "agentVersion"]) {
    if (raw[k] !== undefined && typeof raw[k] !== "string") return null;
  }
  if (raw.bootAt !== undefined && raw.bootAt !== null && !fin(raw.bootAt)) return null;
  return {
    os: text(raw.os, 64),
    arch: text(raw.arch, 32),
    cpuModel: text(raw.cpuModel, 80),
    host: text(raw.host, 64),
    bootAt: clamp(raw.bootAt, 0, 1e14),
    agentVersion: text(raw.agentVersion, 32),
  };
}

/** A sample as the agent sent it, bounded; null unless it has a time and a cpu block. */
export function parseSample(raw: unknown): Sample | null {
  if (!isObj(raw) || !fin(raw.t) || !isObj(raw.cpu)) return null;
  const cpu = raw.cpu, mem = raw.mem, swap = raw.swap, net = raw.net, gpu = raw.gpu;
  const load = Array.isArray(cpu.load) && cpu.load.length === 3 && cpu.load.every(fin)
    ? cpu.load.map((x) => Math.min(1e5, Math.max(0, x))) as [number, number, number]
    : null;
  const s: Sample = {
    t: Math.round(raw.t),
    cpu: {
      pct: clamp(cpu.pct, 0, 100),
      cores: list(cpu.cores, 256).filter(fin).map((x) => Math.min(100, Math.max(0, x))),
      load,
    },
    mem: isObj(mem) && fin(mem.totalMb)
      ? {
        totalMb: clamp(mem.totalMb, 0, 1e8)!,
        usedMb: clamp(mem.usedMb, 0, 1e8) ?? 0,
        availMb: clamp(mem.availMb, 0, 1e8) ?? 0,
        pressure: clamp(mem.pressure, 0, 100),
      }
      : null,
    swap: isObj(swap) && fin(swap.totalMb)
      ? { usedMb: clamp(swap.usedMb, 0, 1e8) ?? 0, totalMb: clamp(swap.totalMb, 0, 1e8)! }
      : null,
    disk: list(raw.disk, 32).filter(isObj).filter((d) => /^[\w.+-]{1,32}$/.test(text(d.name, 32)))
      .map((d) => ({
        name: text(d.name, 32),
        mount: text(d.mount, 128),
        totalGb: clamp(d.totalGb, 0, 1e7) ?? 0,
        freeGb: clamp(d.freeGb, 0, 1e7) ?? 0,
      })),
    net: isObj(net) && fin(net.rxBps) && fin(net.txBps)
      ? { rxBps: clamp(net.rxBps, 0, 1e12)!, txBps: clamp(net.txBps, 0, 1e12)! }
      : null,
    temps: list(raw.temps, 32).filter(isObj).filter((x) => text(x.name, 48) && fin(x.c)).map((
      x,
    ) => ({
      name: text(x.name, 48),
      c: clamp(x.c, -50, 200)!,
    })),
    gpu: isObj(gpu) && fin(gpu.pct) ? { pct: clamp(gpu.pct, 0, 100)! } : null,
  };
  if (Array.isArray(raw.procs)) {
    s.procs = list(raw.procs, 32).filter(isObj).filter((p) => fin(p.pid) && text(p.name, 64)).map((
      p,
    ) => ({
      pid: Math.round(p.pid as number),
      name: text(p.name, 64),
      cpuPct: clamp(p.cpuPct, 0, 1e5) ?? 0,
      rssMb: clamp(p.rssMb, 0, 1e8) ?? 0,
    }));
  }
  return s;
}

// ---- documents ----

export function machineOf(
  a: AgentRow,
  store: Store,
  offlineAfterS: number,
  now: number,
): Record<string, unknown> {
  return {
    id: a.id,
    name: a.name,
    info: a.info
      ? {
        os: a.info.os,
        arch: a.info.arch,
        cpuModel: a.info.cpuModel,
        host: a.info.host,
        bootAt: a.info.bootAt,
        agentVersion: a.info.agentVersion,
      }
      : null,
    source: "agent",
    lastAt: a.lastAt,
    online: now - a.lastAt <= offlineAfterS * 1000,
    latest: store.latestSample(a.id),
    pools: [],
  };
}

/** The machines document (machines API v1): every agent not revoked. */
export function machinesDocument(
  store: Store,
  cfg: HubConfig,
  now: number,
): Record<string, unknown> {
  return {
    at: now,
    machines: store.agents().filter((a) => agentAuthStatus(a).status === "active").map((a) =>
      machineOf(a, store, cfg.offlineAfterS, now)
    ),
  };
}

/** An agent as the admin API lists it (never its key). */
export function agentView(
  a: AgentRow,
  offlineAfterS: number,
  now: number,
): Record<string, unknown> {
  const auth = agentAuthStatus(a);
  return {
    id: a.id,
    name: a.name,
    info: a.info,
    version: a.info?.agentVersion ?? null,
    enrolledAt: a.enrolledAt,
    lastAt: a.lastAt,
    online: auth.status === "active" && now - a.lastAt <= offlineAfterS * 1000,
    revokedAt: auth.status === "revoked" ? auth.revokedAt : null,
  };
}

// ---- the handler ----

export function createHandler(d: ServerDeps): HubHandler {
  const enrolls = new RateLimiter(ENROLL_RATE.max, ENROLL_RATE.windowMs);
  const openStreams = new Set<() => void>();

  const actorOf = (req: Request, fallback = "admin"): string => {
    const h = req.headers.get(ACTOR_HEADER) ?? "";
    return ACTOR.test(h) ? h : fallback;
  };

  /** Null when the bearer token is the admin token; else the 401. */
  const authorize = async (req: Request): Promise<Response | null> => {
    const token = await d.adminToken();
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
    if (!token || !m || !timingSafeEqual(m[1], token)) {
      return fail(401, "unauthorized", "a valid admin token is required");
    }
    return null;
  };

  const adminBody = async (req: Request): Promise<Record<string, unknown> | Response> => {
    const bytes = await readBody(req, MAX_ADMIN_BODY);
    if (bytes === "too_large") {
      return fail(413, "too_large", `the body is over ${MAX_ADMIN_BODY} bytes`);
    }
    if (bytes.byteLength === 0) return {};
    const v = parseJson(bytes);
    if (!isObj(v)) return fail(400, "invalid", "the body must be a JSON object");
    return v;
  };

  // ---- agent protocol ----

  async function enroll(req: Request, remote: string): Promise<Response> {
    const now = d.now();
    if (!enrolls.allow(remote, now)) {
      return fail(429, "rate_limited", "too many enroll attempts; try again in a minute");
    }
    const bytes = await readBody(req, MAX_BODY_BYTES);
    if (bytes === "too_large") {
      return fail(413, "too_large", `the body is over ${MAX_BODY_BYTES} bytes`);
    }
    const v = parseJson(bytes);
    if (!isObj(v)) return fail(400, "invalid", "the body must be a JSON object");
    const token = typeof v.token === "string" && JOIN_TOKEN.test(v.token) ? v.token : null;
    const name = typeof v.name === "string" && AGENT_ID.test(v.name) ? v.name : null;
    const info = parseInfo(v.info);
    const key = typeof v.publicKey === "string" ? await importPublicKey(v.publicKey) : null;
    if (!name) {
      return fail(400, "invalid", "name: letters, digits, . _ + -, at most 100 characters");
    }
    if (!info) return fail(400, "invalid", "info: os, arch, cpuModel, host, bootAt, agentVersion");
    if (!key) return fail(400, "invalid", "publicKey: a raw 32-byte Ed25519 key, base64url");
    if (!token) return fail(401, "invalid_token", "the join token is unknown, used or expired");
    const r = d.store.enroll({
      tokenHash: await sha256Hex(enc.encode(token)),
      name,
      publicKey: v.publicKey as string,
      info,
      now,
    });
    if (!r.ok) {
      return r.error === "name_taken"
        ? fail(409, "name_taken", `an agent named ${name} is enrolled already`)
        : fail(401, "invalid_token", "the join token is unknown, used or expired");
    }
    // Clear any stale alerts or pending tracks from a previous revoked incarnation of the same ID.
    d.alerts.revokeHost(r.agentId);
    d.log(`enrolled ${r.agentId} (${info.os} ${info.arch}, agent ${info.agentVersion || "?"})`);
    d.audit({ at: now, actor: r.agentId, action: "enroll", agent: r.agentId, remote });
    const answer: EnrollAnswer = {
      agentId: r.agentId,
      name: r.agentId,
      pushIntervalS: DEFAULT_PUSH_INTERVAL_S,
    };
    return json(200, answer);
  }

  /** The agent behind a signed request, or the 401 / 413 that ends it. */
  async function verifySigned(
    req: Request,
    path: string,
  ): Promise<{ ok: true; agent: AgentRow; body: Uint8Array } | { ok: false; res: Response }> {
    // Reject missing/malformed headers, unknown/revoked agents, and excessive clock skew
    // BEFORE reading up to 1 MiB from the body.
    const parts = signedParts(req.headers);
    if (!parts) {
      return {
        ok: false,
        res: fail(401, "bad_signature", "the signature headers are missing or malformed"),
      };
    }
    if (!AGENT_ID.test(parts.agentId)) {
      return { ok: false, res: fail(401, "unknown_agent", "no such agent") };
    }
    const agent = d.store.agent(parts.agentId);
    if (!agent) return { ok: false, res: fail(401, "unknown_agent", "no such agent") };
    const auth = agentAuthStatus(agent);
    if (auth.status === "revoked") {
      return { ok: false, res: fail(401, "revoked", "this agent was revoked") };
    }
    const key = await importPublicKey(auth.publicKey);
    if (!key) return { ok: false, res: fail(401, "revoked", "this agent was revoked") };
    const now = d.now();
    if (Math.abs(now - parts.time) > MAX_CLOCK_SKEW_MS) {
      return {
        ok: false,
        res: fail(401, "clock_skew", "the request's time is too far from the hub's"),
      };
    }
    const bytes = await readBody(req, MAX_BODY_BYTES);
    if (bytes === "too_large") {
      return { ok: false, res: fail(413, "too_large", `the body is over ${MAX_BODY_BYTES} bytes`) };
    }
    const v = await verifyRequest(key, parts, req.method, path, bytes, now);
    if (v === "clock_skew") {
      return {
        ok: false,
        res: fail(401, "clock_skew", "the request's time is too far from the hub's"),
      };
    }
    if (v !== "ok") {
      return { ok: false, res: fail(401, "bad_signature", "the signature doesn't verify") };
    }
    // Only a request that verifies may burn a nonce.
    if (!d.store.burnNonce(agent.id, parts.nonce, now)) {
      return { ok: false, res: fail(401, "replay", "this nonce was used already") };
    }
    return { ok: true, agent, body: bytes };
  }

  async function push(req: Request, path: string): Promise<Response> {
    const v = await verifySigned(req, path);
    if (!v.ok) return v.res;
    const raw = parseJson(v.body);
    if (!isObj(raw) || !Array.isArray(raw.samples)) {
      return fail(400, "invalid", "the body needs a samples list");
    }
    if (raw.samples.length > MAX_SAMPLES_PER_PUSH) {
      return fail(400, "invalid", `at most ${MAX_SAMPLES_PER_PUSH} samples per push`);
    }
    const info = raw.info === undefined ? null : parseInfo(raw.info);
    if (raw.info !== undefined && !info) {
      return fail(400, "invalid", "info: os, arch, cpuModel, host, bootAt, agentVersion");
    }
    const now = d.now();
    const accepted: Sample[] = [];
    let dropped = 0;
    for (const x of raw.samples) {
      const s = parseSample(x);
      if (!s) return fail(400, "invalid", "a sample needs t and cpu");
      if (s.t < now - MAX_SAMPLE_AGE_MS || s.t > now + MAX_AHEAD_MS) dropped++;
      else accepted.push(s);
    }
    accepted.sort((a, b) => a.t - b.t);
    const host = v.agent.id;
    d.store.insertSamples(host, accepted);
    d.store.touchAgent(host, now, info);
    if (dropped) d.log(`push from ${host}: ${dropped} sample(s) outside the time window dropped`);
    if (accepted.length) {
      d.bus.publish({ event: "samples", data: { host, samples: accepted } });
      for (const s of accepted) d.alerts.ingest(host, s);
    }
    const answer: PushAnswer = {
      ok: true,
      pushIntervalS: DEFAULT_PUSH_INTERVAL_S,
      accepted: accepted.length,
    };
    return json(200, answer);
  }

  // ---- machines API ----

  function stream(url: URL): Response {
    if (openStreams.size >= MAX_STREAMS) return fail(429, "invalid", "too many live streams open");
    const sinceText = url.searchParams.get("since");
    const since = sinceText !== null && /^\d{1,16}$/.test(sinceText) ? Number(sinceText) : null;
    let unsubscribe: (() => void) | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    let closer: (() => void) | null = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (closer) {
        openStreams.delete(closer);
        closer = null;
      }
      unsubscribe?.();
      unsubscribe = null;
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    };
    const body = new ReadableStream<Uint8Array>({
      start: (ctl) => {
        closer = () => {
          cleanup();
          try {
            ctl.close();
          } catch {
            // already closed
          }
        };
        openStreams.add(closer);
        const send = (event: string, data: unknown) => {
          if (closed) return;
          try {
            ctl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            cleanup();
          }
        };
        const machines = () => send("machines", machinesDocument(d.store, d.config(), d.now()));
        machines();
        if (since !== null) {
          for (const a of d.store.agents()) {
            if (agentAuthStatus(a).status !== "active") continue;
            const samples = d.store.samplesSince(a.id, since, REPLAY_MAX);
            if (samples.length) send("samples", { host: a.id, samples });
          }
        }
        send("alerts", d.alerts.document());
        if (!closed) {
          unsubscribe = d.bus.subscribe((f) => send(f.event, f.data));
          timer = setInterval(machines, d.streamResendMs ?? STREAM_RESEND_MS);
        }
      },
      cancel: () => {
        cleanup();
      },
    });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      },
    });
  }

  function historyAnswer(url: URL): Response {
    const host = url.searchParams.get("host") ?? "";
    const range = url.searchParams.get("range");
    if (!AGENT_ID.test(host) || !isRange(range)) {
      return fail(400, "invalid", "host=<id>&range=1h|24h|7d");
    }
    const agent = d.store.agent(host);
    if (!agent) return fail(404, "not_found", "no such machine");
    return json(200, history(d.store, host, range, d.config().retention, d.now()));
  }

  // ---- admin API ----

  async function admin(req: Request, path: string): Promise<Response> {
    const now = d.now();
    const cfg = d.config();
    let m: RegExpExecArray | null;
    if (req.method === "GET" && path === "/agents") {
      return json(200, {
        agents: d.store.agents().map((a) => agentView(a, cfg.offlineAfterS, now)),
      });
    }
    if ((m = /^\/agents\/([^/]+)$/.exec(path)) && req.method === "DELETE") {
      const id = decodeURIComponent(m[1]);
      if (!AGENT_ID.test(id) || !d.store.agent(id)) return fail(404, "not_found", "no such agent");
      const changed = d.store.revoke(id, now);
      const actor = actorOf(req);
      if (changed) {
        d.alerts.revokeHost(id);
        d.log(`revoked ${id} (by ${actor})`);
        d.audit({ at: now, actor, action: "revoke", agent: id });
      }
      return json(200, { ok: true, id, changed, revokedAt: d.store.agent(id)?.revokedAt ?? now });
    }
    if (req.method === "POST" && path === "/join-tokens") {
      const b = await adminBody(req);
      if (b instanceof Response) return b;
      for (const k of Object.keys(b)) {
        if (k !== "ttlS" && k !== "name") return fail(400, "invalid", `unknown field ${k}`);
      }
      const ttlS = b.ttlS === undefined ? JOIN_TOKEN_DEFAULT_TTL_S : b.ttlS;
      if (!fin(ttlS) || !Number.isInteger(ttlS) || ttlS < 60 || ttlS > JOIN_TOKEN_MAX_TTL_S) {
        return fail(400, "invalid", `ttlS: an integer from 60 to ${JOIN_TOKEN_MAX_TTL_S}`);
      }
      const name = b.name === undefined || b.name === null ? null : b.name;
      if (name !== null && (typeof name !== "string" || !AGENT_ID.test(name))) {
        return fail(400, "invalid", "name: letters, digits, . _ + -, at most 100 characters");
      }
      const minted = await mintJoinToken(d, name, ttlS, now, actorOf(req));
      return json(200, minted);
    }
    if (req.method === "GET" && path === "/alerts") {
      const url = new URL(req.url);
      const state = url.searchParams.get("state") ?? "firing";
      const limitText = url.searchParams.get("limit") ?? "100";
      if (state !== "firing" && state !== "resolved" && state !== "all") {
        return fail(400, "invalid", "state=firing|resolved|all");
      }
      if (!/^\d{1,4}$/.test(limitText) || Number(limitText) < 1) {
        return fail(400, "invalid", "limit: 1 to 1000");
      }
      return json(200, {
        at: now,
        alerts: d.alerts.list(state, Math.min(1000, Number(limitText))),
      });
    }
    if ((m = /^\/alerts\/(\d{1,12})\/ack$/.exec(path)) && req.method === "POST") {
      const b = await adminBody(req);
      if (b instanceof Response) return b;
      const by = typeof b.by === "string" && ACTOR.test(b.by) ? b.by : null;
      if (!by) return fail(400, "invalid", "by: who acknowledges (letters, digits, . _ @ + -)");
      const alertId = Number(m[1]);
      const existing = d.store.alert(alertId);
      if (!existing) return fail(404, "not_found", "no such alert");
      if (existing.state !== "firing") {
        return fail(409, "invalid", "resolved alerts cannot be acknowledged");
      }
      const alert = d.alerts.ack(alertId, by);
      if (!alert) return fail(409, "invalid", "resolved alerts cannot be acknowledged");
      d.audit({
        at: now,
        actor: by,
        action: "ack",
        alert: alert.id,
        rule: alert.rule,
        host: alert.host,
      });
      return json(200, { ok: true, alert });
    }
    if (req.method === "GET" && path === "/silences") {
      return json(200, { at: now, silences: d.store.silences(now) });
    }
    if (req.method === "POST" && path === "/silences") {
      const b = await adminBody(req);
      if (b instanceof Response) return b;
      for (const k of Object.keys(b)) {
        if (!["rule", "host", "forS", "reason", "by"].includes(k)) {
          return fail(400, "invalid", `unknown field ${k}`);
        }
      }
      const rule = b.rule === undefined || b.rule === null ? null : b.rule;
      const host = b.host === undefined || b.host === null ? null : b.host;
      if (rule !== null && (typeof rule !== "string" || !RULE_ID.test(rule))) {
        return fail(400, "invalid", "rule: a rule id");
      }
      if (host !== null && (typeof host !== "string" || !HOST_GLOB.test(host))) {
        return fail(400, "invalid", "host: an agent id or glob");
      }
      if (rule !== null && !cfg.rules.some((r) => r.id === rule)) {
        return fail(404, "not_found", `no rule named ${rule}`);
      }
      if (!fin(b.forS) || b.forS < 1 || b.forS > SILENCE_MAX_S) {
        return fail(400, "invalid", `forS: 1 to ${SILENCE_MAX_S} seconds`);
      }
      const by = typeof b.by === "string" && ACTOR.test(b.by) ? b.by : null;
      if (!by) return fail(400, "invalid", "by: who silences (letters, digits, . _ @ + -)");
      const reason = text(b.reason, 300);
      if (!reason) return fail(400, "invalid", "reason: why, in plain words");
      const s = d.store.insertSilence({
        rule,
        host,
        until: now + Math.round(b.forS * 1000),
        reason,
        by,
        now,
      });
      d.audit({
        at: now,
        actor: by,
        action: "silence",
        silence: s.id,
        rule,
        host,
        until: s.until,
        reason,
      });
      d.bus.publish({ event: "alerts", data: d.alerts.document() });
      return json(200, { ok: true, silence: s });
    }
    if ((m = /^\/silences\/(\d{1,12})$/.exec(path)) && req.method === "DELETE") {
      const id = Number(m[1]);
      if (!d.store.deleteSilence(id)) return fail(404, "not_found", "no such silence");
      d.audit({ at: now, actor: actorOf(req), action: "unsilence", silence: id });
      d.bus.publish({ event: "alerts", data: d.alerts.document() });
      return json(200, { ok: true, id });
    }
    if (req.method === "GET" && path === "/rules") return json(200, { rules: cfg.rules });
    if (req.method === "GET" && path === "/config/check") {
      const c = await d.configCheck();
      return json(200, { ok: c.ok, path: c.path, errors: c.errors, at: c.at });
    }
    return fail(404, "not_found", "no such endpoint");
  }

  async function route(req: Request, remote: string): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === ENROLL_PATH) {
      return req.method === "POST" ? await enroll(req, remote) : fail(405, "invalid", "POST only");
    }
    if (path === PUSH_PATH) {
      return req.method === "POST" ? await push(req, path) : fail(405, "invalid", "POST only");
    }
    if (path === `${ADMIN_API}/health` && req.method === "GET") {
      return json(200, { ok: true, version: d.version });
    }
    if (path === "/install.sh" && req.method === "GET") {
      return new Response(installSh(d.version), {
        headers: {
          "content-type": "text/x-shellscript; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (path === "/install.ps1" && req.method === "GET") {
      return new Response(installPs1(d.version), {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (path.startsWith(`${TELEMETRY_API}/`)) {
      const denied = await authorize(req);
      if (denied) return denied;
      if (req.method !== "GET") return fail(405, "invalid", "GET only");
      const rest = path.slice(TELEMETRY_API.length);
      if (rest === "/stream") return stream(url);
      if (rest === "/machines") return json(200, machinesDocument(d.store, d.config(), d.now()));
      if (rest === "/history") return historyAnswer(url);
      return fail(404, "not_found", "no such endpoint");
    }
    if (path.startsWith(`${ADMIN_API}/`)) {
      const denied = await authorize(req);
      if (denied) return denied;
      return await admin(req, path.slice(ADMIN_API.length));
    }
    return fail(404, "not_found", "no such endpoint");
  }

  return {
    async handle(req, remote) {
      try {
        return await route(req, remote);
      } catch (e) {
        d.log(
          `internal error on ${req.method} ${new URL(req.url).pathname}: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
        return fail(500, "internal", "internal error");
      }
    },
    streams: () => openStreams.size,
    closeStreams: () => {
      for (const close of [...openStreams]) close();
    },
  };
}

/** Mint a join token: the hub keeps its hash; the token itself is in the answer only. */
export async function mintJoinToken(
  d: Pick<ServerDeps, "store" | "config" | "version" | "audit" | "log">,
  name: string | null,
  ttlS: number,
  now: number,
  actor: string,
): Promise<
  {
    token: string;
    expiresAt: number;
    name: string | null;
    commands: ReturnType<typeof joinCommands>;
  }
> {
  if (name !== null && !AGENT_ID.test(name)) {
    throw new Error("name: letters, digits, . _ + -, at most 100 characters");
  }
  const token = `fj_${randomB64url(32)}`;
  const expiresAt = now + ttlS * 1000;
  d.store.mintJoinToken(await sha256Hex(enc.encode(token)), name, expiresAt, now);
  d.store.pruneJoinTokens(now - 86_400_000);
  d.audit({ at: now, actor, action: "join-token", name, expiresAt });
  d.log(
    `join token minted${name ? ` for ${name}` : ""} (expires ${
      new Date(expiresAt).toISOString()
    }, by ${actor})`,
  );
  return { token, expiresAt, name, commands: joinCommands(d.config().publicUrl, token, d.version) };
}

/** Helpers for main.ts: the nonce window to prune. */
export const nonceCutoff = (now: number): number => now - NONCE_WINDOW_MS;

export type { AlertsDoc };
