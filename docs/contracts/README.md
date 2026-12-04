<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Contracts between Fleet and the runner side

Fleet reads and drives things it doesn't own: a runners service (scheduler or dispatcher), a
machines service, a pool-health variable a watchdog publishes, a webhook receiver's spool, and the
`ci` MCP server's ledger; Fleet Monitor's hub and agent talk to each other and to Fleet. Each is a
contract, written down here so either side can change without breaking the other. These documents
are normative; the user guides elsewhere in `docs/` link to them.

| Contract                                   | Version | What                                                                                                     | Schema                                                                                                                                   |
| ------------------------------------------ | ------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [Runners admin API](runners-api.md)        | v1      | Pool state, pause / resume, host drain, routing rules, runner settings, launcher logs, events, over HTTP | [`runners-api.v1`](../../schemas/runners-api.v1.schema.json), [`pool-state.v1`](../../schemas/pool-state.v1.schema.json)                 |
| [Machines API](machines-api.md)            | v1      | Hardware telemetry per machine: the live stream, the machines document, history                          | (in the document)                                                                                                                        |
| [Pool-health variable](pool-health.md)     | v1      | Health per label and per pool, routing per label, alerts, as an organization Actions variable            | [`pool-health.v1`](../../schemas/pool-health.v1.schema.json)                                                                             |
| [Webhook spool](webhook-spool.md)          | v1      | `events.jsonl`: verified workflow_job / workflow_run deliveries                                          | [`webhook-spool-line.v1`](../../schemas/webhook-spool-line.v1.schema.json)                                                               |
| [CI ledger](ci-ledger.md)                  | v1      | `ci-audit.log` and `ci-notices.jsonl`: the `ci` server's audit and watch notices                         | [`ci-audit-line.v1`](../../schemas/ci-audit-line.v1.schema.json), [`ci-notice-line.v1`](../../schemas/ci-notice-line.v1.schema.json)     |
| [Monitor agent protocol](monitor-agent.md) | v1      | Fleet Monitor's agent ↔ hub: enroll with a join token, signed pushes of samples                          | [`monitor-agent-api.v1`](../../schemas/monitor-agent-api.v1.schema.json)                                                                 |
| [Monitor admin API](monitor-api.md)        | v1      | `fleet-hub`'s admin API: agents, join tokens, alerts, silences, rules; its config file                   | [`monitor-api.v1`](../../schemas/monitor-api.v1.schema.json), [`monitor-hub-config.v1`](../../schemas/monitor-hub-config.v1.schema.json) |

## Schemas and fixtures

The schemas in [`schemas/`](../../schemas/) are JSON Schema draft 2020-12, one file per contract and
version (`<name>.v<N>.schema.json`); the runners API's request and response bodies are the `$defs`
of its file. Conformance fixtures are plain JSON files, so a producer's tests (a runners service's,
a watchdog's) can load them as they are:

```
tests/fixtures/contracts/<schema>/valid/*.json           examples the schema's root accepts
tests/fixtures/contracts/<schema>/invalid/*.json         examples it refuses
tests/fixtures/contracts/<schema>/<def>/valid/*.json     the same for one $def (runners-api.v1)
tests/fixtures/contracts/<schema>/<def>/invalid/*.json
```

`tests/contracts.test.ts` checks that every valid fixture passes its schema and every invalid one
fails, that Fleet's own parsers accept every valid fixture, that the requests Fleet builds conform,
and that the error-code table in the runners API is the one Fleet maps. A producer should check that
what it emits passes the same schemas.

## Versioning rules

- **Additive changes keep the version.** A new optional field, a new endpoint, a new event type, a
  new enum value that readers may treat as unknown: still v1. Readers ignore fields they don't know;
  response and document schemas allow them. (Request bodies of the runners API refuse unknown
  fields, so a new request field is added as optional and old services answer `400 invalid` until
  they know it.)
- **Breaking changes bump the version.** A removed or renamed field, a changed type or meaning, a
  new required field, a changed error code or status, another path or file name: v2, served beside
  v1 (`/api/v2/…`, `v: 2` in the document or line, a new file name for a file) until every reader
  has moved. A reader refuses a version it doesn't know rather than guessing.
- **Version numbers are the contract's own** (`v1`, `/api/v1`, `"v": 1`), independent of any release
  of Fleet or of a producer.
- **Fixtures move with the schema.** A change to a contract updates its schema, its fixtures and
  this folder's document in the same change.
