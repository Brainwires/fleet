// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Linux probes, none needing root: `/proc/stat` (all CPUs and each core, as deltas between
// samples), `/proc/loadavg`, `/proc/meminfo` (MemTotal, MemAvailable, Swap*), `/proc/pressure/memory`
// (`some avg10`, else null), `/proc/net/dev` (summed over the real interfaces: lo, docker*, veth*,
// br-* and virbr* are skipped), `df -kP` over local real filesystems, temperatures from the thermal
// zones and hwmon, the GPU from `nvidia-smi` when there is one (2 s timeout; its absence is
// remembered), and processes from `/proc/[pid]/stat` + `statm` (deltas of utime + stime).
//
// `--root /host` (the Docker image, which mounts the host's `/` at `/host` with `--pid host
// --network host`) prefixes every /proc, /sys and /etc path, and keeps only the df rows under the
// prefix, reported with it stripped (Docker bind mounts are recursive, so the host's mounts appear
// below `/host`). The parsers are pure over the files' text; the reader takes an injected machine.

import type { AgentInfo } from "../../shared/protocol.ts";
import type { Sample } from "../../shared/sample.ts";
import {
  busyPct,
  type CpuTimes,
  dfDisks,
  type DfRow,
  emptySample,
  exeBaseName,
  fileText,
  guarded,
  type NetCounters,
  netRates,
  parseDfKP,
  ProbeDeps,
  ProbeLog,
  type Prober,
  type ProcRow,
  round1,
  topProcs,
} from "./common.ts";

/** A path under the root the probes read the host through ("" or "/" for this machine). */
export function rootPath(root: string, path: string): string {
  const r = root.replace(/\/+$/, "");
  return r ? `${r}${path}` : path;
}

// ---- /proc/stat ----

export interface ProcStat {
  all: CpuTimes;
  cores: CpuTimes[];
  /** Boot time, epoch seconds (`btime`), or null. */
  btime: number | null;
}

/** `/proc/stat`: idle = idle + iowait; total = user..steal (guest is already in user). */
export function parseProcStat(text: string): ProcStat {
  let all: CpuTimes | null = null;
  const cores: CpuTimes[] = [];
  let btime: number | null = null;
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f[0] === "btime") btime = Number(f[1]) || null;
    if (!/^cpu\d*$/.test(f[0] ?? "")) continue;
    const n = f.slice(1, 9).map(Number);
    while (n.length < 8) n.push(0);
    if (n.some((x) => !Number.isFinite(x))) continue;
    const times = { idle: n[3] + n[4], total: n.reduce((a, b) => a + b, 0) };
    if (f[0] === "cpu") all = times;
    else cores.push(times);
  }
  if (!all) throw new Error("/proc/stat has no cpu line");
  return { all, cores, btime };
}

/** The busy percent of all CPUs and of each core between two `/proc/stat` readings. */
export function cpuFromStat(
  prev: ProcStat | null,
  cur: ProcStat,
): { pct: number | null; cores: number[] } {
  if (!prev) return { pct: null, cores: [] };
  const cores = cur.cores.length === prev.cores.length
    ? cur.cores.map((c, i) => busyPct(prev.cores[i], c) ?? 0)
    : [];
  return { pct: busyPct(prev.all, cur.all), cores };
}

// ---- small files ----

export function parseLoadavg(text: string): [number, number, number] {
  const f = text.trim().split(/\s+/).slice(0, 3).map(Number);
  if (f.length < 3 || f.some((x) => !Number.isFinite(x))) throw new Error("bad /proc/loadavg");
  return [f[0], f[1], f[2]];
}

/** `/proc/meminfo` (kB) as the sample's mem (pressure filled separately) and swap, in MB. */
export function parseMeminfo(
  text: string,
): { mem: NonNullable<Sample["mem"]>; swap: NonNullable<Sample["swap"]> } {
  const kb = new Map<string, number>();
  for (const line of text.split("\n")) {
    const m = /^(\w+(?:\(\w+\))?):\s+(\d+)/.exec(line);
    if (m) kb.set(m[1], Number(m[2]));
  }
  const total = kb.get("MemTotal");
  if (!total) throw new Error("/proc/meminfo has no MemTotal");
  const avail = kb.get("MemAvailable") ??
    (kb.get("MemFree") ?? 0) + (kb.get("Buffers") ?? 0) + (kb.get("Cached") ?? 0);
  const swapTotal = kb.get("SwapTotal") ?? 0;
  const swapFree = kb.get("SwapFree") ?? swapTotal;
  const mb = (k: number) => Math.round(k / 1024);
  return {
    mem: { totalMb: mb(total), usedMb: mb(total - avail), availMb: mb(avail), pressure: null },
    swap: { usedMb: mb(swapTotal - swapFree), totalMb: mb(swapTotal) },
  };
}

