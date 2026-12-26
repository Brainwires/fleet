// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The hub's database: `<dataDir>/hub.db`, SQLite in WAL mode through node:sqlite, shared by the
// server and the CLI. Agents and their public keys, join tokens (hashes only), the nonce replay
// window, raw samples (the JSON plus the columns the rollups and alerts need, and one row per disk
// volume), minute and hour rollups, alerts, silences. Every statement is parameterized; a secret
// (a join token, the admin token) never reaches this file, only a join token's SHA-256. The rollup
// arithmetic and the history's downsampling are in rollup.ts; the alert logic in alerts.ts. This
// file holds only the SQL.

import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { AgentInfo } from "../shared/protocol.ts";
import type { Sample } from "../shared/sample.ts";
import type { Severity } from "./config.ts";

export type AgentAuthStatus =
  | { readonly status: "active"; readonly publicKey: string }
  | { readonly status: "revoked"; readonly revokedAt: number };

interface AgentRowBase {
  readonly id: string;
  readonly name: string;
  readonly info: AgentInfo | null;
  readonly enrolledAt: number;
  /** The hub's time of the last accepted push (the enroll until then). */
  readonly lastAt: number;
}

export interface ActiveAgentRow extends AgentRowBase {
  readonly auth?: { readonly status: "active"; readonly publicKey: string };
  /** The raw Ed25519 public key, base64url. */
  readonly publicKey: string;
  readonly revokedAt: null;
}

export interface RevokedAgentRow extends AgentRowBase {
  readonly auth?: { readonly status: "revoked"; readonly revokedAt: number };
  /** Always "" once revoked. */
  readonly publicKey: "";
  readonly revokedAt: number;
}

export type AgentRow = ActiveAgentRow | RevokedAgentRow;

/** Single canonical view of whether an agent may authenticate (never splits `publicKey` vs `revokedAt`). */
export function agentAuthStatus(a: AgentRow): AgentAuthStatus {
  if (a.revokedAt !== null || a.publicKey === "") {
    return { status: "revoked", revokedAt: a.revokedAt ?? a.lastAt };
  }
  return { status: "active", publicKey: a.publicKey };
}

export interface JoinTokenRow {
  readonly hash: string;
  readonly name: string | null;
  readonly expiresAt: number;
  readonly usedAt: number | null;
  readonly createdAt: number;
}

export type EnrollOutcome = { ok: true; agentId: string } | {
  ok: false;
  error: "invalid_token" | "name_taken";
};

/** One point of a machine's history (a raw sample's columns, or a rollup's). Nulls are gaps. */
export interface HistoryRow {
  readonly t: number;
  /** Samples in the row (1 for a raw sample). */
  readonly n: number;
  readonly cpu: number | null;
  readonly cpuMax: number | null;
  readonly load1: number | null;
  readonly memUsed: number | null;
  readonly memTotal: number | null;
  readonly swapUsed: number | null;
  readonly rx: number | null;
  readonly tx: number | null;
  readonly tempMax: number | null;
  readonly gpu: number | null;
}

export interface DiskRow {
  readonly t: number;
  readonly volume: string;
  readonly usedPct: number | null;
  /** The least free space in the row's span. */
  readonly freeGbMin: number | null;
}

export type AlertState = "firing" | "resolved";

export interface Delivery {
  readonly channel: string;
  readonly ok: boolean;
  readonly at: number;
  readonly error?: string;
}

interface AlertRowBase {
  readonly id: number;
  readonly rule: string;
  readonly host: string;
  /** `host`, or `host/volume` for a per-volume metric. */
  readonly key: string;
  readonly severity: Severity;
  readonly metric: string | null;
  readonly value: number | null;
  readonly message: string;
  readonly startedAt: number;
  readonly ackedBy: string | null;
  readonly ackedAt: number | null;
  readonly flapping: boolean;
  readonly notifiedAt: number | null;
  readonly deliveries: readonly Delivery[];
}

export interface FiringAlertRow extends AlertRowBase {
  readonly state: "firing";
  readonly resolvedAt: null;
}

