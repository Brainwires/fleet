// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// The runners API client (settings `integrations.runners`; the contract is
// docs/contracts/runners-api.md, admin API v1): the HTTP transport beside the runner scheduler's
// exec helpers and files. When the settings name a runners service it wins; otherwise the exec paths
// run as before. Every answer comes back as the same result types the exec paths produce (a helper
// run's `JsonRun` with the helper's exit code, a parsed pool-state document, launcher logs), so the
// guardrails, dialogs and parsers above are shared and unchanged.
//
// The admin token is read from its file for each request and never kept, logged or shown. Errors are
// JSON `{error: {code, message, details?}}`; each code maps 1:1 to the exit code the helper gives
// for the same refusal (API_ERRORS). A request that never got an answer (no token, unreachable,
// timed out, not JSON) is exit -1, the helper's "could not be started".

import type { JsonRun } from "./deno-config.ts";
import type { RunnerLogView } from "./deno-logs.ts";
import {
  currentPoolStarts,
  parsePoolState,
  type PoolStart,
  type PoolStateDoc,
} from "./pool-state.ts";
import { redactLine } from "./redact.ts";
import { type LauncherLog, parseLauncherName } from "./runner-logs.ts";
import { expandHome, type RunnersIntegration } from "./settings.ts";

/** Every path of the admin API v1 starts with this. */
export const API_PREFIX = "/api/v1";
/** Who acts: sent on every request, required on every change, written to the service's audit. */
export const ACTOR_HEADER = "Fleet-Actor";
/** An actor name (a login, `fleet-<user>`, …). */
export const ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
/** A request without an answer by then is abandoned (exit -1). */
export const DEFAULT_TIMEOUT_MS = 30_000;
/** The admin token file's content: 32 to 256 characters of `A-Z a-z 0-9 _ -`. */
export const API_TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;
/** The most of a response body Fleet reads. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

/**
 * The error codes of the API and the helper exit code each one stands for (the same refusal, the
 * same words on the page). `status` is the HTTP status the service answers with.
 */
export const API_ERRORS = [
  { code: "invalid", status: 400, exit: 2 },
  { code: "unauthorized", status: 401, exit: 9 },
  { code: "caller_refused", status: 403, exit: 9 },
  { code: "not_found", status: 404, exit: 2 },
  { code: "stale_generation", status: 409, exit: 3 },
  { code: "locked", status: 423, exit: 8 },
  { code: "internal", status: 500, exit: 1 },
  { code: "rollback_failed", status: 500, exit: 7 },
  { code: "rolled_back", status: 502, exit: 6 },
] as const;
export type ApiErrorCode = typeof API_ERRORS[number]["code"];

/** Client-side failures (no answer to map): all exit -1. */
export type TransportErrorCode = "no_token" | "unreachable" | "timeout" | "bad_response";

/** The helper exit code an error code stands for (unknown codes: by status, else 1). */
export function exitCodeFor(code: string, status: number): number {
  const byCode = API_ERRORS.find((e) => e.code === code);
  if (byCode) return byCode.exit;
  if (status === 0) return -1;
  const byStatus = API_ERRORS.find((e) => e.status === status);
  return byStatus ? byStatus.exit : 1;
}

/** The error code and HTTP status for a helper exit code (what a service wrapping a helper answers). */
export function errorForExit(exit: number): { code: ApiErrorCode; status: number } | null {
  if (exit === 0) return null;
  const e = API_ERRORS.find((x) =>
    x.exit === exit && x.code !== "unauthorized" &&
    x.code !== "not_found"
  );
  return e ? { code: e.code, status: e.status } : { code: "internal", status: 500 };
}

/** One request to the API. */
export interface ApiRequest {
  readonly method: "GET" | "POST";
  /** The path after the origin, `/api/v1/…`, with its query. */
  readonly path: string;
  readonly body?: unknown;
  /** Sent as {@linkcode ACTOR_HEADER}. */
  readonly actor?: string;
}

