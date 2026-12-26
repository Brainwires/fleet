// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// fleet-agent's probes (monitor/agent/probes): every parser on fixture text (Linux /proc and /sys
// files, `df -kP`, `nvidia-smi`; macOS `sysctl`, `vm_stat`, `memory_pressure`, `top`,
// `netstat -ibn`, `df`, `ps`; the Windows PowerShell child's JSON line), the deltas between
// samples, the `--root /host` prefixing, the probe error log's rate limit, and the PowerShell
// child's restart when it dies or hangs. Nothing runs on this machine: files and commands are fakes.

import { assert, assertEquals, assertFalse, assertRejects } from "@std/assert";
import {
  busyPct,
  dfDisks,
  diskName,
  exeBaseName,
  netRates,
  parseDfKP,
  type ProbeDeps,
  ProbeLog,
  type RunResult,
  topProcs,
} from "../monitor/agent/probes/common.ts";
import {
  cpuFromStat,
  createLinuxProber,
  DF_ARGS,
  hostDfRows,
  linuxCpuModel,
  linuxDfRows,
  parseArmCpu,
  parseCpuModel,
  parseLoadavg,
  parseMeminfo,
  parseNetDev,
  parseNvidiaSmi,
  parseOsRelease,
  parsePidStat,
  parsePressure,
  parseProcStat,
  parseStatm,
  parseTemps,
  procRows,
  PSEUDO_FS,
  rootPath,
} from "../monitor/agent/probes/linux.ts";
import {
  createMacProber,
  macDfRows,
  parseMemoryPressure,
  parseNetstatIbn,
  parsePs,
  parseSysctl,
  parseTopCpu,
  parseVmStat,
} from "../monitor/agent/probes/macos.ts";
import {
  type LineChild,
  parseWinLine,
  powershellArgs,
  type WinDeps,
  winSampleFields,
  WinShell,
} from "../monitor/agent/probes/windows.ts";

// ---- Linux fixtures ----

const PROC_STAT_1 = `cpu  1000 0 500 8000 500 0 0 0 0 0
cpu0 500 0 250 4000 250 0 0 0 0 0
cpu1 500 0 250 4000 250 0 0 0 0 0
intr 123456 0 0
ctxt 987654
btime 1795000000
processes 4242
`;
const PROC_STAT_2 = `cpu  1500 0 750 8250 500 0 0 0 0 0
cpu0 1000 0 500 4000 250 0 0 0 0 0
cpu1 500 0 250 4250 250 0 0 0 0 0
btime 1795000000
`;

const MEMINFO = `MemTotal:       16384000 kB
MemFree:         1024000 kB
MemAvailable:    4096000 kB
Buffers:          102400 kB
Cached:          2048000 kB
SwapCached:            0 kB
Active(anon):    1000000 kB
SwapTotal:       2097152 kB
SwapFree:        1048576 kB
`;

const PRESSURE = `some avg10=12.34 avg60=8.00 avg300=2.10 total=123456
full avg10=1.00 avg60=0.50 avg300=0.10 total=6543
`;

const NET_DEV_1 = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9999999   1000    0    0    0     0          0         0  9999999   1000    0    0    0     0       0          0
  eth0: 1000000   2000    0    0    0     0          0         0   500000   1500    0    0    0     0       0          0
  eth1:  200000    300    0    0    0     0          0         0   100000    200    0    0    0     0       0          0
