// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The hub's configuration file, `fleet-hub.json` (schema schemas/monitor-hub-config.v1.schema.json;
// docs/monitor.md explains every key). Pure validation into a complete `HubConfig` (every key
// defaulted, unknown keys refused so a typo is never silently ignored), the defaults a hub without a
// file runs with, and `LiveConfig`: the file re-read when its mtime or sha changes, validated, the
// last good copy kept when the new one is bad. Secrets are never in the file, only paths to them
// (`*File` keys), read by whoever uses them.

import { sha256Hex } from "../shared/sign.ts";

export interface ListenConfig {
  readonly host: string;
  readonly port: number;
  /** PEM files; both or neither. Neither: plain HTTP (behind a TLS proxy, or a localhost test). */
  readonly cert: string | null;
  readonly key: string | null;
}

export interface Retention {
  readonly rawHours: number;
  readonly minuteDays: number;
  readonly hourDays: number;
  /** The database's ceiling: the oldest raw samples go first, then the oldest minute rollups. */
  readonly maxDbMb: number;
}

export type Channel =
  | { readonly type: "slack"; readonly urlFile: string }
  | { readonly type: "webhook"; readonly url: string; readonly secretFile: string }
  | {
    readonly type: "email";
    readonly smtp: {
      readonly host: string;
      readonly port: number;
      readonly starttls: boolean;
      readonly user: string | null;
      readonly passwordFile: string | null;
    };
    readonly from: string;
    readonly to: readonly string[];
  }
  | { readonly type: "ntfy"; readonly url: string; readonly tokenFile: string | null };

export type ChannelType = Channel["type"];
export const CHANNEL_TYPES: readonly ChannelType[] = ["slack", "webhook", "email", "ntfy"];

export type Severity = "info" | "warning" | "critical";
export const SEVERITIES: readonly Severity[] = ["info", "warning", "critical"];

/** What a threshold rule can watch. `disk.usedPct` is per volume (alert key `host/volume`). */
export type Metric =
  | "cpu.pct"
  | "mem.usedPct"
  | "swap.usedPct"
  | "disk.usedPct"
  | "load1"
  | "temp.maxC"
  | "gpu.pct";
export const METRICS: readonly Metric[] = [
  "cpu.pct",
  "mem.usedPct",
  "swap.usedPct",
  "disk.usedPct",
  "load1",
  "temp.maxC",
  "gpu.pct",
];

export type Op = ">" | ">=" | "<" | "<=";
export const OPS: readonly Op[] = [">", ">=", "<", "<="];

interface RuleBase {
  readonly id: string;
  /** Seconds the condition must hold (threshold), or without a sample (absence). */
  readonly forS: number;
  /** Globs on agent ids (`*`, `web-*`). */
  readonly hosts: readonly string[];
  readonly severity: Severity;
  readonly channels: readonly string[];
  /** Repeat the firing notification every so many seconds while it fires; null: never. */
  readonly renotifyS: number | null;
}

export interface ThresholdRule extends RuleBase {
  readonly kind: "threshold";
  readonly metric: Metric;
  readonly op: Op;
  readonly value: number;
}

export interface AbsenceRule extends RuleBase {
  readonly kind: "absence";
}

export type Rule = ThresholdRule | AbsenceRule;

/** Boot-time settings bound once at startup; never overwritten by live reloads. */
export interface ImmutableBootConfig {
  readonly listen: ListenConfig;
  readonly dataDir: string;
  /** Created 0600 with a random token when missing. */
  readonly adminTokenFile: string;
}

/** Settings that hot-reload cleanly when `fleet-hub.json` changes. */
export interface ReloadableHubConfig {
  /** The hub as agents reach it: what the join lines name. */
  readonly publicUrl: string;
  readonly retention: Retention;
  /** A machine whose last push is older than this is offline (and `online: false` to Fleet). */
  readonly offlineAfterS: number;
  readonly channels: Readonly<Record<string, Channel>>;
  readonly rules: readonly Rule[];
}

export interface HubConfig extends ImmutableBootConfig, ReloadableHubConfig {}

