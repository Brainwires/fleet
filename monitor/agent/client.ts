// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The agent's side of the agent ↔ hub protocol v1 (docs/contracts/monitor-agent.md):
// - the transport rule: `https://`, or `http://` only to localhost / 127.0.0.1 / ::1 unless
//   `--allow-http` was given at join (it is stored in the state);
// - `join`: a new Ed25519 key, the state written (0600) before enroll so a folder that can't be
//   written fails before the single-use token is spent, `POST /enroll`, the state written again;
// - the push loop's parts: the sample buffer (at most 1 h, the oldest dropped; replayed in order,
//   ≤ 360 samples and ≤ 1 MiB a request), signed `POST /push`, the agent info on the first push and
//   whenever it changes, exponential backoff 5 s → 5 min with jitter on failure, and the stop on a
//   `401 revoked` / `unknown_agent` (the agent never re-enrolls by itself; a new `join` rewrites the
//   state, which `run` notices and resumes with).
// The clock, the randomness and `fetch` are injected; nothing here sleeps.

import {
  type AgentErrorCode,
  type AgentInfo,
  DEFAULT_PUSH_INTERVAL_S,
  ENROLL_PATH,
  type EnrollAnswer,
  type EnrollRequest,
  MAX_BODY_BYTES,
  MAX_SAMPLE_AGE_MS,
  MAX_SAMPLES_PER_PUSH,
  PUSH_PATH,
  type PushAnswer,
  type PushRequest,
} from "../shared/protocol.ts";
import type { Sample } from "../shared/sample.ts";
import { generateAgentKeys, importPrivateKey, signRequest } from "../shared/sign.ts";
import type { EnrolledAgentState, PendingAgentState, PushResult } from "./state.ts";

// ---- transport ----

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** The hub URL as its origin (no path, no trailing slash), or why it can't be used. */
export function checkHubUrl(
  hub: string,
  allowHttp: boolean,
): { url: string } | { error: string } {
  let u: URL;
  try {
    u = new URL(hub);
  } catch {
    return { error: `--hub isn't a URL: ${hub}` };
  }
  if (u.username || u.password) return { error: "--hub must not carry a user or password" };
  if (u.search || u.hash || /[?#]/.test(hub)) {
    return { error: "--hub must not carry a query or fragment" };
  }
  // The signature covers the request's path, so the hub is served at an origin root.
  if (u.pathname !== "/") {
    return { error: `--hub must be the hub's origin, with no path (got ${u.pathname})` };
  }
  if (u.protocol === "http:") {
    if (!LOCAL_HOSTS.has(u.hostname) && !allowHttp) {
      return {
        error:
          `refusing plain http to ${u.hostname}: the hub must be https:// (or give --allow-http at join, ` +
          "for a hub behind a trusted network only)",
      };
    }
  } else if (u.protocol !== "https:") {
    return { error: `--hub must be https:// (got ${u.protocol})` };
  }
  return { url: u.origin };
}

/** An endpoint of the hub and the path that gets signed (the URL's pathname). */
export function endpoint(hub: string, path: string): { url: string; path: string } {
  const url = `${hub.replace(/\/+$/, "")}${path}`;
  return { url, path: new URL(url).pathname };
}

// ---- errors ----

export interface HubError {
  status: number | null;
  error: AgentErrorCode | "network" | "http";
  message: string;
}

async function hubError(res: Response): Promise<HubError> {
  let code: HubError["error"] = "http";
  let message = `${res.status} ${res.statusText}`.trim();
  try {
    const v = await res.json();
    if (v && typeof v.error === "string") code = v.error as AgentErrorCode;
    if (v && typeof v.message === "string") message = v.message;
  } catch {
    // Not JSON: the status line is the message.
  }
  return { status: res.status, error: code, message };
}

const enc = new TextEncoder();

// ---- join ----

export interface JoinDeps {
  fetch: typeof fetch;
  now(): number;
  /**
   * Stages the pending identity to a sibling path (0600) before enroll so an unwritable folder
   * fails before the single-use token is spent, without overwriting an existing enrolled state.
   */
  stagePending?(s: PendingAgentState): Promise<void>;
  /** Commits the enrolled state file atomically (0600) after hub enrollment succeeds. */
  saveState(s: EnrolledAgentState): Promise<void>;
  /** Best-effort cleanup of the staged pending file when enrollment fails. */
  discardPending?(): Promise<void>;
}

export interface JoinOptions {
  hub: string;
  token: string;
  name: string;
  info: AgentInfo;
  allowHttp: boolean;
}

/** Joins the hub: the enrolled state, or the hub's (or the network's) error. */
export async function join(d: JoinDeps, o: JoinOptions): Promise<EnrolledAgentState | HubError> {
  const hub = checkHubUrl(o.hub, o.allowHttp);
  if ("error" in hub) return { status: null, error: "invalid", message: hub.error };
  const keys = await generateAgentKeys();
  const pending: PendingAgentState = {
    v: 1,
    status: "pending-enroll",
    agentId: o.name,
    hub: hub.url,
    privateKey: keys.privatePkcs8,
    publicKey: keys.publicKey,
    allowHttp: o.allowHttp,
    enrolled: false,
    joinedAt: d.now(),
  };
  await d.stagePending?.(pending);
  const body: EnrollRequest = {
    token: o.token,
    publicKey: keys.publicKey,
    name: o.name,
    info: o.info,
  };
  let res: Response;
  try {
    res = await d.fetch(endpoint(hub.url, ENROLL_PATH).url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
    });
  } catch (e) {
    await d.discardPending?.().catch(() => {});
    return { status: null, error: "network", message: (e as Error).message };
  }
  if (!res.ok) {
    await d.discardPending?.().catch(() => {});
    return await hubError(res);
  }
  const a = await res.json() as EnrollAnswer;
  const done: EnrolledAgentState = {
    ...pending,
    status: "enrolled",
    agentId: a.agentId ?? o.name,
    enrolled: true,
  };
  await d.saveState(done);
  return done;
}

