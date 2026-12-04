// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The e2e's checks, run in a container on the compose network by monitor/e2e/run.sh:
//
//   check.ts mint <name>   mint a join token for <name> through the admin API; prints the token
//   check.ts verify        both agents in /api/telemetry/machines (≤ 60 s), their history non-empty,
//                          a disk rule at 1 % with webhook + Slack channels written to the hub's
//                          config (live reload), the firing alert delivered to both with a valid
//                          HMAC, acked through the admin API, then the rule raised to 100 % and
//                          the resolve delivered
//
// Env: E2E_HUB (the hub's URL), E2E_RECEIVER (the receiver's), E2E_ADMIN_TOKEN_FILE, E2E_CONFIG
// (the hub's config file, as mounted here), E2E_AGENTS (comma-separated agent ids). Exits 1 on the
// first failed check.

const HUB = Deno.env.get("E2E_HUB") ?? "http://hub:8790";
const RECEIVER = Deno.env.get("E2E_RECEIVER") ?? "http://receiver:8080";
const TOKEN_FILE = Deno.env.get("E2E_ADMIN_TOKEN_FILE") ?? "/hubdata/fleet-hub-data/admin-token";
const CONFIG = Deno.env.get("E2E_CONFIG") ?? "/work/fleet-hub.json";
const AGENTS = (Deno.env.get("E2E_AGENTS") ?? "e2e-plain,e2e-host").split(",");
const RULE = "disk-e2e";

const started = Date.now();
const log = (m: string) =>
  console.error(`[check +${((Date.now() - started) / 1000).toFixed(1)}s] ${m}`);

