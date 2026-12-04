// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The hub's version: the release's, set by scripts/release.ts like the MCP servers' (one
// `SERVER_VERSION = "…"` per file). `GET /api/monitor/v1/health` reports it, and the install scripts
// the hub serves download the agent of the same release.

export const SERVER_VERSION = "0.2.0";
