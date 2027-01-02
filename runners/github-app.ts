// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// GitHub App authentication and JIT self-hosted runner config minting for Fleet Runners (M4).
//
// Signs RS256 App JWTs using Web Crypto (zero npm dependencies), exchanges them for 1-hour
// installation tokens with early refresh and concurrent-request deduplication, and mints
// single-use JIT runner configs via `POST /orgs/{org}/actions/runners/generate-jitconfig`.
// Neither the private key, the JWT, the installation token, nor the JIT config is ever logged
// or included in thrown errors.

import { API, REQUEST_TIMEOUT_MS } from "../lib/github.ts";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

/** Minimum GitHub App permissions required by Fleet Runners. */
export const REQUIRED_APP_PERMISSIONS: Readonly<Record<string, "read" | "write">> = {
  organization_self_hosted_runners: "write",
  actions: "read",
  organization_actions_variables: "write",
};

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? TEXT_ENCODER.encode(input) : input;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64Decode(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

function derWrap(tag: number, body: Uint8Array): Uint8Array {
  return new Uint8Array([tag, ...derLength(body.length), ...body]);
}

/**
 * Wrap a PKCS#1 `RSAPrivateKey` DER blob (GitHub's `.pem` download format) inside a PKCS#8
 * `PrivateKeyInfo` envelope so Web Crypto `importKey("pkcs8", ...)` can import it directly.
 */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const rsaOid = new Uint8Array([
    0x30,
    0x0d,
    0x06,
    0x09,
    0x2a,
    0x86,
    0x48,
    0x86,
    0xf7,
    0x0d,
    0x01,
    0x01,
    0x01,
    0x05,
    0x00,
  ]);
  return derWrap(0x30, new Uint8Array([...version, ...rsaOid, ...derWrap(0x04, pkcs1)]));
}

function isPkcs8(derBytes: Uint8Array): boolean {
  if (derBytes.length < 4 || derBytes[0] !== 0x30) {
    throw new Error("GitHub App private key is not valid DER");
  }
  let i = 1;
  i += (derBytes[i] & 0x80) ? 1 + (derBytes[i] & 0x7f) : 1;
  if (i >= derBytes.length || derBytes[i] !== 0x02) {
    throw new Error("GitHub App private key is not valid DER");
  }
  i += 2 + derBytes[i + 1];
  return derBytes[i] === 0x30;
}

function parseAppKeyDer(raw: string): Uint8Array {
  let text = raw.trim();
  if (!text) throw new Error("GitHub App private key is empty");

  // Support hex-encoded PEM (e.g. macOS Keychain `security -w` multiline encoding).
  if (!text.includes("-----BEGIN") && /^[0-9a-f]+$/i.test(text) && text.length % 2 === 0) {
    const pairs = text.match(/../g) ?? [];
    text = TEXT_DECODER.decode(new Uint8Array(pairs.map((h) => Number.parseInt(h, 16)))).trim();
  }

  // Support single-line base64-encoded PEM or raw DER.
  if (!text.includes("-----BEGIN")) {
    let decoded: Uint8Array;
    try {
      decoded = base64Decode(text);
    } catch {
      throw new Error("GitHub App private key must be PEM, base64, or hex");
    }
    const asText = TEXT_DECODER.decode(decoded);
    if (!asText.includes("-----BEGIN")) return decoded;
    text = asText.trim();
  }

  const match = text.match(
    /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END (RSA )?PRIVATE KEY-----/,
  );
  if (!match) {
    throw new Error("GitHub App private key PEM is not an RSA private key");
  }
  return base64Decode(match[2]);
}

/**
 * Import a GitHub App private key as an RS256 Web Crypto signing key.
 * Accepts PKCS#1 PEM (`RSA PRIVATE KEY`), PKCS#8 PEM (`PRIVATE KEY`), base64, or hex.
 */
