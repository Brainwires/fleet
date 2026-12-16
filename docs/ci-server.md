<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# The `ci` MCP server (dispatch contract)

`mcp/fleet-mcp.ts` only reads. `mcp/ci-mcp.ts` is the second server, `ci`: the one way agents touch
GitHub Actions, so the rules live in the tool instead of in every agent's brief. It reads Fleet's
cache first (`snapshot.json`) and GitHub for the rest, and its mutations are guarded and audited.
Like the read-only server it is zero-dependency MCP over stdio; unlike it, it talks to GitHub
(`api.github.com` and the job-log hosts) with the GitHub CLI's token (or `GH_TOKEN` / `GITHUB_TOKEN`
when granted) and writes exactly four files: the ledger, in the runner scheduler's folder when it is
given one, else in Fleet's data folder. No runner scheduler is needed.

**Nothing blocks.** Every tool answers within 60 s (a call that runs longer is cut off and says so),
except `ci_wait`, which waits at most 300 s and then answers `still_running`. `ci_watch` answers at
once with a watch id; the outcome arrives later. It is recorded as a Fleet event (`fleet_events`,
the [event stream](stream.md)); in Claude Code with the Fleet plugin, the plugin's hooks add it to
the session's context at its next tool call or at Stop
([ci_watch outcomes](claude-plugin.md#ci_watch-outcomes)), since Claude Code doesn't show MCP
notifications to the model; other MCP clients also get it as `notifications/message` (logger `ci`).
For a bounded in-band check, `ci_wait` with the watch id.

| Tool          | Arguments                                                                                                  | Does                                                                                                                                                                                                                                                                                                              |
| ------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci_status`   | `run_id`, `repo?`                                                                                          | the run live: status, conclusion, `protected`, `owner` / `purpose`, job counts, every job with runner, pool, `queue_wait_s`, `duration_s`, `picker`, and for a failure `failed_step` plus its check-run annotations (failures first, ≤ 5)                                                                         |
| `ci_logs`     | `job_id`, `repo?`, `grep?`, `case_sensitive?`, `context?` (≤ 10), `tail?` (≤ 1000), `max_matches?` (≤ 200) | a redacted log excerpt: the last lines, or the numbered matches with context; `available: false` and when it will be while GitHub won't serve it (before the job completes)                                                                                                                                       |
| `ci_capacity` | none                                                                                                       | per pool: health, slots, busy, free, queued, oldest wait; GitHub-hosted families (macos / ubuntu / windows) with `saturated` (a job queued ≥ 3 min); the shared VM budget (`--shared-budget`); the scheduler's health. No GitHub call                                                                             |
| `ci_watch`    | `run_ids`, `owner`, `repo?`, `until?` (`any_failure` / `completed`), `notify?`, `expires_in_s?` (≤ 24 h)   | returns `watch_id` at once; at the first failure (or completion) writes a notice Fleet logs as an event `ci[<owner>] watch <id>: run N failed: <jobs>` (with the plugin, added to the Claude Code session that used `owner`) and sends `notifications/message` (logger `ci`)                                      |
| `ci_wait`     | `run_ids` or `watch_id`, `repo?`, `until?`, `timeout_s?` (≤ 300, default 120)                              | `triggered: failure / completed` with the runs, or `still_running`                                                                                                                                                                                                                                                |
| `ci_dispatch` | `repo`, `workflow`, `ref`, `expect_sha`, `purpose`, `owner`, `inputs?`, `unlisted_ref_ok?`                 | dispatches a workflow, guarded (below); returns `run_id` and `run_ids` (GitHub's `return_run_details`, else found by SHA within a bounded wait, about 8 s) and `next` (the `ci_watch` call to make), or `deduped: true` with the in-flight run's id                                                               |
| `ci_rerun`    | `run_id`, `owner`, `repo?`, `jobs?` (`"failed"` or ids), `reroute?` (default `true`), `purpose?`           | re-runs a finished run; with `reroute` and a `pick runners` job, re-runs the picker (GitHub then re-runs every job that needs it, routed afresh) and says how many passing jobs re-run, and with `pools.pickPolicyVariable` set, `hosted_saturation`: the GitHub-hosted families the picker will keep the run off |
| `ci_cancel`   | `run_id`, `reason`, `owner`, `repo?`, `superseded_by?`, `force?`                                           | cancels a run, guarded (below); `force` is GitHub's force-cancel, only after a plain cancel of the run went through                                                                                                                                                                                               |

`purpose` is `pre-test`, `release-gate`, `diagnostic` or `rerun`; `owner` is the agent's id. The
guards:

- **No stale head.** `ci_dispatch` resolves `ref` (a branch, else a tag, annotated tags followed) on
  GitHub and refuses unless it is at `expect_sha`: a push that didn't land is never dispatched.
- **No [skip ci] release gate.** With `purpose: "release-gate"` a head commit carrying `[skip ci]`
  (or `[ci skip]`, `[no ci]`, `[skip actions]`, `skip-checks: true`) is refused.
- **The runner allowlist, read-only.** With `--allowlist` (the scheduler's `allowlist.json`), a ref
  that is not the default branch, a tag or a listed `refs` entry is refused when any pool label is
  outside `widened_labels` (that pool's vetter refuses the job and the pool closes); the refusal
  names the accepted prefixes and a suggestion (`pretest/<name>`). `unlisted_ref_ok: true` passes it
  for a workflow none of whose jobs can reach those pools.
- **No duplicates.** An identical dispatch (repo, workflow, ref, SHA, inputs) whose run hasn't
  completed is answered with that run (`deduped: true`, `dispatched_by`); nothing new is queued.
- **Protected runs.** A run on the repo's default branch or a branch Fleet's `branches.rules`
  protect (never a fork's or a PR's) is never cancelled, and its passing jobs are never re-run:
  `reroute` is skipped there (re-running the picker would re-run them) and a passing job id is
  refused. Exception for the cancel: a superseded `push` run, or your own `workflow_dispatch` run,
  on a commit that is no longer the branch's tip, when `superseded_by` names a newer run of the same
  workflow on the same branch at another commit (stale runs on older commits otherwise starve runner
  capacity or a concurrency group while the tip waits). Runs on the current tip (and other event
  types) are never cancelled.
- **Ownership.** `ci_cancel` refuses a run another agent dispatched (the ledger says who) unless
  `superseded_by` names the run that replaces it. `owner` is required on every mutation and watch.
- **The flake-hunt gate.** A full test gate named with `--full-gate <owner/name>:<workflow file>`
  (repeatable; none by default) is dispatched or re-run only on a commit a clean flake hunt passed:
  the hunt leaves `flake-hunt/<full sha>.ok` in the ledger's folder (the runner folder, else the
  data folder), and without it the call is refused (and audited). A targeted run (a non-empty `only`
  input, `-f only=…`) is never a full gate: allowed. A re-run is targeted when the ledger's dispatch
  of that run was. A numeric workflow id is looked up for a gate's repo. This is the same rule as a
  release's Bash pre-tool hook for `gh workflow run`, so the MCP route can't go around it.

**The ledger.** Every mutation, refused ones included, appends a line to `ci-audit.log` in the
runner folder (`--runners-dir`), else in Fleet's data folder (JSONL
`{ v: 1, kind: "audit", at, op, ok, owner, purpose, repo,
run_id, workflow?, ref?, sha?, inputs?, deduped?, jobs?, reroute?, reason?, superseded_by?,
refused?, url? }`,
0600, one write per line so several agents' servers never interleave, rotated to `.1` past 8 MB);
watch outcomes go to `ci-notices.jsonl`. The ledger is also how separate agents' servers agree on
ownership and in-flight dispatches. No runner scheduler is needed: without `--runners-dir`,
dispatch, re-run and cancel work for everyone, guarded and audited in the data folder; the
scheduler's extras (slot files, the allowlist, tunables, a shared budget, flake-hunt markers) apply
only when given. Fleet tails both files in its data folder and, with the runner scheduler
integration, beside its local health file: each new line is an event (kind `action`; a refusal
warns, a failed watch is `bad`, so `fleet-stream --kinds problems` carries it to the owner's
monitor), and a run dispatched or re-run through `ci` shows its owner and purpose on its card.

**Register it** for agents with the line the server prints for your paths (every grant least
privilege: reads only its files, writes only the four ledger files, network only GitHub's API and
log hosts, runs only `gh`):

```sh
deno run --no-config mcp/ci-mcp.ts --data-dir "<Fleet data dir>" [--runners-dir "<runner folder>"] \
  [--allowlist "<allowlist.json>"] [--tunables "<tunables file>"] \
  [--shared-budget "<machine>:<pool>,<pool>:<KEY in the tunables file, or a number>"] \
  [--full-gate "<owner/name>:<workflow file>"]... --print-command
```

`--data-dir` defaults to this OS's Fleet data folder (see
[How the servers start](claude-plugin.md#how-the-servers-start)).

It prints a JSON argv; put its first element as `command` and the rest as `args` in an `mcpServers`
entry named `ci` (`.mcp.json` in a project, or `~/.claude.json` for every project). Watches live in
the server process: a session that ends drops its watches.
