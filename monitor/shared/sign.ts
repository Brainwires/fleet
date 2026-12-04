// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Request signing for the agent ↔ hub protocol, v1. The agent signs every request after enroll with
// its Ed25519 key; the hub verifies the signature against the key stored at enroll, then the clock
// and the nonce (the hub's replay window is its own business, see NONCE_WINDOW_MS). The signed
// string binds the method, the path, the time, a nonce and the body's SHA-256, so a captured
// request can't be replayed, retargeted or altered.

import {
  HEADER_AGENT,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIME,
  MAX_CLOCK_SKEW_MS,
  SIGNING_CONTEXT,
} from "./protocol.ts";

const ED25519 = { name: "Ed25519" } as const;
const enc = new TextEncoder();

export function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decodes base64url (no padding needed); null for anything that isn't. */
export function fromB64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export function randomB64url(bytes: number): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The exact string that is signed. `path` is the URL's pathname, without the query. */
export async function signingString(
  method: string,
  path: string,
  time: number,
  nonce: string,
  body: Uint8Array,
): Promise<Uint8Array> {
  const lines = [SIGNING_CONTEXT, method.toUpperCase(), path, String(time), nonce];
  return enc.encode(`${lines.join("\n")}\n${await sha256Hex(body)}`);
}

export interface AgentKeys {
  privateKey: CryptoKey;
  /** The raw 32-byte public key, base64url: what enroll sends. */
  publicKey: string;
  /** PKCS8, base64url: what the agent stores (mode 0600). */
  privatePkcs8: string;
}

export async function generateAgentKeys(): Promise<AgentKeys> {
  const pair = await crypto.subtle.generateKey(ED25519, true, ["sign", "verify"]) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  return { privateKey: pair.privateKey, publicKey: b64url(raw), privatePkcs8: b64url(pkcs8) };
}

/** The agent's stored private key back as a signing key; null when it isn't one. */
export async function importPrivateKey(pkcs8: string): Promise<CryptoKey | null> {
  const bytes = fromB64url(pkcs8);
  if (!bytes) return null;
  try {
    return await crypto.subtle.importKey("pkcs8", bytes as BufferSource, ED25519, false, ["sign"]);
  } catch {
    return null;
  }
}

/** A public key from enroll as a verifying key; null unless it is exactly 32 bytes of Ed25519. */
export async function importPublicKey(raw: string): Promise<CryptoKey | null> {
  const bytes = fromB64url(raw);
  if (!bytes || bytes.length !== 32) return null;
  try {
    return await crypto.subtle.importKey("raw", bytes as BufferSource, ED25519, false, ["verify"]);
  } catch {
    return null;
  }
}

/** The four headers of a signed request. */
export async function signRequest(
  agentId: string,
  key: CryptoKey,
  method: string,
  path: string,
  body: Uint8Array,
  now = Date.now(),
): Promise<Record<string, string>> {
  const nonce = randomB64url(16);
  const msg = await signingString(method, path, now, nonce, body);
  const sig = new Uint8Array(await crypto.subtle.sign(ED25519, key, msg as BufferSource));
  return {
    [HEADER_AGENT]: agentId,
    [HEADER_TIME]: String(now),
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: b64url(sig),
  };
}

export interface SignedParts {
  agentId: string;
  time: number;
  nonce: string;
  signature: Uint8Array;
}

/** The signed headers of a request, or why they are unusable (missing or malformed). */
export function signedParts(headers: Headers): SignedParts | null {
  const agentId = headers.get(HEADER_AGENT) ?? "";
  const timeText = headers.get(HEADER_TIME) ?? "";
  const nonce = headers.get(HEADER_NONCE) ?? "";
  const signature = fromB64url(headers.get(HEADER_SIGNATURE) ?? "");
  if (!agentId || !/^\d{1,16}$/.test(timeText) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) {
    return null;
  }
  if (!signature || signature.length !== 64) return null;
  return { agentId, time: Number(timeText), nonce, signature };
}

export type VerifyResult = "ok" | "clock_skew" | "bad_signature";

/**
 * Checks the clock and the signature of a request whose parts came from `signedParts`. The caller
 * looked up the agent's key and checks the nonce against its replay window afterwards (only a
 * request that verifies may burn a nonce).
 */
export async function verifyRequest(
  key: CryptoKey,
  parts: SignedParts,
  method: string,
  path: string,
  body: Uint8Array,
  now = Date.now(),
): Promise<VerifyResult> {
  if (Math.abs(now - parts.time) > MAX_CLOCK_SKEW_MS) return "clock_skew";
  const msg = await signingString(method, path, parts.time, parts.nonce, body);
  const ok = await crypto.subtle.verify(
    ED25519,
    key,
    parts.signature as BufferSource,
    msg as BufferSource,
  );
  return ok ? "ok" : "bad_signature";
}
