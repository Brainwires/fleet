<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Fleet Monitor

Fleet Monitor watches the machines you run, with or without runner pools on them: a small agent on
each machine (`fleet-agent`) pushes CPU, memory, swap, disks, network, temperatures, GPU and the top
processes every 10 seconds to one hub (`fleet-hub`), which stores them, keeps minute and hour
rollups, evaluates alert rules and tells you (Slack, a webhook, email, ntfy). Fleet's Machines
screen reads the hub like any [machines service](machines.md): point `integrations.machines` at it
with the hub's admin token and the machines appear, with their alerts.

The contracts are [docs/contracts/monitor-agent.md](contracts/monitor-agent.md) (agent ↔ hub) and
[docs/contracts/monitor-api.md](contracts/monitor-api.md) (the hub's admin API). This page is the
guide.

## Install

Every [release](https://github.com/Brainwires/fleet/releases/latest) carries both programs as single
binaries, `fleet-hub-<os>-<arch>` and `fleet-agent-<os>-<arch>`, for `linux-x64`, `linux-arm64`,
`macos-x64`, `macos-arm64` and `windows-x64` (with `.exe`), listed in the release's `SHA256SUMS`.
Both also come as multi-arch (amd64, arm64) Docker images, tagged with the version and `latest`:
`ghcr.io/brainwires/fleet-hub` and `ghcr.io/brainwires/fleet-agent`.

You rarely download the agent by hand: the hub's join line installs the agent of the hub's own
release on the machine ([Adding a machine](#adding-a-machine)). The agent's own guide is
[monitor-agent.md](monitor-agent.md).

### The hub as a binary

```sh
base=https://github.com/Brainwires/fleet/releases/latest/download
curl -fsSLO "$base/fleet-hub-linux-x64"
curl -fsSLO "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS
sudo install -m 755 fleet-hub-linux-x64 /usr/local/bin/fleet-hub
fleet-hub serve --config /etc/fleet-hub/fleet-hub.json
```

Run it as its own user, under systemd or the like ([Running it](#running-it)).

### The hub in Docker

```sh
docker run -d --name fleet-hub --restart unless-stopped -p 8790:8790 \
  -v fleet-hub:/data -v /etc/fleet-hub:/etc/fleet-hub:ro \
  ghcr.io/brainwires/fleet-hub serve --config /etc/fleet-hub/fleet-hub.json
docker exec fleet-hub fleet-hub join-token --name web-1 --config /etc/fleet-hub/fleet-hub.json
```

The image runs `fleet-hub serve` as a non-root user (uid 1993) in `/data`, a volume: without a
`dataDir` in the config the database, the audit log and the admin token go to
`/data/fleet-hub-data/` (`docker exec fleet-hub cat /data/fleet-hub-data/admin-token` shows the
token). The config file has to exist when the hub starts for its changes to be picked up, and it and
the secret files it names must be readable by uid 1993. Put TLS in front (a reverse proxy at an
origin root) or give the hub `listen.cert` / `listen.key`.

### The agent in Docker

On a Linux host, the agent can watch the host from a container:

```sh
docker run -d --name fleet-agent --restart unless-stopped --pid host --network host \
  -v /:/host:ro -v fleet-agent:/var/lib/fleet-agent \
  ghcr.io/brainwires/fleet-agent --root /host --hub https://monitor.example.com --join fj_…
```

It joins on its first start and keeps its identity in the `fleet-agent` volume
([monitor-agent.md](monitor-agent.md#docker---root-host)).

### Both with Docker Compose

A hub and an agent watching the hub's own host:

```yaml
services:
  hub:
    image: ghcr.io/brainwires/fleet-hub:latest
    restart: unless-stopped
    command: ["serve", "--config", "/etc/fleet-hub/fleet-hub.json"]
    ports: ["8790:8790"]
    volumes:
      - fleet-hub:/data
      - ./fleet-hub:/etc/fleet-hub:ro # fleet-hub.json and its secret files
  agent:
    image: ghcr.io/brainwires/fleet-agent:latest
    restart: unless-stopped
    command: ["--root", "/host", "--hub", "https://monitor.example.com", "--join", "${FLEET_JOIN}"]
    pid: host
    network_mode: host
    volumes:
      - /:/host:ro
      - fleet-agent:/var/lib/fleet-agent

volumes:
  fleet-hub:
  fleet-agent:
```

Start the hub (`docker compose up -d hub`), mint a token
(`docker compose exec hub fleet-hub join-token --config /etc/fleet-hub/fleet-hub.json`), put it in
the project's `.env` file (`FLEET_JOIN=fj_…`) and start the agent (`docker compose up -d agent`).
Once joined, the agent ignores `--join`, and the used token is worth nothing. The repository's
end-to-end test (`monitor/e2e/`) is a fuller example: a hub, two agents and a fake Slack / webhook
receiver.

## The hub

`fleet-hub` is one binary (or `deno task hub` in this repo) with one SQLite file. Commands:

```
fleet-hub serve [--config fleet-hub.json]       run the hub
fleet-hub join-token [--ttl 1h] [--name web-1]  mint a single-use join token and print the join lines
fleet-hub agents                                 list the enrolled agents: id, last push, online, version
fleet-hub revoke <id>                            revoke an agent: its key is deleted, its next push refused
```

The CLI commands open the same database as the running hub (WAL mode), so they work while it serves.
Without a config file the hub listens on `0.0.0.0:8790` over plain HTTP, keeps its data in
`./fleet-hub-data/`, has no notification channels and two default rules (disk over 90 % for 5
minutes, host silent for 2 minutes) that only show in Fleet and the API.

**Serve it at an origin root.** Agents sign the full request path, so the hub's public URL is
`https://monitor.example.com`, never `https://example.com/monitor`: a reverse proxy in front of the
hub must not strip or add a path prefix. The hub serves TLS itself with `listen.cert` /
`listen.key`; without them it serves plain HTTP (for behind a TLS proxy, or a localhost test) and
says so at start.

### The admin token

The first start writes a random token to `adminTokenFile` (default `<dataDir>/admin-token`), mode
0600. It is the bearer token of the admin API and of the machines API Fleet reads: in Fleet's
settings,

```json
"integrations": {
  "machines": { "url": "https://monitor.example.com", "tokenFile": "~/.config/fleet/monitor.token" }
}
```

with a copy of the token in that file. The token is never logged or returned by the API; rotate it
by replacing the file (the hub reads it on each request).

### Configuration

`fleet-hub.json` (`--config`, or the file of that name in the working directory), schema
[`monitor-hub-config.v1`](../schemas/monitor-hub-config.v1.schema.json). Every key is optional; an
unknown key is an error, never ignored. The file is re-read when it changes (mtime, then sha): a
valid file applies at once (channels, rules, retention, `offlineAfterS`, `publicUrl`); a bad one is
logged and the last good copy stays in force (`GET /config/check` says what is wrong). Changes to
`listen`, `dataDir` and `adminTokenFile` need a restart.

```jsonc
{
  "listen": { "host": "0.0.0.0", "port": 8790, "cert": null, "key": null },
  "publicUrl": "https://monitor.example.com", // an origin, no path: what the join lines name
  "dataDir": "/var/lib/fleet-hub", // hub.db, audit.jsonl
  "adminTokenFile": "/etc/fleet-hub/admin-token", // created 0600 with a random token if missing
  "retention": { "rawHours": 48, "minuteDays": 30, "hourDays": 365, "maxDbMb": 2048 },
  "offlineAfterS": 60, // no push for this long: the machine is offline
  "channels": {
    "ops-slack": { "type": "slack", "urlFile": "/etc/fleet-hub/slack-url" },
    "hook": {
      "type": "webhook",
      "url": "https://hooks.example.com/x",
      "secretFile": "/etc/fleet-hub/hook-secret"
    },
    "mail": {
      "type": "email",
      "smtp": {
        "host": "smtp.example.com",
        "port": 587,
        "starttls": true,
        "user": "alerts",
        "passwordFile": "/etc/fleet-hub/smtp-password"
      },
      "from": "alerts@example.com",
      "to": ["ops@example.com"]
    },
    "phone": { "type": "ntfy", "url": "https://ntfy.sh/your-topic", "tokenFile": null }
  },
  "rules": [
    {
      "id": "disk-90",
      "kind": "threshold",
      "metric": "disk.usedPct",
      "op": ">",
      "value": 90,
      "forS": 300,
      "hosts": ["*"],
      "severity": "warning",
      "channels": ["ops-slack"]
    },
    {
      "id": "host-down",
      "kind": "absence",
      "forS": 120,
      "hosts": ["*"],
      "severity": "critical",
      "channels": ["ops-slack", "mail"]
    }
  ]
}
```

Secrets (a Slack URL, a webhook secret, an SMTP password, an ntfy token) live only in the files the
`*File` keys name, read when a message is sent, never logged and never returned by the API. Make
them 0600 and owned by the hub's user.

### Storage, rollups, retention

`<dataDir>/hub.db` holds the agents and their public keys, the join tokens (hashes only), the nonce
window, the raw samples (one row per sample plus one per disk volume), minute and hour rollups
(average and maximum per column, per volume the average and maximum used % and the least free GB),
the alerts and the silences. Every minute the hub rebuilds the minute rollups of the last 70 minutes
(an agent may replay up to an hour of buffered samples) and the hour rollups of the last three
hours. Every hour it applies the retention (`rawHours`, `minuteDays`, `hourDays`) and the size
ceiling `maxDbMb`: the oldest hour of raw samples goes first, then the oldest day of minute rollups,
never the last hour. Fleet's history ranges read raw samples (1 h), minute rollups (24 h) and minute
rollups in 6-minute steps (7 d), at most 2,000 points.

### Adding a machine

```
fleet-hub join-token --ttl 1h --name web-1
```

prints a single-use token (the hub keeps only its hash; the TTL is at most 24 h; `--name` fixes the
agent's id, else the agent uses its hostname) and three join lines:

- Linux / macOS:
  `curl -fsSL https://monitor.example.com/install.sh | sudo sh -s -- --hub https://monitor.example.com --join fj_…`
  (the hub serves `install.sh`: it detects the OS and architecture, downloads the matching
  `fleet-agent-<os>-<arch>` of the hub's own release from GitHub, checks it against that release's
  `SHA256SUMS`, then runs `join` and `install --yes`; add `--name <id>` or `--allow-http` after
  `--join …` when needed);
- Windows (PowerShell, as Administrator):
  `iwr -useb https://monitor.example.com/install.ps1 | iex; Install-FleetAgent -Hub https://monitor.example.com -Join fj_…`
  (the same, from `install.ps1`; `-Name`, `-AllowHttp`);
- Docker:
  `docker run -d --name fleet-agent --restart unless-stopped --pid host --network host -v /:/host:ro -v fleet-agent:/var/lib/fleet-agent ghcr.io/brainwires/fleet-agent:<version> --root /host --hub https://monitor.example.com --join fj_…`
  (the agent joins on its first start, then runs).

The same comes from `POST /api/monitor/v1/join-tokens` (Fleet's "Add a server" uses it). Enrolls are
limited to 10 a minute per address. `fleet-hub agents` lists what joined; `fleet-hub revoke <id>`
(or `DELETE /api/monitor/v1/agents/{id}`) throws an agent out: its key is deleted and its next push
is refused. A revoked id can join again with a new token.

### Alerts

Rules are evaluated on every sample (thresholds, in sample time) and every 10 s (absence, on the
hub's clock):

- **Threshold** rules watch `cpu.pct`, `mem.usedPct` (used ÷ total), `swap.usedPct`, `load1`,
  `temp.maxC`, `gpu.pct`, or `disk.usedPct` **per volume** (the alert's key is `host/volume`, so a
  full `/` and a full `/data` are two alerts). `op` is `>`, `>=`, `<` or `<=`. The condition true
  without a break for `forS` seconds fires the alert; false without a break for 60 s (hysteresis)
  resolves it. A value the agent can't read (`null`) leaves the alert as it is; a volume that stops
  being reported counts as false.
- **Absence** rules fire when a machine sent nothing for `forS` seconds and resolve on its next
  push. Revoked agents don't count.
- `hosts` are globs on agent ids (`*`, `?`; default `["*"]`); `severity` is `info`, `warning` or
  `critical`; `channels` names the channels to tell; `renotifyS` repeats the firing notification
  every so many seconds while the alert fires and nobody acknowledged it (default: never).
- A notification goes out on firing and on resolved, to each of the rule's channels, with 10 s per
  try and three tries (1 s, then 4 s apart). Every outcome shows on the alert (`deliveries`) and
  failures go to the log.
- **Flapping**: more than 4 state changes in 30 minutes marks the alert `flapping` and holds its
  notifications (the changes are still recorded); the first change after a quiet half hour is told.
- **Silences** (`POST /api/monitor/v1/silences`, Fleet's "silence 1 h") match a rule and / or a host
  glob for up to a week: covered alerts still change state, show `silenced: true`, and send nothing.
- **Acknowledging** (`POST /api/monitor/v1/alerts/{id}/ack`) stops the re-notifications of one
  alert.
- A rule removed from the file resolves its alerts without a notification.

Channels: **slack** posts `{ "text": … }` to the incoming webhook URL in `urlFile`; **webhook**
posts the alert as JSON with `Fleet-Signature: sha256=<hex HMAC-SHA256 of the body>` keyed by
`secretFile` ([the payload](contracts/monitor-api.md#the-webhook-payload)); **email** speaks SMTP
(STARTTLS when `starttls` is true, `AUTH PLAIN` or `LOGIN` when `user` / `passwordFile` are set, one
plain-text message to every address in `to`); **ntfy** posts the text with `Title`, `Priority` (5
critical, 4 warning, 3 info, 2 resolved) and `Tags` headers, and `Authorization: Bearer` from
`tokenFile` when set.

Fleet shows the alerts on the Machines screen from the stream's `event: alerts`, with ack and
silence buttons (below); the admin API is in
[docs/contracts/monitor-api.md](contracts/monitor-api.md).

### Running it

In this repo: `deno task hub` runs `fleet-hub serve` with the permissions it needs (the network, the
working directory read, `fleet-hub-data/` written); `deno task hub:compile` builds the binary
(`monitor/compile.sh hub <target> <file>` cross-compiles it as the release does). For a server, run
the compiled `fleet-hub` as its own user with a `dataDir` and an `adminTokenFile` it owns, under
systemd or the like, behind TLS (its own or a proxy's at an origin root). The log goes to stderr,
one line per event, never with a token or secret in it. `<dataDir>/audit.jsonl` records every change
(join tokens minted, enrolls, revokes, acks, silences) with who did it and when.

## In the Fleet app

Point `integrations.machines` at the hub with its admin token (above). Then:

- **Machines** lists every enrolled agent as a machine card, live, with its history; a value the
  agent doesn't report yet (the first CPU reading, unreadable memory) shows as "—".
- **The Alerts panel** above the cards: the firing alerts first (severity, rule, host or
  `host/volume`, value, since when, silenced / flapping / acknowledged), a warning when a channel
  wasn't reached, and the resolved of the last 24 hours collapsed. **Ack** calls
  `POST /api/monitor/v1/alerts/{id}/ack`; **Silence 1 h** calls `POST /api/monitor/v1/silences` for
  the alert's rule on its host for 3,600 s. Both confirm in the OS dialog first, send Fleet's actor
  (`fleet-<user>`) as `by` and `Fleet-Actor`, and are logged to Fleet's event log; the hub's audit
  log records them too.
- **OS notifications** when an alert fires and when it resolves, once per alert and state (a
  reconnect to the hub repeats nothing); none for a silenced or flapping alert. The setting is
  `notifications.monitorAlerts` (on by default), in Settings → Start and notifications.
- **Add a server** in Settings → Integrations → Machines: an optional name, then
  `POST /api/monitor/v1/join-tokens` with a one-hour TTL, and the three join lines with copy buttons
  and the token's expiry.
- **Agents** read the alerts with the `fleet` MCP server's `fleet_alerts` (firing / resolved / all,
  a host glob, a limit), from the `machines.json` Fleet writes ([MCP for agents](agents-mcp.md)).

## The agent

`fleet-agent join | run | install | uninstall | status`, the state folder, the probes per OS, the
service install and the Docker image: [monitor-agent.md](monitor-agent.md).