docker0: 5555555    10    0    0    0     0          0         0  5555555     10    0    0    0     0       0          0
veth12ab: 777777    10    0    0    0     0          0         0   777777     10    0    0    0     0       0          0
br-0123abcd: 88888  10    0    0    0     0          0         0    88888     10    0    0    0     0       0          0
virbr0: 4444      10    0    0    0     0          0         0     4444     10    0    0    0     0       0          0
`;
const NET_DEV_2 = NET_DEV_1.replace("eth0: 1000000", "eth0: 1100000").replace(
  "500000   1500",
  "520000   1500",
);

const DF_LINUX = `Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/sda2        102400000  51200000  46080000      53% /
/dev/sda1           523248      6220    517028       2% /boot/efi
/dev/sdb1       1048576000 104857600 943718400      10% /srv/data volume
`;

const DF_DOCKER = `Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/sda2        102400000  51200000  46080000      53% /host
/dev/sda1           523248      6220    517028       2% /host/boot/efi
/dev/sdc1         20971520   1048576  19922944       6% /var/lib/fleet-agent
/dev/sda2        102400000  51200000  46080000      53% /etc/hostname
`;

const PID_STAT_1 =
  "4242 (node worker (x)) S 1 4242 4242 0 -1 4194560 100 0 0 0 300 100 0 0 20 0 11 0 5000 1000000 2500";
const PID_STAT_2 =
  "4242 (node worker (x)) S 1 4242 4242 0 -1 4194560 100 0 0 0 450 150 0 0 20 0 11 0 5000 1000000 2500";

// ---- Linux ----

Deno.test("linux: /proc/stat parses all and each core, deltas give busy percent", () => {
  const a = parseProcStat(PROC_STAT_1), b = parseProcStat(PROC_STAT_2);
  assertEquals(a.all, { idle: 8500, total: 10000 });
  assertEquals(a.cores.length, 2);
  assertEquals(a.btime, 1795000000);
  // all: total +1000, idle +250 → 75 %; core0: +750 total, +0 idle → 100 %; core1: +250 idle only.
  assertEquals(cpuFromStat(a, b), { pct: 75, cores: [100, 0] });
  assertEquals(cpuFromStat(null, a), { pct: null, cores: [] });
  assertEquals(busyPct(a.all, a.all), null);
});

Deno.test("linux: loadavg, meminfo, pressure", () => {
  assertEquals(parseLoadavg("0.52 0.58 0.59 2/1234 56789\n"), [0.52, 0.58, 0.59]);
  const m = parseMeminfo(MEMINFO);
  assertEquals(m.mem, { totalMb: 16000, usedMb: 12000, availMb: 4000, pressure: null });
  assertEquals(m.swap, { usedMb: 1024, totalMb: 2048 });
  // No MemAvailable (an old kernel): free + buffers + cached.
  const old = parseMeminfo(MEMINFO.replace(/MemAvailable.*\n/, ""));
  assertEquals(old.mem.availMb, Math.round((1024000 + 102400 + 2048000) / 1024));
  assertEquals(parsePressure(PRESSURE), 12.3);
  assertEquals(parsePressure("full avg10=1.00"), null);
});

Deno.test("linux: net/dev sums real interfaces only; rates from deltas", () => {
  assertEquals(parseNetDev(NET_DEV_1), { rx: 1200000, tx: 600000 });
  const a = { at: 0, ...parseNetDev(NET_DEV_1) }, b = { at: 10_000, ...parseNetDev(NET_DEV_2) };
  assertEquals(netRates(a, b), { rxBps: 10000, txBps: 2000 });
  assertEquals(netRates(null, b), null);
  // A counter reset (a smaller value) gives no rate rather than a negative one.
  assertEquals(netRates(b, { ...a, at: 20_000 }), null);
});

Deno.test("df -kP: rows with spaces in the mount, names, GiB", () => {
  const rows = parseDfKP(DF_LINUX);
  assertEquals(rows.map((r) => r.mount), ["/", "/boot/efi", "/srv/data volume"]);
  assertEquals(dfDisks(rows)[0], { name: "root", mount: "/", totalGb: 97.7, freeGb: 43.9 });
  assertEquals(dfDisks(rows).map((d) => d.name), ["root", "efi", "data volume"]);
  assertEquals(diskName("/"), "root");
  assertEquals(diskName("C:\\"), "C");
  assertEquals(DF_ARGS, [
    "-kPa",
    "-x",
    "tmpfs",
    "-x",
    "devtmpfs",
    "-x",
    "overlay",
    "-x",
    "squashfs",
  ]);
});

Deno.test("--root: paths are prefixed; df keeps the host's mounts with the prefix stripped", () => {
  assertEquals(rootPath("", "/proc/stat"), "/proc/stat");
  assertEquals(rootPath("/host", "/proc/stat"), "/host/proc/stat");
  assertEquals(rootPath("/host/", "/sys/class/thermal"), "/host/sys/class/thermal");
  const rows = hostDfRows(parseDfKP(DF_DOCKER), "/host");
  assertEquals(rows.map((r) => r.mount), ["/", "/boot/efi"]);
  assertEquals(hostDfRows(parseDfKP(DF_DOCKER), "").length, 4);
});

// df in a plain container: file bind mounts on the host's disk, pseudo filesystems, a bind mount
// of a directory on the same device as /.
const DF_CONTAINER = `Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/vda1         61202244  20000000  38069452      35% /data
/dev/vda1         61202244  20000000  38069452      35% /etc/hosts
/dev/vda1         61202244  20000000  38069452      35% /e2e.sh
shm                  65536         0     65536       0% /dev/shm
none               4096000         0   4096000       0% /sys/fs/cgroup
/dev/vdb1         10255636   1048576   9190676      11% /srv
/dev/vdb1         10255636   1048576   9190676      11% /srv/again
efivarfs               128        20       108      16% /sys/firmware/efi/efivars
`;

Deno.test("linux df: file mounts, pseudo filesystems and repeated devices are not disks", async () => {
  const files = new Set(["/etc/hosts", "/e2e.sh"]);
  const isDir = (p: string) => Promise.resolve(files.has(p) ? false : p === "/srv" ? null : true);
  const rows = await linuxDfRows(parseDfKP(DF_CONTAINER), "", isDir);
  // /srv can't be stat'ed (null): kept; /srv/again repeats /dev/vdb1: dropped.
  assertEquals(rows.map((r) => r.mount), ["/data", "/srv"]);
  // Without isDir the file mounts are deduped away behind /data anyway; pseudo rows still go.
  assertEquals(
    (await linuxDfRows(parseDfKP(DF_CONTAINER), "")).map((r) => r.mount),
    ["/data", "/srv"],
  );
  // With a root: the dir check sees the unstripped path, dedupe runs on the host's rows only.
  const asked: string[] = [];
  const hostRows = await linuxDfRows(parseDfKP(DF_DOCKER), "/host", (p) => {
    asked.push(p);
    return Promise.resolve(p !== "/etc/hostname");
  });
  assertEquals(hostRows.map((r) => r.mount), ["/", "/boot/efi"]);
  assert(asked.includes("/host/boot/efi"));
  assert(PSEUDO_FS.has("tmpfs") && PSEUDO_FS.has("overlay"));
});

Deno.test("linux cpuModel: the model line, else the device tree, else the Arm part, else arch", () => {
  const armInfo = "processor\t: 0\nBogoMIPS\t: 50.00\nCPU implementer\t: 0x41\n" +
    "CPU architecture: 8\nCPU variant\t: 0x3\nCPU part\t: 0xd0c\nCPU revision\t: 1\n";
  assertEquals(parseCpuModel(armInfo), "");
  assertEquals(parseArmCpu(armInfo), "Arm Neoverse-N1");
  assertEquals(
    parseArmCpu("CPU implementer\t: 0x61\nCPU part\t: 0x039\n"),
    "Apple (part 0x039)",
  );
  assertEquals(parseArmCpu("CPU implementer\t: 0x61\nCPU part\t: 0x000\n"), "Apple");
  assertEquals(parseArmCpu("CPU implementer\t: 0x99\n"), "implementer 0x99");
  assertEquals(parseArmCpu("model name\t: x\n"), "");
  assertEquals(
    linuxCpuModel("model name\t: Example CPU\n", "Example Board\0", "x86_64"),
    "Example CPU",
  );
  assertEquals(
    linuxCpuModel(armInfo, "Example Board Rev 1.0\0", "aarch64"),
    "Example Board Rev 1.0",
  );
  assertEquals(linuxCpuModel(armInfo, null, "aarch64"), "Arm Neoverse-N1");
  assertEquals(linuxCpuModel("processor\t: 0\n", "\0", "aarch64"), "aarch64");
  assertEquals(linuxCpuModel(null, null, "aarch64"), "aarch64");
});

Deno.test("linux prober info: an aarch64 cpuinfo without a model name reads the device tree", async () => {
  const d = fakeMachine(
    {
      "/proc/cpuinfo": "processor\t: 0\nCPU implementer\t: 0x41\nCPU part\t: 0xd08\n",
      "/proc/device-tree/model": "Example Pi 4 Model B\0",
    },
    {},
    {},
  );
  d.arch = "aarch64";
  assertEquals((await createLinuxProber(d).info()).cpuModel, "Example Pi 4 Model B");
  const bare = fakeMachine({ "/proc/cpuinfo": "processor\t: 0\n" }, {}, {});
  bare.arch = "aarch64";
  assertEquals((await createLinuxProber(bare).info()).cpuModel, "aarch64");
});

Deno.test("linux: temperatures, nvidia-smi, os-release, cpuinfo", () => {
  assertEquals(
    parseTemps([
      { name: "x86_pkg_temp", raw: "54000\n" },
      { name: "acpitz", raw: "27800" },
      { name: "acpitz", raw: "29800" },
      { name: "bogus", raw: "0" },
      { name: "hot", raw: "200000" },
      { name: "nvme/Composite", raw: "nope" },
    ]),
    [{ name: "x86_pkg_temp", c: 54 }, { name: "acpitz", c: 27.8 }, { name: "acpitz#2", c: 29.8 }],
  );
  assertEquals(parseNvidiaSmi("12\n87\n"), { pct: 87 });
  assertEquals(parseNvidiaSmi("No devices were found\n"), null);
  assertEquals(
    parseOsRelease('NAME="Debian"\nPRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n'),
    "Debian GNU/Linux 12 (bookworm)",
  );
  assertEquals(
    parseCpuModel("processor\t: 0\nmodel name\t: Example CPU @ 3.00GHz\n"),
    "Example CPU @ 3.00GHz",
  );
  assertEquals(parseCpuModel("Hardware\t: BCM2835\n"), "BCM2835");
});

Deno.test("linux: processes from stat + statm, CPU from tick deltas, names never arguments", () => {
  const a = parsePidStat(PID_STAT_1)!, b = parsePidStat(PID_STAT_2)!;
  assertEquals(a, { pid: 4242, comm: "node worker (x)", ticks: 400 });
  assertEquals(b.ticks, 600);
  assertEquals(parseStatm("250000 12800 1000 10 0 5000 0"), 12800);
  const first = procRows(null, 0, [{ stat: a, residentPages: 12800 }], 4096);
  assertEquals(first, [{ pid: 4242, name: "node worker (x)", cpuPct: 0, rssMb: 50 }]);
  // 200 ticks over 10 s at 100 Hz: 2 s of CPU in 10 s = 20 % of one core.
  const next = procRows(new Map([[4242, 400]]), 10_000, [{ stat: b, residentPages: 12800 }], 4096);
  assertEquals(next[0].cpuPct, 20);
  assertEquals(exeBaseName("/usr/lib/firefox/firefox"), "firefox");
  assertEquals(exeBaseName("C:\\Program Files\\App\\app.exe"), "app.exe");
});

Deno.test("procs: the top 10 by CPU plus anything in the top 10 by RSS", () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    pid: i + 1,
    name: `p${i + 1}`,
    cpuPct: i < 12 ? 50 - i : 0,
    rssMb: i === 29 ? 9000 : i,
  }));
  const top = topProcs(rows);
  assertEquals(top.slice(0, 10).map((r) => r.pid), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert(top.some((r) => r.pid === 30), "the biggest by RSS is in");
  assertEquals(new Set(top.map((r) => r.pid)).size, top.length);
  assert(top.length <= 20);
});

/** A fake machine: files by path, folders by path, command outputs by `cmd args`. */
function fakeMachine(
  files: Record<string, string>,
  dirs: Record<string, string[]>,
  commands: Record<string, RunResult | null>,
  calls: string[] = [],
): ProbeDeps {
  let t = 1_000_000;
  return {
    readFile: (p) => Promise.resolve(files[p] ?? null),
    readDir: (p) => Promise.resolve(dirs[p] ?? null),
    run: (cmd, args) => {
      const key = [cmd, ...args].join(" ");
      calls.push(key);
      return Promise.resolve(key in commands ? commands[key] : null);
    },
    now: () => (t += 10_000),
    log: () => {},
    hostname: () => "web-1",
    arch: "x86_64",
  };
}

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });

Deno.test("linux prober: --root /host reads every path under the prefix; deltas across samples", async () => {
  const R = "/host";
  const files: Record<string, string> = {
    [`${R}/proc/stat`]: PROC_STAT_1,
    [`${R}/proc/loadavg`]: "1.00 0.50 0.25 1/100 1\n",
    [`${R}/proc/meminfo`]: MEMINFO,
    [`${R}/proc/pressure/memory`]: PRESSURE,
    [`${R}/proc/net/dev`]: NET_DEV_1,
    [`${R}/sys/class/thermal/thermal_zone0/temp`]: "48000",
    [`${R}/sys/class/thermal/thermal_zone0/type`]: "x86_pkg_temp",
    [`${R}/proc/4242/stat`]: PID_STAT_1,
    [`${R}/proc/4242/statm`]: "250000 12800 1000 10 0 5000 0",
    [`${R}/etc/os-release`]: 'PRETTY_NAME="Example Linux 1"\n',
    [`${R}/etc/hostname`]: "db-1\n",
    [`${R}/proc/cpuinfo`]: "model name\t: Example CPU\n",
  };
  const dirs = {
    [`${R}/proc`]: ["4242", "self", "net"],
    [`${R}/sys/class/thermal`]: ["thermal_zone0", "cooling_device0"],
  };
  const calls: string[] = [];
  const d = fakeMachine(files, dirs, {
    [`df ${DF_ARGS.join(" ")}`]: ok(DF_DOCKER),
    "getconf PAGESIZE": ok("4096\n"),
    // nvidia-smi isn't there (null): asked once, then remembered.
  }, calls);
  const p = createLinuxProber(d, R, "1.2.3");
  const s1 = await p.sample();
  assertEquals(s1.cpu, { pct: null, cores: [], load: [1, 0.5, 0.25] });
  assertEquals(s1.mem?.pressure, 12.3);
  assertEquals(s1.net, null);
  assertEquals(s1.disk.map((x) => x.mount), ["/", "/boot/efi"]);
  assertEquals(s1.temps, [{ name: "x86_pkg_temp", c: 48 }]);
  assertEquals(s1.gpu, null);
  assertEquals(s1.procs?.[0].name, "node worker (x)");
  files[`${R}/proc/stat`] = PROC_STAT_2;
  files[`${R}/proc/net/dev`] = NET_DEV_2;
  files[`${R}/proc/4242/stat`] = PID_STAT_2;
  const s2 = await p.sample();
  assertEquals(s2.cpu.pct, 75);
  assertEquals(s2.cpu.cores, [100, 0]);
  assert(s2.net && s2.net.rxBps > 0);
  assert((s2.procs?.[0].cpuPct ?? 0) > 0);
  assertEquals(calls.filter((c) => c.startsWith("nvidia-smi")).length, 1);
  const info = await p.info();
  assertEquals(info, {
    os: "Example Linux 1",
    arch: "x86_64",
    cpuModel: "Example CPU",
    host: "db-1",
    bootAt: 1795000000000,
    agentVersion: "1.2.3",
  });
});

Deno.test("linux prober: a missing file leaves its field null and never throws", async () => {
  const d = fakeMachine({}, {}, {});
  const logs: string[] = [];
  d.log = (m) => logs.push(m);
  const s = await createLinuxProber(d).sample();
  assertEquals(s.cpu, { pct: null, cores: [], load: null });
  assertEquals(s.mem, null);
  assertEquals(s.disk, []);
  assert(logs.length > 0);
});

Deno.test("probe log: once per 10 min per probe", () => {
  let t = 0;
  const lines: string[] = [];
  const l = new ProbeLog(() => t, (m) => lines.push(m));
  l.fail("cpu", new Error("x"));
  l.fail("cpu", new Error("x"));
  l.fail("mem", "y");
  t = 599_999;
  l.fail("cpu", "x");
  t = 600_000;
  l.fail("cpu", "x");
  assertEquals(lines.length, 3);
});

// ---- macOS fixtures (neutral values) ----

const SYSCTL = `10
17179869184
{ 2.11 2.36 2.40 }
total = 1024.00M  used = 144.25M  free = 879.75M  (encrypted)
{ sec = 1795000000, usec = 123456 } Mon Nov 16 10:00:00 2026
`;

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    13191.
Pages active:                                 292938.
Pages inactive:                               285948.
Pages speculative:                              4948.
Pages throttled:                                   0.
Pages wired down:                             254675.
Pages purgeable:                                   5.
"Translation faults":                    17223798472.
Pages copy-on-write:                       326750108.
File-backed pages:                            126638.
Anonymous pages:                              457196.
Pages stored in compressor:                  1046570.
Pages occupied by compressor:                 684121.
`;