/** `/proc/pressure/memory`: the `some` line's avg10 (a percentage), or null. */
export function parsePressure(text: string): number | null {
  const m = /^some\b.*\bavg10=([\d.]+)/m.exec(text);
  return m ? round1(Number(m[1])) : null;
}

/** Interfaces whose traffic isn't the machine's own: loopback, containers, bridges. */
export const SKIP_IFACE = /^(lo|docker.*|veth.*|br-.*|virbr.*)$/;

/** `/proc/net/dev`: received and sent bytes summed over the real interfaces. */
export function parseNetDev(text: string): { rx: number; tx: number } {
  let rx = 0, tx = 0, seen = 0;
  for (const line of text.split("\n")) {
    const m = /^\s*([^:\s]+):\s*(.*)$/.exec(line);
    if (!m || SKIP_IFACE.test(m[1])) continue;
    const f = m[2].trim().split(/\s+/).map(Number);
    if (f.length < 9) continue;
    rx += f[0];
    tx += f[8];
    seen++;
  }
  if (!seen && !/:/.test(text)) throw new Error("bad /proc/net/dev");
  return { rx, tx };
}

/** The df arguments of local real filesystems. */
export const DF_ARGS = ["-kP", "-x", "tmpfs", "-x", "devtmpfs", "-x", "overlay", "-x", "squashfs"];

/**
 * The df rows of the host. With a root, only the rows at or below it, the prefix stripped (the
 * container's own filesystems are dropped); otherwise all of them.
 */
export function hostDfRows(rows: DfRow[], root: string): DfRow[] {
  const r = root.replace(/\/+$/, "");
  if (!r) return rows;
  const out: DfRow[] = [];
  for (const row of rows) {
    if (row.mount === r) out.push({ ...row, mount: "/" });
    else if (row.mount.startsWith(`${r}/`)) out.push({ ...row, mount: row.mount.slice(r.length) });
  }
  return out;
}

// ---- temperatures ----

/** One raw sensor reading: where it came from and its millidegree text. */
export interface TempReading {
  name: string;
  raw: string;
}

/** Sensor readings as sample temps: °C, one decimal, implausible values dropped, names unique. */
export function parseTemps(readings: TempReading[], max = 16): Sample["temps"] {
  const out: Sample["temps"] = [];
  const used = new Map<string, number>();
  for (const r of readings) {
    const milli = Number(r.raw.trim());
    if (!Number.isFinite(milli)) continue;
    const c = milli / 1000;
    if (c <= 0 || c >= 150) continue;
    const n = (used.get(r.name) ?? 0) + 1;
    used.set(r.name, n);
    out.push({ name: n === 1 ? r.name : `${r.name}#${n}`, c: round1(c) });
    if (out.length >= max) break;
  }
  return out;
}

/** The thermal zones' and hwmon sensors' readings under `root`. */
export async function readTemps(d: ProbeDeps, root: string): Promise<TempReading[]> {
  const out: TempReading[] = [];
  const thermal = rootPath(root, "/sys/class/thermal");
  for (const z of (await d.readDir(thermal) ?? []).filter((n) => /^thermal_zone\d+$/.test(n))) {
    const raw = await d.readFile(`${thermal}/${z}/temp`);
    if (raw === null) continue;
    const type = (await d.readFile(`${thermal}/${z}/type`))?.trim() || z;
    out.push({ name: type, raw });
  }
  const hwmon = rootPath(root, "/sys/class/hwmon");
  for (const h of (await d.readDir(hwmon) ?? []).filter((n) => /^hwmon\d+$/.test(n))) {
    const dir = `${hwmon}/${h}`;
    const chip = (await d.readFile(`${dir}/name`))?.trim() || h;
    for (const f of (await d.readDir(dir) ?? []).filter((n) => /^temp\d+_input$/.test(n)).sort()) {
      const raw = await d.readFile(`${dir}/${f}`);
      if (raw === null) continue;
      const label = (await d.readFile(`${dir}/${f.replace("_input", "_label")}`))?.trim();
      out.push({ name: label ? `${chip}/${label}` : chip, raw });
    }
  }
  return out;
}

