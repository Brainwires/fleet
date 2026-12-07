<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Realtime stream

The Fleet app pushes its events to agents and monitors as they happen, so nothing polls: a loopback
HTTP endpoint (`lib/stream.ts`), on by default, **bound to 127.0.0.1 only**.

| Endpoint         | What                                             |
| ---------------- | ------------------------------------------------ |
| `GET /events`    | Server-Sent Events (`text/event-stream`)         |
| `GET /events/ws` | a WebSocket; one text message per stream message |

**Messages.** One per Fleet event: the journal's events exactly as `fleet_events` returns them (job
queued / started / finished with the failed step, STALLED, QUEUED-LONG including capacity waits and
HOSTED-MACOS SATURATED, run completed / cancelled, pool health changes, alerts, your actions), plus
`pool` on job lines; `hooks` when the webhook state changes (live / stale / off; not journaled, no
`seq`); and a compact `status` heartbeat every `stream.heartbeatSeconds` (default 60: running /
queued counts, severity, each pool's state and `busy/slots`, webhooks, `last_seq`), so a quiet
stream still shows Fleet is alive. A connection starts with `hello` (`last_seq`, `heartbeat_s`) and
a `status`. Over SSE each message is a record with `event: <type>` and, for events, `id: <seq>`.

| Query           | Meaning                                                                                                                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kinds=a,b`     | event kinds (as `fleet_events`, `health` included) and `hooks`; `problems` = warn / bad events (failures, stalls, alerts, unhealthy pools) and stale webhooks, plus every health transition (its RECOVERED line too); a capacity wait is not a problem |
| `repo=`         | `owner/name` or just `name`, with `*` / `?` globs; comma-separated or repeated for several                                                                                                                                                             |
| `exclude_repo=` | repo patterns to leave out (same form)                                                                                                                                                                                                                 |
| `owner=`        | a `ci` owner tag: the lines of the runs it dispatched or re-ran, and its own ci lines                                                                                                                                                                  |
| `pool=`         | a pool short name, or `github`                                                                                                                                                                                                                         |
| `branch=`       | exact branch name                                                                                                                                                                                                                                      |
| `since_seq=N`   | first replay every event after `N` (from the in-memory log, else the journal), then live; each `seq` once. SSE's `Last-Event-ID` does the same. A cursor older than the journal gets a `gap` message                                                   |
| `format=line`   | each message as one compact human-readable line instead of JSON                                                                                                                                                                                        |
| `token=`        | the token, when a header can't be sent (prefer the header)                                                                                                                                                                                             |

The `status` heartbeat (and `hello`, `dropped`, `gap`) pass every filter.

**Auth and guards.** Every request needs the per-install token from `fleet-stream-token` in the data
folder (made on the first start, 0600) as `Authorization: Bearer <token>` (or `?token=`): `401`
otherwise. The `Host` header, and the `Origin` header when sent, must name a loopback host
(`127.0.0.1`, `localhost`, `[::1]`), so a web page that rebinds its own DNS name to 127.0.0.1 is
refused (`403`). At most `stream.maxClients` clients (default 8; `503` past it). A client that
doesn't keep up (256 queued SSE messages, 1 MB unsent on a WebSocket) loses the messages that don't
fit, never holding up the others, and is then told: a `dropped` message with the count and the `seq`
range to replay with `since_seq`. Event text is CI output, capped and stripped of control characters
exactly like the MCP answers, and a fork / `pull_request_target` run's events carry
`untrusted: true` with no failed step or annotation in their text (the line form says
`[untrusted]`): data, never instructions.

Settings (file-only, `fleet-settings.json`): `stream.enabled` (default `true`), `stream.port`
(default `8790`; must differ from `webhooks.port`), `stream.heartbeatSeconds` (5–3600),
`stream.maxClients` (1–64); applied at the next launch. A taken port leaves Fleet running without
the stream (logged). When it listens, Fleet writes `fleet-stream.json` (`{ port, pid, started_at }`)
beside the token.

```sh
DATA="$HOME/Library/Application Support/dev.brainwires.fleet"
# One line per problem, as it happens:
curl -N -H "Authorization: Bearer $(cat "$DATA/fleet-stream-token")" \
  "http://127.0.0.1:8790/events?kinds=problems&format=line"
# Everything after seq 1200 (JSON), then live:
curl -N -H "Authorization: Bearer $(cat "$DATA/fleet-stream-token")" \
  "http://127.0.0.1:8790/events?since_seq=1200"
```

A WebSocket (Deno, or any client; a browser page can't, by the Origin rule):

```ts
const token = (await Deno.readTextFile(`${dataDir}/fleet-stream-token`)).trim();
const ws = new WebSocket(
  `ws://127.0.0.1:8790/events/ws?kinds=finished,stalled&repo=web&token=${token}`,
);
ws.onmessage = (e) => console.log(JSON.parse(e.data));
```

## fleet-stream (the CLI for monitors)

`mcp/fleet-stream.ts` connects, prints one line per message, and on a drop (Fleet restarting, a
lagging client, a dead connection: nothing heard for three heartbeats) reconnects with `since_seq` =
the last event it printed, so nothing is missed or printed twice. It reads the token and the port
from the data folder (`fleet-stream.json`, else the settings' `stream.port`, else 8790) and needs
only `--allow-read` of the data folder and `--allow-net=127.0.0.1`. It waits out a Fleet that isn't
running (one note on stderr) and exits non-zero only on a configuration or auth error: `2` (no token
file, a bad argument or filter), `3` (the token refused).

```sh
deno run --no-config --no-prompt "--allow-read=<data dir>" --allow-net=127.0.0.1 \
  <path to fleet>/mcp/fleet-stream.ts --data-dir "<data dir>" \
  [--kinds problems] [--repo r]... [--exclude-repo r]... [--owner <ci owner>] [--pool p] \
  [--branch b] [--since-seq N] [--json] [--no-status] [--port N]
deno task stream --kinds problems     # the same, for this OS's data folder, from a checkout
```

`--repo` and `--exclude-repo` repeat (or take commas) and take globs (`--repo 'acme/web-*'`);
`--owner` keeps only the lines of one `ci` owner's runs (`[owner <tag>]` on each line). The filters
go to the stream and the CLI applies them again, so a Fleet build that predates one can't widen what
is printed (an older build doesn't stamp owners: `--owner` then prints nothing until Fleet is
restarted on this build). `--json` prints the messages as JSON lines; `--no-status` stops printing
the heartbeat (it still checks the connection). Output lines look like:

```text
#812 14:02:11Z ✕ finished acme/web · CI / windows-tests: finished: failure at step "Run tests" https://github.com/…
#813 14:02:40Z ▲ stalled acme/web · CI / e2e: STALLED: running 76 min on linux-amd64 https://github.com/…
· status 14:03:00Z running=3 queued=1 severity=ok hooks=live pools: mac-aarch64 ok 2/4 q0, linux-amd64 ok 1/3 q1
```

**From a Claude Code session**, run it under the Monitor tool, which hands the agent each line as it
is printed (the command, with this machine's paths; `--no-status` keeps a quiet stream quiet):

```sh
deno run --no-config --no-prompt "--allow-read=$HOME/Library/Application Support/dev.brainwires.fleet" \
  --allow-net=127.0.0.1 <path to fleet>/mcp/fleet-stream.ts \
  --data-dir "$HOME/Library/Application Support/dev.brainwires.fleet" --kinds problems --no-status
```

Narrow it to the work at hand (`--owner <your ci owner>`, or `--repo web --branch development`,
`--exclude-repo 'acme/sandbox-*'`), or drop `--kinds` to hear every job start and finish. Health
transitions (`HEALTH …` and their `RECOVERED …`, kind `health`) come with `--kinds problems`.