const MEMORY_PRESSURE = `The system has 17179869184 (1048576 pages with a page size of 16384).
System-wide memory free percentage: 38%
`;

const TOP = `Processes: 712 total, 3 running, 709 sleeping, 4210 threads
2026/11/16 10:00:00
Load Avg: 2.11, 2.36, 2.40
CPU usage: 8.62% user, 12.73% sys, 78.64% idle
SharedLibs: 1000M resident, 100M data, 50M linkedit.
`;

const NETSTAT =
  `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                      104286604     0 62032957620 104286604     0 62032957620     0
lo0        16384 127           127.0.0.1       104286604     - 62032957620 104286604     - 62032957620     -
gif0*      1280  <Link#2>                             0     0          0        0     0          0     0
anpi0      1500  <Link#5>    02:00:00:00:00:05        0     0          0        0     0          0     0
en0        1500  <Link#7>    02:00:00:00:00:07 84469769     0 56293841973 236476478     0 300139440987     0
en0        1500  fe80::1%en0 fe80:7::1         84469769     - 56293841973 236476478     - 300139440987     -
en1        1500  <Link#8>    02:00:00:00:00:08     1000     0    1000000      500     0     200000     0
utun0      1380  <Link#9>                           100     0      50000      100     0      50000     0
`;

const DF_MAC = `Filesystem     1024-blocks       Used Available Capacity  Mounted on
/dev/disk3s1s1   482746452   13433500 158342108     8%    /
/dev/disk3s6     482746452   18874500 158342108    11%    /System/Volumes/VM
/dev/disk3s5     482746452  280047636 158342108    64%    /System/Volumes/Data
/dev/disk5s1     586464928  438748608 147550156    75%    /Volumes/Backup Disk
/dev/disk8s1      17821696   17291928    484512    98%    /Library/Developer/CoreSimulator/Volumes/iOS_1
/dev/disk12s1      3219456    3098224    107784    97%    /private/var/run/com.apple.security.cryptexd/mnt/x
`;

