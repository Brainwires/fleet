// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// fleet-hub: the hub of Fleet Monitor (docs/monitor.md). Agents push their machine's samples to it
// (signed, docs/contracts/monitor-agent.md); it stores them, rolls them up, evaluates the alert
// rules and serves the machines API Fleet reads plus an admin API (docs/contracts/monitor-api.md).
//
//   fleet-hub serve [--config fleet-hub.json]
//   fleet-hub join-token [--ttl 1h] [--name web-1] [--config …]
//   fleet-hub agents [--config …]
//   fleet-hub revoke <id> [--config …]
//
// This file is the only one that touches the machine directly: it reads the config and the secret
// files, opens the database, binds the port, runs the timers (rollups every minute, retention hourly,
// the alert tick every 10 s, the config check every 5 s), appends the audit log and sends the
// notifications. Everything it wires (server.ts, alerts.ts, channels.ts, config.ts, store.ts,
// rollup.ts) takes its dependencies injected, which is what the tests use.

import { JOIN_TOKEN_DEFAULT_TTL_S, JOIN_TOKEN_MAX_TTL_S } from "../shared/protocol.ts";
import { randomB64url } from "../shared/sign.ts";
import { AlertEngine, type Notification } from "./alerts.ts";
import { deliver } from "./channels.ts";
import { type HubConfig, LiveConfig } from "./config.ts";
import { runRetention, runRollup } from "./rollup.ts";
import { Broadcaster, createHandler, mintJoinToken, nonceCutoff } from "./server.ts";
import { agentAuthStatus, Store } from "./store.ts";
import { SERVER_VERSION } from "./version.ts";

const USAGE = `fleet-hub ${SERVER_VERSION}: the hub of Fleet Monitor

  fleet-hub serve [--config <file>]           run the hub (default config: ./fleet-hub.json if present)
  fleet-hub join-token [--ttl 1h] [--name <id>] [--config <file>]
                                              mint a single-use join token and print the join lines
  fleet-hub agents [--config <file>]          list the enrolled agents
  fleet-hub revoke <id> [--config <file>]     revoke an agent (its next push is refused)
`;

const ROLLUP_MS = 60_000;
const RETENTION_MS = 3_600_000;
const ALERT_TICK_MS = 10_000;
const CONFIG_CHECK_MS = 5_000;
const ADMIN_TOKEN = /^[A-Za-z0-9_-]{32,256}$/;

/** `--key value` and `--key=value` flags plus positionals; a repeated flag is an error. */
export function parseArgs(
  argv: readonly string[],
): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    const value = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (value === undefined) throw new Error(`--${key} needs a value`);
    if (key in flags) throw new Error(`--${key} given twice`);
    flags[key] = value;
  }
  return { positional, flags };
}

/** A duration like `1h`, `30m`, `90s` or plain seconds, as seconds; null when it isn't one. */
export function parseTtl(text: string): number | null {
  const m = /^(\d{1,7})(s|m|h|d)?$/.exec(text.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2] ?? "s";
  return n * (unit === "d" ? 86_400 : unit === "h" ? 3600 : unit === "m" ? 60 : 1);
}

const log = (line: string): void => console.error(`${new Date().toISOString()} ${line}`);

async function readFileOrNull(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch {
    return null;
  }
}

async function mtimeOrNull(path: string): Promise<number | null> {
  try {
    return (await Deno.stat(path)).mtime?.getTime() ?? null;
  } catch {
    return null;
  }
}

/** The config file to use: `--config`, else `fleet-hub.json` in the working directory if present. */
async function configPath(flags: Record<string, string>): Promise<string | null> {
  if (flags.config) return flags.config;
  return (await mtimeOrNull("fleet-hub.json")) === null ? null : "fleet-hub.json";
}

async function openConfig(path: string | null): Promise<LiveConfig> {
  return await LiveConfig.open(
    { path, readFile: readFileOrNull, mtime: mtimeOrNull, log },
    Date.now,
  );
}

