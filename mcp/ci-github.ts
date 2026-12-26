// The `ci` server's GitHub access: GETs and job-log downloads through Fleet's own client
// (lib/github.ts: ETags, a 20 s deadline per request, rate-limit back-off, log redirects only to
// GitHub's log hosts and without the token), plus a POST that returns the answer's body (a
// workflow_dispatch with `return_run_details` answers the new run's id). The token comes from
// GH_TOKEN / GITHUB_TOKEN when granted, else the GitHub CLI (`gh auth token`); it lives only in the
// clients' closures and is never logged, returned or put in an error.

import { ghToken } from "../lib/deno-host.ts";
import {
  API,
  BACKOFF_CEILING_MS,
  BACKOFF_FIRST_MS,
  BACKOFF_MAX_MS,
  createGitHubClient,
  type DownloadResult,
  type GitHubClient,
  GitHubError,
  REQUEST_TIMEOUT_MS,
} from "../lib/github.ts";

export { GitHubError };

/** How long an unauthenticated token probe stays cached before re-checking for a token. */
export const UNAUTHENTICATED_TTL_MS = 60_000;

/** Explicit token-acquisition state for `ciGitHub`. */
export type CiAuthCache =
  | { readonly status: "unloaded" }
  | { readonly status: "loading"; readonly promise: Promise<void> }
  | { readonly status: "authenticated"; readonly token: string; readonly client: GitHubClient }
  | {
    readonly status: "unauthenticated";
    readonly checkedAt: number;
    readonly client: GitHubClient;
  };

/** What the tools need from GitHub (tests stub it). */
export interface CiGitHub {
  /** GET an API path; rejects with a GitHubError (`not-found` for 404). */
  get<T>(path: string, signal?: AbortSignal): Promise<T>;
  /** POST an API path under /repos/; resolves the status and the JSON body (or `null`). */
  post(
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: unknown }>;
  /** A job's log (its end past `maxBytes`). */
  log(path: string, maxBytes: number, signal?: AbortSignal): Promise<DownloadResult>;
  /** The last rate limit seen (`null` until a request). */
  rate(): { remaining: number; limit: number; resetAt: number } | null;
}

/** The token: GH_TOKEN / GITHUB_TOKEN when this process may read them, else `gh auth token`. */
async function findToken(): Promise<string | null> {
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) {
    try {
      if (Deno.permissions.querySync({ name: "env", variable: name }).state !== "granted") continue;
      const v = Deno.env.get(name)?.trim();
      if (v && /^[A-Za-z0-9_]{20,255}$/.test(v)) return v;
    } catch {
      // Not readable: the next source.
    }
  }
  return await ghToken();
}