// ---- GPU ----

/** `nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits`: the busiest GPU. */
export function parseNvidiaSmi(text: string): Sample["gpu"] {
  const v = text.split("\n").map((l) => l.trim()).filter((l) => /^\d+(\.\d+)?$/.test(l)).map(
    Number,
  );
  return v.length ? { pct: Math.max(...v) } : null;
}

export const NVIDIA_ARGS = ["--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"];
export const NVIDIA_TIMEOUT_MS = 2_000;

// ---- processes ----

export interface PidStat {
  pid: number;
  /** The kernel's name of the executable (`comm`, at most 15 characters): never arguments. */
  comm: string;
  /** utime + stime, clock ticks. */
  ticks: number;
}

/** `/proc/[pid]/stat`: comm may hold spaces and parentheses, so it ends at the last `)`. */
export function parsePidStat(text: string): PidStat | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  const rest = text.slice(close + 1).trim().split(/\s+/);
  // rest[0] is the state (field 3); utime and stime are fields 14 and 15.
  const utime = Number(rest[11]), stime = Number(rest[12]);
  if (!Number.isInteger(pid) || !Number.isFinite(utime) || !Number.isFinite(stime)) return null;
  return { pid, comm: text.slice(open + 1, close), ticks: utime + stime };
}

/** `/proc/[pid]/statm`: the resident pages (the second field). */
export function parseStatm(text: string): number | null {
  const n = Number(text.trim().split(/\s+/)[1]);
  return Number.isFinite(n) ? n : null;
}

/** USER_HZ: 100 on every Linux the agent targets. */
export const CLK_TCK = 100;

/** Processes with their CPU (percent of one core) from the tick deltas since the last reading. */
export function procRows(
  prev: Map<number, number> | null,
  dtMs: number,
  cur: { stat: PidStat; residentPages: number }[],
  pageSize: number,
): ProcRow[] {
  return cur.map(({ stat, residentPages }) => {
    const before = prev?.get(stat.pid);
    const d = before === undefined || stat.ticks < before || !(dtMs > 0) ? 0 : stat.ticks - before;
    return {
      pid: stat.pid,
      name: exeBaseName(stat.comm),
      cpuPct: (d / CLK_TCK) / (dtMs / 1000) * 100 || 0,
      rssMb: residentPages * pageSize / 1048576,
    };
  });
}

// ---- info ----

