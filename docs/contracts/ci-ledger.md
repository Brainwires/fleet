<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# The CI ledger, v1

The two append-only files the `ci` MCP server writes and the Fleet app, the `fleet` MCP server and
every other `ci` server process read: the audit of every mutating call and the watch notices. Why
they exist and where they live is in [docs/ci-dispatch-contract.md](../ci-dispatch-contract.md);
this is the normative line format. Writer: `mcp/ci-mcp.ts`; reader: `lib/ci-ledger.ts`
(`parseCiLine`).

Schemas: [`schemas/ci-audit-line.v1.schema.json`](../../schemas/ci-audit-line.v1.schema.json),
[`schemas/ci-notice-line.v1.schema.json`](../../schemas/ci-notice-line.v1.schema.json); fixtures:
`tests/fixtures/contracts/ci-audit-line.v1/`, `tests/fixtures/contracts/ci-notice-line.v1/`.

## The files

- `ci-audit.log` and `ci-notices.jsonl`, in the runner scheduler's folder when the `ci` server is
  given one, else in Fleet's data folder. Mode 0600.
- JSON Lines, append-only, one write per line so several servers never interleave.
- Each rotated to `<name>.1` past 8 MB (one older file kept). A reader starting cold reads at most
  the last 2 MB.
- A line that doesn't parse, has another `v`, or a field out of shape is skipped.

## An audit line (`ci-audit.log`)

One per mutating call (`ci_dispatch`, `ci_rerun`, `ci_cancel`), refused ones included (shown
wrapped; on disk each record is one line).

```json
{
  "v": 1,
  "kind": "audit",
  "at": 1795000000000,
  "op": "dispatch",
  "ok": true,
  "owner": "agent-7",
  "purpose": "pre-test",
  "repo": "example/app",
  "run_id": 1234,
  "workflow": "ci.yml",
  "ref": "feature/x",
  "sha": "0123456789abcdef0123456789abcdef01234567",
  "inputs": "{}",
  "url": "https://github.com/example/app/actions/runs/1234"
}
```

| Field             | Type                                 | Meaning                                                                 |
| ----------------- | ------------------------------------ | ----------------------------------------------------------------------- |
| `v`               | `1`                                  | The line version.                                                       |
| `kind`            | `audit`                              |                                                                         |
| `at`              | epoch ms                             | When.                                                                   |
| `op`              | `dispatch` \| `rerun` \| `cancel`    | The call.                                                               |
| `ok`              | boolean                              | Done, or refused / failed (`refused` says why).                         |
| `owner`           | `[A-Za-z0-9][A-Za-z0-9._:@/-]{0,63}` | The agent that made the call.                                           |
| `purpose`         | string                               | `pre-test`, `release-gate`, `diagnostic`, `rerun`; `""` for a cancel.   |
| `repo`            | `owner/name`                         |                                                                         |
| `run_id`          | whole number, null                   | The run it made or acted on (`null`: unknown, e.g. a refused dispatch). |
| `workflow`        | string, optional                     | Dispatch: the workflow file.                                            |
| `ref`, `sha`      | string, optional                     | Dispatch: what it ran on.                                               |
| `inputs`          | string, optional                     | Dispatch: the inputs' canonical JSON (part of the de-duplication key).  |
| `deduped`         | boolean, optional                    | Dispatch: answered with an in-flight run instead of a new one.          |
| `jobs`, `reroute` | string, optional                     | Re-run: what was asked and what GitHub was asked to do.                 |
| `reason`          | string, optional                     | Cancel: why.                                                            |
| `superseded_by`   | whole number, null, optional         | Cancel: the run that replaces it.                                       |
| `forced`          | boolean, optional                    | A cancel sent as GitHub's force-cancel.                                 |
| `refused`         | string, optional                     | Why it was refused or failed.                                           |
| `url`             | string, null, optional               | The run's page.                                                         |

Texts are capped (`workflow` 120, `ref` 200, `jobs` / `reroute` / `reason` / `refused` / `url` 300,
`inputs` 4000 characters); readers cap and strip control characters again.

## A notice line (`ci-notices.jsonl`)

One per `ci_watch` outcome, addressed to its owner.

```json
{
  "v": 1,
  "kind": "notice",
  "at": 1795000000000,
  "watch_id": "w-1",
  "owner": "agent-7",
  "repo": "example/app",
  "run_id": 1234,
  "outcome": "failure",
  "conclusion": "failure",
  "failed_jobs": ["test (linux)"],
  "url": "https://github.com/example/app/actions/runs/1234"
}
```

| Field         | Type                                  | Meaning                                               |
| ------------- | ------------------------------------- | ----------------------------------------------------- |
| `v`, `kind`   | `1`, `notice`                         |                                                       |
| `at`          | epoch ms                              | When the watch fired.                                 |
| `watch_id`    | string, 1 to 40 characters            | The watch (`ci_watch`'s answer).                      |
| `owner`       | as above                              | Who the notice is for.                                |
| `repo`        | `owner/name`                          |                                                       |
| `run_id`      | whole number ≥ 1                      |                                                       |
| `outcome`     | `failure` \| `completed` \| `expired` | The first failed job, all done, or the watch ran out. |
| `conclusion`  | string, null                          | The run's conclusion when completed.                  |
| `failed_jobs` | up to 10 job names                    |                                                       |
| `url`         | string, null, optional                | The run's page.                                       |

## Versioning

Fields may be added (readers ignore them). A field that changes meaning or type, or a new required
field, needs `v: 2` on the line; readers skip lines of a version they don't know
([README](README.md)).