/**
 * The database and its WAL files (`-wal`, `-shm`, when present) made 0600: they hold the agents'
 * keys and every sample. Nothing on Windows (no POSIX modes).
 */
export async function restrictDbFiles(path: string, os = Deno.build.os): Promise<void> {
  if (os === "windows") return;
  for (const f of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      await Deno.chmod(f, 0o600);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
  }
}

export async function openStore(cfg: Pick<HubConfig, "dataDir">): Promise<Store> {
  await Deno.mkdir(cfg.dataDir, { recursive: true });
  const path = `${cfg.dataDir.replace(/\/+$/, "")}/hub.db`;
  const store = Store.open(path);
  await restrictDbFiles(path);
  return store;
}

/** The admin token from its file; a new random one (mode 0600) when the file is missing. */
export async function ensureAdminToken(path: string): Promise<void> {
  if ((await readFileOrNull(path)) !== null) return;
  const dir = path.replace(/[\\/][^\\/]*$/, "");
  if (dir && dir !== path) await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(path, `${randomB64url(32)}\n`, { mode: 0o600 });
  try {
    await Deno.chmod(path, 0o600);
  } catch {
    // Windows has no POSIX modes.
  }
  log(`admin token created: ${path}`);
}

function adminTokenReader(path: string): () => Promise<string | null> {
  let cachedMtime = -1;
  let cachedSize = -1;
  let cached: string | null = null;
  return async () => {
    try {
      const st = await Deno.stat(path);
      const mtime = st.mtime?.getTime() ?? -1;
      if (mtime === cachedMtime && st.size === cachedSize) return cached;
      const text = (await Deno.readTextFile(path)).trim();
      cachedMtime = mtime;
      cachedSize = st.size;
      cached = ADMIN_TOKEN.test(text) ? text : null;
      return cached;
    } catch {
      cachedMtime = -1;
      cachedSize = -1;
      cached = null;
      return null;
    }
  };
}

function auditAppender(
  dataDir: string,
): { write: (entry: Record<string, unknown>) => void; flush: () => Promise<void> } {
  const path = `${dataDir.replace(/\/+$/, "")}/audit.jsonl`;
  let chain = Promise.resolve();
  return {
    write: (entry) => {
      const line = `${JSON.stringify(entry)}\n`;
      chain = chain.then(() => Deno.writeTextFile(path, line, { append: true, mode: 0o600 })).catch(
        (
          e,
        ) => log(`audit: can't append to ${path}: ${e instanceof Error ? e.message : String(e)}`),
      );
    },
    flush: () => chain,
  };
}

export interface RunningHub {
  readonly addr: { hostname: string; port: number };
  readonly config: LiveConfig;
  readonly store: Store;
  shutdown(): Promise<void>;
}

export interface StartOptions {
  readonly configPath: string | null;
  /** Override the listen address (tests: 127.0.0.1, port 0). */
  readonly listen?: { hostname: string; port: number };
}

