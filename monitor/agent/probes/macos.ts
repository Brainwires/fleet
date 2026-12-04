// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// macOS probes, none needing root, all from the stock command-line tools:
// - `sysctl -n hw.ncpu hw.memsize vm.loadavg vm.swapusage kern.boottime`: cores, memory, load,
//   swap, boot time (one call);
// - `vm_stat` pages: available = free + inactive + speculative + purgeable, used = total − that;
// - `memory_pressure -Q`: pressure = 100 − "System-wide memory free percentage" (null without it);
// - CPU: the "CPU usage" line of `top -l 1 -n 0` (100 − idle). Its cost: about 1 s of wall time
//   per sample (top measures over a short interval of its own) and a few tens of ms of CPU. It runs
//   in the sampler, which is never on the push path, so a 10 s cadence is unaffected. Per-core
//   figures aren't available this way: `cores` is empty on macOS. `ps` %cpu was the alternative,
//   but it is a decaying average over about a minute, so it lags too much for the host figure;
// - `ps -A -o pid=,%cpu=,rss=,comm=` for processes (comm is the executable's path: its base name
//   is sent, never arguments);
// - `netstat -ibn` byte counters (the `<Link#n>` row of each real interface), as deltas;
// - `df -kP -l`: local volumes, without the sealed system's helper volumes (`/System/Volumes/*`),
//   the Recovery volume, simulator and cryptex images (they share the root container or are
//   read-only images).
// Temperatures and the GPU are not read on macOS in this preview (empty / null).

import type { AgentInfo } from "../../shared/protocol.ts";
import type { Sample } from "../../shared/sample.ts";
import {
  dfDisks,
  type DfRow,
  emptySample,
  exeBaseName,
  guarded,
  type NetCounters,
  netRates,
  parseDfKP,
  type ProbeDeps,
  ProbeLog,
  type Prober,
  type ProcRow,
  round1,
  runText,
  topProcs,
} from "./common.ts";

export const SYSCTL_ARGS = [
  "-n",
  "hw.ncpu",
  "hw.memsize",
  "vm.loadavg",
  "vm.swapusage",
  "kern.boottime",
];

export interface MacSysctl {
  ncpu: number;
  memBytes: number;
  load: [number, number, number] | null;
  swap: { usedMb: number; totalMb: number } | null;
  bootAt: number | null;
}

/** `sysctl -n hw.ncpu hw.memsize vm.loadavg vm.swapusage kern.boottime`, one value per line. */
export function parseSysctl(text: string): MacSysctl {
  const l = text.split("\n");
  const ncpu = Number(l[0]?.trim());
  const memBytes = Number(l[1]?.trim());
  if (!(ncpu > 0) || !(memBytes > 0)) throw new Error("sysctl gave no cpu count or memory size");
  const lm = /\{\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\}/.exec(l[2] ?? "");
  const sw = /total = ([\d.]+)M\s+used = ([\d.]+)M/.exec(l[3] ?? "");
  const bt = /sec = (\d+)/.exec(l[4] ?? "");
  return {
    ncpu,
    memBytes,
    load: lm ? [Number(lm[1]), Number(lm[2]), Number(lm[3])] : null,
    swap: sw ? { totalMb: Math.round(Number(sw[1])), usedMb: Math.round(Number(sw[2])) } : null,
    bootAt: bt ? Number(bt[1]) * 1000 : null,
  };
}

/** `vm_stat` and the memory size as the sample's mem (pressure filled separately), in MB. */
export function parseVmStat(text: string, memBytes: number): NonNullable<Sample["mem"]> {
  const ps = /page size of (\d+) bytes/.exec(text);
  if (!ps) throw new Error("vm_stat has no page size");
  const page = Number(ps[1]);
  const pages = (key: string) => {
    const m = new RegExp(`^Pages ${key}:\\s+(\\d+)\\.`, "m").exec(text);
    return m ? Number(m[1]) : 0;
  };
  const availBytes = Math.min(
    memBytes,
    (pages("free") + pages("inactive") + pages("speculative") + pages("purgeable")) * page,
  );
  const mb = (b: number) => Math.round(b / 1048576);
  return {
    totalMb: mb(memBytes),
    usedMb: mb(memBytes - availBytes),
    availMb: mb(availBytes),
    pressure: null,
  };
}

/** `memory_pressure -Q`: 100 − the free percentage, or null. */
export function parseMemoryPressure(text: string): number | null {
  const m = /memory free percentage:\s*(\d+(?:\.\d+)?)%/.exec(text);
  return m ? round1(100 - Number(m[1])) : null;
}

/** `top -l … -n 0`: 100 − idle of the last "CPU usage" line. */
export function parseTopCpu(text: string): number | null {
  const all = [...text.matchAll(/CPU usage:.*?([\d.]+)% idle/g)];
  if (!all.length) return null;
  return round1(Math.max(0, Math.min(100, 100 - Number(all[all.length - 1][1]))));
}