export async function importGitHubAppKey(rawKey: string): Promise<CryptoKey> {
  const derBytes = parseAppKeyDer(rawKey);
  const pkcs8 = isPkcs8(derBytes) ? derBytes : pkcs1ToPkcs8(derBytes);
  return await crypto.subtle.importKey(
    "pkcs8",
    new Uint8Array(pkcs8),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

/** Sign an RS256 GitHub App JWT (`iat = now - 60s` for clock skew, `exp = now + 9m`). */
export async function signGitHubAppJwt(
  key: CryptoKey,
  appId: number,
  nowMs = Date.now(),
): Promise<string> {
  if (!Number.isInteger(appId) || appId <= 0) {
    throw new Error(`Invalid GitHub App ID: ${appId}`);
  }
  const nowSec = Math.floor(nowMs / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: String(appId) }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, TEXT_ENCODER.encode(signingInput)),
  );
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

/** Options for {@linkcode createGitHubAppAuth}. */
export interface GitHubAppAuthOptions {
  readonly appId: number;
  readonly installationId: number;
  readonly privateKey: string;
  readonly apiBaseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** Refresh cached installation tokens this many ms before expiry (default 10 min). */
  readonly refreshBeforeMs?: number;
  readonly timeoutMs?: number;
}

/** Cached, auto-refreshing GitHub App installation token provider. */
export interface GitHubAppAuth {
  readonly appId: number;
  readonly installationId: number;
  getToken(): Promise<string>;
  invalidate(): void;
}

function redactGitHubTokens(text: string): string {
  return text.replace(/gh[a-z]_[A-Za-z0-9_]+/g, "<redacted>").slice(0, 240);
}

/** Create a GitHub App installation token manager with early refresh and in-flight dedup. */
export function createGitHubAppAuth(opts: GitHubAppAuthOptions): GitHubAppAuth {
  if (!Number.isInteger(opts.appId) || opts.appId <= 0) {
    throw new Error(`Invalid GitHub App ID: ${opts.appId}`);
  }
  if (!Number.isInteger(opts.installationId) || opts.installationId <= 0) {
    throw new Error(`Invalid GitHub App installation ID: ${opts.installationId}`);
  }
  const api = (opts.apiBaseUrl ?? API).replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? (() => Date.now());
  const refreshBeforeMs = opts.refreshBeforeMs ?? 600_000;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;

  let keyPromise: Promise<CryptoKey> | null = null;
  let cached: { token: string; expiresAtMs: number } | null = null;
  let inflight: Promise<string> | null = null;

  const mint = async (): Promise<string> => {
    keyPromise ??= importGitHubAppKey(opts.privateKey);
    const jwt = await signGitHubAppJwt(await keyPromise, opts.appId, now());
    const resp = await doFetch(`${api}/app/installations/${opts.installationId}/access_tokens`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        authorization: `Bearer ${jwt}`,
        "user-agent": "fleet-runners",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.status !== 201) {
      const body = redactGitHubTokens(await resp.text().catch(() => ""));
      throw new Error(
        `GitHub App ${opts.appId} installation ${opts.installationId} token failed (${resp.status}): ${body}`,
      );
    }
    const json = await resp.json() as { token?: unknown; expires_at?: unknown };
    const expiresAtMs = Date.parse(String(json.expires_at ?? ""));
    if (typeof json.token !== "string" || !json.token || !Number.isFinite(expiresAtMs)) {
      throw new Error(`GitHub App ${opts.appId}: invalid access_tokens response`);
    }
    cached = { token: json.token, expiresAtMs };
    return json.token;
  };

  return {
    appId: opts.appId,
    installationId: opts.installationId,
    getToken(): Promise<string> {
      if (cached && now() < cached.expiresAtMs - refreshBeforeMs) {
        return Promise.resolve(cached.token);
      }
      inflight ??= mint().finally(() => {
        inflight = null;
      });
      return inflight;
    },
    invalidate(): void {
      cached = null;
    },
  };
}

/** Parameters for minting a single-use GitHub Actions JIT runner config. */
export interface MintJitConfigOptions {
  readonly org: string;
  readonly name: string;
  readonly runnerGroupId: number;
  readonly labels: readonly string[];
  readonly workFolder?: string;
  readonly apiBaseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

/** Result of `POST /orgs/{org}/actions/runners/generate-jitconfig`. */
export interface MintedJitConfig {
  readonly runnerId: number;
  readonly name: string;
  readonly encodedJitConfig: string;
}

/**
 * Mint a single-use JIT runner configuration for an organization runner group.
 * Automatically retries once if GitHub returns 401 by invalidating and refreshing the App token.
 */
export async function mintJitRunnerConfig(
  auth: GitHubAppAuth,
  opts: MintJitConfigOptions,
): Promise<MintedJitConfig> {
  const org = opts.org.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(org)) {
    throw new Error(`Invalid GitHub organization name: "${opts.org}"`);
  }
  const name = opts.name.trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) {
    throw new Error(`Invalid runner name: "${opts.name}"`);
  }
  if (!Number.isInteger(opts.runnerGroupId) || opts.runnerGroupId <= 0) {
    throw new Error(`Invalid runnerGroupId: ${opts.runnerGroupId}`);
  }
  if (opts.labels.length === 0 || opts.labels.some((l) => !l.trim())) {
    throw new Error("At least one non-empty runner label is required");
  }

  const api = (opts.apiBaseUrl ?? API).replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const payload = JSON.stringify({
    name,
    runner_group_id: opts.runnerGroupId,
    labels: [...opts.labels],
    work_folder: opts.workFolder ?? "_work",
  });

  const callOnce = async (token: string): Promise<Response> =>
    await doFetch(`${api}/orgs/${encodeURIComponent(org)}/actions/runners/generate-jitconfig`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "fleet-runners",
      },
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });

  let resp = await callOnce(await auth.getToken());
  if (resp.status === 401) {
    auth.invalidate();
    resp = await callOnce(await auth.getToken());
  }

  if (resp.status !== 201) {
    const body = redactGitHubTokens(await resp.text().catch(() => ""));
    throw new Error(`generate-jitconfig for ${org}/${name} failed (${resp.status}): ${body}`);
  }

  const json = await resp.json() as {
    runner?: { id?: unknown; name?: unknown };
    encoded_jit_config?: unknown;
  };
  if (
    typeof json.encoded_jit_config !== "string" ||
    !json.encoded_jit_config ||
    typeof json.runner?.id !== "number"
  ) {
    throw new Error(`generate-jitconfig for ${org}/${name}: malformed response`);
  }

  return {
    runnerId: json.runner.id,
    name: typeof json.runner.name === "string" ? json.runner.name : name,
    encodedJitConfig: json.encoded_jit_config,
  };
}