/** Run the hub until `shutdown()`. */
export async function startHub(opts: StartOptions): Promise<RunningHub> {
  const live = await openConfig(opts.configPath);
  const boot = live.bootConfig();
  const cfg0 = live.current();
  const store = await openStore(boot);
  await ensureAdminToken(boot.adminTokenFile);
  const auditSink = auditAppender(boot.dataDir);
  const audit = auditSink.write;
  const readToken = adminTokenReader(boot.adminTokenFile);
  const bus = new Broadcaster();
  const config = () => live.current();

  const notify = (n: Notification): void => {
    const cfg = config();
    for (const name of n.rule.channels) {
      const ch = cfg.channels[name];
      const record = (d: Awaited<ReturnType<typeof deliver>>) =>
        engine.recordDelivery(n.alert.id, d);
      if (!ch) {
        record({ channel: name, ok: false, at: Date.now(), error: "no such channel" });
        continue;
      }
      deliver(name, ch, n, {
        fetch,
        readFile: readFileOrNull,
        connect: (o) => Deno.connect(o),
        startTls: (c, o) => Deno.startTls(c as Deno.TcpConn, o),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        now: Date.now,
        log,
      }).then(record).catch((e) =>
        record({
          channel: name,
          ok: false,
          at: Date.now(),
          error: e instanceof Error ? e.message : String(e),
        })
      );
    }
  };
  const engine = new AlertEngine({
    store,
    rules: () => config().rules,
    now: Date.now,
    notify,
    onChange: () => bus.publish({ event: "alerts", data: engine.document() }),
  });

  const handler = createHandler({
    store,
    config,
    configCheck: () => live.validateFile(Date.now()),
    adminToken: readToken,
    now: Date.now,
    version: SERVER_VERSION,
    audit,
    log,
    alerts: engine,
    bus,
  });

  const guard = (what: string, fn: () => void | Promise<void>) => async () => {
    try {
      await fn();
    } catch (e) {
      log(`${what}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const maintain = guard("rollup", () => {
    const now = Date.now();
    runRollup(store, now);
    store.pruneNonces(nonceCutoff(now));
  });
  const retention = guard("retention", () => {
    const now = Date.now();
    const r = runRetention(store, config().retention, now);
    store.pruneSilences(now - 7 * 86_400_000);
    store.pruneAlerts(now - 90 * 86_400_000);
    log(
      `retention: dropped ${r.rawDropped} raw, ${r.minuteDropped} minute, ${r.hourDropped} hour rows` +
        (r.forSize ? `, ${r.forSize} more for the size ceiling` : "") +
        `; ${Math.round(r.bytes / 1048576)} MB`,
    );
  });
  const listen = opts.listen ?? { hostname: boot.listen.host, port: boot.listen.port };
  let tls: { cert: string; key: string } | null = null;
  if (boot.listen.cert && boot.listen.key) {
    const cert = await readFileOrNull(boot.listen.cert),
      key = await readFileOrNull(boot.listen.key);
    if (cert === null || key === null) {
      store.close();
      throw new Error("listen.cert / listen.key: can't read the files");
    }
    tls = { cert, key };
  } else {
    log("WARNING: serving plain HTTP; put a TLS proxy in front or set listen.cert and listen.key");
  }
  await maintain();
  await retention();
  let server: Deno.HttpServer<Deno.NetAddr>;
  try {
    server = Deno.serve(
      {
        hostname: listen.hostname,
        port: listen.port,
        ...(tls ?? {}),
        onListen: ({ hostname, port }) =>
          log(
            `fleet-hub ${SERVER_VERSION} listening on ${
              tls ? "https" : "http"
            }://${hostname}:${port} (public URL ${cfg0.publicUrl})`,
          ),
      },
      (req, info) =>
        handler.handle(
          req,
          info.remoteAddr.transport === "tcp" ? info.remoteAddr.hostname : "local",
        ),
    );
  } catch (e) {
    store.close();
    throw e;
  }
  const timers = [
    setInterval(maintain, ROLLUP_MS),
    setInterval(retention, RETENTION_MS),
    setInterval(guard("alerts", () => engine.tick(store.agents())), ALERT_TICK_MS),
    setInterval(guard("config", () => live.check(Date.now()).then(() => {})), CONFIG_CHECK_MS),
  ];
  let stopped = false;
  return {
    addr: { hostname: server.addr.hostname, port: server.addr.port },
    config: live,
    store,
    shutdown: async () => {
      if (stopped) return;
      stopped = true;
      for (const t of timers) clearInterval(t);
      handler.closeStreams();
      await server.shutdown();
      await auditSink.flush();
      store.close();
    },
  };
}

async function cmdServe(flags: Record<string, string>): Promise<void> {
  const hub = await startHub({ configPath: await configPath(flags) });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log("shutting down");
    await hub.shutdown();
    Deno.exit(0);
  };
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    try {
      Deno.addSignalListener(sig, () => void stop());
    } catch {
      // not every platform has every signal
    }
  }
}

