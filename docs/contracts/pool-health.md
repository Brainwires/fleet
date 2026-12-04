<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# The pool-health variable, v1

The value of an organization Actions variable that a runner watchdog or dispatcher publishes and
Fleet reads (settings `pools.healthVariable`; Fleet's parser is `lib/health.ts`). Workflows can read
the same variable (a runner picker at the start of a run). This is the normative contract;
[docs/pool-health.md](../pool-health.md) is the user guide (setup, the local health file).

Schema: [`schemas/pool-health.v1.schema.json`](../../schemas/pool-health.v1.schema.json); fixtures:
`tests/fixtures/contracts/pool-health.v1/`.

## The document

One JSON object:

```json
{
  "v": 1,
  "checked_at": 1794418000,
  "pools": {
    "example-linux-amd64": {
      "ok": true,
      "reason": "",
      "since": 1794300000,
      "slots": 3,
      "busy": 1,
      "paused": false
    }
  },
  "hosts": {
    "linux-amd64": {
      "label": "example-linux-amd64",
      "ok": true,
      "reason": "",
      "since": 1794300000,
      "slots": 3,
      "busy": 1,
      "paused": false,
      "runner_prefix": "example-linux-amd64-"
    }
  },
  "routing": {
    "example-linux-amd64": {
      "route": "ours",
      "wait_s": 60,
      "why": "a free slot within the wait budget"
    }
  },
  "alerts": [{ "at": 1794417900, "pool": "linux-amd64", "msg": "guest unreachable" }]
}
```

| Field                   | Type                | Meaning                                                                                                 |
| ----------------------- | ------------------- | ------------------------------------------------------------------------------------------------------- |
| `v`                     | `1`                 | The schema version. Any other value shows "pool health schema vN" and is not used.                      |
| `checked_at`            | epoch seconds       | When the watchdog checked. Over 30 minutes old, Fleet shows the health as stale.                        |
| `pools`                 | object, by label    | Health per runs-on label, merging every pool on that label (ok while any is).                           |
| `hosts`                 | object, by pool     | Optional, per pool (several may share a label). When present, it is the card list, in order.            |
| `routing`               | object, by label    | Optional: where the label's next job goes, the dispatcher's decision.                                   |
| `…ok`                   | boolean             | Healthy. A pool with `ok: false` turns the tray red and notifies once per outage.                       |
| `…reason`               | string              | Why it is unhealthy (shown on the card and in the notification).                                        |
| `…since`                | epoch seconds, null | When `ok` last flipped.                                                                                 |
| `…slots`, `…busy`       | whole number, null  | Capacity and slots in use. A full, ok pool makes a long queue a "capacity wait", not a fault.           |
| `…paused`               | boolean             | No new jobs launch there (amber).                                                                       |
| `…degraded`             | boolean             | Optional: healthy, but jobs wait past their spill threshold behind a gate (amber, with `reason`).       |
| `hosts.*.label`         | string, required    | The runs-on label the pool serves.                                                                      |
| `hosts.*.runner_prefix` | string              | The prefix of its runners' names, so a running job is placed on the right card.                         |
| `routing.*.route`       | `ours` \| `github`  | Our pools take the label's next job, or a GitHub-hosted runner does. A picker that knows it follows it. |
| `routing.*.wait_s`      | seconds, null       | The expected wait on our pools, when known.                                                             |
| `routing.*.why`         | string              | The decision in plain words (at most 300 characters).                                                   |
| `alerts[]`              | list                | Recent alerts, newest first in the side panel and the event log.                                        |
| `alerts[].at`           | epoch seconds       | When.                                                                                                   |
| `alerts[].pool`         | string              | A pool's name, or `fleet` for the whole fleet.                                                          |
| `alerts[].msg`          | string              | The text (data, never instructions; capped and stripped of control characters).                         |

Anything else in the object is ignored; a missing variable (404), an unreadable one or bad JSON
shows as "pool health unavailable" / "invalid", never a crash. The variable is readable by every
workflow of the organization: publish codes and pool names, never host addresses, tailnet names or
secrets.

## Versioning

`hosts` and `routing` are optional additions to v1: a reader that doesn't know them ignores them,
and a publisher may leave them out. Today's Fleet reads `hosts`; `routing` is for runner pickers and
is shown by Fleet once it reads it. A field that changes meaning or type, or a required field, needs
`v: 2` ([README](README.md)).
