# Machines

The Machines screen shows hardware telemetry per **physical machine** that hosts runner pools: one
card per machine, its pools nested inside with the jobs on them, live sparklines, and history. Fleet
does not collect any of it. It reads a **machines service** you run, over HTTP with a bearer token:

```json
"integrations": {
  "machines": { "url": "http://127.0.0.1:3900", "tokenFile": "~/.config/my-service/read.token" }
}
```

`url` is the service's origin (no path). `tokenFile` holds its read token (`~/` allowed, 32 to 256
characters of `A-Z a-z 0-9 _ -`); Fleet reads the file each time it connects and never copies the
token into its settings, a log, the snapshot or `machines.json`. The section is file-only (edit
`fleet-settings.json`); a change is picked up without a restart. A release build may connect only to
GitHub: an internal build bakes the service's address from the build machine's local config
([Permissions](permissions.md)).

## What the service must serve

A live stream of readings (`GET /api/telemetry/stream`, Server-Sent Events), the machines document
on its own (`GET /api/telemetry/machines`) and one machine's history (`GET /api/telemetry/history`),
each with the bearer token. The normative contract, with every field, is
[docs/contracts/machines-api.md](contracts/machines-api.md) (the machines API, v1).

## What Fleet does with it

- **The screen** (the header's Machines button): per machine CPU, memory, swap and network with a
  sparkline of the last 15 minutes (hover a line for any point's value and time), per-core bars,
  free disk per volume, temperature and GPU where the machine reports them, then its pools (state,
  busy slots, share of the machine) and under each the running jobs with slot, job, phase, CPU and
  memory. Range **1 h / 24 h / 7 d** adds charts per machine (CPU average and peak, memory, swap,
  network, disk free, CPU per pool); **Compare machines** draws every machine on one chart (CPU,
  memory, swap or network).
- **Everything the service says is another program's word**: every number is clamped, every list
  capped (32 machines, 32 pools and 64 jobs per machine, 64 sandboxes, 256 cores), every text
  stripped of control characters, before it is kept or shown (`lib/machines.ts`).
- **`machines.json`** in the data folder (0600), rewritten at most every 10 s: the latest stats per
  machine and per-job usage for agents (the MCP's `fleet_machines`), and a
  [Fleet Monitor](monitor.md) hub's alerts (`fleet_alerts`).
- A service that is down, or a refused token, shows as "reconnecting" with the reason; the cards
  keep the last readings, marked with their age.
