// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Windows probes: one long-lived `powershell -NoProfile -NonInteractive` child. Its script (passed
// with -EncodedCommand, so no file is written and no execution policy applies) waits for a request
// line on stdin, `sample <id>` or `info <id>`, and answers one compressed JSON line from CIM:
// Win32_PerfFormattedData_PerfOS_Processor (all and each core), Win32_OperatingSystem (memory, boot
// time), Win32_PageFileUsage (swap), Win32_LogicalDisk DriveType=3 (local disks),
// Win32_PerfFormattedData_Tcpip_NetworkInterface (bytes/s, already rates) and
// Win32_PerfFormattedData_PerfProc_Process (the top 10 by CPU and by private working set, done in
// the script so the line stays small). A process's name is the counter instance's name, the
// executable's base name without `.exe` (and without the `#n` of duplicates): never arguments.
// Starting PowerShell costs about a second, so it starts once; the formatted counters also need a
// previous reading, which the long-lived child keeps. load is null on Windows; so are pressure,
// temperatures and the GPU in this preview. A child that dies or takes more than 5 s to answer is
// killed and started again on the next request; that sample's fields stay empty.

import type { AgentInfo } from "../../shared/protocol.ts";
import type { Sample } from "../../shared/sample.ts";
import {
  emptySample,
  exeBaseName,
  type ProbeDeps,
  ProbeLog,
  type Prober,
  round1,
  topProcs,
} from "./common.ts";