const PS = `    1   0.2  13344 /sbin/launchd
  101  12.5  10608 /usr/libexec/logd
  555 140.0 2097152 /Applications/Example App.app/Contents/MacOS/Example App
`;

Deno.test("macos: sysctl, vm_stat, memory_pressure, top", () => {
  assertEquals(parseSysctl(SYSCTL), {
    ncpu: 10,
    memBytes: 17179869184,
    load: [2.11, 2.36, 2.4],
    swap: { totalMb: 1024, usedMb: 144 },
    bootAt: 1795000000000,
  });
  const avail = (13191 + 285948 + 4948 + 5) * 16384;
  assertEquals(parseVmStat(VM_STAT, 17179869184), {
    totalMb: 16384,
    usedMb: Math.round((17179869184 - avail) / 1048576),
    availMb: Math.round(avail / 1048576),
    pressure: null,
  });
  assertEquals(parseMemoryPressure(MEMORY_PRESSURE), 62);
  assertEquals(parseMemoryPressure("nothing"), null);
  assertEquals(parseTopCpu(TOP), 21.4);
  // Two samples (-l 2): the last line counts.
  assertEquals(parseTopCpu(`${TOP}CPU usage: 1% user, 1% sys, 98.00% idle\n`), 2);
});

Deno.test("macos: netstat -ibn link rows of real interfaces, df without system helpers, ps", () => {
  assertEquals(parseNetstatIbn(NETSTAT), { rx: 56293841973 + 1000000, tx: 300139440987 + 200000 });
  const disks = dfDisks(macDfRows(parseDfKP(DF_MAC)));
  assertEquals(disks.map((d) => [d.name, d.mount]), [["root", "/"], [
    "Backup Disk",
    "/Volumes/Backup Disk",
  ]]);
  assertEquals(parsePs(PS), [
    { pid: 1, name: "launchd", cpuPct: 0.2, rssMb: 13344 / 1024 },
    { pid: 101, name: "logd", cpuPct: 12.5, rssMb: 10608 / 1024 },
    { pid: 555, name: "Example App", cpuPct: 140, rssMb: 2048 },
  ]);
});