// ---- buffer ----

/** Samples waiting to be pushed: oldest first, nothing older than 1 h. */
export class SampleBuffer {
  #items: Sample[] = [];
  dropped = 0;
  constructor(private readonly maxAgeMs = MAX_SAMPLE_AGE_MS) {}

  add(s: Sample, now: number): void {
    this.#items.push(s);
    this.prune(now);
  }

  /** Drops what is older than the cap (the hub would drop it anyway). */
  prune(now: number): void {
    const keepFrom = now - this.maxAgeMs;
    let i = 0;
    while (i < this.#items.length && this.#items[i].t < keepFrom) i++;
    if (i) {
      this.#items.splice(0, i);
      this.dropped += i;
    }
  }

  /** The oldest `n` samples, without removing them. */
  peek(n: number): Sample[] {
    return this.#items.slice(0, n);
  }

  /** Removes the oldest `n` (after the hub took them). */
  shift(n: number): void {
    this.#items.splice(0, n);
  }

  get size(): number {
    return this.#items.length;
  }
}

// ---- backoff ----

export const BACKOFF_MIN_MS = 5_000;
export const BACKOFF_MAX_MS = 300_000;

/** The wait after the `failures`-th failure in a row: 5 s doubling to 5 min, ±20 % jitter. */
export function backoffMs(failures: number, random: () => number): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.max(0, failures - 1));
  const jittered = base * (0.8 + 0.4 * random());
  return Math.round(Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, jittered)));
}

// ---- push ----

export interface PusherDeps {
  fetch: typeof fetch;
  now(): number;
  random(): number;
  log(message: string): void;
  /** Called after every attempt with the agent's status. */
  onStatus?(s: { lastPush: PushResult; buffered: number; stopped: string | null }): void;
}

/** 401 errors after which pushing stops until the agent joins again. */
export const FATAL_ERRORS = new Set(["revoked", "unknown_agent"]);

/** A JSON push body within MAX_BODY_BYTES: as many of the oldest samples as fit. */
export function pushBody(
  samples: Sample[],
  info: AgentInfo | undefined,
): { body: Uint8Array; count: number } {
  let n = Math.min(samples.length, MAX_SAMPLES_PER_PUSH);
  for (;;) {
    const req: PushRequest = info ? { info, samples: samples.slice(0, n) } : {
      samples: samples.slice(0, n),
    };
    const body = enc.encode(JSON.stringify(req));
    if (body.length <= MAX_BODY_BYTES || n <= 1) return { body, count: n };
    n = Math.max(1, Math.floor(n / 2));
  }
}

export type PusherPhase =
  | {
    readonly status: "active";
    readonly failures: number;
    readonly nextPushAt: number;
    readonly inFlight: boolean;
  }
  | {
    readonly status: "stopped";
    readonly reason: string;
    readonly at: number;
  };

/**
 * Pushes the buffer to the hub. `tick()` is called by the run loop (every second or so): it does
 * nothing until the next push is due (`pushIntervalS` after a success, the backoff after a failure).
 */
export class Pusher {
  readonly buffer = new SampleBuffer();
  pushIntervalS = DEFAULT_PUSH_INTERVAL_S;
  lastPush: PushResult | null = null;
  #phase: PusherPhase = { status: "active", failures: 0, nextPushAt: 0, inFlight: false };
  #info: AgentInfo | null = null;
  #sentInfo: string | null = null;
  #key: CryptoKey | null = null;

  constructor(private readonly state: EnrolledAgentState, private readonly d: PusherDeps) {}

  get phase(): PusherPhase {
    return this.#phase;
  }

  get failures(): number {
    return this.#phase.status === "active" ? this.#phase.failures : 0;
  }

