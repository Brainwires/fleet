// lib/agent-files.ts
var JOURNAL_MAX_BYTES = 5 * 1024 * 1024;
var APP_ID = "dev.brainwires.fleet";
var STREAM_TOKEN_FILE = "fleet-stream-token";
var STREAM_STATE_FILE = "fleet-stream.json";
var DEFAULT_STREAM_PORT = 8790;

// lib/stream-format.ts
var GLYPH = {
  ok: "\u2713",
  bad: "\u2715",
  warn: "\u25B2",
  info: "\u2022",
  muted: "\u2298"
};
function clean(text, max = 400) {
  const t = String(text ?? "").replace(/[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}\u2026` : t;
}
function clock(iso) {
  const m = /T(\d\d:\d\d:\d\d)/.exec(iso);
  return m ? `${m[1]}Z` : clean(iso, 30);
}
function formatLine(m) {
  switch (m.type) {
    case "event": {
      const where = [
        m.repo ? clean(m.repo, 140) : "",
        [
          m.workflow,
          m.job
        ].filter((x) => x).map((x) => clean(x, 120)).join(" / ")
      ].filter((x) => x).join(" \xB7 ");
      const tags = [
        m.untrusted ? "[untrusted]" : "",
        m.backfill ? "[while closed]" : "",
        m.user ? "[you]" : "",
        m.owner ? `[owner ${clean(m.owner, 64)}]` : ""
      ].filter((x) => x).join(" ");
      return [
        `#${m.seq}`,
        clock(m.at),
        GLYPH[m.sev] ?? "\u2022",
        clean(m.kind, 20),
        tags,
        `${where}:`,
        clean(m.text),
        m.url ? clean(m.url, 300) : ""
      ].filter((x) => x).join(" ");
    }
    case "status": {
      const pools = m.pools.map((p) => `${clean(p.id, 40)} ${clean(p.state, 20)} ${p.busy}/${p.slots ?? "-"} q${p.queued}`).join(", ");
      return [
        "\xB7 status",
        clock(m.at),
        `running=${m.running}`,
        `queued=${m.queued}`,
        `severity=${clean(m.severity, 20)}`,
        `hooks=${clean(m.hooks, 20)}`,
        ...m.poll_ok ? [] : [
          "poll=failing"
        ],
        ...m.auth === "needs-token" || m.auth === "invalid" ? [
          `auth=${clean(m.auth, 20)}`
        ] : [],
        ...pools ? [
          `pools: ${pools}`
        ] : []
      ].join(" ");
    }
    case "hooks":
      return `${GLYPH[m.sev] ?? "\u2022"} hooks ${clock(m.at)} webhooks ${clean(m.state, 20)} (was ${clean(m.previous, 20)})`;
    case "hello":
      return `# connected to Fleet (last_seq ${m.last_seq}, status every ${m.heartbeat_s} s)`;
    case "dropped":
      return `! dropped ${m.count} message${m.count === 1 ? "" : "s"} (client lagging)${m.first_seq !== null ? `: events ${m.first_seq}..${m.last_seq}; reconnect with since_seq=${m.first_seq - 1}` : ""}`;
    case "gap":
      return `! events ${m.from_seq}..${m.to_seq} are no longer kept`;
    default:
      return clean(JSON.stringify(m));
  }
}
function isWireMessage(v) {
  if (typeof v !== "object" || v === null) return false;
  const t = v.type;
  return t === "event" || t === "status" || t === "hooks" || t === "hello" || t === "dropped" || t === "gap";
}