async function cmdJoinToken(flags: Record<string, string>): Promise<void> {
  const ttlS = flags.ttl === undefined ? JOIN_TOKEN_DEFAULT_TTL_S : parseTtl(flags.ttl);
  if (ttlS === null || ttlS < 60 || ttlS > JOIN_TOKEN_MAX_TTL_S) {
    throw new Error(`--ttl: from 60s to ${JOIN_TOKEN_MAX_TTL_S / 3600}h (like 30m or 2h)`);
  }
  const live = await openConfig(await configPath(flags));
  const cfg = live.current();
  const store = await openStore(cfg);
  const auditSink = auditAppender(cfg.dataDir);
  try {
    const r = await mintJoinToken(
      {
        store,
        config: () => cfg,
        version: SERVER_VERSION,
        audit: auditSink.write,
        log: () => {},
      },
      flags.name ?? null,
      ttlS,
      Date.now(),
      "cli",
    );
    await auditSink.flush();
    console.log(
      `Join token (single use, expires ${new Date(r.expiresAt).toISOString()}${
        r.name ? `, for ${r.name}` : ""
      }):`,
    );
    console.log(`  ${r.token}\n`);
    console.log(`Linux / macOS:\n  ${r.commands.sh}\n`);
    console.log(`Windows (PowerShell, as Administrator):\n  ${r.commands.powershell}\n`);
    console.log(`Docker:\n  ${r.commands.docker}`);
  } finally {
    store.close();
  }
}

async function cmdAgents(flags: Record<string, string>): Promise<void> {
  const live = await openConfig(await configPath(flags));
  const cfg = live.current();
  const store = await openStore(cfg);
  try {
    const now = Date.now();
    const rows = store.agents();
    if (!rows.length) {
      console.log("No agents enrolled. Mint a token with: fleet-hub join-token");
      return;
    }
    console.log(["id".padEnd(32), "last push".padEnd(26), "online".padEnd(8), "version"].join(" "));
    for (const a of rows) {
      const online = agentAuthStatus(a).status === "revoked"
        ? "revoked"
        : now - a.lastAt <= cfg.offlineAfterS * 1000
        ? "yes"
        : "no";
      console.log(
        [
          a.id.padEnd(32),
          new Date(a.lastAt).toISOString().padEnd(26),
          online.padEnd(8),
          a.info?.agentVersion ?? "-",
        ]
          .join(" "),
      );
    }
  } finally {
    store.close();
  }
}

async function cmdRevoke(id: string | undefined, flags: Record<string, string>): Promise<void> {
  if (!id) throw new Error("revoke <id>");
  const live = await openConfig(await configPath(flags));
  const cfg = live.current();
  const store = await openStore(cfg);
  try {
    const now = Date.now();
    if (!store.agent(id)) throw new Error(`no agent named ${id}`);
    if (!store.revoke(id, now)) {
      console.log(`${id} was revoked already`);
      return;
    }
    for (const a of store.firingAlerts()) {
      if (a.host === id) store.resolveAlert(a.id, now, a.value, `${id}: agent revoked`, false);
    }
    const auditSink = auditAppender(cfg.dataDir);
    auditSink.write({ at: now, actor: "cli", action: "revoke", agent: id });
    await auditSink.flush();
    console.log(`${id} revoked; its next push is refused`);
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  try {
    const { positional, flags } = parseArgs(Deno.args);
    const [cmd, ...rest] = positional;
    switch (cmd) {
      case "serve":
        await cmdServe(flags);
        break;
      case "join-token":
        await cmdJoinToken(flags);
        break;
      case "agents":
        await cmdAgents(flags);
        break;
      case "revoke":
        await cmdRevoke(rest[0], flags);
        break;
      case undefined:
      case "help":
      case "--help":
        console.log(USAGE);
        break;
      default:
        console.error(`fleet-hub: unknown command ${cmd}\n\n${USAGE}`);
        Deno.exit(2);
    }
  } catch (e) {
    console.error(`fleet-hub: ${e instanceof Error ? e.message : String(e)}`);
    Deno.exit(1);
  }
}
