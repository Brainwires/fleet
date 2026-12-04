// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Test helpers for fleet-hub: a hub over an in-memory database with an injected clock and recorded
// notifications, audit lines and log lines; an agent enrolled through the real enroll endpoint with
// real Ed25519 keys; signed pushes; samples. No network, no files, no real time.

import { ENROLL_PATH, PUSH_PATH } from "../monitor/shared/protocol.ts";
import { type AgentKeys, generateAgentKeys, signRequest } from "../monitor/shared/sign.ts";
import type { Sample } from "../monitor/shared/sample.ts";
import { AlertEngine, type Notification } from "../monitor/hub/alerts.ts";
import { DEFAULT_CONFIG, type HubConfig, type Rule } from "../monitor/hub/config.ts";
import {
  Broadcaster,
  createHandler,
  type HubHandler,
  mintJoinToken,
} from "../monitor/hub/server.ts";
import { Store } from "../monitor/hub/store.ts";

/** The tests' "now": 2026-12-04T12:00:00Z. */
export const T0 = Date.parse("2026-12-04T12:00:00Z");
export const ORIGIN = "http://hub.example.com";
export const ADMIN_TOKEN = "a".repeat(43);

export interface TestHub {
  store: Store;
  handler: HubHandler;
  engine: AlertEngine;
  bus: Broadcaster;
  config: HubConfig;
  notifications: Notification[];
  audit: Record<string, unknown>[];
  logs: string[];
  /** The clock; set `hub.now` to move it. */
  now: number;
  adminToken: string | null;
  /** A request to the handler from `remote`. */
  request(
    method: string,
    path: string,
    init?: RequestInit & { remote?: string },
  ): Promise<Response>;
  /** A request with the admin bearer. */
  admin(method: string, path: string, body?: unknown): Promise<Response>;
  mint(name?: string | null, ttlS?: number): Promise<string>;
  close(): void;
}

export function makeHub(overrides: Partial<HubConfig> = {}, rules?: Rule[]): TestHub {
  const store = Store.open(":memory:");
  const config: HubConfig = {
    ...DEFAULT_CONFIG,
    publicUrl: ORIGIN,
    ...overrides,
    rules: rules ?? overrides.rules ?? DEFAULT_CONFIG.rules,
  };
  const bus = new Broadcaster();
  const notifications: Notification[] = [];
  const audit: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const hub = {
    store,
    bus,
    config,
    notifications,
    audit,
    logs,
    now: T0,
    adminToken: ADMIN_TOKEN as string | null,
  } as TestHub;
  const engine = new AlertEngine({
    store,
    rules: () => hub.config.rules,
    now: () => hub.now,
    notify: (n) => notifications.push(n),
    onChange: () => bus.publish({ event: "alerts", data: engine.document() }),
  });
  hub.engine = engine;
  hub.handler = createHandler({
    store,
    config: () => hub.config,
    configCheck: () => Promise.resolve({ ok: true, path: null, errors: [], at: hub.now }),
    adminToken: () => Promise.resolve(hub.adminToken),
    now: () => hub.now,
    version: "0.0.0-test",
    audit: (e) => audit.push(e),
    log: (l) => logs.push(l),
    alerts: engine,
    bus,
    streamResendMs: 3_600_000,
  });
  hub.request = (method, path, init = {}) => {
    const { remote, ...rest } = init;
    return hub.handler.handle(
      new Request(`${ORIGIN}${path}`, { method, ...rest }),
      remote ?? "203.0.113.7",
    );
  };
  hub.admin = (method, path, body) =>
    hub.request(method, path, {
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  hub.mint = async (name = null, ttlS = 3600) =>
    (await mintJoinToken(
      {
        store,
        config: () => hub.config,
        version: "0.0.0-test",
        audit: (e) => audit.push(e),
        log: () => {},
      },
      name,
      ttlS,
      hub.now,
      "test",
    )).token;
  hub.close = () => store.close();
  return hub;
}

export const INFO = {
  os: "Linux 6.1",
  arch: "x86_64",
  cpuModel: "Example CPU",
  host: "web-1",
  bootAt: T0 - 86_400_000,
  agentVersion: "0.0.0-test",
};

/** A sample at `t` with sensible numbers; override what a test cares about. */
export function sample(t: number, over: Partial<Sample> = {}): Sample {
  return {
    t,
    cpu: { pct: 12.5, cores: [10, 15], load: [0.5, 0.4, 0.3] },
    mem: { totalMb: 16384, usedMb: 8192, availMb: 8192, pressure: null },
    swap: { usedMb: 0, totalMb: 2048 },
    disk: [{ name: "root", mount: "/", totalGb: 100, freeGb: 40 }],
    net: { rxBps: 1000, txBps: 500 },
    temps: [{ name: "cpu", c: 55 }],
    gpu: null,
    ...over,
  };
}

export interface TestAgent {
  id: string;
  keys: AgentKeys;
}

/** Enroll `name` through the endpoint; the token comes from the hub unless given. */
export async function enroll(hub: TestHub, name: string, token?: string): Promise<TestAgent> {
  const keys = await generateAgentKeys();
  const res = await hub.request("POST", ENROLL_PATH, {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: token ?? await hub.mint(),
      publicKey: keys.publicKey,
      name,
      info: { ...INFO, host: name },
    }),
  });
  if (res.status !== 200) throw new Error(`enroll ${name}: ${res.status} ${await res.text()}`);
  const body = await res.json();
  return { id: body.agentId, keys };
}

/** A signed request from `agent`, with the headers optionally altered after signing. */
export async function signed(
  hub: TestHub,
  agent: TestAgent,
  body: unknown,
  opts: { path?: string; time?: number; alter?: (h: Record<string, string>) => void } = {},
): Promise<Response> {
  const path = opts.path ?? PUSH_PATH;
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const headers = await signRequest(
    agent.id,
    agent.keys.privateKey,
    "POST",
    path,
    bytes,
    opts.time ?? hub.now,
  );
  opts.alter?.(headers);
  return await hub.request("POST", path, {
    headers: { ...headers, "content-type": "application/json" },
    body: bytes,
  });
}

/** Push samples and expect 200; the answer. */
export async function push(
  hub: TestHub,
  agent: TestAgent,
  samples: Sample[],
): Promise<{ accepted: number }> {
  const res = await signed(hub, agent, { samples });
  if (res.status !== 200) throw new Error(`push: ${res.status} ${await res.text()}`);
  return await res.json();
}

/** Read `n` SSE frames from a stream response, then cancel it. */
export async function readFrames(
  res: Response,
  n: number,
): Promise<{ event: string; data: unknown }[]> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const frames: { event: string; data: unknown }[] = [];
  while (frames.length < n) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    for (;;) {
      const end = buf.indexOf("\n\n");
      if (end < 0) break;
      const block = buf.slice(0, end);
      buf = buf.slice(end + 2);
      let event = "message", data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      frames.push({ event, data: JSON.parse(data) });
    }
  }
  await reader.cancel();
  return frames.slice(0, n);
}
