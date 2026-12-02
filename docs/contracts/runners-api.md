<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# The runners admin API, v1

The HTTP API a runners service (a scheduler or dispatcher for self-hosted runner pools) serves so
Fleet can drive it: pool pause and resume, host drain and resume, the routing rules, the runner
settings, the pool state and the launcher logs. It replaces every exec helper and file Fleet used
with a runner scheduler on the same machine (settings `integrations.runnerScheduler`: the pause
script, the configuration and routing helpers, `pool-state.json`, the `jobs/` log folder), and keeps
their semantics: each endpoint below names the helper call it replaces, its bodies are the helper's
JSON, and each error code stands for one helper exit code.

Bodies are described by
[`schemas/runners-api.v1.schema.json`](../../schemas/runners-api.v1.schema.json) (one `$def` per
body) and [`schemas/pool-state.v1.schema.json`](../../schemas/pool-state.v1.schema.json);
conformance fixtures are in `tests/fixtures/contracts/`. This text is normative where it says more
than the schemas.

## Conventions

- **Base.** Every path starts with `/api/v1`. The service's origin is what Fleet's settings name
  (`integrations.runners.url`); Fleet sends no path prefix of its own.
- **Authentication.** Every request carries `Authorization: Bearer <admin token>`. A missing or
  wrong token is `401 unauthorized` before anything else is read (an unauthenticated caller learns
  nothing about an endpoint's shape).
- **The actor.** Fleet names who acts in the `Fleet-Actor` header
  (`[A-Za-z0-9][A-Za-z0-9._-]{0,39}`, e.g. `fleet-jo`): the helpers' `--actor`. It is required on
  every change (`POST`); a change without it is `400 invalid`. Reads may carry it.
- **Audit.** Every change, accepted or refused, is audited by the service with its actor, the
  endpoint, the change and the outcome (the helpers' `config-audit.log` / `routing-audit.log` and
  their `scheduler.log` line). An agent's request is no different from Fleet's: the admin token is
  the boundary, so it never leaves the service's host and Fleet's token file.
- **JSON both ways.** Requests with a body are `Content-Type: application/json`; request bodies
  allow no unknown fields (a typo is `400 invalid`, never ignored). Responses are JSON and may grow
  fields (clients ignore what they don't know).
- **Success** is `200` with the body the endpoint names. A refusal is a non-2xx answer with an error
  body (below); there is no "200 with `ok: false`" except where an endpoint says so (a routing
  preview of an invalid draft, a settings check).
- **Optimistic concurrency.** The runner settings and the routing rules each have a `generation`:
  the sha256 (hex) of the live file. Every change names the generation it was made against; if the
  file changed since, it is `409 stale_generation` (details carry the current `generation`) and the
  caller reloads.
- **Time.** Epoch seconds in pool-state documents (as the scheduler writes them), epoch ms in log
  entries, ISO 8601 in history entries.

## Errors

Every non-2xx answer is

```json
{
  "error": {
    "code": "stale_generation",
    "message": "the settings changed since they were read",
    "details": { "generation": "…" }
  }
}
```

`message` is plain words (at most 300 characters, no control characters); `details` carries the
helper's extra fields for the refusal verbatim (`errors: [{message}]`, `warnings`, `generation`).
The codes, their HTTP status and the helper exit code each one stands for:

| Code               | HTTP | Exit | Meaning                                                                                      |
| ------------------ | ---- | ---- | -------------------------------------------------------------------------------------------- |
| `invalid`          | 400  | 2    | Arguments, values, rules or the live file are invalid; a body with unknown fields; no actor. |
| `unauthorized`     | 401  | 9    | No bearer token, or the wrong one.                                                           |
| `caller_refused`   | 403  | 9    | The token is right but this caller may not change things (e.g. a read-only token).           |
| `not_found`        | 404  | 2    | An unknown pool, change id or log.                                                           |
| `stale_generation` | 409  | 3    | The file changed since the generation the change names.                                      |
| `locked`           | 423  | 8    | Another change, or a deploy, holds the lock: try again shortly.                              |
| `internal`         | 500  | 1    | The service failed (its log says why).                                                       |
| `rollback_failed`  | 500  | 7    | The scheduler didn't pick a change up and writing the previous values back failed (alerted). |
| `rolled_back`      | 502  | 6    | The scheduler didn't pick a change up in two ticks; the previous values were written back.   |

A client maps by `code`; an unknown code falls back to its status, then to exit 1. A request with no
answer (unreachable, timed out, not JSON) is exit -1, the helpers' "could not be started". Fleet
shows each refusal in the same words as the helper's exit code (lib/runner-config.ts `exitText`,
lib/routing.ts `routingExitText`).

## Pool state

### `GET /api/v1/state`

Replaces the scheduler's `pool-state.json`. The body is a pool-state document, v1
([schema](../../schemas/pool-state.v1.schema.json)): per pool its start state (`healthy`,
`degraded`, `blocked`, `down`, `paused`), a stable `code`, the `reason` in plain words, since when,
slots, busy, free, queued, the queued jobs it can't start (`blocked_jobs`) and its busy slots
(`slot_states`).

```json
{
  "checked_at": 1795000000,
  "queue_known": true,
  "queue_unknown_since": null,
  "pools": {
    "linux-amd64": {
      "label": "example-linux-amd64",
      "host": "linux-box",
      "state": "blocked",
      "code": "ram",
      "reason": "waiting for RAM: 12 of 16 GB in use, needs 8",
      "state_since": 1794999000,
      "slots": 3,
      "busy": 2,
      "free": 1,
      "queued": 2,
      "blocked_jobs": [
        {
          "repo": "example/app",
          "run_id": 101,
          "job_id": 2001,
          "name": "test (linux)",
          "queued_at": "2026-11-18T10:00:00Z",
          "waiting_s": 240
        }
      ],
      "slot_states": [
        {
          "slot": 1,
          "phase": "running",
          "since": 1794998000,
          "job": "repo=example/app run=100 job=2000"
        }
      ]
    }
  }
}
```

A document older than 5 minutes means the service isn't ticking: Fleet stops showing its reasons as
current. While `queue_known` is false nothing launches anywhere and Fleet shows every pool but a
paused one as blocked.

Two optional additions to v1 describe the hosts the pools run on (a reader that doesn't know them
ignores them; a missing one means nothing is draining and every release is unknown):

```json
{
  "pools": {
    "linux-amd64": {
      "host": "linux-box",
      "state": "blocked",
      "code": "draining",
      "reason": "host linux-box is draining: kernel upgrade",
      "draining": { "by": "host", "since": 1794999000 }
    }
  },
  "hosts": {
    "linux-box": {
      "pools": ["linux-amd64", "linux-arm64"],
      "release": "3f9a1c7e5b2d…",
      "release_wanted": "8e4b0d6a2c1f…",
      "draining": { "since": 1794999000, "reason": "kernel upgrade", "actor": "fleet-jo" }
    }
  }
}
```

- `hosts`: by host id (the pools' `host`), each with its `pools`, its `release` and `release_wanted`
  (64 lowercase hex, or `null` when unknown) and `draining`: `null`, or `{ since, reason, actor }`
  (epoch seconds; the reason at most 300 characters; who drained it).
- A pool's `draining`: `null`, or `{ by: "host" | "pool", since }`. While it is set, `code` is
  `draining` and `state` follows the usual rules: `blocked` with a free slot, `degraded` when every
  slot is busy. There is no `draining` state.
- **Release ids** are the sha256 of the host's script set. Fleet shows the first 12 characters, and
  "upgrade pending" when `release` and `release_wanted` are both known and differ.

## Pools

### `POST /api/v1/pools/{pool}/pause`

Replaces `pause-pool <pool> --seconds N "fleet: <reason>"`. Body:

```json
{ "seconds": 120, "reason": "fleet: maintenance" }
```

- `seconds`: a whole number ≥ 1, optional. **The cap is 180 s**: a pause lasts `min(seconds, 180)`
  seconds (absent: 180), exactly as the script caps it, and always expires by itself (a forgotten
  pause must not hold a pool). Fleet offers 60, 120 and 180.
- `reason`: at most 300 characters, optional; Fleet sends `fleet: <reason>` (letters, digits and
  `.,:-` only) or `fleet`.

A pause stops new launches on the pool; running jobs go on. Answer `200`:

```json
{
  "ok": true,
  "message": "pool linux-amd64 paused for 120 s",
  "seconds": 120,
  "expires_at": 1795000120
}
```

An unknown pool is `404 not_found`.

### `POST /api/v1/pools/{pool}/resume`

Replaces `pause-pool --resume <pool>`. Body `{}`. Answer `200`
`{ "ok": true, "changed": true,
"message": "pool linux-amd64 resumed" }`; resuming a pool that
wasn't paused is still `200`, with `changed: false`. Launches start again on the next tick.

Restarting the scheduler and a watchdog pass have no endpoint in v1.

## Hosts

A drain takes a whole host out of service for maintenance (an upgrade, a reboot): jobs already
running on it finish, and nothing new launches on any of its pools until it is resumed. Its pools
show `code: "draining"` in the pool state (above), and the watchdog raises no idle or unhealthy
alert for a draining host.

**A drain never expires**, unlike a pause (capped at 180 s). A pause bridges a moment, so a
forgotten one must clear itself; a drain waits for work on the machine that can take any length of
time, and a drain that lapsed by itself would launch jobs onto a host in the middle of it. Only a
resume ends it.

| Endpoint                           | Replaces                                 | Body → answer                                            |
| ---------------------------------- | ---------------------------------------- | -------------------------------------------------------- |
| `POST /api/v1/hosts/{host}/drain`  | `drain-host <host> --reason R --actor A` | `hostDrainRequest` `{ "reason"? }` → `hostDrainResponse` |
| `POST /api/v1/hosts/{host}/resume` | `drain-host --resume <host> --actor A`   | `{}` → `hostResumeResponse`                              |
| (none)                             | `drain-host --status [<host>]`           | JSON `{ "<host>": draining \| null }`                    |

- **Drain.** `reason`: at most 300 characters, optional (Fleet sends letters, digits and `.,:-`
  only, or `fleet`). The actor is the `Fleet-Actor` header, as for a pause. Answer `200`
  `{ "ok": true, "changed": true, "message": "…", "since": 1795000000, "running": 2 }`: when the
  drain began (epoch seconds) and how many jobs are still running on the host's pools. A host that
  is already draining is still `200`, with `changed: false` and its drain's own `since`.
- **Resume.** Answer `200` `{ "ok": true, "changed": true, "message": "…" }`; resuming a host that
  wasn't draining is `200` with `changed: false`. Launches start again on the next tick.
- An unknown host is `404 not_found`.
- **The helper.** `drain-host` exits 0 when done, 2 for an unknown host (`not_found`) and 3 when the
  host is already in that state (`200` with `changed: false`, not an error). `--status` prints each
  host (or the one named) with its drain object or `null`; Fleet reads drains from the pool state
  instead.
- **The state file.** A drain is the file `$STATE_DIR/draining-host-<host>`, `key=value` lines
  `since=<epoch s>`, `reason=<text>`, `actor=<name>`, with no expiry; a resume removes it.

## Routing rules

Which pool takes which job, as a versioned rules document. The bodies are the routing helper's JSON.

| Endpoint                       | Replaces                                                          | Body → answer                                                                                             |
| ------------------------------ | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/routing`          | `routing --show`                                                  | → `routingShowResponse`: `ok`, `generation`, `file`, `is_default`, `valid`, `errors`, `warnings`, `rules` |
| `GET /api/v1/routing/schema`   | `routing --schema`                                                | → `routingSchemaResponse`: the rules' JSON Schema and the pools a form can offer                          |
| `POST /api/v1/routing/preview` | `routing --preview` (draft on stdin) / `routing --preview --live` | `{ "rules": {…} }` or `{ "live": true }` → `routingPreviewResponse`                                       |
| `POST /api/v1/routing/apply`   | `routing --apply --generation G --actor A [--dry-run]`            | `{ "generation", "rules", "dry_run"? }` → `routingChangeResponse`                                         |
| `POST /api/v1/routing/revert`  | `routing --revert ID --generation G --actor A`                    | `{ "id", "generation" }` → `routingChangeResponse`                                                        |
| `GET /api/v1/routing/history`  | `routing --history [--limit N]`                                   | `?limit=N` (default 20, at most 100) → `routingHistoryResponse`, newest first                             |

- **Preview** checks a draft and says where the next job of each class would go with it, against the
  pools as they stand now; nothing is written. An invalid draft is `200` with `ok: false` and its
  `errors` (a preview always answers). `{ "live": true }` previews the rules in force.
- **Apply** validates, checks the generation (`409`), takes the lock (`423`), keeps the history
  before and after, writes the file atomically and audits. Answer
  `{ "ok": true, "accepted": true,
  "id": "rt-…", "generation": "<new>" }`, or
  `{ "ok": true, "changed": false }` when the rules are already these. With `dry_run: true` nothing
  is locked or written: the answer is the plan, `{ "changed": true|false, "summary": "…" }`. The
  scheduler uses saved rules from its next tick: running jobs are not moved or stopped.
- **Revert** writes back what change `id` replaced (only the newest change), checked the same way.

## Runner settings

The scheduler's tunable values. The bodies are the configuration helper's JSON.

| Endpoint                         | Replaces                                                          | Body → answer                                                                       |
| -------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `GET /api/v1/config/schema`      | `config --schema`                                                 | → `configSchemaResponse`: knobs, cross-field rules, constants, groups               |
| `GET /api/v1/config/show`        | `config --show`                                                   | → `configShowResponse`: `generation`, `values`, `errors`, `warnings`, `last_change` |
| `POST /api/v1/config/check`      | `config --check --set K=V …`                                      | `{ "set": { "K": "V" } }` → `configCheckResponse`                                   |
| `POST /api/v1/config/apply`      | `config --apply --generation G --set K=V … --actor A [--dry-run]` | `{ "generation", "set", "dry_run"? }` → `configChangeResponse`                      |
| `POST /api/v1/config/revert`     | `config --revert ID --generation G --actor A`                     | `{ "id", "generation" }` → `configChangeResponse`                                   |
| `GET /api/v1/config/status/{id}` | `config --status ID`                                              | → `configChange`                                                                    |
| `GET /api/v1/config/history`     | `config --history [--limit N]`                                    | `?limit=N` (default 20, at most 100) → `configHistoryResponse`, newest first        |

- `set` maps each key (`[A-Z][A-Z0-9_]{0,63}`) to a whole number as a string; 1 to 40 keys.
- **Check** validates against the schema and its rules; nothing is locked or written. Valid: `200`
  `{ "ok": true, "warnings": [{message}] }`. Invalid: `400 invalid` with `details.errors`.
- **Apply** validates (`400`), checks the generation (`409`), takes the lock (`423`), writes the
  values atomically and answers at once with
  `{ "ok": true, "id": "cfg-…", "accepted": true,
  "state": "verifying" }`
  (`{ "ok": true, "changed": false }` when nothing differs). The service then verifies that the
  scheduler picked the change up within two ticks; otherwise it writes the previous values back.
  `GET /api/v1/config/status/{id}` follows the change to `applied`, `rolled-back` or
  `rollback-failed`.
- **Revert** writes back what change `id` replaced (the newest only), applied and verified the same
  way.

## Launcher logs

Replaces reading `<logs>/jobs/<pool>-<slot>-<epoch>.log` directly.

### `GET /api/v1/logs/{pool}`

The pool's launcher logs, newest first (at most 200): `{ "logs": [launcherLog, …] }`, each with what
it says (`rc` from its `RUNNER_RESULT rc=N` marker, the job's length, disk before and after, the
job, run and repo the scheduler records for it). An unknown pool is `404`; a pool without logs is
`{ "logs": [] }`.

### `GET /api/v1/logs/{pool}/{slot}/{job}[?after=N | ?before=N]`

One launcher log: `{job}` is the launch's epoch (the file `<pool>-<slot>-<job>.log`). Without a
query: its tail (at most 512 KiB). `after=N`: the lines after byte offset N (following a live log);
`before=N`: the lines before it (paging back). The answer has complete lines only, every one
redacted by the service (Fleet redacts again), and `start` / `end` byte offsets, `size`, `truncated`
and `live` (it changed in the last 3 minutes and says no result yet). Anything that isn't one of the
pool's launcher logs is `404`.

## Events

### `GET /api/v1/events`

Server-Sent Events, held open, so a client follows changes instead of polling:

- `event: state`: a pool-state document, at once and then whenever it changes (at least every 60 s).
- `event: change`:
  `{ "kind": "pause" | "resume" | "config" | "routing" | "drain-host" | "resume-host", "id"?,
  "pool"?, "host"?, "actor", "at" }`
  after every accepted change (`host` with the two host kinds, `pool` with pause and resume).
- a comment line (`: ping`) every 15 s; 45 s of silence means a dead stream (reconnect).

Fleet reads `GET /api/v1/state` on its poll today; the stream is for clients that follow live.

## Connecting Fleet

Name the service in Fleet's settings (`fleet-settings.json`, or the Settings view's Integrations →
Runners API):

```json
"integrations": {
  "runners": { "url": "http://127.0.0.1:3800", "tokenFile": "~/.config/runners/admin.token" }
}
```

- `url`: the service's http(s) origin, no path, query or credentials.
- `tokenFile`: the file holding the admin token (`~/` allowed; 32 to 256 characters of
  `A-Z a-z 0-9 _ -`). Fleet reads it for each request and never copies the token into its settings,
  a log or the snapshot.

When `integrations.runners` is set it wins: pool pause and resume, host drain and resume, the
Routing form, the runner settings view, each pool's start state and the pool detail's launcher logs
all go through the API, and the runner scheduler integration's helpers, `pool-state.json` and
`jobs/` folder are not used. Without it, Fleet uses the runner scheduler integration as before. A
change takes effect without a restart. A release build connects only to GitHub; an internal build
bakes the service's address from its local config, like the machines service's.