// lib/repo-glob.ts
function repoMatches(filter, repo) {
  const f = filter.toLowerCase();
  const r = repo.toLowerCase();
  return r === f || r.endsWith(`/${f}`);
}
var globCache = /* @__PURE__ */ new Map();
function repoGlob(pattern, repo) {
  if (!repo) return false;
  if (!/[*?]/.test(pattern)) return repoMatches(pattern, repo);
  let re = globCache.get(pattern);
  if (!re) {
    const body = pattern.toLowerCase().split("").map((c) => c === "*" ? "[^/]*" : c === "?" ? "[^/]" : c.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join("");
    re = new RegExp(pattern.includes("/") ? `^${body}$` : `^(?:[^/]+/)?${body}$`);
    if (globCache.size > 200) globCache.clear();
    globCache.set(pattern, re);
  }
  return re.test(repo.toLowerCase());
}

// lib/data-dir.ts
var nonEmpty = (v) => v && v.trim() ? v : void 0;
function join(os, a, ...rest) {
  const sep = os === "windows" ? "\\" : "/";
  return [
    a.replace(/[\\/]+$/, ""),
    ...rest
  ].join(sep);
}
function homeDir(os, env) {
  const h = os === "windows" ? nonEmpty(env("USERPROFILE")) ?? nonEmpty(env("HOME")) : nonEmpty(env("HOME"));
  return h ?? null;
}
function fleetDataDir(os, env) {
  const override = nonEmpty(env("FLEET_DATA_DIR"));
  if (override) return override;
  const home = homeDir(os, env);
  if (os === "windows") {
    const roaming = home ? join(os, home, "AppData", "Roaming") : null;
    const appData = nonEmpty(env("APPDATA")) ?? roaming;
    return appData ? join(os, appData, APP_ID) : null;
  }
  if (!home) return null;
  if (os === "darwin") return join(os, home, "Library", "Application Support", APP_ID);
  const base = nonEmpty(env("XDG_DATA_HOME")) ?? join(os, home, ".local", "share");
  return join(os, base, APP_ID);
}
var grantedEnv = (name) => {
  try {
    if (Deno.permissions.querySync({
      name: "env",
      variable: name
    }).state !== "granted") {
      return void 0;
    }
    return Deno.env.get(name);
  } catch {
    return void 0;
  }
};

// mcp/fleet-stream.ts
var USAGE = "usage: fleet-stream.ts --data-dir <dir> [--kinds k1,k2|problems] [--repo r]... [--exclude-repo r]... [--owner <ci owner>] [--pool p] [--branch b] [--since-seq N] [--json] [--no-status] [--port N]";
var REPEATED = /* @__PURE__ */ new Set([
  "--repo",
  "--exclude-repo"
]);
function parseCliArgs(args, home, os = Deno.build.os, env = () => void 0) {
  const vals = /* @__PURE__ */ new Map();
  const flags = /* @__PURE__ */ new Set();
  const valued = [
    "--data-dir",
    "--kinds",
    "--repo",
    "--exclude-repo",
    "--owner",
    "--pool",
    "--branch",
    "--since-seq",
    "--port"
  ];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") continue;
    const eq = a.indexOf("=");
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (valued.includes(name)) {
      const v = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (v === void 0) return `${name} needs a value
${USAGE}`;
      const held = vals.get(name);
      vals.set(name, REPEATED.has(name) && held ? `${held},${v}` : v);
    } else if (a === "--json" || a === "--no-status") flags.add(a);
    else if (a === "--help" || a === "-h") return USAGE;
    else return `unknown argument ${a}
${USAGE}`;
  }
  const homeEnv = (n) => n === "HOME" || n === "USERPROFILE" ? home ?? void 0 : env(n);
  const dataDir = vals.get("--data-dir") ?? fleetDataDir(os, homeEnv);
  if (!dataDir) return USAGE;
  const int = (k) => {
    const v = vals.get(k);
    if (v === void 0) return null;
    return /^\d{1,15}$/.test(v) ? Number(v) : `${k} must be a whole number`;
  };
  const since = int("--since-seq");
  const port = int("--port");
  if (typeof since === "string") return since;
  if (typeof port === "string") return port;
  const owner = vals.get("--owner") ?? null;
  if (owner !== null && !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,63}$/.test(owner)) {
    return `--owner must be an agent id (letters, digits and ._:@/-)
${USAGE}`;
  }
  return {
    dataDir,
    kinds: vals.get("--kinds") ?? null,
    repo: vals.get("--repo") ?? null,
    excludeRepo: vals.get("--exclude-repo") ?? null,
    owner,
    pool: vals.get("--pool") ?? null,
    branch: vals.get("--branch") ?? null,
    sinceSeq: since,
    json: flags.has("--json"),
    status: !flags.has("--no-status"),
    port
  };
}
function streamUrl(o, port, sinceSeq) {
  const u = new URL(`http://127.0.0.1:${port}/events`);
  if (o.kinds) u.searchParams.set("kinds", o.kinds);
  if (o.repo) u.searchParams.set("repo", o.repo);
  if (o.excludeRepo) u.searchParams.set("exclude_repo", o.excludeRepo);
  if (o.owner) u.searchParams.set("owner", o.owner);
  if (o.pool) u.searchParams.set("pool", o.pool);
  if (o.branch) u.searchParams.set("branch", o.branch);
  if (sinceSeq !== null) u.searchParams.set("since_seq", String(sinceSeq));
  return u.toString();
}
var list = (v) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
function cliPasses(o, m) {
  if (m.type !== "event") return true;
  const keep = list(o.repo);
  if (keep.length && !keep.some((p) => repoGlob(p, m.repo))) return false;
  if (list(o.excludeRepo).some((p) => repoGlob(p, m.repo))) return false;
  if (o.owner && m.owner !== o.owner) return false;
  return true;
}
var Fatal = class extends Error {
  code;
  constructor(code, message) {
    super(message), this.code = code;
  }
};
var join2 = (dir, name) => dir.endsWith("/") ? dir + name : `${dir}/${name}`;
async function readToken(dataDir) {
  let t;
  try {
    t = (await Deno.readTextFile(join2(dataDir, STREAM_TOKEN_FILE))).trim();
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      throw new Fatal(2, `no ${STREAM_TOKEN_FILE} in ${dataDir}: start a Fleet build with the event stream (or pass --data-dir)`);
    }
    throw new Fatal(2, `can't read ${join2(dataDir, STREAM_TOKEN_FILE)} (grant it in --allow-read)`);
  }
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(t)) throw new Fatal(2, `${STREAM_TOKEN_FILE} is not a token`);
  return t;
}
async function readPort(o) {
  if (o.port !== null) return o.port;
  for (const [file, pick] of [
    [
      STREAM_STATE_FILE,
      (j) => j.port
    ],
    [
      "fleet-settings.json",
      (j) => j.stream?.port
    ]
  ]) {
    try {
      const j = JSON.parse(await Deno.readTextFile(join2(o.dataDir, file)));
      const p = pick(j);
      if (typeof p === "number" && Number.isInteger(p) && p > 0 && p < 65536) return p;
    } catch {
    }
  }
  return DEFAULT_STREAM_PORT;
}
async function* sseRecords(body) {
  let buf = "";
  let event = "message";
  let data = [];
  const dec = new TextDecoder();
  for await (const bytes of body) {
    buf += dec.decode(bytes, {
      stream: true
    });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (line === "") {
        if (data.length) yield {
          event,
          data: data.join("\n")
        };
        event = "message";
        data = [];
      } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      else if (line.startsWith("event:")) event = line.slice(6).trim();
    }
  }
}
var BACKOFF = [
  1e3,
  2e3,
  4e3,
  8e3,
  15e3,
  3e4
];
async function runStreamCli(o, io) {
  let cursor = o.sinceSeq;
  let attempt = 0;
  let authRetried = false;
  let lastNote = "";
  const note = (s) => {
    if (s !== lastNote) io.err(`fleet-stream: ${s}`);
    lastNote = s;
  };
  while (!io.signal?.aborted) {
    let token;
    let port;
    try {
      token = await readToken(o.dataDir);
      port = await readPort(o);
    } catch (err) {
      if (err instanceof Fatal) {
        io.err(`fleet-stream: ${err.message}`);
        return err.code;
      }
      throw err;
    }
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    io.signal?.addEventListener("abort", onAbort, {
      once: true
    });
    let delivered = false;
    let watchdog;
    const arm = (ms) => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => ac.abort(), ms);
    };
    try {
      arm(15e3);
      const res = await io.fetch(streamUrl(o, port, cursor), {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "text/event-stream"
        },
        signal: ac.signal
      });
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel();
        if (res.status === 401 && !authRetried) {
          authRetried = true;
          continue;
        }
        io.err(`fleet-stream: the stream refused the token (${res.status})`);
        return 3;
      }
      if (res.status === 400) {
        const why = (await res.text()).trim().slice(0, 200);
        io.err(`fleet-stream: ${why}`);
        return 2;
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        throw new Error(`HTTP ${res.status}`);
      }
      authRetried = false;
      let heartbeatMs = 6e4;
      for await (const rec of sseRecords(res.body)) {
        let m;
        try {
          m = JSON.parse(rec.data);
        } catch {
          continue;
        }
        if (!isWireMessage(m)) continue;
        const msg = m;
        if (msg.type === "hello") {
          heartbeatMs = Math.max(1, msg.heartbeat_s) * 1e3;
          note(`connected (127.0.0.1:${port}, last_seq ${msg.last_seq})`);
          lastNote = "";
          if (cursor === null) cursor = msg.last_seq;
        }
        arm(Math.max(3e4, heartbeatMs * 3));
        delivered = true;
        attempt = 0;
        if (msg.type === "event") cursor = Math.max(cursor ?? 0, msg.seq);
        if (msg.type === "hello") continue;
        if (msg.type === "status" && !o.status) continue;
        if (!cliPasses(o, msg)) continue;
        io.out(o.json ? JSON.stringify(msg) : formatLine(msg));
        if (msg.type === "dropped" && msg.first_seq !== null) {
          cursor = msg.first_seq - 1;
          break;
        }
      }
      if (!io.signal?.aborted) note("the stream closed; reconnecting");
    } catch (err) {
      if (io.signal?.aborted) break;
      note(`Fleet's stream isn't reachable on 127.0.0.1:${port} (${err instanceof Error ? err.name : "error"}); retrying`);
    } finally {
      clearTimeout(watchdog);
      io.signal?.removeEventListener("abort", onAbort);
      ac.abort();
    }
    if (io.signal?.aborted) break;
    if (!delivered) attempt = Math.min(attempt + 1, BACKOFF.length);
    await io.sleep(delivered ? 250 : BACKOFF[Math.max(0, attempt - 1)]);
  }
  return 0;
}
if (import.meta.main) {
  const o = parseCliArgs(Deno.args, homeDir(Deno.build.os, grantedEnv), Deno.build.os, grantedEnv);
  if (typeof o === "string") {
    console.error(o);
    Deno.exit(o.startsWith("usage:") && Deno.args.some((a) => a === "--help" || a === "-h") ? 0 : 2);
  }
  const enc = new TextEncoder();
  const code = await runStreamCli(o, {
    out: (line) => {
      Deno.stdout.writeSync(enc.encode(line + "\n"));
    },
    err: (line) => console.error(line),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    fetch
  });
  Deno.exit(code);
}
export {
  cliPasses,
  parseCliArgs,
  runStreamCli,
  streamUrl
};
