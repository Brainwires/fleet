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

/**
 * The df arguments of local real filesystems. `-a` lists every mount, not one per device as df
 * picks it (in a container df's pick is often a file bind mount such as /etc/hosts);
 * `linuxDfRows` then keeps the directories and the first mount of each device.
 */
export const DF_ARGS = [
  "-kPa",
  "-x",
  "tmpfs",
  "-x",
  "devtmpfs",
  "-x",
  "overlay",
  "-x",
  "squashfs",
];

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

/** df sources that are never a disk: pseudo and virtual filesystems df may still list. */
export const PSEUDO_FS = new Set([
  "tmpfs",
  "devtmpfs",
  "overlay",
  "squashfs",
  "shm",
  "none",
  "proc",
  "sysfs",
  "cgroup",
  "cgroup2",
  "udev",
  "devpts",
  "mqueue",
  "ramfs",
  "efivarfs",
  "nsfs",
  "lxcfs",
  "binfmt_misc",
  "tracefs",
  "debugfs",
  "securityfs",
  "pstore",
  "bpf",
  "autofs",
  "hugetlbfs",
  "configfs",
  "fusectl",
]);

/** Mount points of the kernel's own trees: never a disk. */
const PSEUDO_MOUNT = /^\/(proc|sys|dev)(\/|$)/;

/**
 * The df rows that are disks: mount points that are directories (a container's file bind mounts,
 * `/etc/hosts` and the like, are files; `isDir` answering null keeps the row), under the root
 * (`hostDfRows`), not a pseudo filesystem, and one row per device (the first wins: bind mounts and
 * subvolumes of one device would count it twice).
 */
