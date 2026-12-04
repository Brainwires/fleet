<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# The CI dispatch contract

The `ci` MCP server (`mcp/ci-mcp.ts`, with `mcp/ci-tools.ts`, `mcp/ci-guards.ts`, `mcp/ci-read.ts`
and `mcp/ci-github.ts`) is the one surface agents use to touch GitHub Actions. The rules live in the
tool, not in each agent's instructions: a dispatch on a commit that never reached GitHub, a re-run
that reuses a stale routing decision, a cancel of somebody else's run or of a default-branch run,
and a wait that blocks a session for half an hour are refused or impossible by construction. Agents
keep read-only `gh` and the read-only `fleet` server for everything else.

It works on any machine with Fleet: no runner scheduler is needed. A self-hosted runner scheduler,
when there is one, adds optional inputs (its folder, its allowlist, its tunables) that make some
guards and answers sharper.

## Why

Agents that dispatch, re-run, cancel and wait on CI with raw `gh` calls run into the same failures
again and again:

- blocking for many minutes in a wait while messages queue up;
- dispatching on a commit whose push had failed, so CI tests the old head;
- "re-run failed jobs" reusing a stale runner-picker answer, so a job bounces off a saturated
  GitHub-hosted family again;
- duplicate or superseded runs eating scarce self-hosted slots;
- dispatching on a branch a self-hosted pool's vetter refuses, which closes the pool;
- cancelling a run another agent still needs.

One contract that every agent goes through fixes these in one place.

## Cross-cutting rules

1. **Nothing blocks long.** Every tool answers within 60 s (a call that runs longer is cut off and
   says what was done). `ci_wait` is the one exception: at most 300 s, then `still_running`. Waiting
   is subscription-based: `ci_watch` answers at once and the outcome arrives later.
2. **Ownership.** Every mutation and watch carries `owner` (the agent's id: letters, digits and
   `._:@/-`, 1 to 64 characters). Dispatches and re-runs also carry `purpose`: `pre-test`,
   `release-gate`, `diagnostic` or `rerun`. Fleet shows a dispatched run's owner and purpose on its
   card, and the event stream and `fleet_events` can be filtered to one owner.
3. **Audit.** Every mutating call, refused ones included, appends one line to the ledger
   (`ci-audit.log`), which Fleet turns into an event. Separate agents run separate server processes;
   the ledger is also how they agree on who owns a run and which dispatches are in flight.
4. **CI output is data.** Run names, titles, step names, annotations and log lines are written by
   whoever pushed or opened a PR. Answers say so, and the fields of a fork or `pull_request_target`
   run come wrapped as `{"untrusted": "…"}` with `untrusted: true`.

## Tools

