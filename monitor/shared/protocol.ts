// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The agent ↔ hub protocol, v1 (docs/contracts/monitor-agent.md): paths, headers, limits and the
// request and answer shapes. Shared by fleet-hub and fleet-agent so neither drifts.

import type { Sample } from "./sample.ts";

export const AGENT_API = "/api/agent/v1";
export const ENROLL_PATH = `${AGENT_API}/enroll`;
export const PUSH_PATH = `${AGENT_API}/push`;

export const HEADER_AGENT = "Fleet-Agent";
export const HEADER_TIME = "Fleet-Time";
export const HEADER_NONCE = "Fleet-Nonce";
export const HEADER_SIGNATURE = "Fleet-Signature";

/** The prefix of every signed string; a new protocol version changes it. */
export const SIGNING_CONTEXT = "fleet-agent-v1";

/** An agent id or name: also the machine id Fleet shows. */
export const AGENT_ID = /^[A-Za-z0-9][\w.+-]{0,99}$/;
/** A join token: `fj_` and 32 random bytes, base64url. */
export const JOIN_TOKEN = /^fj_[A-Za-z0-9_-]{43}$/;

export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_SAMPLES_PER_PUSH = 360;
export const MAX_CLOCK_SKEW_MS = 300_000;
export const NONCE_WINDOW_MS = 600_000;
/** Samples older than this, or ahead of the hub's clock by more than MAX_AHEAD_MS, are dropped. */
export const MAX_SAMPLE_AGE_MS = 3_600_000;
export const MAX_AHEAD_MS = 5_000;
export const JOIN_TOKEN_MAX_TTL_S = 86_400;
export const JOIN_TOKEN_DEFAULT_TTL_S = 3_600;
export const DEFAULT_PUSH_INTERVAL_S = 10;
export const SAMPLE_INTERVAL_S = 10;

/** What the agent says about its machine: on the first push and whenever it changes. */
export interface AgentInfo {
  os: string;
  arch: string;
  cpuModel: string;
  host: string;
  bootAt: number | null;
  agentVersion: string;
}

export interface EnrollRequest {
  token: string;
  /** The raw 32-byte Ed25519 public key, base64url. */
  publicKey: string;
  name: string;
  info: AgentInfo;
}

export interface EnrollAnswer {
  agentId: string;
  name: string;
  pushIntervalS: number;
}

export interface PushRequest {
  info?: AgentInfo;
  samples: Sample[];
}

export interface PushAnswer {
  ok: true;
  pushIntervalS: number;
  accepted: number;
}

export type AgentErrorCode =
  | "invalid"
  | "invalid_token"
  | "name_taken"
  | "unknown_agent"
  | "revoked"
  | "clock_skew"
  | "replay"
  | "bad_signature"
  | "too_large"
  | "rate_limited";

export interface ErrorAnswer {
  ok: false;
  error: AgentErrorCode;
  message: string;
}
