// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// What every OS's probes share: the injected machine (`readFile`, `readDir`, `run`, the clock, a
// log), the per-call timeout, the rate-limited probe error log (once per 10 min per probe), the
// counter deltas (CPU times, byte counters), `df -kP` parsing (Linux and macOS print the same
// POSIX format), the disk name rule (the mount's last segment, `/` is `root`) and the process pick
// (top 10 by CPU plus any in the top 10 by RSS, the executable's base name only, never arguments).
// Everything here is pure or takes its machine as a value, so the parsers run on fixture text.

import type { AgentInfo } from "../../shared/protocol.ts";
import type { Sample } from "../../shared/sample.ts";

/** A file's text, or null when it can't be read (missing, no permission). */
export type ReadFile = (path: string) => Promise<string | null>;
/** A directory's entry names, or null when it can't be listed. */
export type ReadDir = (path: string) => Promise<string[] | null>;

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Set when the command did not finish cleanly: missing binary (`not_found`), timed out, or spawn error. */
  error?: "not_found" | "timeout" | "error";
}

/**
 * Runs a program (no shell) and answers its output, or null when it isn't there, can't start or
 * ran past `timeoutMs` (it is killed then).
 */
export type Run = (cmd: string, args: string[], timeoutMs: number) => Promise<RunResult | null>;

/** The machine as the probes see it. */
export interface ProbeDeps {
  readFile: ReadFile;
  readDir: ReadDir;
  run: Run;
  now(): number;
  log(message: string): void;
  /** The host's name as the OS reports it (`Deno.hostname()`). */
  hostname(): string;
  /** `Deno.build.arch`. */
  arch: string;
  /**
   * Whether a path is a directory (following symlinks), or null when it can't be told (missing,
   * no permission). Optional: without it, nothing is dropped for not being a directory.
   */
  isDir?: (path: string) => Promise<boolean | null>;
}

/** One OS's probe set. `sample` never throws: a failed probe leaves its field null or empty. */
export interface Prober {
  sample(): Promise<Sample>;
  info(): Promise<AgentInfo>;
  close(): void;
}

/** The per-call timeout of a command probe; `nvidia-smi` gets its own (spec: 2 s). */
export const PROBE_TIMEOUT_MS = 5_000;
/** A probe's errors are logged at most this often. */
export const PROBE_LOG_EVERY_MS = 600_000;

/** Logs a probe's failure at most once per PROBE_LOG_EVERY_MS per probe name. */
export class ProbeLog {
  #last = new Map<string, number>();
  constructor(private readonly now: () => number, private readonly log: (m: string) => void) {}

  fail(probe: string, why: unknown): void {
    const at = this.now();
    const last = this.#last.get(probe);
    if (last !== undefined && at - last < PROBE_LOG_EVERY_MS) return;
    this.#last.set(probe, at);
    const text = why instanceof Error ? why.message : String(why);
    this.log(`probe ${probe} failed: ${text}`);
  }
}

/** Runs one probe: its value, or `fallback` (and a rate-limited log line) when it throws. */
export async function guarded<T>(
  plog: ProbeLog,
  probe: string,
  fallback: T,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    plog.fail(probe, e);
    return fallback;
  }
}

/** The text of a command, or throws (for `guarded`) when it didn't run or failed. */
export async function runText(run: Run, cmd: string, args: string[], timeoutMs = PROBE_TIMEOUT_MS) {
  const r = await run(cmd, args, timeoutMs);
  if (!r || r.error) throw new Error(`${cmd} didn't run (${r?.error ?? "missing or timed out"})`);
  if (r.code !== 0 && !r.stdout.trim()) {
    throw new Error(`${cmd} exited ${r.code}: ${r.stderr.trim().slice(0, 200)}`);
  }
  return r.stdout;
}

/** A file's text, or throws (for `guarded`) when it can't be read. */
export async function fileText(readFile: ReadFile, path: string): Promise<string> {
  const t = await readFile(path);
  if (t === null) throw new Error(`can't read ${path}`);
  return t;
}

// ---- deltas ----

/** Cumulative CPU time counters: everything, and the idle part (same unit). */
export interface CpuTimes {
  idle: number;
  total: number;
}