export const RULE_ID = /^[A-Za-z0-9][\w.-]{0,63}$/;
export const CHANNEL_NAME = /^[A-Za-z0-9][\w.-]{0,63}$/;
/** A host glob: an agent id's characters plus `*` and `?`. */
export const HOST_GLOB = /^[\w.+*?-]{1,100}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const MAX_RULES = 200;
const MAX_CHANNELS = 50;
const MAX_HOST_GLOBS = 100;

export const DEFAULT_PORT = 8790;
export const DEFAULT_DATA_DIR = "fleet-hub-data";

/** The two rules a hub without any configured runs with (no channels: they show in Fleet only). */
export const DEFAULT_RULES: readonly Rule[] = [
  {
    id: "disk-90",
    kind: "threshold",
    metric: "disk.usedPct",
    op: ">",
    value: 90,
    forS: 300,
    hosts: ["*"],
    severity: "warning",
    channels: [],
    renotifyS: null,
  },
  {
    id: "host-down",
    kind: "absence",
    forS: 120,
    hosts: ["*"],
    severity: "critical",
    channels: [],
    renotifyS: null,
  },
];

export const DEFAULT_CONFIG: HubConfig = {
  listen: { host: "0.0.0.0", port: DEFAULT_PORT, cert: null, key: null },
  publicUrl: `http://localhost:${DEFAULT_PORT}`,
  dataDir: DEFAULT_DATA_DIR,
  adminTokenFile: `${DEFAULT_DATA_DIR}/admin-token`,
  retention: { rawHours: 48, minuteDays: 30, hourDays: 365, maxDbMb: 2048 },
  offlineAfterS: 60,
  channels: {},
  rules: DEFAULT_RULES,
};

export type ConfigResult = { ok: true; config: HubConfig } | { ok: false; errors: string[] };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Collects errors by path while reading one document. */
class Reader {
  readonly errors: string[] = [];

  err(path: string, what: string): void {
    this.errors.push(`${path}: ${what}`);
  }

  /** An object with only `known` keys (unknown ones are errors), or `{}` with an error. */
  obj(v: unknown, path: string, known: readonly string[]): Record<string, unknown> {
    if (v === undefined) return {};
    if (!isObj(v)) {
      this.err(path, "must be an object");
      return {};
    }
    for (const k of Object.keys(v)) {
      if (!known.includes(k)) this.err(`${path}.${k}`, "unknown key");
    }
    return v;
  }

  str(
    v: unknown,
    path: string,
    dflt: string,
    ok: (s: string) => boolean = (s) => s.length > 0,
    what = "a non-empty string",
  ): string {
    if (v === undefined) return dflt;
    if (typeof v !== "string" || !ok(v)) {
      this.err(path, `must be ${what}`);
      return dflt;
    }
    return v;
  }

  /** A string or null (absent: `dflt`). */
  strOrNull(v: unknown, path: string, dflt: string | null): string | null {
    if (v === undefined) return dflt;
    if (v === null) return null;
    if (typeof v !== "string" || v.length === 0) {
      this.err(path, "must be a non-empty string or null");
      return dflt;
    }
    return v;
  }

  num(v: unknown, path: string, dflt: number, min: number, max: number, integer = false): number {
    if (v === undefined) return dflt;
    if (
      typeof v !== "number" || !Number.isFinite(v) || v < min || v > max ||
      (integer && !Number.isInteger(v))
    ) {
      this.err(path, `must be ${integer ? "an integer" : "a number"} from ${min} to ${max}`);
      return dflt;
    }
    return v;
  }

  bool(v: unknown, path: string, dflt: boolean): boolean {
    if (v === undefined) return dflt;
    if (typeof v !== "boolean") {
      this.err(path, "must be true or false");
      return dflt;
    }
    return v;
  }

  oneOf<T extends string>(
    v: unknown,
    path: string,
    allowed: readonly T[],
    dflt: T | null,
  ): T | null {
    if (v === undefined) return dflt;
    if (typeof v !== "string" || !allowed.includes(v as T)) {
      this.err(path, `must be one of ${allowed.join(", ")}`);
      return dflt;
    }
    return v as T;
  }