/** `/etc/os-release`'s PRETTY_NAME, or null. */
export function parseOsRelease(text: string): string | null {
  const m = /^PRETTY_NAME=("?)(.*)\1\s*$/m.exec(text);
  return m ? m[2] : null;
}

/** `/proc/cpuinfo`'s model: `model name` (x86), else `Hardware` / `Model` (Arm boards). */
export function parseCpuModel(text: string): string {
  for (const key of ["model name", "Hardware", "Model", "cpu model"]) {
    const m = new RegExp(`^${key}\\s*:\\s*(.+)$`, "m").exec(text);
    if (m) return m[1].trim();
  }
  return "";
}

// ---- the probe set ----

export function createLinuxProber(d: ProbeDeps, root = "", version = ""): Prober {
  const plog = new ProbeLog(d.now, d.log);
  const p = (path: string) => rootPath(root, path);
  let prevStat: ProcStat | null = null;
  let prevNet: NetCounters | null = null;
  let prevTicks: Map<number, number> | null = null;
  let prevProcAt = 0;
  let pageSize: number | null = null;
  let gpuAbsent = false;

  const cpu = () =>
    guarded(plog, "cpu", { pct: null, cores: [] as number[] }, async () => {
      const cur = parseProcStat(await fileText(d.readFile, p("/proc/stat")));
      const out = cpuFromStat(prevStat, cur);
      prevStat = cur;
      return out;
    });
  const load = () =>
    guarded(
      plog,
      "load",
      null,
      async () => parseLoadavg(await fileText(d.readFile, p("/proc/loadavg"))),
    );
  const mem = () =>
    guarded(plog, "mem", { mem: null, swap: null } as Pick<Sample, "mem" | "swap">, async () => {
      const m = parseMeminfo(await fileText(d.readFile, p("/proc/meminfo")));
      const pr = await d.readFile(p("/proc/pressure/memory"));
      return { mem: { ...m.mem, pressure: pr === null ? null : parsePressure(pr) }, swap: m.swap };
    });
  const net = () =>
    guarded(plog, "net", null as Sample["net"], async () => {
      const c = parseNetDev(await fileText(d.readFile, p("/proc/net/dev")));
      const cur = { at: d.now(), ...c };
      const out = netRates(prevNet, cur);
      prevNet = cur;
      return out;
    });
  const disk = () =>
    guarded(plog, "disk", [] as Sample["disk"], async () => {
      const r = await d.run("df", DF_ARGS, 5_000);
      if (!r || !r.stdout.trim()) throw new Error("df didn't run");
      return dfDisks(hostDfRows(parseDfKP(r.stdout), root));
    });
  const temps = () =>
    guarded(plog, "temps", [] as Sample["temps"], async () => parseTemps(await readTemps(d, root)));
  const gpu = () =>
    guarded(plog, "gpu", null as Sample["gpu"], async () => {
      if (gpuAbsent) return null;
      const r = await d.run("nvidia-smi", NVIDIA_ARGS, NVIDIA_TIMEOUT_MS);
      if (!r || r.code !== 0) {
        gpuAbsent = true; // cached: not asked again while this agent runs
        return null;
      }
      return parseNvidiaSmi(r.stdout);
    });
  const procs = () =>
    guarded(plog, "procs", undefined as Sample["procs"], async () => {
      if (pageSize === null) {
        const r = await d.run("getconf", ["PAGESIZE"], 2_000);
        pageSize = Number(r?.stdout.trim()) || 4096;
      }
      const names = await d.readDir(p("/proc"));
      if (!names) throw new Error("can't list /proc");
      const pids = names.filter((n) => /^\d+$/.test(n));
      const read = await Promise.all(pids.map(async (pid) => {
        const [st, sm] = await Promise.all([
          d.readFile(p(`/proc/${pid}/stat`)),
          d.readFile(p(`/proc/${pid}/statm`)),
        ]);
        const stat = st === null ? null : parsePidStat(st);
        const pages = sm === null ? null : parseStatm(sm);
        return stat && pages !== null ? { stat, residentPages: pages } : null;
      }));
      const cur = read.filter((x) => x !== null);
      const at = d.now();
      const rows = procRows(prevTicks, at - prevProcAt, cur, pageSize);
      prevTicks = new Map(cur.map((c) => [c.stat.pid, c.stat.ticks]));
      prevProcAt = at;
      return topProcs(rows);
    });

  return {
    async sample() {
      const s = emptySample(d.now());
      const [c, l, m, n, dk, t, g, pr] = await Promise.all([
        cpu(),
        load(),
        mem(),
        net(),
        disk(),
        temps(),
        gpu(),
        procs(),
      ]);
      s.cpu = { pct: c.pct, cores: c.cores, load: l };
      s.mem = m.mem;
      s.swap = m.swap;
      s.net = n;
      s.disk = dk;
      s.temps = t;
      s.gpu = g;
      if (pr) s.procs = pr;
      return s;
    },
    async info(): Promise<AgentInfo> {
      const osText = await d.readFile(p("/etc/os-release"));
      const cpuinfo = await d.readFile(p("/proc/cpuinfo"));
      const stat = await d.readFile(p("/proc/stat"));
      let btime: number | null = null;
      try {
        btime = stat === null ? null : parseProcStat(stat).btime;
      } catch { /* left null */ }
      const hostFile = root ? (await d.readFile(p("/etc/hostname")))?.trim() : "";
      return {
        os: (osText && parseOsRelease(osText)) || "Linux",
        arch: d.arch,
        cpuModel: cpuinfo ? parseCpuModel(cpuinfo) : "",
        host: hostFile || d.hostname(),
        bootAt: btime ? btime * 1000 : null,
        agentVersion: version,
      };
    },
    close() {},
  };
}