export const WIN_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
while ($null -ne ($req = [Console]::In.ReadLine())) {
  $kind, $id = $req.Split(' ')
  $r = [ordered]@{ id = [int]$id }
  $os = Get-CimInstance Win32_OperatingSystem
  if ($kind -eq 'info') {
    $r.info = @{ caption = $os.Caption; version = $os.Version;
      bootAt = ([DateTimeOffset]$os.LastBootUpTime).ToUnixTimeMilliseconds();
      cpuModel = (Get-CimInstance Win32_Processor | Select-Object -First 1).Name }
  } else {
    $cpu = @(Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor)
    $r.cpu = @($cpu | ForEach-Object { @{ name = $_.Name; pct = [double]$_.PercentProcessorTime } })
    $r.mem = @{ totalKb = [double]$os.TotalVisibleMemorySize; freeKb = [double]$os.FreePhysicalMemory }
    $pf = @(Get-CimInstance Win32_PageFileUsage)
    $r.page = @{ allocMb = [double]($pf | Measure-Object AllocatedBaseSize -Sum).Sum;
      usedMb = [double]($pf | Measure-Object CurrentUsage -Sum).Sum }
    $r.disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object {
      @{ id = $_.DeviceID; size = [double]$_.Size; free = [double]$_.FreeSpace } })
    $r.net = @(Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface | ForEach-Object {
      @{ name = $_.Name; rx = [double]$_.BytesReceivedPersec; tx = [double]$_.BytesSentPersec } })
    $p = @(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process |
      Where-Object { $_.Name -ne '_Total' -and $_.Name -ne 'Idle' })
    $top = @($p | Sort-Object PercentProcessorTime -Descending | Select-Object -First 10) +
      @($p | Sort-Object WorkingSetPrivate -Descending | Select-Object -First 10)
    $r.procs = @($top | Sort-Object IDProcess -Unique | ForEach-Object {
      @{ pid = [int]$_.IDProcess; name = $_.Name; cpu = [double]$_.PercentProcessorTime;
        ws = [double]$_.WorkingSetPrivate } })
  }
  [Console]::Out.WriteLine(($r | ConvertTo-Json -Compress -Depth 4))
  [Console]::Out.Flush()
}
`;

/** The PowerShell arguments: the script as -EncodedCommand (UTF-16LE, base64). */
export function powershellArgs(script = WIN_SCRIPT): string[] {
  const units = new Uint8Array(script.length * 2);
  for (let i = 0; i < script.length; i++) {
    const c = script.charCodeAt(i);
    units[i * 2] = c & 0xff;
    units[i * 2 + 1] = c >> 8;
  }
  let bin = "";
  for (const b of units) bin += String.fromCharCode(b);
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", btoa(bin)];
}

/** One line of the child's answer, as parsed JSON (fields may be missing when CIM failed). */
export interface WinLine {
  id: number;
  info?: { caption?: string; version?: string; bootAt?: number; cpuModel?: string };
  cpu?: { name: string; pct: number }[];
  mem?: { totalKb: number; freeKb: number };
  page?: { allocMb: number; usedMb: number };
  disks?: { id: string; size: number; free: number }[];
  net?: { name: string; rx: number; tx: number }[];
  procs?: { pid: number; name: string; cpu: number; ws: number }[];
}

/** Network interfaces that aren't real traffic. */
export const WIN_SKIP_IFACE = /isatap|teredo|loopback|6to4/i;

const num = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) ? v : null;

/** A JSON line from the child as the sample's fields. Throws when it isn't JSON at all. */
export function parseWinLine(line: string): WinLine {
  const v = JSON.parse(line);
  if (!v || typeof v !== "object" || typeof v.id !== "number") throw new Error("not an answer");
  // ConvertTo-Json writes a one-element array as itself in some PowerShell versions.
  for (const k of ["cpu", "disks", "net", "procs"]) {
    if (v[k] && !Array.isArray(v[k])) v[k] = [v[k]];
  }
  return v as WinLine;
}

/** The sample's fields from a parsed `sample` answer. */
export function winSampleFields(w: WinLine): Partial<Sample> {
  const out: Partial<Sample> = {};
  if (w.cpu) {
    const total = w.cpu.find((c) => c.name === "_Total");
    const cores = w.cpu.filter((c) => /^\d+(,\d+)?$/.test(c.name)).sort((a, b) => {
      const [ga, ia] = a.name.includes(",") ? a.name.split(",").map(Number) : [0, Number(a.name)];
      const [gb, ib] = b.name.includes(",") ? b.name.split(",").map(Number) : [0, Number(b.name)];
      return ga - gb || ia - ib;
    });
    out.cpu = {
      pct: total ? round1(num(total.pct) ?? 0) : null,
      cores: cores.map((c) => round1(num(c.pct) ?? 0)),
      load: null,
    };
  }
  const tk = num(w.mem?.totalKb), fk = num(w.mem?.freeKb);
  if (tk && fk !== null) {
    out.mem = {
      totalMb: Math.round(tk / 1024),
      usedMb: Math.round((tk - fk) / 1024),
      availMb: Math.round(fk / 1024),
      pressure: null,
    };
  }
  if (w.page) {
    out.swap = {
      usedMb: Math.round(num(w.page.usedMb) ?? 0),
      totalMb: Math.round(num(w.page.allocMb) ?? 0),
    };
  }
  if (w.disks) {
    out.disk = w.disks.filter((d) => num(d.size)).map((d) => ({
      name: d.id.replace(/:$/, ""),
      mount: `${d.id}\\`,
      totalGb: round1(d.size / 1073741824),
      freeGb: round1((num(d.free) ?? 0) / 1073741824),
    }));
  }
  if (w.net) {
    let rx = 0, tx = 0;
    for (const n of w.net) {
      if (WIN_SKIP_IFACE.test(n.name)) continue;
      rx += num(n.rx) ?? 0;
      tx += num(n.tx) ?? 0;
    }
    out.net = { rxBps: Math.round(rx), txBps: Math.round(tx) };
  }
  if (w.procs) {
    out.procs = topProcs(w.procs.map((p) => ({
      pid: p.pid,
      name: exeBaseName(String(p.name).replace(/#\d+$/, "")),
      cpuPct: num(p.cpu) ?? 0,
      rssMb: (num(p.ws) ?? 0) / 1048576,
    })));
  }
  return out;
}

/** The long-lived child, as the probe sees it. */
export interface LineChild {
  write(line: string): Promise<void>;
  /** The next stdout line, or null once it ended. */
  readLine(): Promise<string | null>;
  kill(): void;
}

export interface WinDeps extends ProbeDeps {
  /** Starts `powershell` with these arguments, stdin and stdout piped. */
  spawnLines(cmd: string, args: string[]): LineChild;
  /** Resolves after `ms` (the answer timeout); never resolves once `signal` aborts. */
  delay(ms: number, signal: AbortSignal): Promise<void>;
}

export const WIN_ANSWER_TIMEOUT_MS = 5_000;

/** Explicit lifecycle state of the long-lived PowerShell child. */
export type WinShellState =
  | { readonly status: "idle" }
  | { readonly status: "running"; readonly child: LineChild; readonly queue: Promise<unknown> }
  | { readonly status: "closed" };

/** Requests to the PowerShell child: one at a time, restarted when it dies or hangs, never after close(). */
export class WinShell {
  #state: WinShellState = { status: "idle" };
  #id = 0;
  #queue: Promise<unknown> = Promise.resolve();
  starts = 0;
  constructor(private readonly d: WinDeps) {}

  get state(): WinShellState {
    return this.#state;
  }

  request(kind: "sample" | "info"): Promise<WinLine> {
    if (this.#state.status === "closed") {
      return Promise.reject(new Error("powershell shell is closed"));
    }
    const next = this.#queue.then(() => this.#ask(kind), () => this.#ask(kind));
    this.#queue = next.catch(() => {});
    if (this.#state.status === "running") {
      this.#state = { status: "running", child: this.#state.child, queue: this.#queue };
    }
    return next;
  }

  #isClosed(): boolean {
    return this.#state.status === "closed";
  }

  async #ask(kind: string): Promise<WinLine> {
    if (this.#isClosed()) {
      throw new Error("powershell shell is closed");
    }
    let child: LineChild;
    if (this.#state.status === "running") {
      child = this.#state.child;
    } else {
      child = this.d.spawnLines("powershell", powershellArgs());
      this.starts++;
      this.#state = { status: "running", child, queue: this.#queue };
    }
    const id = ++this.#id;
    const fail = (why: string): never => {
      if (this.#isClosed()) {
        throw new Error("powershell shell is closed");
      }
      child.kill();
      if (this.#state.status === "running" && this.#state.child === child) {
        this.#state = { status: "idle" };
      }
      throw new Error(why);
    };
    try {
      await child.write(`${kind} ${id}\n`);
    } catch {
      return fail("powershell isn't accepting requests");
    }
    if (this.#isClosed()) {
      throw new Error("powershell shell is closed");
    }
    const stop = new AbortController();
    const timeout = this.d.delay(WIN_ANSWER_TIMEOUT_MS, stop.signal).then(() => "timeout" as const);
    try {
      for (;;) {
        const line = await Promise.race([child.readLine(), timeout]);
        if (this.#isClosed()) {
          throw new Error("powershell shell is closed");
        }
        if (line === "timeout") return fail("powershell didn't answer within 5 s");
        if (line === null) return fail("powershell exited");
        let parsed: WinLine;
        try {
          parsed = parseWinLine(line);
        } catch {
          continue; // noise (a banner, a warning): not an answer
        }
        if (parsed.id === id) return parsed;
        // An older request's late answer: skip it.
      }
    } finally {
      stop.abort();
    }
  }

  close(): void {
    if (this.#state.status === "running") {
      this.#state.child.kill();
    }
    this.#state = { status: "closed" };
  }
}

export function createWindowsProber(d: WinDeps, version = ""): Prober {
  const plog = new ProbeLog(d.now, d.log);
  const shell = new WinShell(d);
  return {
    async sample() {
      const s = emptySample(d.now());
      try {
        const f = winSampleFields(await shell.request("sample"));
        Object.assign(s, f);
      } catch (e) {
        plog.fail("powershell", e);
      }
      return s;
    },
    async info(): Promise<AgentInfo> {
      let i: WinLine["info"] = {};
      try {
        i = (await shell.request("info")).info ?? {};
      } catch (e) {
        plog.fail("powershell", e);
      }
      return {
        os: i.caption?.trim() || "Windows",
        arch: d.arch,
        cpuModel: i.cpuModel?.trim() ?? "",
        host: d.hostname(),
        bootAt: typeof i.bootAt === "number" ? i.bootAt : null,
        agentVersion: version,
      };
    },
    close() {
      shell.close();
    },
  };
}