  list<T>(v: unknown, path: string, max: number, item: (x: unknown, p: string) => T | null): T[] {
    if (v === undefined) return [];
    if (!Array.isArray(v)) {
      this.err(path, "must be a list");
      return [];
    }
    if (v.length > max) this.err(path, `more than ${max} items`);
    const out: T[] = [];
    v.slice(0, max).forEach((x, i) => {
      const r = item(x, `${path}[${i}]`);
      if (r !== null) out.push(r);
    });
    return out;
  }
}

const isUrl = (s: string): boolean => {
  try {
    const u = new URL(s);
    return (u.protocol === "https:" || u.protocol === "http:") && u.host.length > 0;
  } catch {
    return false;
  }
};

/**
 * An http(s) URL that is an origin only (a path of at most `/`, no query, no fragment): agents sign
 * the full request pathname, so the hub must be served at an origin root and a reverse proxy must
 * not strip a prefix.
 */
export const isOriginUrl = (s: string): boolean => {
  if (!isUrl(s)) return false;
  const u = new URL(s);
  return (u.pathname === "/" || u.pathname === "") && u.search === "" && u.hash === "" &&
    u.username === "" && u.password === "";
};

/** A URL without a trailing slash, as the join lines want it. */
export const originOf = (url: string): string => url.replace(/\/+$/, "");

function readChannel(r: Reader, v: unknown, path: string): Channel | null {
  if (!isObj(v)) {
    r.err(path, "must be an object");
    return null;
  }
  const type = r.oneOf(v.type, `${path}.type`, CHANNEL_TYPES, null);
  if (!type) return null;
  switch (type) {
    case "slack": {
      const o = r.obj(v, path, ["type", "urlFile"]);
      const urlFile = r.str(o.urlFile, `${path}.urlFile`, "");
      if (o.urlFile === undefined) r.err(`${path}.urlFile`, "required");
      return urlFile ? { type, urlFile } : null;
    }
    case "webhook": {
      const o = r.obj(v, path, ["type", "url", "secretFile"]);
      const url = r.str(o.url, `${path}.url`, "", isUrl, "an http(s) URL");
      const secretFile = r.str(o.secretFile, `${path}.secretFile`, "");
      if (o.url === undefined) r.err(`${path}.url`, "required");
      if (o.secretFile === undefined) r.err(`${path}.secretFile`, "required");
      return url && secretFile ? { type, url, secretFile } : null;
    }
    case "ntfy": {
      const o = r.obj(v, path, ["type", "url", "tokenFile"]);
      const url = r.str(o.url, `${path}.url`, "", isUrl, "an http(s) URL");
      if (o.url === undefined) r.err(`${path}.url`, "required");
      return url
        ? { type, url, tokenFile: r.strOrNull(o.tokenFile, `${path}.tokenFile`, null) }
        : null;
    }
    case "email": {
      const o = r.obj(v, path, ["type", "smtp", "from", "to"]);
      const s = r.obj(o.smtp, `${path}.smtp`, ["host", "port", "starttls", "user", "passwordFile"]);
      const host = r.str(s.host, `${path}.smtp.host`, "");
      if (s.host === undefined) r.err(`${path}.smtp.host`, "required");
      const user = r.strOrNull(s.user, `${path}.smtp.user`, null);
      const passwordFile = r.strOrNull(s.passwordFile, `${path}.smtp.passwordFile`, null);
      if ((user === null) !== (passwordFile === null)) {
        r.err(`${path}.smtp`, "user and passwordFile go together");
      }
      const from = r.str(o.from, `${path}.from`, "", (x) => EMAIL.test(x), "an address");
      if (o.from === undefined) r.err(`${path}.from`, "required");
      const to = r.list(
        o.to,
        `${path}.to`,
        50,
        (x, p) => r.str(x, p, "", (y) => EMAIL.test(y), "an address") || null,
      );
      if (to.length === 0) r.err(`${path}.to`, "at least one address");
      if (!host || !from || to.length === 0) return null;
      return {
        type,
        smtp: {
          host,
          port: r.num(s.port, `${path}.smtp.port`, 587, 1, 65535, true),
          starttls: r.bool(s.starttls, `${path}.smtp.starttls`, true),
          user,
          passwordFile,
        },
        from,
        to,
      };
    }
  }
}