/** Interfaces whose traffic isn't the machine's own (loopback, tunnels, AWDL, bridges, VMs). */
export const MAC_SKIP_IFACE = /^(lo|gif|stf|utun|awdl|llw|bridge|anpi|ap|vmenet)\d*$/;

/** `netstat -ibn`: the byte counters of the `<Link#n>` rows, summed over the real interfaces. */
export function parseNetstatIbn(text: string): { rx: number; tx: number } {
  let rx = 0, tx = 0;
  for (const line of text.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || !/^<Link#\d+>$/.test(f[2] ?? "")) continue;
    if (MAC_SKIP_IFACE.test(f[0].replace(/\*$/, ""))) continue;
    // The address column is empty for some links, so count from the end:
    // … Ibytes Opkts Oerrs Obytes Coll.
    const ib = Number(f[f.length - 5]), ob = Number(f[f.length - 2]);
    if (Number.isFinite(ib) && Number.isFinite(ob)) {
      rx += ib;
      tx += ob;
    }
  }
  return { rx, tx };
}

/** The volumes worth showing: not the sealed system's helpers or mounted images. */
export function macDfRows(rows: DfRow[]): DfRow[] {
  return rows.filter((r) =>
    !r.mount.startsWith("/System/Volumes/") &&
    !r.mount.startsWith("/Library/Developer/CoreSimulator/") &&
    !r.mount.startsWith("/private/var/run/") &&
    r.mount !== "/Volumes/Recovery" &&
    r.mount !== "/dev"
  );
}

/** `ps -A -o pid=,%cpu=,rss=,comm=` (rss in KiB; comm the executable's path, may hold spaces). */
export function parsePs(text: string): ProcRow[] {
  const out: ProcRow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    out.push({
      pid: Number(m[1]),
      name: exeBaseName(m[4]),
      cpuPct: Number(m[2]),
      rssMb: Number(m[3]) / 1024,
    });
  }
  return out;
}

export function createMacProber(d: ProbeDeps, version = ""): Prober {
  const plog = new ProbeLog(d.now, d.log);
  let prevNet: NetCounters | null = null;

  const sys = () =>
    guarded(
      plog,
      "sysctl",
      null as MacSysctl | null,
      async () => parseSysctl(await runText(d.run, "sysctl", SYSCTL_ARGS)),
    );
  const cpu = () =>
    guarded(
      plog,
      "cpu",
      null as number | null,
      async () => parseTopCpu(await runText(d.run, "top", ["-l", "1", "-n", "0"])),
    );
  const vm = () =>
    guarded(plog, "vm_stat", null as string | null, () => runText(d.run, "vm_stat", []));
  const pressure = () =>
    guarded(plog, "memory_pressure", null as number | null, async () => {
      const r = await d.run("memory_pressure", ["-Q"], 5_000);
      return r ? parseMemoryPressure(r.stdout) : null;
    });
  const net = () =>
    guarded(plog, "net", null as Sample["net"], async () => {
      const c = parseNetstatIbn(await runText(d.run, "netstat", ["-ibn"]));
      const cur = { at: d.now(), ...c };
      const out = netRates(prevNet, cur);
      prevNet = cur;
      return out;
    });
  const disk = () =>
    guarded(
      plog,
      "disk",
      [] as Sample["disk"],
      async () => dfDisks(macDfRows(parseDfKP(await runText(d.run, "df", ["-kP", "-l"])))),
    );
  const procs = () =>
    guarded(
      plog,
      "procs",
      undefined as Sample["procs"],
      async () =>
        topProcs(parsePs(await runText(d.run, "ps", ["-A", "-o", "pid=,%cpu=,rss=,comm="]))),
    );

  return {
    async sample() {
      const s = emptySample(d.now());
      const [sy, c, v, pr, n, dk, ps] = await Promise.all([
        sys(),
        cpu(),
        vm(),
        pressure(),
        net(),
        disk(),
        procs(),
      ]);
      s.cpu = { pct: c, cores: [], load: sy?.load ?? null };
      if (sy && v !== null) {
        try {
          s.mem = { ...parseVmStat(v, sy.memBytes), pressure: pr };
        } catch (e) {
          plog.fail("vm_stat", e);
        }
      }
      s.swap = sy?.swap ?? null;
      s.net = n;
      s.disk = dk;
      if (ps) s.procs = ps;
      return s;
    },
    async info(): Promise<AgentInfo> {
      const ver = await d.run("sw_vers", ["-productVersion"], 5_000);
      const brand = await d.run("sysctl", ["-n", "machdep.cpu.brand_string"], 5_000);
      const sy = await sys();
      const v = ver?.stdout.trim();
      return {
        os: v ? `macOS ${v}` : "macOS",
        arch: d.arch,
        cpuModel: brand?.stdout.trim() ?? "",
        host: d.hostname(),
        bootAt: sy?.bootAt ?? null,
        agentVersion: version,
      };
    },
    close() {},
  };
}