Deno.test("macos prober: one sample from the commands, net from deltas, info", async () => {
  const commands: Record<string, RunResult | null> = {
    "sysctl -n hw.ncpu hw.memsize vm.loadavg vm.swapusage kern.boottime": ok(SYSCTL),
    "top -l 1 -n 0": ok(TOP),
    "vm_stat": ok(VM_STAT),
    "memory_pressure -Q": ok(MEMORY_PRESSURE),
    "netstat -ibn": ok(NETSTAT),
    "df -kP -l": ok(DF_MAC),
    "ps -A -o pid=,%cpu=,rss=,comm=": ok(PS),
    "sw_vers -productVersion": ok("15.1\n"),
    "sysctl -n machdep.cpu.brand_string": ok("Example M1\n"),
  };
  const d = fakeMachine({}, {}, commands);
  const p = createMacProber(d, "1.2.3");
  const s = await p.sample();
  assertEquals(s.cpu, { pct: 21.4, cores: [], load: [2.11, 2.36, 2.4] });
  assertEquals(s.mem?.pressure, 62);
  assertEquals(s.swap, { totalMb: 1024, usedMb: 144 });
  assertEquals(s.net, null);
  assertEquals(s.temps, []);
  assertEquals(s.gpu, null);
  assertEquals(s.procs?.[0].name, "Example App");
  commands["netstat -ibn"] = ok(NETSTAT.replace("1000000      500", "1100000      500"));
  const s2 = await p.sample();
  // The fake clock moves 10 s per read: 20 s between the two netstat readings.
  assertEquals(s2.net, { rxBps: 5000, txBps: 0 });
  const info = await p.info();
  assertEquals(info.os, "macOS 15.1");
  assertEquals(info.cpuModel, "Example M1");
  assertEquals(info.bootAt, 1795000000000);
  assertEquals(info.host, "web-1");
});

