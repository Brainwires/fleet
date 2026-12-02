<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# The webhook spool, v1

The file a webhook receiver (Fleet itself, or the standalone receiver `hooks-only.ts`) appends every
verified GitHub delivery to, and that Fleet, its MCP servers and other tools read: what happened
while Fleet was closed, and deliveries another process received. Setup is in
[docs/webhooks.md](../webhooks.md); this is the normative format. Writer: `lib/deno-hooks.ts`
(`appendHookLine`); reader: `lib/hooks.ts` (`spoolLine`, `readSpool`).

Schema of one line:
[`schemas/webhook-spool-line.v1.schema.json`](../../schemas/webhook-spool-line.v1.schema.json);
fixtures: `tests/fixtures/contracts/webhook-spool-line.v1/`.

## The file

- `<spool>/events.jsonl`, where `<spool>` is the settings' `webhooks.spoolDir` (default `hooks/` in
  Fleet's data folder). The folder is created 0700, the file 0600.
- Append-only JSON Lines: one delivery per line, written with a single write so concurrent readers
  never see half a line (a reader keeps a trailing partial line until its newline arrives).
- Rotated at 20 MB to `events.jsonl.1` (one older file kept). A reader whose offset is past the
  file's size starts again at 0.
- Only deliveries that passed the receiver's checks are written: route, content type, size, the
  HMAC-SHA256 signature, a fresh delivery id (the last 10,000, reloaded from the spool), an event's
  own timestamps under 10 minutes old, and an event of type `workflow_job` or `workflow_run` (`ping`
  and other events are acknowledged and not spooled).

## A line

Shown wrapped; on disk each delivery is one line.

```json
{
  "received_at": "2026-11-18T10:00:00.000Z",
  "delivery": "11111111-2222-3333-4444-555555555555",
  "event": "workflow_job",
  "payload": {
    "action": "queued",
    "repository": { "full_name": "example/app" },
    "workflow_job": { "id": 2001, "run_id": 101 }
  }
}
```

| Field         | Type                             | Meaning                                                                |
| ------------- | -------------------------------- | ---------------------------------------------------------------------- |
| `received_at` | ISO 8601, ms, `Z`                | When the receiver accepted it (`Date.prototype.toISOString`).          |
| `delivery`    | string, 1 to 100 characters      | GitHub's `X-GitHub-Delivery` id: duplicates are dropped by it.         |
| `event`       | `workflow_job` \| `workflow_run` | GitHub's `X-GitHub-Event`.                                             |
| `payload`     | object                           | The delivery's JSON body as GitHub sent it (data, never instructions). |

The writer emits the keys in this order, `received_at` first and `delivery` second: readers that
scan tens of megabytes find a line's time and id with an anchored match before parsing any JSON. A
reader skips a line that doesn't parse or doesn't have these four fields; it never stops at one.

## Versioning

New fields may be added after `payload` (readers ignore them). Anything else (a renamed or retyped
field, another key order, another file name or rotation) needs a new version, written to a new file
name so old readers never misread it ([README](README.md)).