/** A POST under the deadline; a network failure or the deadline as a GitHubError. */
async function postRaw(
  doFetch: typeof fetch,
  path: string,
  token: string | null,
  body: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "content-type": "application/json",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    return await doFetch(API + path, {
      method: "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
  } catch (err) {
    if (deadline.aborted) throw new GitHubError("timed out", 0, "timeout");
    throw new GitHubError(`network: ${err instanceof Error ? err.name : "error"}`, 0, "network");
  }
}

/** A response's JSON body, or `null` (none, or not JSON). */
async function jsonOf(res: Response): Promise<unknown> {
  try {
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function parseRetryAfterMs(header: string | null, now: number): number | null {
  if (!header) return null;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

function isPostRateLimited(h: Headers, message: string): boolean {
  if (h.has("retry-after") || h.get("x-ratelimit-remaining") === "0") return true;
  return /rate limit|secondary rate|abuse detection/i.test(message);
}

/** The live adapter over `fetch` (tests pass a fake one). */
export function ciGitHub(
  options: {
    token?: () => Promise<string | null>;
    fetch?: typeof fetch;
    now?: () => number;
    unauthTtlMs?: number;
  } = {},
): CiGitHub {
  const doFetch = options.fetch ?? fetch;
  const getToken = options.token ?? findToken;
  const now = options.now ?? Date.now;
  const unauthTtlMs = options.unauthTtlMs ?? UNAUTHENTICATED_TTL_MS;
  let auth: CiAuthCache = { status: "unloaded" };
  let postRate: { remaining: number; limit: number; resetAt: number } | null = null;
  let postRateAt = 0;
  let postBackoffUntil: number | null = null;
  let postBackoffFailures = 0;

  const ready = async (): Promise<{
    client: GitHubClient;
    token: string | null;
    authenticated: boolean;
  }> => {
    for (;;) {
      if (auth.status === "authenticated") {
        return { client: auth.client, token: auth.token, authenticated: true };
      }
      if (auth.status === "unauthenticated" && now() - auth.checkedAt < unauthTtlMs) {
        return { client: auth.client, token: null, authenticated: false };
      }
      if (auth.status === "loading") {
        await auth.promise;
        continue;
      }
      const p = getToken().catch(() => null).then((t) => {
        if (t) {
          auth = {
            status: "authenticated",
            token: t,
            client: createGitHubClient({ token: t, fetch: doFetch, now, timeoutMs: 15_000 }),
          };
        } else {
          auth = {
            status: "unauthenticated",
            checkedAt: now(),
            client: createGitHubClient({ token: null, fetch: doFetch, now, timeoutMs: 15_000 }),
          };
        }
      });
      auth = { status: "loading", promise: p };
      await p;
    }
  };

  const resetOnError = (err: unknown, authenticated: boolean): never => {
    if (err instanceof GitHubError) {
      if (
        err.kind === "auth" ||
        (!authenticated && (err.status === 401 || err.status === 403 || err.status === 404))
      ) {
        auth = { status: "unloaded" };
      }
    }
    throw err;
  };

  const readPostRate = (h: Headers) => {
    const remaining = Number(h.get("x-ratelimit-remaining"));
    const limit = Number(h.get("x-ratelimit-limit"));
    const reset = Number(h.get("x-ratelimit-reset"));
    if (h.has("x-ratelimit-remaining") && Number.isFinite(remaining) && Number.isFinite(limit)) {
      postRate = { remaining, limit, resetAt: Number.isFinite(reset) ? reset * 1000 : 0 };
      postRateAt = now();
    }
  };

  const recordPostBackoff = (h: Headers, status: number, path: string): GitHubError => {
    const t = now();
    const retryAfter = parseRetryAfterMs(h.get("retry-after"), t);
    const reset = Number(h.get("x-ratelimit-reset"));
    let until: number;
    if (retryAfter !== null) {
      until = t + retryAfter;
    } else if (h.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset) && reset > 0) {
      until = reset * 1000;
    } else {
      until = t + Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** postBackoffFailures);
    }
    postBackoffFailures++;
    postBackoffUntil = Math.min(Math.max(until, t + 1000), t + BACKOFF_CEILING_MS);
    return new GitHubError(
      `rate limited (${status}) on ${path}; retrying after ${
        new Date(postBackoffUntil).toISOString()
      }`,
      status,
      "backoff",
    );
  };

  const checkBackoff = (client: GitHubClient) => {
    const t = now();
    const until = Math.max(client.backoffUntil() ?? 0, postBackoffUntil ?? 0);
    if (until > t) throw new GitHubError("backing off", 0, "backoff");
  };

  return {
    async get<T>(path: string, signal?: AbortSignal): Promise<T> {
      const { client: c, authenticated } = await ready();
      checkBackoff(c);
      const res = await c.get<T>(path, { signal }).catch((e) => resetOnError(e, authenticated));
      postBackoffUntil = null;
      postBackoffFailures = 0;
      return res.body;
    },
    async post(path, body, signal) {
      if (!path.startsWith("/repos/")) throw new GitHubError("refusing that path", 0, "http");
      const { client: c, token: t, authenticated } = await ready();
      checkBackoff(c);
      const res = await postRaw(doFetch, path, t, body, signal);
      readPostRate(res.headers);
      const json = await jsonOf(res);
      if (res.status === 401) {
        resetOnError(new GitHubError("the token was refused (401)", 401, "auth"), authenticated);
      }
      const msg = (json as { message?: unknown } | null)?.message;
      const msgText = typeof msg === "string" ? msg : "";
      if (res.status === 429 || (res.status === 403 && isPostRateLimited(res.headers, msgText))) {
        throw recordPostBackoff(res.headers, res.status, path);
      }
      if (!res.ok) {
        const detail = msgText ? `: ${msgText.slice(0, 200)}` : "";
        const err = new GitHubError(`HTTP ${res.status}${detail}`, res.status, "http");
        resetOnError(err, authenticated);
      }
      postBackoffUntil = null;
      postBackoffFailures = 0;
      return { status: res.status, body: json };
    },
    async log(path, maxBytes, signal) {
      const { client: c, authenticated } = await ready();
      checkBackoff(c);
      return await c.downloadLog(path, { signal, maxBytes }).catch((e) =>
        resetOnError(e, authenticated)
      );
    },
    rate: () => {
      const cRate = auth.status === "authenticated" || auth.status === "unauthenticated"
        ? auth.client.rate()
        : null;
      const pRate = postRate && (postRate.resetAt === 0 || postRate.resetAt > now())
        ? postRate
        : null;
      if (cRate && pRate) {
        return postRateAt > 0 && pRate.remaining <= cRate.remaining ? pRate : cRate;
      }
      return pRate ?? cRate;
    },
  };
}