const RULE_KEYS = [
  "id",
  "kind",
  "metric",
  "op",
  "value",
  "forS",
  "hosts",
  "severity",
  "channels",
  "renotifyS",
];

function readRule(r: Reader, v: unknown, path: string, channels: readonly string[]): Rule | null {
  if (!isObj(v)) {
    r.err(path, "must be an object");
    return null;
  }
  const o = r.obj(v, path, RULE_KEYS);
  const id = r.str(o.id, `${path}.id`, "", (s) => RULE_ID.test(s), "letters, digits, . _ -");
  if (o.id === undefined) r.err(`${path}.id`, "required");
  const kind = r.oneOf(o.kind, `${path}.kind`, ["threshold", "absence"] as const, null);
  if (o.kind === undefined) r.err(`${path}.kind`, "required");
  const hosts = o.hosts === undefined
    ? ["*"]
    : r.list(o.hosts, `${path}.hosts`, MAX_HOST_GLOBS, (x, p) =>
      r.str(x, p, "", (s) =>
        HOST_GLOB.test(s), "an agent id or glob") || null);
  if (hosts.length === 0) r.err(`${path}.hosts`, "at least one glob");
  const names = r.list(o.channels, `${path}.channels`, MAX_CHANNELS, (x, p) => {
    const name = r.str(x, p, "");
    if (name && !channels.includes(name)) r.err(p, `no channel named ${JSON.stringify(name)}`);
    return name || null;
  });
  const base = {
    id,
    forS: r.num(o.forS, `${path}.forS`, kind === "absence" ? 120 : 0, 0, 7 * 86_400),
    hosts,
    severity: r.oneOf(o.severity, `${path}.severity`, SEVERITIES, "warning")!,
    channels: names,
    renotifyS: o.renotifyS === null || o.renotifyS === undefined
      ? null
      : r.num(o.renotifyS, `${path}.renotifyS`, 3600, 60, 7 * 86_400),
  };
  if (kind === "absence") {
    for (const k of ["metric", "op", "value"]) {
      if (o[k] !== undefined) r.err(`${path}.${k}`, "not for an absence rule");
    }
    return id ? { kind, ...base } : null;
  }
  if (kind === "threshold") {
    const metric = r.oneOf(o.metric, `${path}.metric`, METRICS, null);
    const op = r.oneOf(o.op, `${path}.op`, OPS, null);
    if (o.metric === undefined) r.err(`${path}.metric`, "required");
    if (o.op === undefined) r.err(`${path}.op`, "required");
    if (typeof o.value !== "number" || !Number.isFinite(o.value)) {
      r.err(`${path}.value`, "required: a number");
      return null;
    }
    return id && metric && op ? { kind, metric, op, value: o.value, ...base } : null;
  }
  return null;
}

const TOP_KEYS = [
  "listen",
  "publicUrl",
  "dataDir",
  "adminTokenFile",
  "retention",
  "offlineAfterS",
  "channels",
  "rules",
];