/** Busy percent between two readings of the same counters; null when they don't advance. */
export function busyPct(prev: CpuTimes, cur: CpuTimes): number | null {
  const dt = cur.total - prev.total;
  const di = cur.idle - prev.idle;
  if (!(dt > 0) || di < 0) return null;
  return round1(Math.min(100, Math.max(0, (1 - di / dt) * 100)));
}

/** Bytes per second between two counter readings; null on a reset (a smaller counter) or no time. */
export function rate(prev: number, cur: number, dtMs: number): number | null {
  if (!(dtMs > 0) || cur < prev) return null;
  return Math.round((cur - prev) / (dtMs / 1000));
}

/** Received and sent byte counters at a moment. */
export interface NetCounters {
  at: number;
  rx: number;
  tx: number;
}

/** The network rates between two readings, or null on the first or after a counter reset. */
export function netRates(
  prev: NetCounters | null,
  cur: NetCounters,
): { rxBps: number; txBps: number } | null {
  if (!prev) return null;
  const rx = rate(prev.rx, cur.rx, cur.at - prev.at);
  const tx = rate(prev.tx, cur.tx, cur.at - prev.at);
  return rx === null || tx === null ? null : { rxBps: rx, txBps: tx };
}

export const round1 = (n: number) => Math.round(n * 10) / 10;

// ---- disks ----

export interface DfRow {
  fs: string;
  totalKb: number;
  usedKb: number;
  availKb: number;
  mount: string;
}

/**
 * `df -kP` output: `Filesystem 1024-blocks Used Available Capacity Mounted on`. The filesystem
 * and the mount point may hold spaces, so the numbers anchor the split.
 */
export function parseDfKP(text: string): DfRow[] {
  const rows: DfRow[] = [];
  for (const line of text.split("\n").slice(1)) {
    const m = /^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+%|-)\s+(\/.*?)\s*$/.exec(line);
    if (!m) continue;
    rows.push({ fs: m[1], totalKb: +m[2], usedKb: +m[3], availKb: +m[4], mount: m[6] });
  }
  return rows;
}

/** A volume's name: the mount point's last segment, `root` for `/` (or a drive's letter). */
export function diskName(mount: string): string {
  const parts = mount.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return "root";
  return parts[parts.length - 1].replace(/:$/, "") || "root";
}

const KB_PER_GB = 1024 * 1024;

/** df rows as sample disks (GiB, one decimal), dropping empty pseudo filesystems. */
export function dfDisks(rows: DfRow[]): Sample["disk"] {
  return rows.filter((r) => r.totalKb > 0).map((r) => ({
    name: diskName(r.mount),
    mount: r.mount,
    totalGb: round1(r.totalKb / KB_PER_GB),
    freeGb: round1(r.availKb / KB_PER_GB),
  }));
}

// ---- processes ----

export interface ProcRow {
  pid: number;
  name: string;
  cpuPct: number;
  rssMb: number;
}

/** A process's name as sent: the executable's base name, never a path or its arguments. */
export function exeBaseName(nameOrPath: string): string {
  const first = nameOrPath.trim();
  const base = first.split(/[\\/]/).pop() ?? "";
  return base.slice(0, 100);
}

/** The top 10 by CPU, plus any of the top 10 by RSS not among them; ordered by CPU. */
export function topProcs(rows: ProcRow[], n = 10): ProcRow[] {
  const byCpu = [...rows].sort((a, b) => b.cpuPct - a.cpuPct || a.pid - b.pid).slice(0, n);
  const byRss = [...rows].sort((a, b) => b.rssMb - a.rssMb || a.pid - b.pid).slice(0, n);
  const seen = new Set(byCpu.map((r) => r.pid));
  const out = [...byCpu];
  for (const r of byRss) if (!seen.has(r.pid)) out.push(r);
  return out.map((r) => ({ ...r, cpuPct: round1(r.cpuPct), rssMb: round1(r.rssMb) }));
}

/** An empty sample at `t`: what a probe set fills. */
export function emptySample(t: number): Sample {
  return {
    t,
    cpu: { pct: null, cores: [], load: null },
    mem: null,
    swap: null,
    disk: [],
    net: null,
    temps: [],
    gpu: null,
  };
}