  get nextAt(): number {
    return this.#phase.status === "active" ? this.#phase.nextPushAt : Infinity;
  }

  get stopped(): string | null {
    return this.#phase.status === "stopped" ? this.#phase.reason : null;
  }

  /** The current agent info: sent with the next push when it differs from what the hub has. */
  setInfo(info: AgentInfo): void {
    this.#info = info;
  }

  add(s: Sample): void {
    if (this.#phase.status !== "active") return;
    this.buffer.add(s, this.d.now());
  }

  /** Pushes when due; answers whether a push was attempted. */
  async tick(): Promise<boolean> {
    if (
      this.#phase.status !== "active" || this.#phase.inFlight ||
      this.d.now() < this.#phase.nextPushAt
    ) {
      return false;
    }
    await this.pushNow();
    return true;
  }

  /** One push attempt of the oldest buffered samples (nothing while empty, stopped, or in flight). */
  async pushNow(): Promise<PushResult | null> {
    if (this.#phase.status !== "active" || this.#phase.inFlight) return null;
    this.#phase = { ...this.#phase, inFlight: true };
    try {
      const now = this.d.now();
      this.buffer.prune(now);
      const infoText = this.#info ? JSON.stringify(this.#info) : null;
      const sendInfo = infoText !== null && infoText !== this.#sentInfo;
      if (!this.buffer.size) {
        this.#phase = { ...this.#phase, nextPushAt: now + 1_000, inFlight: false };
        return null;
      }
      if (!this.#key) {
        this.#key = await importPrivateKey(this.state.privateKey);
        if (!this.#key) {
          return this.#stop("the state file's private key can't be read; join again");
        }
      }
      const { body, count } = pushBody(
        this.buffer.peek(MAX_SAMPLES_PER_PUSH),
        sendInfo ? this.#info! : undefined,
      );
      const ep = endpoint(this.state.hub, PUSH_PATH);
      const headers = await signRequest(this.state.agentId, this.#key, "POST", ep.path, body, now);
      let res: Response;
      try {
        res = await this.d.fetch(ep.url, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: body as BodyInit,
          redirect: "error",
        });
      } catch (e) {
        return this.#failed({ status: null, error: "network", message: (e as Error).message });
      }
      if (res.ok) {
        let a: Partial<PushAnswer> = {};
        try {
          a = await res.json();
        } catch {
          // A 200 without a body: the samples were taken.
        }
        this.buffer.shift(count);
        if (sendInfo) this.#sentInfo = infoText;
        const iv = Number(a.pushIntervalS);
        if (Number.isFinite(iv) && iv > 0) this.pushIntervalS = Math.min(3600, Math.max(1, iv));
        // More waiting (after an outage): go again at once, else at the hub's interval.
        this.#phase = {
          status: "active",
          failures: 0,
          nextPushAt: this.buffer.size ? now : now + this.pushIntervalS * 1000,
          inFlight: false,
        };
        return this.#report({
          at: now,
          ok: true,
          status: res.status,
          accepted: a.accepted ?? count,
        });
      }
      const err = await hubError(res);
      if (res.status === 401 && FATAL_ERRORS.has(err.error)) {
        return this.#stop(`the hub answered ${err.error}: ${err.message}`, err);
      }
      if (res.status === 400 || res.status === 413) {
        // The hub will never take this batch: drop it rather than stall the buffer behind it.
        this.buffer.shift(count);
        this.d.log(`push rejected (${res.status} ${err.error}): ${count} samples dropped`);
      }
      return this.#failed(err);
    } finally {
      if (this.#phase.status === "active" && this.#phase.inFlight) {
        this.#phase = { ...this.#phase, inFlight: false };
      }
    }
  }

  #failed(err: HubError): PushResult {
    const failures = (this.#phase.status === "active" ? this.#phase.failures : 0) + 1;
    const wait = backoffMs(failures, this.d.random);
    const at = this.d.now();
    this.#phase = { status: "active", failures, nextPushAt: at + wait, inFlight: false };
    this.d.log(
      `push failed (${err.status ?? "no answer"} ${err.error}: ${err.message}); ` +
        `${this.buffer.size} buffered, retrying in ${Math.round(wait / 1000)} s`,
    );
    return this.#report({
      at,
      ok: false,
      status: err.status,
      error: `${err.error}: ${err.message}`,
    });
  }

  #stop(why: string, err?: HubError): PushResult {
    const at = this.d.now();
    this.#phase = { status: "stopped", reason: why, at };
    this.d.log(`pushing stopped: ${why}. Run \`fleet-agent join\` again to rejoin.`);
    return this.#report({
      at,
      ok: false,
      status: err?.status ?? null,
      error: err ? `${err.error}: ${err.message}` : why,
    });
  }

  #report(r: PushResult): PushResult {
    this.lastPush = r;
    this.d.onStatus?.({ lastPush: r, buffered: this.buffer.size, stopped: this.stopped });
    return r;
  }
}