/** The error an answer carried, or the transport's. */
export interface ApiError {
  readonly code: ApiErrorCode | TransportErrorCode | string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** An answer: discriminated on `error` (`null` on success, {@linkcode ApiError} on failure). */
export type ApiResponse =
  | {
    readonly status: number;
    readonly json: unknown;
    readonly error: null;
  }
  | {
    readonly status: number;
    readonly json: unknown;
    readonly error: ApiError;
  };

/** The client. */
export interface RunnersClient {
  request(req: ApiRequest): Promise<ApiResponse>;
}

/** What the client needs. */
export interface RunnersClientOptions {
  /** The service's origin (no path). */
  readonly url: string;
  /** The admin token, read now (never kept), or why not. */
  readonly token: () => Promise<{ token: string } | { error: string }>;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

const obj = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {};
// deno-lint-ignore no-control-regex
const clean = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);

/** An answer's error object, from a JSON body `{error: {code, message, details?}}`. */
function errorOf(status: number, json: unknown): ApiError {
  const e = obj(obj(json).error);
  const code = typeof e.code === "string" && /^[a-z_]{1,40}$/.test(e.code)
    ? e.code
    : API_ERRORS.find((x) => x.status === status)?.code ?? "internal";
  const message = typeof e.message === "string" ? clean(e.message, 300) : `HTTP ${status}`;
  const details = obj(e.details);
  return { code, message, ...(Object.keys(details).length ? { details } : {}) };
}

/** The client over `fetch`: bearer token, actor header, JSON both ways, a timeout. */
export function createRunnersClient(o: RunnersClientOptions): RunnersClient {
  const doFetch = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const origin = o.url.replace(/\/$/, "");
  return {
    async request(req) {
      const t = await o.token();
      if ("error" in t) {
        return { status: 0, json: null, error: { code: "no_token", message: t.error } };
      }
      const headers: Record<string, string> = {
        authorization: `Bearer ${t.token}`,
        accept: "application/json",
      };
      if (req.actor && ACTOR_RE.test(req.actor)) headers[ACTOR_HEADER] = req.actor;
      let body: string | undefined;
      if (req.method === "POST") {
        headers["content-type"] = "application/json";
        body = JSON.stringify(req.body ?? {});
      }
      const signal = AbortSignal.timeout(timeoutMs);
      let res: Response;
      try {
        res = await doFetch(`${origin}${req.path}`, { method: req.method, headers, body, signal });
      } catch (err) {
        const timedOut = signal.aborted ||
          (err instanceof DOMException && err.name === "TimeoutError");
        return {
          status: 0,
          json: null,
          error: timedOut
            ? { code: "timeout", message: `The runners service didn't answer in ${timeoutMs} ms.` }
            : { code: "unreachable", message: "The runners service can't be reached." },
        };
      }
      let json: unknown = null;
      try {
        const text = await res.text();
        json = text.length > MAX_RESPONSE_BYTES ? null : text ? JSON.parse(text) : null;
      } catch (err) {
        const timedOut = signal.aborted ||
          (err instanceof DOMException && err.name === "TimeoutError");
        if (timedOut) {
          return {
            status: 0,
            json: null,
            error: {
              code: "timeout",
              message: `The runners service didn't answer in ${timeoutMs} ms.`,
            },
          };
        }
        json = null;
      }
      if (res.ok) {
        return json === null
          ? {
            status: res.status,
            json,
            error: { code: "bad_response", message: "The runners service's answer isn't JSON." },
          }
          : { status: res.status, json, error: null };
      }
      return { status: res.status, json, error: errorOf(res.status, json) };
    },
  };
}

/** The admin token from its file, or why not (never the token in a message). */
export async function readRunnersToken(
  i: RunnersIntegration,
  home: string | null,
  readFile: (path: string) => Promise<string | null>,
): Promise<{ token: string } | { error: string }> {
  const path = expandHome(i.tokenFile, home);
  if (!path) return { error: "The runners service's token file has no usable path." };
  const text = await readFile(path);
  if (text === null) return { error: "The runners service's token file can't be read." };
  const token = text.trim();
  return API_TOKEN_RE.test(token)
    ? { token }
    : { error: "The runners service's token file doesn't hold a token." };
}

/**
 * An answer as a helper run: exit 0 and the body on success; on an error the helper's exit code for
 * it and the helper's own error shape (`{ok: false, error, message, …details}`), so the code that
 * reads helper output (messages, `errors`, `warnings`, `generation`) reads it unchanged.
 */
export function toJsonRun(r: ApiResponse): JsonRun {
  if (!r.error) return { code: 0, json: r.json, err: "" };
  const code = r.status === 0 || r.error.code === "bad_response"
    ? -1
    : exitCodeFor(r.error.code, r.status);
  return {
    code,
    json: { ...(r.error.details ?? {}), ok: false, error: r.error.code, message: r.error.message },
    err: r.error.message,
  };
}

/** The answer a translator gives for argv the API has no request for. */
const NOT_OFFERED: JsonRun = {
  code: 2,
  json: { ok: false, error: "invalid", message: "not offered by the runners API" },
  err: "not offered by the runners API",
};

/**
 * A helper-shaped runner over the API: each `(argv, stdin)` the exec path would run is translated
 * to its request (`translate`, pure: lib/runner-config.ts, lib/routing-runner.ts) and the answer
 * comes back as the helper's would.
 */
export function apiRunner(
  client: RunnersClient,
  translate: (args: readonly string[], input?: string) => ApiRequest | null,
): (args: readonly string[], input?: string) => Promise<JsonRun> {
  return async (args, input) => {
    const req = translate(args, input);
    return req ? toJsonRun(await client.request(req)) : NOT_OFFERED;
  };
}

/** A helper argv, read back: its verb, the verb's operand, valued flags and switches. */
export interface Argv {
  readonly verb: string;
  readonly operand: string | null;
  readonly values: ReadonlyMap<string, readonly string[]>;
  readonly switches: ReadonlySet<string>;
}

/** Flags that take a value in the helpers' argv. */
const VALUED = new Set(["--generation", "--actor", "--set", "--limit"]);
/** Verbs that take an operand (a change id). */
const WITH_OPERAND = new Set(["--revert", "--status"]);

/** Read a helper argv (as lib/runner-config.ts and lib/routing-runner.ts build it). */
export function parseArgv(args: readonly string[]): Argv | null {
  const verb = args[0];
  if (!verb || !verb.startsWith("--")) return null;
  let i = 1;
  let operand: string | null = null;
  if (WITH_OPERAND.has(verb)) {
    operand = args[1] ?? null;
    if (operand === null) return null;
    i = 2;
  }
  const values = new Map<string, string[]>();
  const switches = new Set<string>();
  for (; i < args.length; i++) {
    const a = args[i];
    if (VALUED.has(a)) {
      const v = args[++i];
      if (v === undefined) return null;
      values.set(a, [...(values.get(a) ?? []), v]);
    } else if (a.startsWith("--")) switches.add(a);
    else return null;
  }
  return { verb, operand, values, switches };
}

/** A helper's stdin without Fleet's caller token line (`--token-stdin`: the bearer token replaces it). */
export function stdinBody(argv: Argv, input: string | undefined): string {
  const text = input ?? "";
  if (!argv.switches.has("--token-stdin")) return text;
  const nl = text.indexOf("\n");
  return nl === -1 ? "" : text.slice(nl + 1);
}

/** `?limit=N` from `--limit N`. */
export function limitQuery(argv: Argv): string {
  const n = Number(argv.values.get("--limit")?.[0]);
  return Number.isInteger(n) && n > 0 && n <= 100 ? `?limit=${n}` : "";
}

// ---- pool state ----

/** `GET /api/v1/state`: the pool-state document (schemas/pool-state.v1.schema.json), parsed. */
export async function fetchPoolState(client: RunnersClient): Promise<PoolStateDoc | null> {
  const r = await client.request({ method: "GET", path: `${API_PREFIX}/state` });
  return r.error ? null : parsePoolState(r.json);
}

/** Each pool's start state while current, from the API (none when it can't be read). */
export function poolStartsReader(
  client: RunnersClient,
): (now: number) => Promise<Readonly<Record<string, PoolStart>>> {
  return async (now) => currentPoolStarts(await fetchPoolState(client), now);
}

// ---- launcher logs ----

const num = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) ? v : null;
const strOrNull = (v: unknown, max: number): string | null =>
  typeof v === "string" ? clean(v, max) : null;