/** The config document validated and completed, or every error in it (by path). */
export function validateConfig(raw: unknown): ConfigResult {
  const r = new Reader();
  if (!isObj(raw)) return { ok: false, errors: ["the file must hold a JSON object"] };
  const doc = r.obj(raw, "", TOP_KEYS);
  const d = DEFAULT_CONFIG;

  const lo = r.obj(doc.listen, "listen", ["host", "port", "cert", "key"]);
  const listen: ListenConfig = {
    host: r.str(lo.host, "listen.host", d.listen.host),
    port: r.num(lo.port, "listen.port", d.listen.port, 1, 65535, true),
    cert: r.strOrNull(lo.cert, "listen.cert", null),
    key: r.strOrNull(lo.key, "listen.key", null),
  };
  if ((listen.cert === null) !== (listen.key === null)) {
    r.err("listen", "cert and key go together");
  }

  const dataDir = r.str(doc.dataDir, "dataDir", d.dataDir);
  const defaultTokenFile = `${dataDir.replace(/\/+$/, "")}/admin-token`;
  const ro = r.obj(doc.retention, "retention", ["rawHours", "minuteDays", "hourDays", "maxDbMb"]);
  const retention: Retention = {
    rawHours: r.num(ro.rawHours, "retention.rawHours", d.retention.rawHours, 1, 24 * 366),
    minuteDays: r.num(ro.minuteDays, "retention.minuteDays", d.retention.minuteDays, 1, 3660),
    hourDays: r.num(ro.hourDays, "retention.hourDays", d.retention.hourDays, 1, 36_600),
    maxDbMb: r.num(ro.maxDbMb, "retention.maxDbMb", d.retention.maxDbMb, 16, 1_048_576),
  };

  const channels: Record<string, Channel> = {};
  if (doc.channels !== undefined) {
    if (!isObj(doc.channels)) r.err("channels", "must be an object of name: channel");
    else {
      const entries = Object.entries(doc.channels);
      if (entries.length > MAX_CHANNELS) r.err("channels", `more than ${MAX_CHANNELS} channels`);
      for (const [name, v] of entries.slice(0, MAX_CHANNELS)) {
        if (!CHANNEL_NAME.test(name)) {
          r.err(`channels.${name}`, "a name is letters, digits, . _ -");
          continue;
        }
        const c = readChannel(r, v, `channels.${name}`);
        if (c) channels[name] = c;
      }
    }
  }

  const rules = doc.rules === undefined
    ? [...DEFAULT_RULES]
    : r.list(doc.rules, "rules", MAX_RULES, (x, p) => readRule(r, x, p, Object.keys(channels)));
  const ids = new Set<string>();
  for (const rule of rules) {
    if (ids.has(rule.id)) r.err("rules", `two rules named ${JSON.stringify(rule.id)}`);
    ids.add(rule.id);
  }

  const publicUrl = r.str(
    doc.publicUrl,
    "publicUrl",
    "",
    isOriginUrl,
    "an http(s) origin with no path (agents sign the full request path)",
  );

  const adminTokenFile = r.str(doc.adminTokenFile, "adminTokenFile", defaultTokenFile);
  const offlineAfterS = r.num(doc.offlineAfterS, "offlineAfterS", d.offlineAfterS, 10, 86_400);

  if (r.errors.length) return { ok: false, errors: r.errors };
  return {
    ok: true,
    config: {
      listen,
      publicUrl: originOf(publicUrl || `http://localhost:${listen.port}`),
      dataDir,
      adminTokenFile,
      retention,
      offlineAfterS,
      channels,
      rules,
    },
  };
}

/** The file's text validated, or why not (a parse error is one error). */
export function parseConfigText(text: string): ConfigResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, errors: [`not JSON: ${e instanceof Error ? e.message : String(e)}`] };
  }
  return validateConfig(raw);
}

/** What the validation of a file at some moment said (the admin API's `GET /config/check`). */
export interface ConfigCheck {
  readonly ok: boolean;
  readonly path: string | null;
  readonly errors: readonly string[];
  readonly at: number;
}

/** What the live config needs from the machine. */
export interface ConfigFileDeps {
  /** The file; null runs the defaults and never reloads. */
  readonly path: string | null;
  /** The file's text, or null when it can't be read. */
  readFile(path: string): Promise<string | null>;
  /** The file's mtime (epoch ms), or null when it can't be stat'ed. */
  mtime(path: string): Promise<number | null>;
  log(line: string): void;
}

function bootOf(c: HubConfig): ImmutableBootConfig {
  return { listen: c.listen, dataDir: c.dataDir, adminTokenFile: c.adminTokenFile };
}

function reloadableOf(c: HubConfig): ReloadableHubConfig {
  return {
    publicUrl: c.publicUrl,
    retention: c.retention,
    offlineAfterS: c.offlineAfterS,
    channels: c.channels,
    rules: c.rules,
  };
}

/**
 * The hub's configuration as it is now. `check()` re-reads the file when its mtime changed and
 * swaps the reloadable settings in when the sha differs and the new text validates; a bad file is
 * logged and the last good copy stays. Boot-bound fields (`listen`, `dataDir`, `adminTokenFile`)
 * never drift from startup — differences are logged and tracked via `restartPending()`. A missing
 * or bad file at start is an error (there is no last good copy).
 */