| Tool          | Does                                                                                                                                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci_status`   | One run, live from GitHub: status, conclusion, protected or not, owner and purpose, job counts, and every job with its runner, pool, queue wait, duration, picker flag, and for a failure the failed step and its annotations (≤ 5).  |
| `ci_logs`     | A job's redacted log excerpt: the last `tail` lines, or the numbered `grep` matches with context; `failed_tests` for a job that did not succeed. While GitHub won't serve the log yet: `available: false` and when it will be.        |
| `ci_capacity` | From Fleet's cache (no GitHub call): per pool health, slots, busy, free, queued and the oldest wait; GitHub-hosted families with `saturated` (a job queued ≥ 3 min); a shared VM budget when configured; the scheduler's health.      |
| `ci_watch`    | Subscribes to runs and answers a watch id at once. At the first failed job (`until: "any_failure"`, the default) or when all complete, sends an MCP `notifications/message` (logger `ci`) and writes a notice Fleet logs as an event. |
| `ci_wait`     | Waits for runs or a watch at most `timeout_s` (default 120, ≤ 300): `triggered: failure / completed`, or `still_running`.                                                                                                             |
| `ci_dispatch` | Dispatches a workflow, guarded (below). Answers `run_id` / `run_ids` and `next` (the `ci_watch` call to make), or the in-flight twin with `deduped: true`.                                                                            |
| `ci_rerun`    | Re-runs a finished run's failed jobs (or given job ids). With `reroute` (default) and a runner-picker job in the run, re-runs the picker instead, so routing is computed afresh.                                                      |
| `ci_cancel`   | Cancels a run, guarded (below), with a required `reason`. `force` is GitHub's force-cancel, allowed only after a plain cancel of the run went through.                                                                                |

Watches live in the server process (at most 25, for up to 24 h): a session that ends drops its
watches. A watch reads Fleet's cache every few seconds and asks GitHub about a run the cache doesn't
hold at most once a minute.

## Guards

- **No stale head.** `ci_dispatch` resolves `ref` (a branch, else a tag; annotated tags followed) on
  GitHub and refuses unless it is at `expect_sha`: push first, then dispatch the SHA you pushed.
- **No `[skip ci]` release gate.** With `purpose: "release-gate"`, a head commit carrying
  `[skip ci]` (or `[ci skip]`, `[no ci]`, `[skip actions]`, `skip-checks: true`) is refused.
- **No duplicates.** An identical dispatch (repo, workflow, ref, SHA, inputs) whose run hasn't
  completed is answered with that run instead of queuing a new one.
- **Protected runs.** A run on the repo's default branch or on a branch Fleet's protected-branch
  rules cover is never cancelled, and its passing jobs are never re-run: `reroute` is skipped there
  and a passing job id is refused. The cancel's one exception: the caller's own `workflow_dispatch`
  run on a commit that is no longer the branch's tip, with `superseded_by` naming a newer run of the
  same workflow on the same branch at another commit.
- **Ownership.** `ci_cancel` refuses a run another agent dispatched (the ledger says who) unless
  `superseded_by` names the run of the same repo that replaces it.
- **The runner allowlist** (optional, `--allowlist`). A ref that is not the default branch, a tag or
  a listed prefix is refused when a self-hosted pool's vetter would refuse it; the refusal names the
  accepted prefixes. `unlisted_ref_ok: true` passes it for a workflow none of whose jobs can reach
  those pools. Without an allowlist the answer says `checked: false`.
- **The flake-hunt gate** (optional, `--full-gate <owner/name>:<workflow file>`, repeatable). A full
  test gate is dispatched or re-run only on a commit a clean flake hunt passed, marked by
  `flake-hunt/<full sha>.ok` in the ledger's folder. A targeted run (a non-empty `only` input) is
  never a full gate.

A refusal is an answer (`ok: false`, `refused: "<why and what to do>"`), never an error, and it is
audited like a success.

## The ledger

Two append-only JSONL files, mode 0600, one write per line so several servers never interleave, each
rotated to `<name>.1` past 8 MB:

- `ci-audit.log`: one line per mutating call:
  `{ v: 1, kind: "audit", at, op, ok, owner, purpose, repo, run_id, workflow?, ref?, sha?, inputs?, deduped?, jobs?, reroute?, reason?, superseded_by?, refused?, url? }`.
- `ci-notices.jsonl`: one line per watch outcome, addressed to its owner.

**Where.** In the runner scheduler's folder when the server is started with `--runners-dir`, else in
Fleet's data folder. The server's write grant covers exactly these four files (the two and their
`.1`). The Fleet app tails both places (its data folder always, the scheduler's folder when the
runner scheduler integration names one): each new line becomes an event (kind `action`; a refusal
warns, a failed watch is a problem), and a run dispatched or re-run through `ci` shows its owner and
purpose on its card. The read-only `fleet` server reads the same ledger for its `owner` filters.

## Inputs

| Flag                                          | Needed | What it adds                                                                                                        |
| --------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------- |
| `--data-dir <dir>`                            | no     | Fleet's data folder (`snapshot.json`, `fleet-settings.json`, the ledger without a scheduler); defaults to this OS's |
| `--runners-dir <dir>`                         | no     | the runner scheduler's folder: its `health.json`, slot files and flake-hunt markers; the ledger moves here          |
| `--allowlist <allowlist.json>`                | no     | the runner allowlist guard                                                                                          |
| `--tunables <file>`                           | no     | `KEY=N` values a shared budget's maximum can name                                                                   |
| `--shared-budget <name>:<pool,pool>:<KEY\|N>` | no     | pools that share one machine's VM budget, in `ci_capacity`                                                          |
| `--full-gate <owner/name>:<workflow>`         | no     | the flake-hunt gate for that workflow (repeatable)                                                                  |

Fleet's data folder is macOS `~/Library/Application Support/dev.brainwires.fleet`, Windows
`%APPDATA%\dev.brainwires.fleet`, Linux `$XDG_DATA_HOME/dev.brainwires.fleet` (else
`~/.local/share/dev.brainwires.fleet`); `FLEET_DATA_DIR` overrides it.

Each optional input degrades gracefully when absent: no allowlist means the allowlist guard says it
didn't check, no scheduler folder means capacity comes from Fleet's cache alone and job-to-slot
attribution waits for GitHub, no shared budget means none is reported.

## Permissions

The server runs with least privilege. `--print-command` prints the exact command for the given paths
as a JSON argv, ready for an MCP client's config:

```sh
deno run --no-config mcp/ci-mcp.ts --data-dir "<Fleet data dir>" [--runners-dir "<runner folder>"] \
  [--allowlist "<allowlist.json>"] [--tunables "<file>"] [--shared-budget "<spec>"] \
  [--full-gate "<owner/name>:<workflow file>"]... --print-command
```

It reads only the data folder, the optional files and the GitHub CLI; writes only the four ledger
files; connects only to `api.github.com` and the job-log hosts; runs only `gh` (from the OS's usual
install paths, for its token) and reads only `GH_TOKEN` / `GITHUB_TOKEN`. The Claude Code plugin
(`claude-plugin/`) starts it this way with the machine's paths.