/** A pool name in a path segment. */
export const POOL_SEGMENT = /^[\w.+-]{1,100}$/;

/** One launcher log entry from the API, or `null`. */
export function parseApiLauncherLog(raw: unknown, pool: string): LauncherLog | null {
  const o = obj(raw);
  const file = typeof o.file === "string" ? o.file : "";
  const n = parseLauncherName(file);
  if (!n || n.pool !== pool || /[\\/:*?"<>|\0]/.test(file)) return null;
  return {
    file,
    pool: n.pool,
    slot: n.slot,
    startedAt: n.epoch * 1000,
    modifiedAt: num(o.modifiedAt),
    size: num(o.size),
    rc: num(o.rc),
    durationMs: num(o.durationMs),
    diskBeforeGb: num(o.diskBeforeGb),
    diskAfterGb: num(o.diskAfterGb),
    jobName: strOrNull(o.jobName, 200),
    jobResult: strOrNull(o.jobResult, 40),
    jobId: num(o.jobId),
    runId: num(o.runId),
    repo: strOrNull(o.repo, 140),
    runner: strOrNull(o.runner, 200),
  };
}

/** `GET /api/v1/logs/{pool}`: the pool's launcher logs (newest first), or `null` when unreadable. */
export async function fetchLauncherLogs(
  client: RunnersClient,
  pool: string,
): Promise<LauncherLog[] | null> {
  if (!POOL_SEGMENT.test(pool)) return null;
  const r = await client.request({
    method: "GET",
    path: `${API_PREFIX}/logs/${encodeURIComponent(pool)}`,
  });
  if (r.error) return null;
  const logs = obj(r.json).logs;
  if (!Array.isArray(logs)) return null;
  return logs.slice(0, 200).map((x) => parseApiLauncherLog(x, pool)).filter((x): x is LauncherLog =>
    x !== null
  );
}

/**
 * `GET /api/v1/logs/{pool}/{slot}/{job}` (the launch's epoch): one launcher log's tail, or the lines
 * after / before an offset, for the viewer; lines redacted again here. `null` when `file` isn't one
 * of the pool's launcher logs or the service has none.
 */
export async function fetchRunnerLog(
  client: RunnersClient,
  pool: string,
  file: string,
  opts: { after?: number; before?: number } = {},
): Promise<RunnerLogView | null> {
  const n = parseLauncherName(file);
  if (!n || n.pool !== pool || !POOL_SEGMENT.test(pool)) return null;
  const q = typeof opts.after === "number" && opts.after >= 0
    ? `?after=${Math.floor(opts.after)}`
    : typeof opts.before === "number" && opts.before > 0
    ? `?before=${Math.floor(opts.before)}`
    : "";
  const r = await client.request({
    method: "GET",
    path: `${API_PREFIX}/logs/${encodeURIComponent(pool)}/${n.slot}/${n.epoch}${q}`,
  });
  if (r.error) return null;
  const o = obj(r.json);
  if (!Array.isArray(o.lines)) return null;
  const at = (v: unknown) => (num(v) ?? 0);
  return {
    kind: "runner",
    title: file,
    lines: o.lines.slice(0, 20_000).filter((l): l is string => typeof l === "string").map(
      redactLine,
    ),
    truncated: o.truncated === true,
    start: at(o.start),
    end: at(o.end),
    size: at(o.size),
    live: o.live === true,
    file,
  };
}