export class LiveConfig {
  private readonly boot: ImmutableBootConfig;
  private reloadable: ReloadableHubConfig;
  private config: HubConfig;
  private pendingRestart: readonly string[] = [];

  private constructor(
    private readonly deps: ConfigFileDeps,
    initial: HubConfig,
    private mtimeSeen: number | null,
    private shaSeen: string,
  ) {
    this.boot = bootOf(initial);
    this.reloadable = reloadableOf(initial);
    this.config = initial;
  }

  static async open(deps: ConfigFileDeps, now: () => number): Promise<LiveConfig> {
    if (deps.path === null) return new LiveConfig(deps, DEFAULT_CONFIG, null, "");
    const text = await deps.readFile(deps.path);
    if (text === null) throw new Error(`${deps.path}: can't read the config file`);
    const r = parseConfigText(text);
    if (!r.ok) throw new Error(`${deps.path}: ${r.errors.join("; ")}`);
    const live = new LiveConfig(deps, r.config, await deps.mtime(deps.path), await sha(text));
    live.lastCheck = { ok: true, path: deps.path, errors: [], at: now() };
    return live;
  }

  /** The newest validation of a load or reload (`validateFile` never mutates this). */
  lastCheck: ConfigCheck = { ok: true, path: null, errors: [], at: 0 };

  /** The immutable boot settings bound when the hub started. */
  bootConfig(): ImmutableBootConfig {
    return this.boot;
  }

  /** Boot-bound keys whose on-disk values differ from the live process and need a restart. */
  restartPending(): readonly string[] {
    return this.pendingRestart;
  }

  current(): HubConfig {
    return this.config;
  }

  /** Reload when the file changed; true when a new config is in force. */
  async check(now: number): Promise<boolean> {
    const path = this.deps.path;
    if (path === null) return false;
    const mtime = await this.deps.mtime(path);
    if (mtime === null || mtime === this.mtimeSeen) return false;
    this.mtimeSeen = mtime;
    const text = await this.deps.readFile(path);
    if (text === null) return false;
    const digest = await sha(text);
    if (digest === this.shaSeen) return false;
    this.shaSeen = digest;
    const r = parseConfigText(text);
    if (!r.ok) {
      this.lastCheck = { ok: false, path, errors: r.errors, at: now };
      this.deps.log(
        `config: ${path} is invalid, keeping the last good one: ${r.errors.join("; ")}`,
      );
      return false;
    }
    this.lastCheck = { ok: true, path, errors: [], at: now };
    const restart = restartNeeded(this.boot, r.config);
    this.pendingRestart = restart;
    this.reloadable = reloadableOf(r.config);
    this.config = { ...this.boot, ...this.reloadable };
    this.deps.log(
      `config: reloaded ${path}` +
        (restart.length ? ` (a restart applies: ${restart.join(", ")})` : ""),
    );
    return true;
  }

  /** Validate the file as it is now, side-effect-free (changes neither live config nor `lastCheck`). */
  async validateFile(now: number): Promise<ConfigCheck> {
    const path = this.deps.path;
    if (path === null) return { ok: true, path: null, errors: [], at: now };
    const text = await this.deps.readFile(path);
    const r = text === null
      ? { ok: false as const, errors: ["can't read the file"] }
      : parseConfigText(text);
    return { ok: r.ok, path, errors: r.ok ? [] : r.errors, at: now };
  }
}

/** The keys a reload can't apply (bound at start): named so the log says so. */
export function restartNeeded(before: ImmutableBootConfig, after: ImmutableBootConfig): string[] {
  const out: string[] = [];
  if (JSON.stringify(before.listen) !== JSON.stringify(after.listen)) out.push("listen");
  if (before.dataDir !== after.dataDir) out.push("dataDir");
  if (before.adminTokenFile !== after.adminTokenFile) out.push("adminTokenFile");
  return out;
}

async function sha(text: string): Promise<string> {
  return await sha256Hex(new TextEncoder().encode(text));
}
