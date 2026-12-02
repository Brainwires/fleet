<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# The machines API, v1

What a machines service serves so Fleet can show hardware telemetry per physical machine (settings
`integrations.machines`). This is the normative contract; [docs/machines.md](../machines.md) is the
user guide (setup, what the screen shows). Fleet's reader is `lib/machines.ts` (the model, every
value clamped and capped) and `lib/deno-machines.ts` (the stream, the history).

Version 1 is the paths below under `/api/telemetry/`. Fields may be added (Fleet ignores what it
doesn't know); anything that changes or removes a field, a path or a meaning needs a new version
([README](README.md)).

## What the service must serve

Every request carries `Authorization: Bearer <token>`. Anything else is the service's own business.

### `GET /api/telemetry/stream[?since=<epoch ms>]`

Server-Sent Events, held open:

- `event: machines`: the whole machines document (below), at once and then at least every 30 s
  (Fleet treats 45 s of silence as a dead stream and reconnects).
- `event: samples`: `{ "host": "<machine id>", "samples": [sample, …] }` as readings arrive.

On a reconnect Fleet sends `since` = the newest sample time it has; the service replays what was
missed, so the sparklines have no hole.

### `GET /api/telemetry/machines`

The machines document on its own (Fleet uses the stream; this is for scripts).

```jsonc
{
  "at": 1795098039495, // epoch ms, everywhere
  "machines": [{
    "id": "laptop", // [\w.+-]{1,100}
    "name": "The laptop",
    "info": {
      "os": "macOS 15",
      "arch": "x86_64",
      "cpuModel": "…",
      "host": "…",
      "bootAt": 1795000000000
    },
    "source": "agent", // where the readings come from, shown as a hint
    "lastAt": 1795098039495,
    "online": true, // false: the card says "No live stats" with the last sample's age
    "latest": {/* a sample */},
    "pools": [{
      "name": "win-vm",
      "label": "acme-windows",
      "slots": 1,
      "busy": 1,
      "state": "healthy", // healthy | degraded | blocked | paused | down
      "reason": "",
      "use": { "cpuPct": 390, "rssMb": 8192 }, // the pool's share of the machine now, or null
      "jobs": [{
        "pool": "win-vm",
        "slot": 1,
        "phase": "running",
        "since": 1795097739495,
        "job": { "repo": "acme/web", "runId": 1, "jobId": 2, "name": "windows-tests" },
        "runner": "r-win-vm-1-1795097700",
        "cpuPct": 390,
        "rssMb": 8192, // what the job's sandbox uses now, or null
        "sandbox": "Windows"
      }]
    }]
  }]
}
```

A sample:

```jsonc
{
  "t": 1795098039495,
  "cpu": { "pct": 56.5, "cores": [96.3, 24.4], "load": [5.86, 5.5, 4.74] }, // load: null on Windows
  "mem": { "totalMb": 16384, "usedMb": 14283, "availMb": 2101, "pressure": 75 }, // pressure: 0-100 or null
  "swap": { "usedMb": 144, "totalMb": 1024 },
  "disk": [{ "name": "root", "mount": "/", "totalGb": 233.5, "freeGb": 74.0 }],
  "net": { "rxBps": 4840, "txBps": 5272 },
  "temps": [{ "name": "cpu", "c": 71.2 }],
  "gpu": { "pct": 12 }, // or null
  "sandboxes": [{ "kind": "qemu", "name": "Windows", "cpuPct": 390.5, "rssMb": 16756.2 }],
  "pools": { "win-vm": { "cpuPct": 390.5, "rssMb": 16756.2 } }
}
```

`cpuPct` of a sandbox, a pool or a job is percent of **one** core (390 is 3.9 cores), shown as
cores.

### `GET /api/telemetry/history?host=<id>&range=1h|24h|7d`

One machine's history as columns aligned with `t`:
`{ host, range, stepMs, from, to, t[], cpu[], cpuMax[], load1[], memUsedMb[], memTotalMb, swapUsedMb[], rxBps[], txBps[], tempMaxC[], gpu[], disk: { <volume>: [] }, pools: { <pool>: { cpuPct[], rssMb[] } } }`.
Nulls are gaps. At most 2,000 points are drawn.