// ---- Windows ----

const WIN_LINE = JSON.stringify({
  id: 3,
  cpu: [
    { name: "_Total", pct: 37 },
    { name: "1", pct: 50 },
    { name: "0", pct: 24 },
  ],
  mem: { totalKb: 16777216, freeKb: 4194304 },
  page: { allocMb: 2048, usedMb: 300 },
  disks: [{ id: "C:", size: 255953203200, free: 107374182400 }, { id: "D:", size: 0, free: 0 }],
  net: [
    { name: "Example Ethernet Adapter", rx: 1500, tx: 700 },
    { name: "isatap.example.com", rx: 99, tx: 99 },
  ],
  procs: [
    { pid: 1234, name: "chrome#3", cpu: 120, ws: 524288000 },
    { pid: 4, name: "System", cpu: 1, ws: 1048576 },
  ],
});

Deno.test("windows: the JSON line as the sample's fields", () => {
  const f = winSampleFields(parseWinLine(WIN_LINE));
  assertEquals(f.cpu, { pct: 37, cores: [24, 50], load: null });
  assertEquals(f.mem, { totalMb: 16384, usedMb: 12288, availMb: 4096, pressure: null });
  assertEquals(f.swap, { usedMb: 300, totalMb: 2048 });
  assertEquals(f.disk, [{ name: "C", mount: "C:\\", totalGb: 238.4, freeGb: 100 }]);
  assertEquals(f.net, { rxBps: 1500, txBps: 700 });
  assertEquals(f.procs?.[0], { pid: 1234, name: "chrome", cpuPct: 120, rssMb: 500 });
  // A single element ConvertTo-Json wrote as an object, not an array.
  const one = parseWinLine(
    JSON.stringify({ id: 1, disks: { id: "C:", size: 1073741824, free: 0 } }),
  );
  assertEquals(winSampleFields(one).disk?.length, 1);
  // The script goes as -EncodedCommand (UTF-16LE base64).
  const args = powershellArgs("ab");
  assertEquals(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assertEquals(atob(args[3]), "a\0b\0");
});

/** A scripted PowerShell child: answers per request, or stays silent, or exits. */
function fakeChild(mode: "answer" | "hang" | "exit", log: string[]): LineChild {
  const pending: ((l: string | null) => void)[] = [];
  const queued: (string | null)[] = [];
  const push = (l: string | null) => {
    const w = pending.shift();
    if (w) w(l);
    else queued.push(l);
  };
  return {
    write(line) {
      log.push(`write ${line.trim()}`);
      const id = Number(line.trim().split(" ")[1]);
      if (mode === "answer") {
        push("WARNING: some noise");
        push(JSON.stringify({ id: id - 1 })); // a stale answer, skipped
        push(JSON.stringify({ id, cpu: [{ name: "_Total", pct: 5 }] }));
      } else if (mode === "exit") push(null);
      return Promise.resolve();
    },
    readLine() {
      if (queued.length) return Promise.resolve(queued.shift()!);
      return new Promise((r) => pending.push(r));
    },
    kill() {
      log.push("kill");
      push(null);
    },
  };
}

Deno.test("windows: the child is reused, restarted after it exits or hangs past 5 s", async () => {
  const log: string[] = [];
  const modes: ("answer" | "hang" | "exit")[] = ["exit", "hang", "answer"];
  let fireTimeout: (() => void) | null = null;
  const d = {
    ...fakeMachine({}, {}, {}),
    spawnLines: (cmd: string) => {
      log.push(`spawn ${cmd}`);
      return fakeChild(modes.shift()!, log);
    },
    delay: (_ms: number, signal: AbortSignal) =>
      new Promise<void>((r) => {
        fireTimeout = r;
        signal.addEventListener("abort", () => (fireTimeout = null));
      }),
  } satisfies WinDeps;
  const sh = new WinShell(d);
  // The first child exits on its first request.
  await assertRejects(() => sh.request("sample"), Error, "exited");
  assertEquals(sh.starts, 1);
  // The second never answers: the 5 s timeout kills it.
  const hung = sh.request("sample");
  await new Promise((r) => setTimeout(r, 0));
  assert(fireTimeout, "the timeout is armed");
  (fireTimeout as () => void)();
  await assertRejects(() => hung, Error, "5 s");
  assertEquals(sh.starts, 2);
  // The third answers (past the noise and a stale line), and is reused.
  assertEquals((await sh.request("sample")).cpu?.[0].pct, 5);
  assertEquals((await sh.request("info")).id, 4);
  assertEquals(sh.starts, 3);
  assertEquals(log.filter((l) => l === "kill").length, 2);
  sh.close();
  assertFalse(log.some((l) => l.startsWith("spawn ") && l !== "spawn powershell"));
});

Deno.test("B-16: LinuxProber GPU backs off on transient timeout and recovers; only ENOENT is permanent absent", async () => {
  let now = 1_000_000;
  let gpuCalls = 0;
  let gpuResponse: RunResult | null = { code: -1, stdout: "", stderr: "", error: "timeout" };
  const d: ProbeDeps = {
    readFile: () => Promise.resolve(null),
    readDir: () => Promise.resolve(null),
    run: (cmd) => {
      if (cmd === "nvidia-smi") {
        gpuCalls++;
        return Promise.resolve(gpuResponse);
      }
      return Promise.resolve(null);
    },
    now: () => now,
    log: () => {},
    hostname: () => "gpu-1",
    arch: "x86_64",
  };
  const p = createLinuxProber(d);
  // First sample times out: enters 30s backoff, does NOT become permanently absent.
  assertEquals((await p.sample()).gpu, null);
  assertEquals(gpuCalls, 1);
  // Within backoff window: skipped.
  now += 10_000;
  assertEquals((await p.sample()).gpu, null);
  assertEquals(gpuCalls, 1);
  // Past backoff window: retries and recovers when nvidia-smi answers again.
  gpuResponse = ok("64\n");
  now += 25_000;
  assertEquals((await p.sample()).gpu, { pct: 64 });
  assertEquals(gpuCalls, 2);

  // Explicit not_found transitions permanently to absent.
  gpuResponse = { code: -1, stdout: "", stderr: "", error: "not_found" };
  now += 10_000;
  assertEquals((await p.sample()).gpu, null);
  assertEquals(gpuCalls, 3);
  gpuResponse = ok("99\n");
  now += 1_000_000;
  assertEquals((await p.sample()).gpu, null);
  assertEquals(gpuCalls, 3, "permanent absent stops polling nvidia-smi");
});

Deno.test("B-16: WinShell close() rejects queued requests cleanly without respawning PowerShell", async () => {
  const log: string[] = [];
  const d = {
    ...fakeMachine({}, {}, {}),
    spawnLines: (cmd: string) => {
      log.push(`spawn ${cmd}`);
      return fakeChild("hang", log);
    },
    delay: (_ms: number, _signal: AbortSignal) => new Promise<void>(() => {}),
  } satisfies WinDeps;
  const sh = new WinShell(d);
  const first = sh.request("sample");
  const queued = sh.request("info");
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(sh.starts, 1);
  sh.close();
  assertEquals(sh.state.status, "closed");
  await assertRejects(() => first, Error, "closed");
  await assertRejects(() => queued, Error, "closed");
  await assertRejects(() => sh.request("sample"), Error, "closed");
  assertEquals(sh.starts, 1, "must never respawn PowerShell after close()");
});