export async function linuxDfRows(
  rows: DfRow[],
  root: string,
  isDir?: (path: string) => Promise<boolean | null>,
): Promise<DfRow[]> {
  const dirs: DfRow[] = [];
  for (const row of rows) {
    if (isDir && (await isDir(row.mount)) === false) continue;
    dirs.push(row);
  }
  const seen = new Set<string>();
  const out: DfRow[] = [];
  for (const row of hostDfRows(dirs, root)) {
    if (PSEUDO_FS.has(row.fs) || row.fs.startsWith("fuse.lxcfs") || PSEUDO_MOUNT.test(row.mount)) {
      continue;
    }
    if (seen.has(row.fs)) continue;
    seen.add(row.fs);
    out.push(row);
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
export const GPU_BACKOFF_BASE_MS = 30_000;
export const GPU_BACKOFF_MAX_MS = 300_000;

/** Explicit GPU probe state: only `ENOENT` / `NotFound` transitions to permanent `absent`. */
export type GpuProbeState =
  | { readonly status: "available" }
  | { readonly status: "backoff"; readonly retryAfter: number; readonly failures: number }
  | { readonly status: "absent" };

function gpuBackoffMs(failures: number): number {
  return Math.min(GPU_BACKOFF_MAX_MS, GPU_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1));
}

function isNotFoundError(err: unknown): boolean {
  return err instanceof Deno.errors.NotFound ||
    (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT");
}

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

/** Arm cores by `CPU implementer` + `CPU part` (/proc/cpuinfo on aarch64 names no model). */
const ARM_PARTS: Record<string, string> = {
  "0x41/0xd03": "Arm Cortex-A53",
  "0x41/0xd04": "Arm Cortex-A35",
  "0x41/0xd05": "Arm Cortex-A55",
  "0x41/0xd07": "Arm Cortex-A57",
  "0x41/0xd08": "Arm Cortex-A72",
  "0x41/0xd09": "Arm Cortex-A73",
  "0x41/0xd0a": "Arm Cortex-A75",
  "0x41/0xd0b": "Arm Cortex-A76",
  "0x41/0xd0c": "Arm Neoverse-N1",
  "0x41/0xd0d": "Arm Cortex-A77",
  "0x41/0xd40": "Arm Neoverse-V1",
  "0x41/0xd41": "Arm Cortex-A78",
  "0x41/0xd46": "Arm Cortex-A510",
  "0x41/0xd47": "Arm Cortex-A710",
  "0x41/0xd49": "Arm Neoverse-N2",
  "0x41/0xd4f": "Arm Neoverse-V2",
};
const ARM_IMPLEMENTERS: Record<string, string> = {
  "0x41": "Arm",
  "0x42": "Broadcom",
  "0x43": "Cavium",
  "0x48": "HiSilicon",
  "0x4e": "NVIDIA",
  "0x51": "Qualcomm",
  "0x61": "Apple",
  "0xc0": "Ampere",
};

/** An Arm CPU from /proc/cpuinfo's `CPU implementer` / `CPU part`, or "". */
export function parseArmCpu(text: string): string {
  const field = (k: string) =>
    new RegExp(`^${k}\\s*:\\s*(0x[0-9a-fA-F]+)\\s*$`, "m").exec(text)?.[1].toLowerCase();
  const impl = field("CPU implementer"), part = field("CPU part");
  if (!impl) return "";
  const known = part ? ARM_PARTS[`${impl}/${part}`] : undefined;
  if (known) return known;
  const vendor = ARM_IMPLEMENTERS[impl] ?? `implementer ${impl}`;
  // A virtual machine may report part 0 (Apple's hypervisor does): no part then.
  return part && Number(part) !== 0 ? `${vendor} (part ${part})` : vendor;
}

/**
 * The CPU model for the agent info: /proc/cpuinfo's model line, else the device tree's model (Arm
 * boards: the board's name), else the Arm implementer and part, else the architecture.
 */
export function linuxCpuModel(
  cpuinfo: string | null,
  deviceTreeModel: string | null,
  arch: string,
): string {
  const named = cpuinfo ? parseCpuModel(cpuinfo) : "";
  if (named) return named;
  // The device tree's strings end in NUL.
  const board = deviceTreeModel?.replace(/\0/g, "").trim();
  if (board) return board;
  const arm = cpuinfo ? parseArmCpu(cpuinfo) : "";
  return arm || arch;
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
  let gpuState: GpuProbeState = { status: "available" };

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
      if (!r || r.error || !r.stdout.trim()) throw new Error("df didn't run");
      return dfDisks(await linuxDfRows(parseDfKP(r.stdout), root, d.isDir));
    });
  const temps = () =>
    guarded(plog, "temps", [] as Sample["temps"], async () => parseTemps(await readTemps(d, root)));
  const gpu = () =>
    guarded(plog, "gpu", null as Sample["gpu"], async () => {
      if (gpuState.status === "absent") return null;
      const at = d.now();
      if (gpuState.status === "backoff" && at < gpuState.retryAfter) return null;
      const enterBackoff = () => {
        const failures = (gpuState.status === "backoff" ? gpuState.failures : 0) + 1;
        gpuState = { status: "backoff", failures, retryAfter: at + gpuBackoffMs(failures) };
        return null;
      };
      let r: Awaited<ReturnType<typeof d.run>>;
      try {
        r = await d.run("nvidia-smi", NVIDIA_ARGS, NVIDIA_TIMEOUT_MS);
      } catch (e) {
        if (isNotFoundError(e)) {
          gpuState = { status: "absent" };
          return null;
        }
        return enterBackoff();
      }
      if (!r || r.error === "not_found") {
        gpuState = { status: "absent" };
        return null;
      }
      if (r.error !== undefined || r.code !== 0) {
        return enterBackoff();
      }
      gpuState = { status: "available" };
      return parseNvidiaSmi(r.stdout);
    });
  const procs = () =>
    guarded(plog, "procs", undefined as Sample["procs"], async () => {
      if (pageSize === null) {
        const r = await d.run("getconf", ["PAGESIZE"], 2_000);
        pageSize = Number(r && !r.error ? r.stdout.trim() : "") || 4096;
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
      let dtModel: string | null = null;
      if (!cpuinfo || !parseCpuModel(cpuinfo)) {
        dtModel = await d.readFile(p("/sys/firmware/devicetree/base/model")) ??
          await d.readFile(p("/proc/device-tree/model"));
      }
      return {
        os: (osText && parseOsRelease(osText)) || "Linux",
        arch: d.arch,
        cpuModel: linuxCpuModel(cpuinfo, dtModel, d.arch),
        host: hostFile || d.hostname(),
        bootAt: btime ? btime * 1000 : null,
        agentVersion: version,
      };
    },
    close() {},
  };
}
