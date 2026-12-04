<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# The monitor admin API, v1

What `fleet-hub` serves to its operator and to Fleet: the machines API v1 at `/api/telemetry/*`
(unchanged, so Fleet's `integrations.machines` points at the hub as at any machines service) with
one extra stream event, and an admin API at `/api/monitor/v1/*` for agents, join tokens, alerts,
silences and the rules. This is the normative contract; [docs/monitor.md](../monitor.md) is the user
guide. Bodies are described by
[`schemas/monitor-api.v1.schema.json`](../../schemas/monitor-api.v1.schema.json) (one `$def` per
body); conformance fixtures are in `tests/fixtures/contracts/monitor-api.v1/`.

## Conventions

- **Base.** The hub's origin (served at a root; a proxy must not strip a prefix, because agents sign
  the full request path, see [monitor-agent.md](monitor-agent.md)).
- **Authentication.** Every request under `/api/telemetry/` and `/api/monitor/v1/` carries
  `Authorization: Bearer <admin token>` (the content of the hub's `adminTokenFile`, 32 to 256
  characters of `A-Z a-z 0-9 _ -`, compared in constant time). A missing or wrong token is
  `401 unauthorized` before anything else is read. Only `GET /api/monitor/v1/health`, `/install.sh`
  and `/install.ps1` are open.
- **The actor.** A change may carry `Fleet-Actor: <who>` (`^[A-Za-z0-9][\w.@+-]{0,63}$`); it is what
  the audit log records (default `admin`). Acknowledgements and silences name the actor in the body
  (`by`).
- **Audit.** Every change (a join token minted, an agent enrolled or revoked, an ack, a silence made
  or removed) is one JSON line in `<dataDir>/audit.jsonl`: `{ "at", "actor", "action", … }`, never
  with a token or a key in it.
- **JSON both ways.** Request bodies are `application/json`, at most 64 KiB, and refuse unknown
  fields (`400 invalid`). Responses may grow fields. Times are epoch milliseconds.
- **Errors.** Every non-2xx answer is
  `{ "ok": false, "error": "<code>", "message": "<plain words>" }`.

| Code           | Status | When                                                  |
| -------------- | ------ | ----------------------------------------------------- |
| `unauthorized` | 401    | No, or not the, admin token                           |
| `not_found`    | 404    | No such agent, alert, silence, rule or endpoint       |
| `invalid`      | 400    | A malformed body, field or query (405 for the method) |
| `too_large`    | 413    | A body over the cap                                   |
| `internal`     | 500    | The hub failed; the log has the reason                |

## The machines API (`/api/telemetry/*`)

Exactly [machines-api.md](machines-api.md), served from the hub's own store:

- `GET /machines`: one machine per enrolled agent not revoked, `source: "agent"`, `pools: []`,
  `lastAt` the hub's time of the agent's last accepted push, `online` when that is within
  `offlineAfterS` (default 60 s), `latest` the newest sample stored, `info` the agent's (plus
  `agentVersion`).
- `GET /stream[?since=]`: `event: machines` at once and every 20 s, `event: samples` as pushes
  arrive, a replay of every host's samples newer than `since` (at most 720 per host) on connect, and
  **`event: alerts`**: the alerts document (below), at once and on every change. Fleet ignores
  events it doesn't know. At most 32 streams are open at once (`429`).
- `GET /history?host=&range=1h|24h|7d`: raw samples for 1 h, minute rollups for 24 h, minute rollups
  in 6-minute steps for 7 d (hour rollups when `retention.minuteDays` is under 7), at most 2,000
  points; `disk.<volume>` is the least free GB in each step; `pools` is `{}`.

## The admin API (`/api/monitor/v1/*`)

| Method and path         | Body → answer                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `GET /health`           | (no token) → `healthResponse` `{ ok: true, version }`                                                                          |
| `GET /agents`           | → `agentsResponse`: every agent, revoked ones too, never a key                                                                 |
| `DELETE /agents/{id}`   | revoke: the key is deleted, the next push is refused → `revokeResponse` (`changed: false` when it was revoked already)         |
| `POST /join-tokens`     | `joinTokenRequest` `{ ttlS?, name? }` → `joinTokenResponse` `{ token, expiresAt, name, commands: { sh, powershell, docker } }` |
| `GET /alerts`           | `?state=firing\|resolved\|all` (default `firing`) `&limit=` (default 100, at most 1000) → `alertsDocument`                     |
| `POST /alerts/{id}/ack` | `ackRequest` `{ by }` → `ackResponse`; an acknowledged alert is not re-notified                                                |
| `GET /silences`         | → `silencesResponse`: the silences in force                                                                                    |
| `POST /silences`        | `silenceRequest` `{ rule?, host?, forS, reason, by }` (`forS` at most 7 d; `host` a glob) → `silenceResponse`                  |
| `DELETE /silences/{id}` | → `deleteResponse`                                                                                                             |
| `GET /rules`            | → `rulesResponse`: the effective rules, every field present (the defaults when the file names none)                            |
| `GET /config/check`     | → `configCheckResponse`: the config file validated as it is now, nothing applied                                               |

A join token is in its answer only; the hub keeps its hash. `commands` are the three join lines
([docs/monitor.md](../monitor.md)) with the token and the hub's `publicUrl` filled in. The token's
`ttlS` is 60 to 86,400 s (default 3,600); `name` fixes the agent's id.

### The alerts document

```jsonc
{
  "at": 1796385600000,
  "alerts": [{ // firing first, then the resolved of the last 24 h, newest first, at most 200 on the stream
    "id": 7,
    "rule": "disk-90",
    "host": "web-1",
    "key": "web-1/root", // host, or host/volume for disk.usedPct
    "state": "firing", // firing | resolved
    "severity": "warning", // info | warning | critical
    "metric": "disk.usedPct", // null for an absence rule
    "value": 93.2, // the latest value (seconds without a sample, for absence)
    "message": "web-1: disk root used % 93.2 > 90 for 300 s",
    "startedAt": 1796385600000,
    "resolvedAt": null,
    "ackedBy": null,
    "ackedAt": null,
    "flapping": false, // more than 4 state changes in 30 min: notifications held
    "notifiedAt": 1796385600000,
    "deliveries": [{ "channel": "ops-slack", "ok": true, "at": 1796385600800 }], // the newest 20; { ok: false, error } on failure
    "silenced": false // a silence covers it now
  }]
}
```

### The webhook payload

A `webhook` channel receives `POST <url>`, `Content-Type: application/json`, header
`Fleet-Signature: sha256=<lower-case hex HMAC-SHA256 of the exact body with the channel's secret>`,
body `webhookPayload`:
`{ "v": 1, "event": "firing" | "resolved" | "renotify", "at", "alert": { … } }` with the alert's
fields above except `deliveries`, `notifiedAt` and `silenced`. A receiver verifies the signature
over the raw bytes before parsing.
