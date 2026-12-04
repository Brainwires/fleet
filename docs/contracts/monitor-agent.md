<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# The monitor agent protocol, v1

How a Fleet Monitor agent (`fleet-agent`) talks to the hub (`fleet-hub`): one enrollment with a
single-use join token, then signed pushes of samples. This is the normative contract;
[docs/monitor.md](../monitor.md) is the user guide. The shared types and the signing code are
`monitor/shared/protocol.ts`, `sign.ts` and `sample.ts`; the hub side is `monitor/hub/server.ts`.
Bodies are described by
[`schemas/monitor-agent-api.v1.schema.json`](../../schemas/monitor-agent-api.v1.schema.json) (one
`$def` per body); conformance fixtures are in `tests/fixtures/contracts/monitor-agent-api.v1/`.

Version 1 is the paths below under `/api/agent/v1/` and the signing context `fleet-agent-v1`. Fields
may be added to answers (agents ignore what they don't know); request bodies refuse unknown fields.
Anything that changes a field, a path, the signed string or a meaning is a new version
([README](README.md)).

## Conventions

- **Base.** The hub's origin, as the join line names it (`publicUrl`). Agents sign the **full
  request pathname**, so the hub must be served at an origin root: `https://monitor.example.com`,
  never `https://example.com/monitor`. A reverse proxy in front of the hub must not strip or add a
  path prefix.
- **JSON both ways.** Requests are `Content-Type: application/json`, bodies at most 1 MiB (413
  `too_large` above, checked before the body is read). Answers are JSON.
- **Times** are epoch milliseconds.
- **Ids.** An agent id (also the machine id Fleet shows) is `^[A-Za-z0-9][\w.+-]{0,99}$`; the
  default is the hostname, sanitized.
- **Errors.** Every non-2xx answer is
  `{ "ok": false, "error": "<code>", "message": "<plain words>" }`. An agent that gets a 401 logs it
  and backs off; it never re-enrolls by itself.

| Code            | Status | When                                                                   |
| --------------- | ------ | ---------------------------------------------------------------------- |
| `invalid`       | 400    | A malformed body or field                                              |
| `invalid_token` | 401    | The join token is unknown, used or expired (one message for all three) |
| `name_taken`    | 409    | An agent with that id is enrolled (the token stays usable)             |
| `unknown_agent` | 401    | No enrolled agent has that id                                          |
| `revoked`       | 401    | The agent was revoked; its key is gone                                 |
| `clock_skew`    | 401    | `Fleet-Time` is more than 300 s from the hub's clock                   |
| `replay`        | 401    | That agent sent that nonce in the last 10 minutes                      |
| `bad_signature` | 401    | The signature headers are missing or malformed, or don't verify        |
| `too_large`     | 413    | The body is over 1 MiB                                                 |
| `rate_limited`  | 429    | More than 10 enrolls a minute from one address                         |

## Enrollment

A join token is minted on the hub (`fleet-hub join-token`, or the admin API's `POST /join-tokens`):
`fj_` and 32 random bytes, base64url (46 characters). The hub keeps only its SHA-256, the expiry
(TTL at most 24 h, default 1 h), an optional fixed name, and whether it was used. It is single-use.

`POST /api/agent/v1/enroll` (unsigned: the token is the credential)

```json
{
  "token": "fj_…",
  "publicKey": "<raw 32-byte Ed25519 public key, base64url>",
  "name": "web-1",
  "info": {
    "os": "Linux 6.1",
    "arch": "x86_64",
    "cpuModel": "…",
    "host": "web-1",
    "bootAt": 1796299200000,
    "agentVersion": "…"
  }
}
```

→ `200 { "agentId": "web-1", "name": "web-1", "pushIntervalS": 10 }`. When the token carries a fixed
name, that is the agent's id whatever the request said. The token is consumed in the same
transaction that stores the key. Errors: `401 invalid_token`, `409 name_taken`, `400 invalid`.
Enroll is rate-limited per remote address (10 a minute). A revoked id may be enrolled again with a
new token and key (its history stays).

The agent stores the private key (PKCS8, base64url) with the agent id and the hub URL in its state
file, mode 0600, and never sends the private key anywhere.

## Signed requests

Everything after enroll is signed with the agent's Ed25519 key. Four headers:

```
Fleet-Agent: <agent id>
Fleet-Time: <epoch ms, the agent's clock>
Fleet-Nonce: <16 random bytes, base64url>
Fleet-Signature: <Ed25519 signature, base64url>
```

The signature is over the UTF-8 string

```
"fleet-agent-v1" "\n" METHOD "\n" PATH "\n" <time> "\n" <nonce> "\n" hex(sha256(body))
```

with `METHOD` upper case, `PATH` the URL's pathname without the query, and the body's SHA-256 as
lower-case hex (the hash of the empty body for a request without one). The hub checks, in order: the
headers parse; the agent exists (`401 unknown_agent`) and isn't revoked (`401 revoked`);
`|hub now − Fleet-Time| ≤ 300 s` (`401 clock_skew`); the signature verifies against the stored key
(`401 bad_signature`); the nonce was not seen from that agent in the last 10 minutes (`401 replay`).
The nonce is recorded only once the signature verified, so a forged request can't burn a nonce.

## Push

`POST /api/agent/v1/push` (signed)

```json
{
  "info": { "…": "sent on the first push and whenever it changes" },
  "samples": [
    {
      "t": 1796385600000,
      "cpu": { "pct": 12.5, "cores": [10, 15], "load": [0.5, 0.4, 0.3] },
      "…": "…"
    }
  ]
}
```

At most 360 samples per push (`400 invalid` above). →
`200 { "ok": true, "pushIntervalS": 10, "accepted": 2 }`.

- A sample's `t` must be within `[hub now − 1 h, hub now + 5 s]`; samples outside are dropped and
  counted, never an error. `accepted` is the samples inside the window (one the hub already had,
  from a replayed buffer, counts as accepted and is kept as it was).
- The hub records the push time as the agent's last contact: `online` in the machines document and
  the absence rules read it.
- The agent samples every 10 s and pushes every `pushIntervalS` (the only thing an answer may
  change; the agent accepts no commands). On failure it buffers up to an hour (oldest dropped),
  replays in order, and backs off exponentially from 5 s to 5 min with jitter.
- `revoke` on the hub deletes the key: the next push is `401 revoked`.

## The sample

The machines API v1 sample ([machines-api.md](machines-api.md)) plus an optional `procs` list; every
field a probe couldn't read is `null`:

```jsonc
{
  "t": 1796385600000,
  "cpu": { "pct": 12.5, "cores": [10, 15], "load": [0.5, 0.4, 0.3] }, // load: null on Windows
  "mem": { "totalMb": 16384, "usedMb": 8192, "availMb": 8192, "pressure": null }, // or null
  "swap": { "usedMb": 0, "totalMb": 2048 }, // or null
  "disk": [{ "name": "root", "mount": "/", "totalGb": 100, "freeGb": 40 }], // name: the mount's last segment, or root
  "net": { "rxBps": 1000, "txBps": 500 }, // or null
  "temps": [{ "name": "cpu", "c": 55 }],
  "gpu": null, // or { "pct": 12 }
  "procs": [{ "pid": 4242, "name": "deno", "cpuPct": 180.5, "rssMb": 512.3 }] // optional
}
```

`procs` holds the top 10 processes by CPU plus any in the top 10 by RSS, `name` the executable's
base name only, never the command line. Monitor-only agents send no `pools` or `sandboxes`. The hub
bounds what it keeps (lists cut, texts stripped of control characters, numbers clamped) and stores
the sample as sent otherwise.

## Transport

The hub serves TLS when configured with `listen.cert` / `listen.key`, else plain HTTP (meant for
behind a TLS proxy, or a localhost test) and says so at start. The agent refuses an `http://` hub
unless the host is localhost / 127.0.0.1 / ::1 or `--allow-http` was given at join.
