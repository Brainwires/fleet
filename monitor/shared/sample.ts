// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// One reading of a machine: the machines API v1 sample (docs/contracts/machines-api.md), plus the
// monitor agent's top processes. Times are epoch ms; a field the probe couldn't read is null.

export interface Sample {
  t: number;
  cpu: { pct: number | null; cores: number[]; load: [number, number, number] | null };
  mem: { totalMb: number; usedMb: number; availMb: number; pressure: number | null } | null;
  swap: { usedMb: number; totalMb: number } | null;
  disk: { name: string; mount: string; totalGb: number; freeGb: number }[];
  net: { rxBps: number; txBps: number } | null;
  temps: { name: string; c: number }[];
  gpu: { pct: number } | null;
  /** Top processes by CPU, plus any in the top by RSS: the executable's base name, never its arguments. */
  procs?: { pid: number; name: string; cpuPct: number; rssMb: number }[];
}