function fail(m: string): never {
  log(`FAIL: ${m}`);
  Deno.exit(1);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls `fn` every second until it answers a value (not undefined) or `seconds` pass. */
async function waitFor<T>(what: string, seconds: number, fn: () => Promise<T | undefined>) {
  const until = Date.now() + seconds * 1000;
  let last = "";
  for (;;) {
    try {
      const v = await fn();
      if (v !== undefined) return v;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    if (Date.now() > until) {
      fail(`timed out after ${seconds}s waiting for ${what}${last ? ` (${last})` : ""}`);
    }
    await sleep(1000);
  }
}

async function adminToken(): Promise<string> {
  return await waitFor("the admin token", 30, async () => {
    const t = (await Deno.readTextFile(TOKEN_FILE)).trim();
    return t || undefined;
  });
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${HUB}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${await adminToken()}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

interface Delivery {
  channel: string;
  ok: boolean;
  at: number;
  error?: string;
}
interface Alert {
  id: number;
  rule: string;
  host: string;
  key: string;
  state: string;
  ackedBy: string | null;
  deliveries: Delivery[];
}
interface Received {
  path: string;
  at: number;
  body: { event?: string; alert?: { id: number; rule: string; key: string }; text?: string };
  signatureValid: boolean | null;
}

async function received(): Promise<Received[]> {
  const res = await fetch(`${RECEIVER}/records`);
  if (!res.ok) throw new Error(`receiver: ${res.status}`);
  return ((await res.json()) as { records: Received[] }).records;
}

/** The hub's config with the e2e's disk rule at `value` %. */
function config(value: number): string {
  return JSON.stringify(
    {
      publicUrl: HUB,
      offlineAfterS: 60,
      channels: {
        hook: {
          type: "webhook",
          url: `${RECEIVER}/webhook`,
          secretFile: "/etc/fleet-hub/hook-secret",
        },
        slack: { type: "slack", urlFile: "/etc/fleet-hub/slack-url" },
      },
      rules: [{
        id: RULE,
        kind: "threshold",
        metric: "disk.usedPct",
        op: ">",
        value,
        forS: 0,
        hosts: ["e2e-*"],
        severity: "warning",
        channels: ["hook", "slack"],
      }],
    },
    null,
    2,
  ) + "\n";
}

async function writeConfig(value: number): Promise<void> {
  // In place (no rename), so the hub sees the same file with a new mtime.
  await Deno.writeTextFile(CONFIG, config(value));
  await waitFor(`the hub to load the rule at ${value} %`, 30, async () => {
    const check = await api<{ ok: boolean; errors: string[] }>(
      "GET",
      "/api/monitor/v1/config/check",
    );
    if (!check.ok) fail(`the hub refused the config: ${check.errors.join("; ")}`);
    const { rules } = await api<{ rules: { id: string; value?: number }[] }>(
      "GET",
      "/api/monitor/v1/rules",
    );
    return rules.some((r) => r.id === RULE && r.value === value) ? true : undefined;
  });
  log(`config: ${RULE} at ${value} % is in force`);
}

async function mint(name: string): Promise<void> {
  await waitFor("the hub's health", 60, async () => {
    const r = await fetch(`${HUB}/api/monitor/v1/health`);
    return r.ok ? await r.json() : undefined;
  });
  const r = await api<{ token: string; commands: { docker: string } }>(
    "POST",
    "/api/monitor/v1/join-tokens",
    { ttlS: 600, name },
  );
  if (!/^fj_[A-Za-z0-9_-]{43}$/.test(r.token)) fail(`not a join token: ${r.token}`);
  if (!r.commands.docker.includes("ghcr.io/brainwires/fleet-agent:")) {
    fail("the join lines lack the Docker one");
  }
  console.log(r.token);
}

interface Machine {
  id: string;
  online: boolean;
  info: { os: string; arch: string; cpuModel: string; host: string } | null;
  latest: {
    cpu: { pct: number | null; load: number[] | null };
    mem: { totalMb: number; usedMb: number } | null;
    disk: { mount: string; totalGb: number; freeGb: number }[];
  } | null;
}

async function verify(): Promise<void> {
  // 1. Both agents push.
  const machines = await waitFor("both agents in /api/telemetry/machines", 60, async () => {
    const doc = await api<{ machines: Machine[] }>("GET", "/api/telemetry/machines");
    const ours = AGENTS.map((id) => doc.machines.find((m) => m.id === id));
    return ours.every((m) => m?.online && m.latest) ? ours as Machine[] : undefined;
  });
  for (const m of machines) {
    log(
      `machine ${m.id}: ${m.info?.os} ${m.info?.arch}, cpu "${m.info?.cpuModel}", disks ${
        m.latest?.disk.map((d) => d.mount).join(" ") || "(none)"
      }`,
    );
    if (!m.info?.cpuModel) fail(`${m.id}: empty cpuModel`);
    // The probes read: /proc (memory, load), df (at least one disk).
    if (!m.latest?.mem) fail(`${m.id}: no memory reading (can the agent read /proc?)`);
    if (!m.latest.cpu.load) fail(`${m.id}: no load reading (can the agent read /proc?)`);
    if (!m.latest.disk.length) fail(`${m.id}: no disk`);
    const files = m.latest?.disk.filter((d) => /^\/etc\/|\.sh$/.test(d.mount)) ?? [];
    if (files.length) {
      fail(`${m.id}: file bind mounts reported as disks: ${files.map((d) => d.mount)}`);
    }
  }

  // 2. History.
  for (const id of AGENTS) {
    const h = await waitFor(`${id}'s history`, 30, async () => {
      const r = await api<{ t: number[] }>(
        "GET",
        `/api/telemetry/history?host=${encodeURIComponent(id)}&range=1h`,
      );
      return r.t.length > 0 ? r : undefined;
    });
    log(`history ${id}: ${h.t.length} point(s)`);
  }

  // 3. A disk rule that fires at once.
  await writeConfig(1);

  // 4. Firing, delivered to the webhook (valid HMAC) and Slack.
  const alert = await waitFor("a firing alert delivered to both channels", 90, async () => {
    const { alerts } = await api<{ alerts: Alert[] }>(
      "GET",
      "/api/monitor/v1/alerts?state=firing",
    );
    const recs = await received();
    const bad = recs.filter((r) => r.signatureValid === false);
    if (bad.length) fail(`the receiver got ${bad.length} webhook POST(s) with a bad signature`);
    for (const a of alerts.filter((x) => x.rule === RULE)) {
      const ok = (ch: string) => a.deliveries.some((d) => d.channel === ch && d.ok);
      const hook = recs.some((r) =>
        r.path === "/webhook" && r.signatureValid === true && r.body.event === "firing" &&
        r.body.alert?.id === a.id
      );
      const slack = recs.some((r) => r.path === "/slack" && typeof r.body.text === "string");
      if (ok("hook") && ok("slack") && hook && slack) return a;
    }
    return undefined;
  });
  log(`alert ${alert.id} (${alert.key}) firing; delivered to hook (HMAC valid) and slack`);

  // 5. Ack.
  const acked = await api<{ ok: boolean; alert: Alert }>(
    "POST",
    `/api/monitor/v1/alerts/${alert.id}/ack`,
    { by: "e2e" },
  );
  if (!acked.ok || acked.alert.ackedBy !== "e2e") fail(`ack: ${JSON.stringify(acked)}`);
  log(`alert ${alert.id} acked by e2e`);

  // 6. Resolve: the rule raised out of reach; false for the 60 s hysteresis, then resolved.
  await writeConfig(100);
  await waitFor(`alert ${alert.id}'s resolve delivered`, 150, async () => {
    const recs = await received();
    const hook = recs.some((r) =>
      r.path === "/webhook" && r.signatureValid === true && r.body.event === "resolved" &&
      r.body.alert?.id === alert.id
    );
    if (!hook) return undefined;
    const { alerts } = await api<{ alerts: Alert[] }>("GET", "/api/monitor/v1/alerts?state=all");
    const a = alerts.find((x) => x.id === alert.id);
    return a?.state === "resolved" ? a : undefined;
  });
  log(`alert ${alert.id} resolved; the resolve was delivered`);
  log("PASS");
}

const [cmd, arg] = Deno.args;
if (cmd === "mint" && arg) await mint(arg);
else if (cmd === "verify") await verify();
else {
  console.error("usage: check.ts mint <name> | verify");
  Deno.exit(2);
}