export interface ResolvedAlertRow extends AlertRowBase {
  readonly state: "resolved";
  readonly resolvedAt: number;
}

export type AlertRow = FiringAlertRow | ResolvedAlertRow;

export interface SilenceRow {
  readonly id: number;
  readonly rule: string | null;
  readonly host: string | null;
  readonly until: number;
  readonly reason: string;
  readonly by: string;
  readonly createdAt: number;
}

/** Deliveries kept per alert (the newest). */
export const MAX_DELIVERIES = 20;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents(
  id TEXT PRIMARY KEY, public_key TEXT NOT NULL, name TEXT NOT NULL, info_json TEXT,
  enrolled_at INTEGER NOT NULL, last_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS join_tokens(
  hash TEXT PRIMARY KEY, name TEXT, expires_at INTEGER NOT NULL, used_at INTEGER,
  created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS nonces(
  agent TEXT NOT NULL, nonce TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(agent, nonce));
CREATE INDEX IF NOT EXISTS nonces_at ON nonces(at);
CREATE TABLE IF NOT EXISTS samples(
  host TEXT NOT NULL, t INTEGER NOT NULL, json TEXT NOT NULL,
  cpu REAL, cpu_max REAL, load1 REAL, mem_used REAL, mem_total REAL, swap_used REAL,
  rx REAL, tx REAL, temp_max REAL, gpu REAL, PRIMARY KEY(host, t));
CREATE INDEX IF NOT EXISTS samples_t ON samples(t);
CREATE TABLE IF NOT EXISTS sample_disks(
  host TEXT NOT NULL, t INTEGER NOT NULL, volume TEXT NOT NULL, used_pct REAL, free_gb REAL,
  PRIMARY KEY(host, t, volume));
CREATE INDEX IF NOT EXISTS sample_disks_t ON sample_disks(t);
CREATE TABLE IF NOT EXISTS rollup_1m(
  host TEXT NOT NULL, t INTEGER NOT NULL, n INTEGER NOT NULL,
  cpu REAL, cpu_max REAL, load1 REAL, load1_max REAL, mem_used REAL, mem_used_max REAL,
  mem_total REAL, swap_used REAL, swap_used_max REAL, rx REAL, rx_max REAL, tx REAL, tx_max REAL,
  temp_max REAL, temp_max_max REAL, gpu REAL, gpu_max REAL, PRIMARY KEY(host, t));
CREATE INDEX IF NOT EXISTS rollup_1m_t ON rollup_1m(t);
CREATE TABLE IF NOT EXISTS rollup_1m_disks(
  host TEXT NOT NULL, t INTEGER NOT NULL, volume TEXT NOT NULL, n INTEGER NOT NULL,
  used_pct REAL, used_pct_max REAL, free_gb REAL, free_gb_min REAL, PRIMARY KEY(host, t, volume));
CREATE INDEX IF NOT EXISTS rollup_1m_disks_t ON rollup_1m_disks(t);
CREATE TABLE IF NOT EXISTS rollup_1h(
  host TEXT NOT NULL, t INTEGER NOT NULL, n INTEGER NOT NULL,
  cpu REAL, cpu_max REAL, load1 REAL, load1_max REAL, mem_used REAL, mem_used_max REAL,
  mem_total REAL, swap_used REAL, swap_used_max REAL, rx REAL, rx_max REAL, tx REAL, tx_max REAL,
  temp_max REAL, temp_max_max REAL, gpu REAL, gpu_max REAL, PRIMARY KEY(host, t));
CREATE INDEX IF NOT EXISTS rollup_1h_t ON rollup_1h(t);
CREATE TABLE IF NOT EXISTS rollup_1h_disks(
  host TEXT NOT NULL, t INTEGER NOT NULL, volume TEXT NOT NULL, n INTEGER NOT NULL,
  used_pct REAL, used_pct_max REAL, free_gb REAL, free_gb_min REAL, PRIMARY KEY(host, t, volume));
CREATE INDEX IF NOT EXISTS rollup_1h_disks_t ON rollup_1h_disks(t);
CREATE TABLE IF NOT EXISTS alerts(
  id INTEGER PRIMARY KEY AUTOINCREMENT, rule TEXT NOT NULL, host TEXT NOT NULL, key TEXT NOT NULL,
  state TEXT NOT NULL, severity TEXT NOT NULL, metric TEXT, value REAL, message TEXT NOT NULL,
  started_at INTEGER NOT NULL, resolved_at INTEGER, acked_by TEXT, acked_at INTEGER,
  flapping INTEGER NOT NULL DEFAULT 0, notified_at INTEGER, deliveries_json TEXT NOT NULL DEFAULT '[]');
CREATE INDEX IF NOT EXISTS alerts_state ON alerts(state, started_at);
CREATE TABLE IF NOT EXISTS silences(
  id INTEGER PRIMARY KEY AUTOINCREMENT, rule TEXT, host TEXT, until INTEGER NOT NULL,
  reason TEXT NOT NULL, by TEXT NOT NULL, created_at INTEGER NOT NULL);
`;

const MINUTE = 60_000;
const HOUR = 3_600_000;

type Row = Record<string, SQLInputValue>;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const int = (
  v: unknown,
): number => (typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : 0);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** The max over a list, null when empty. */
const maxOf = (xs: readonly number[]): number | null => (xs.length ? Math.max(...xs) : null);

/** The columns of a sample the rollups and the alerts read (the JSON keeps the rest). */
export function sampleColumns(s: Sample): Omit<HistoryRow, "t" | "n"> {
  const cores = s.cpu.cores.filter((c) => Number.isFinite(c));
  return {
    cpu: s.cpu.pct,
    cpuMax: maxOf(cores) ?? s.cpu.pct,
    load1: s.cpu.load ? s.cpu.load[0] : null,
    memUsed: s.mem ? s.mem.usedMb : null,
    memTotal: s.mem ? s.mem.totalMb : null,
    swapUsed: s.swap ? s.swap.usedMb : null,
    rx: s.net ? s.net.rxBps : null,
    tx: s.net ? s.net.txBps : null,
    tempMax: maxOf(s.temps.map((x) => x.c)),
    gpu: s.gpu ? s.gpu.pct : null,
  };
}

/** A volume's used percent, or null when its size is unknown. */
export const usedPct = (d: { totalGb: number; freeGb: number }): number | null =>
  d.totalGb > 0 ? Math.max(0, Math.min(100, 100 * (d.totalGb - d.freeGb) / d.totalGb)) : null;

const ROLLUP_COLS =
  "n, cpu, cpu_max, load1, load1_max, mem_used, mem_used_max, mem_total, swap_used, swap_used_max, rx, rx_max, tx, tx_max, temp_max, temp_max_max, gpu, gpu_max";

export class Store {
  private readonly stmts = new Map<string, StatementSync>();

  private constructor(readonly db: DatabaseSync) {}

  /** Open (or create) the database at `path` (`:memory:` for tests). */
  static open(path: string): Store {
    const db = new DatabaseSync(path);
    // busy_timeout first: switching to WAL takes a lock another process (the CLI, or the hub
    // while the CLI starts) may hold for a moment.
    db.exec("PRAGMA busy_timeout = 5000");
    if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(SCHEMA);
    return new Store(db);
  }

  close(): void {
    this.db.close();
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  /** Run `fn` in one transaction (rolled back when it throws). */
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** The database's live size in bytes (pages in use, so deletes count without a VACUUM). */
  dbBytes(): number {
    const pages = int((this.stmt("PRAGMA page_count").get() as Row).page_count);
    const free = int((this.stmt("PRAGMA freelist_count").get() as Row).freelist_count);
    const size = int((this.stmt("PRAGMA page_size").get() as Row).page_size);
    return Math.max(0, pages - free) * size;
  }

  // ---- join tokens and agents ----

  mintJoinToken(hash: string, name: string | null, expiresAt: number, now: number): void {
    this.stmt(
      "INSERT INTO join_tokens(hash, name, expires_at, used_at, created_at) VALUES (?, ?, ?, NULL, ?)",
    ).run(hash, name, expiresAt, now);
  }

  joinToken(hash: string): JoinTokenRow | null {
    const r = this.stmt("SELECT * FROM join_tokens WHERE hash = ?").get(hash) as Row | undefined;
    return r
      ? {
        hash: text(r.hash),
        name: r.name === null ? null : text(r.name),
        expiresAt: int(r.expires_at),
        usedAt: r.used_at === null ? null : int(r.used_at),
        createdAt: int(r.created_at),
      }
      : null;
  }

  /**
   * Enroll: the token is consumed in the same transaction that stores the key. The token's fixed
   * name wins over the request's. A revoked agent's id may be enrolled again (its row is replaced;
   * its history stays).
   */
  enroll(
    args: { tokenHash: string; name: string; publicKey: string; info: AgentInfo; now: number },
  ): EnrollOutcome {
    return this.transaction((): EnrollOutcome => {
      const tok = this.joinToken(args.tokenHash);
      if (!tok || tok.usedAt !== null || tok.expiresAt <= args.now) {
        return { ok: false, error: "invalid_token" };
      }
      const id = tok.name ?? args.name;
      const existing = this.agent(id);
      if (existing && agentAuthStatus(existing).status === "active") {
        return { ok: false, error: "name_taken" };
      }
      this.stmt("UPDATE join_tokens SET used_at = ? WHERE hash = ?").run(args.now, args.tokenHash);
      this.stmt(
        `INSERT OR REPLACE INTO agents(id, public_key, name, info_json, enrolled_at, last_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      ).run(id, args.publicKey, id, JSON.stringify(args.info), args.now, args.now);
      return { ok: true, agentId: id };
    });
  }

  private toAgent(r: Row): AgentRow {
    let info: AgentInfo | null = null;
    if (typeof r.info_json === "string") {
      try {
        info = JSON.parse(r.info_json) as AgentInfo;
      } catch {
        info = null;
      }
    }
    const publicKey = text(r.public_key);
    const base: AgentRowBase = {
      id: text(r.id),
      name: text(r.name),
      info,
      enrolledAt: int(r.enrolled_at),
      lastAt: int(r.last_at),
    };
    if (r.revoked_at !== null || publicKey === "") {
      const revokedAt = r.revoked_at === null ? base.lastAt : int(r.revoked_at);
      return {
        ...base,
        auth: { status: "revoked", revokedAt },
        publicKey: "",
        revokedAt,
      };
    }
    return {
      ...base,
      auth: { status: "active", publicKey },
      publicKey,
      revokedAt: null,
    };
  }

  agent(id: string): AgentRow | null {
    const r = this.stmt("SELECT * FROM agents WHERE id = ?").get(id) as Row | undefined;
    return r ? this.toAgent(r) : null;
  }

  agents(): AgentRow[] {
    return (this.stmt("SELECT * FROM agents ORDER BY id").all() as Row[]).map((r) =>
      this.toAgent(r)
    );
  }

  /** Revoke: the key is deleted; true when the agent existed and wasn't revoked already. */
  revoke(id: string, now: number): boolean {
    const r = this.stmt(
      "UPDATE agents SET public_key = '', revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    ).run(now, id);
    return int(r.changes) === 1;
  }

  /** A push arrived: the last-contact time, and the machine's info when it was sent. */
  touchAgent(id: string, now: number, info: AgentInfo | null): void {
    if (info) {
      this.stmt("UPDATE agents SET last_at = ?, info_json = ? WHERE id = ?").run(
        now,
        JSON.stringify(info),
        id,
      );
    } else this.stmt("UPDATE agents SET last_at = ? WHERE id = ?").run(now, id);
  }

  /** Record a nonce; false when that agent sent it already (a replay). */
  burnNonce(agent: string, nonce: string, at: number): boolean {
    const r = this.stmt("INSERT OR IGNORE INTO nonces(agent, nonce, at) VALUES (?, ?, ?)").run(
      agent,
      nonce,
      at,
    );
    return int(r.changes) === 1;
  }

  pruneNonces(before: number): void {
    this.stmt("DELETE FROM nonces WHERE at < ?").run(before);
  }

  pruneJoinTokens(before: number): void {
    this.stmt("DELETE FROM join_tokens WHERE expires_at < ? OR used_at < ?").run(before, before);
  }

  // ---- samples ----

  /** Store samples (a time seen before for that host is kept as it was); the rows added. */
  insertSamples(host: string, samples: readonly Sample[]): number {
    const ins = this.stmt(
      `INSERT OR IGNORE INTO samples(host, t, json, cpu, cpu_max, load1, mem_used, mem_total, swap_used, rx, tx, temp_max, gpu)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insDisk = this.stmt(
      "INSERT OR IGNORE INTO sample_disks(host, t, volume, used_pct, free_gb) VALUES (?, ?, ?, ?, ?)",
    );
    return this.transaction(() => {
      let added = 0;
      for (const s of samples) {
        const c = sampleColumns(s);
        const r = ins.run(
          host,
          s.t,
          JSON.stringify(s),
          c.cpu,
          c.cpuMax,
          c.load1,
          c.memUsed,
          c.memTotal,
          c.swapUsed,
          c.rx,
          c.tx,
          c.tempMax,
          c.gpu,
        );
        if (int(r.changes) !== 1) continue;
        added++;
        for (const d of s.disk) insDisk.run(host, s.t, d.name, usedPct(d), d.freeGb);
      }
      return added;
    });
  }

  private parseSample(json: unknown): Sample | null {
    if (typeof json !== "string") return null;
    try {
      return JSON.parse(json) as Sample;
    } catch {
      return null;
    }
  }

  latestSample(host: string): Sample | null {
    const r = this.stmt("SELECT json FROM samples WHERE host = ? ORDER BY t DESC LIMIT 1").get(
      host,
    ) as
      | Row
      | undefined;
    return r ? this.parseSample(r.json) : null;
  }

  /** A host's samples newer than `since`, oldest first, at most `limit`. */
  samplesSince(host: string, since: number, limit: number): Sample[] {
    const rows = this.stmt(
      "SELECT json FROM samples WHERE host = ? AND t > ? ORDER BY t ASC LIMIT ?",
    ).all(host, since, limit) as Row[];
    return rows.map((r) => this.parseSample(r.json)).filter((s): s is Sample => s !== null);
  }

  // ---- history and rollups ----

  private toHistory(r: Row): HistoryRow {
    return {
      t: int(r.t),
      n: r.n === undefined ? 1 : int(r.n),
      cpu: num(r.cpu),
      cpuMax: num(r.cpu_max),
      load1: num(r.load1),
      memUsed: num(r.mem_used),
      memTotal: num(r.mem_total),
      swapUsed: num(r.swap_used),
      rx: num(r.rx),
      tx: num(r.tx),
      tempMax: num(r.temp_max),
      gpu: num(r.gpu),
    };
  }

  /** Raw samples of a host in [from, to], as history rows. */
  rawRows(host: string, from: number, to: number): HistoryRow[] {
    const rows = this.stmt(
      `SELECT t, 1 AS n, cpu, cpu_max, load1, mem_used, mem_total, swap_used, rx, tx, temp_max, gpu
       FROM samples WHERE host = ? AND t >= ? AND t <= ? ORDER BY t`,
    ).all(host, from, to) as Row[];
    return rows.map((r) => this.toHistory(r));
  }

  rawDiskRows(host: string, from: number, to: number): DiskRow[] {
    const rows = this.stmt(
      "SELECT t, volume, used_pct, free_gb FROM sample_disks WHERE host = ? AND t >= ? AND t <= ? ORDER BY t",
    ).all(host, from, to) as Row[];
    return rows.map((r) => ({
      t: int(r.t),
      volume: text(r.volume),
      usedPct: num(r.used_pct),
      freeGbMin: num(r.free_gb),
    }));
  }

  /** Rollup rows of a host in [from, to]. */
  rollupRows(table: "1m" | "1h", host: string, from: number, to: number): HistoryRow[] {
    const rows = this.stmt(
      `SELECT t, n, cpu, cpu_max, load1, mem_used, mem_total, swap_used, rx, tx, temp_max, gpu
       FROM rollup_${table} WHERE host = ? AND t >= ? AND t <= ? ORDER BY t`,
    ).all(host, from, to) as Row[];
    return rows.map((r) => this.toHistory(r));
  }

  rollupDiskRows(table: "1m" | "1h", host: string, from: number, to: number): DiskRow[] {
    const rows = this.stmt(
      `SELECT t, volume, used_pct, free_gb_min FROM rollup_${table}_disks
       WHERE host = ? AND t >= ? AND t <= ? ORDER BY t`,
    ).all(host, from, to) as Row[];
    return rows.map((r) => ({
      t: int(r.t),
      volume: text(r.volume),
      usedPct: num(r.used_pct),
      freeGbMin: num(r.free_gb_min),
    }));
  }

  /** (Re)build the minute rollups whose buckets start in [from, to) from the raw samples. */
  rollupMinutes(from: number, to: number): void {
    this.transaction(() => {
      this.stmt("DELETE FROM rollup_1m WHERE t >= ? AND t < ?").run(from, to);
      this.stmt("DELETE FROM rollup_1m_disks WHERE t >= ? AND t < ?").run(from, to);
      this.stmt(
        `INSERT INTO rollup_1m(host, t, ${ROLLUP_COLS})
         SELECT host, (t / ${MINUTE}) * ${MINUTE}, count(*),
           avg(cpu), max(cpu_max), avg(load1), max(load1), avg(mem_used), max(mem_used),
           max(mem_total), avg(swap_used), max(swap_used), avg(rx), max(rx), avg(tx), max(tx),
           avg(temp_max), max(temp_max), avg(gpu), max(gpu)
         FROM samples WHERE t >= ? AND t < ? GROUP BY host, (t / ${MINUTE})`,
      ).run(from, to);
      this.stmt(
        `INSERT INTO rollup_1m_disks(host, t, volume, n, used_pct, used_pct_max, free_gb, free_gb_min)
         SELECT host, (t / ${MINUTE}) * ${MINUTE}, volume, count(*),
           avg(used_pct), max(used_pct), avg(free_gb), min(free_gb)
         FROM sample_disks WHERE t >= ? AND t < ? GROUP BY host, (t / ${MINUTE}), volume`,
      ).run(from, to);
    });
  }

  /** (Re)build the hour rollups whose buckets start in [from, to) from the minute rollups. */
  rollupHours(from: number, to: number): void {
    // Averages weighted by each minute's sample count, so a sparse minute doesn't count as a full one.
    const w = (col: string) => `sum(${col} * n) / sum(CASE WHEN ${col} IS NULL THEN 0 ELSE n END)`;
    this.transaction(() => {
      this.stmt("DELETE FROM rollup_1h WHERE t >= ? AND t < ?").run(from, to);
      this.stmt("DELETE FROM rollup_1h_disks WHERE t >= ? AND t < ?").run(from, to);
      this.stmt(
        `INSERT INTO rollup_1h(host, t, ${ROLLUP_COLS})
         SELECT host, (t / ${HOUR}) * ${HOUR}, sum(n),
           ${w("cpu")}, max(cpu_max), ${w("load1")}, max(load1_max), ${
          w("mem_used")
        }, max(mem_used_max),
           max(mem_total), ${w("swap_used")}, max(swap_used_max), ${w("rx")}, max(rx_max), ${
          w("tx")
        }, max(tx_max),
           ${w("temp_max")}, max(temp_max_max), ${w("gpu")}, max(gpu_max)
         FROM rollup_1m WHERE t >= ? AND t < ? GROUP BY host, (t / ${HOUR})`,
      ).run(from, to);
      this.stmt(
        `INSERT INTO rollup_1h_disks(host, t, volume, n, used_pct, used_pct_max, free_gb, free_gb_min)
         SELECT host, (t / ${HOUR}) * ${HOUR}, volume, sum(n),
           ${w("used_pct")}, max(used_pct_max), ${w("free_gb")}, min(free_gb_min)
         FROM rollup_1m_disks WHERE t >= ? AND t < ? GROUP BY host, (t / ${HOUR}), volume`,
      ).run(from, to);
    });
  }

  /** The oldest time in a table, or null when empty. */
  oldest(table: "samples" | "rollup_1m" | "rollup_1h"): number | null {
    const r = this.stmt(`SELECT min(t) AS t FROM ${table}`).get() as Row;
    return r.t === null ? null : int(r.t);
  }

  /** Rows in a table and its disks table, or (for `samples`) the raw tables. */
  count(table: "samples" | "rollup_1m" | "rollup_1h"): number {
    return int((this.stmt(`SELECT count(*) AS n FROM ${table}`).get() as Row).n);
  }

  /** Delete the rows of a table (and its disks table) older than `before`; the rows removed. */
  deleteBefore(table: "samples" | "rollup_1m" | "rollup_1h", before: number): number {
    const disks = table === "samples" ? "sample_disks" : `${table}_disks`;
    return this.transaction(() => {
      this.stmt(`DELETE FROM ${disks} WHERE t < ?`).run(before);
      return int(this.stmt(`DELETE FROM ${table} WHERE t < ?`).run(before).changes);
    });
  }

  // ---- alerts ----

  private toAlert(r: Row): AlertRow {
    let deliveries: Delivery[] = [];
    try {
      const d = JSON.parse(text(r.deliveries_json) || "[]");
      if (Array.isArray(d)) deliveries = d as Delivery[];
    } catch {
      deliveries = [];
    }
    const base: AlertRowBase = {
      id: int(r.id),
      rule: text(r.rule),
      host: text(r.host),
      key: text(r.key),
      severity:
        (r.severity === "critical" || r.severity === "info" ? r.severity : "warning") as Severity,
      metric: r.metric === null ? null : text(r.metric),
      value: num(r.value),
      message: text(r.message),
      startedAt: int(r.started_at),
      ackedBy: r.acked_by === null ? null : text(r.acked_by),
      ackedAt: r.acked_at === null ? null : int(r.acked_at),
      flapping: int(r.flapping) === 1,
      notifiedAt: r.notified_at === null ? null : int(r.notified_at),
      deliveries,
    };
    if (r.state === "resolved") {
      return {
        ...base,
        state: "resolved",
        resolvedAt: r.resolved_at === null ? base.startedAt : int(r.resolved_at),
      };
    }
    return {
      ...base,
      state: "firing",
      resolvedAt: null,
    };
  }

  insertAlert(a: {
    rule: string;
    host: string;
    key: string;
    severity: Severity;
    metric: string | null;
    value: number | null;
    message: string;
    startedAt: number;
    flapping: boolean;
  }): FiringAlertRow {
    const r = this.stmt(
      `INSERT INTO alerts(rule, host, key, state, severity, metric, value, message, started_at, flapping)
       VALUES (?, ?, ?, 'firing', ?, ?, ?, ?, ?, ?)`,
    ).run(
      a.rule,
      a.host,
      a.key,
      a.severity,
      a.metric,
      a.value,
      a.message,
      a.startedAt,
      a.flapping ? 1 : 0,
    );
    return this.alert(int(r.lastInsertRowid)) as FiringAlertRow;
  }

  alert(id: number): AlertRow | null {
    const r = this.stmt("SELECT * FROM alerts WHERE id = ?").get(id) as Row | undefined;
    return r ? this.toAlert(r) : null;
  }

  resolveAlert(
    id: number,
    at: number,
    value: number | null,
    message: string,
    flapping: boolean,
  ): void {
    this.stmt(
      "UPDATE alerts SET state = 'resolved', resolved_at = ?, value = ?, message = ?, flapping = ? WHERE id = ?",
    ).run(at, value, message, flapping ? 1 : 0, id);
  }

  updateAlertValue(id: number, value: number | null): void {
    this.stmt("UPDATE alerts SET value = ? WHERE id = ?").run(value, id);
  }

  setAlertNotified(id: number, at: number): void {
    this.stmt("UPDATE alerts SET notified_at = ? WHERE id = ?").run(at, id);
  }

  setAlertFlapping(id: number, flapping: boolean): void {
    this.stmt("UPDATE alerts SET flapping = ? WHERE id = ?").run(flapping ? 1 : 0, id);
  }

  /** Acknowledge a firing alert; returns the updated alert, or null when missing or already resolved. */
  ackAlert(id: number, by: string, at: number): FiringAlertRow | null {
    const r = this.stmt(
      "UPDATE alerts SET acked_by = ?, acked_at = ? WHERE id = ? AND state = 'firing'",
    ).run(by, at, id);
    if (int(r.changes) !== 1) return null;
    const updated = this.alert(id);
    return updated && updated.state === "firing" ? updated : null;
  }

  addDelivery(id: number, d: Delivery): void {
    const a = this.alert(id);
    if (!a) return;
    const list = [...a.deliveries, d].slice(-MAX_DELIVERIES);
    this.stmt("UPDATE alerts SET deliveries_json = ? WHERE id = ?").run(JSON.stringify(list), id);
  }

  firingAlerts(): FiringAlertRow[] {
    return (this.stmt("SELECT * FROM alerts WHERE state = 'firing' ORDER BY started_at DESC")
      .all() as Row[])
      .map((r) => this.toAlert(r))
      .filter((a): a is FiringAlertRow => a.state === "firing");
  }

  /** Alerts by state, newest first: `resolved` ones only since `resolvedSince`. */
  alerts(state: AlertState | "all", limit: number, resolvedSince = 0): AlertRow[] {
    const rows = state === "firing"
      ? this.stmt("SELECT * FROM alerts WHERE state = 'firing' ORDER BY started_at DESC LIMIT ?")
        .all(limit)
      : state === "resolved"
      ? this.stmt(
        "SELECT * FROM alerts WHERE state = 'resolved' AND resolved_at >= ? ORDER BY resolved_at DESC LIMIT ?",
      ).all(resolvedSince, limit)
      : this.stmt(
        `SELECT * FROM alerts WHERE state = 'firing' OR resolved_at >= ?
         ORDER BY CASE state WHEN 'firing' THEN 0 ELSE 1 END, started_at DESC LIMIT ?`,
      ).all(resolvedSince, limit);
    return (rows as Row[]).map((r) => this.toAlert(r));
  }

  pruneAlerts(resolvedBefore: number): void {
    this.stmt("DELETE FROM alerts WHERE state = 'resolved' AND resolved_at < ?").run(
      resolvedBefore,
    );
  }

  // ---- silences ----

  private toSilence(r: Row): SilenceRow {
    return {
      id: int(r.id),
      rule: r.rule === null ? null : text(r.rule),
      host: r.host === null ? null : text(r.host),
      until: int(r.until),
      reason: text(r.reason),
      by: text(r.by),
      createdAt: int(r.created_at),
    };
  }

  insertSilence(
    s: {
      rule: string | null;
      host: string | null;
      until: number;
      reason: string;
      by: string;
      now: number;
    },
  ): SilenceRow {
    const r = this.stmt(
      "INSERT INTO silences(rule, host, until, reason, by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(s.rule, s.host, s.until, s.reason, s.by, s.now);
    return this.toSilence(
      this.stmt("SELECT * FROM silences WHERE id = ?").get(int(r.lastInsertRowid)) as Row,
    );
  }

  /** The silences in force at `now`. */
  silences(now: number): SilenceRow[] {
    return (this.stmt("SELECT * FROM silences WHERE until > ? ORDER BY id").all(now) as Row[]).map((
      r,
    ) => this.toSilence(r));
  }

  deleteSilence(id: number): boolean {
    return int(this.stmt("DELETE FROM silences WHERE id = ?").run(id).changes) === 1;
  }

  pruneSilences(before: number): void {
    this.stmt("DELETE FROM silences WHERE until < ?").run(before);
  }
}
