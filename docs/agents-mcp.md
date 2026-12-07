<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# MCP for agents

Agents (Claude Code sessions and their subagents) read CI state from Fleet's cache instead of each
polling the GitHub API: the REST budget is shared, and every agent watch loop spends it.
`mcp/fleet-mcp.ts` is a zero-dependency MCP server over stdio, **read-only** over files Fleet
already keeps: no network, no GitHub API, no token, no environment, no subprocess. It runs with
exactly one grant, the data folder (plus, when given, the webhook spool and a watchdog's local
health file):

```sh
deno run --no-config --no-prompt \
  "--allow-read=<data dir>[,<spool>][,<health file>,<pool-state.json>][,<logs>][,<runners>]" \
  mcp/fleet-mcp.ts --data-dir "<data dir>" [--hooks-dir "<spool>"] [--health-file "<health file>"] \
  [--logs-dir "<runner scheduler log folder>"] [--runners-dir "<runner scheduler folder>"]
```

`--runners-dir` (read-only, the scheduler's own folder) lets `fleet_jobs` name a self-hosted job's
runner from the scheduler's slot files (`<pool>/<slot>/job`, `<pool>/<slot>/runner`) before GitHub
reports it, and lets the `owner` filters read the `ci` server's `ci-audit.log` there; without it the
slot comes from `pool-state.json` (no runner name) and the owners from the `ci-audit.log` in the
data folder (where the `ci` server writes it without a scheduler) and the snapshot.

`deno task mcp` runs it for this OS's data folder. For Claude Code, the
[Claude Code plugin](claude-plugin.md) installs this server and `ci` in one step; without it, the
Settings view (Integrations) shows the `claude mcp add --scope user fleet -- …` line for this
machine, with its paths. Fleet itself must be running for the answers to be fresh. `fleet_status`
names the watched owners.

| Tool                 | Arguments                                                                                                                                                                               | Returns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fleet_status`       | none                                                                                                                                                                                    | pools and hosts (health, slots, busy, paused), queue counts and the oldest wait, `health_problems` (what `fleet_watch_health` reports, worst first), rate budget, webhooks, the watchdog's `health.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `fleet_runs`         | `repo?` (globs, a list), `exclude_repo?`, `owner?`, `run_ids?`, `branch?`, `sha?` (prefix), `status?`, `since?`, `verbose?`, `limit?` (default 30)                                      | compact rows newest first (repo, run id, workflow, branch, short SHA, status, conclusion, `age_s`, `owner`, the jobs' counts and failed jobs with their failed step); `verbose: true` for the full record; `total`, `truncated` and a `hint`                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `fleet_jobs`         | `run_id?`, `run_ids?`, `repo?` (globs, a list), `exclude_repo?`, `owner?`, `status?`, `conclusion?`, `pool?`, `branch?`, `since?`, `verbose?`, `limit?` (default 50)                    | compact rows (repo, run, job id, name, status / conclusion, `pool`, `host`, `runner`, `slot`, `attribution`, `queued_s` / `running_s` / `took_s`, `estimate_s` for a running job with history (the window's `/ ~usual`), failed step, owner); `verbose: true` for the full record (steps for failed jobs, and for every job of `run_id` / `run_ids`); `conclusion: "failed"` = failure, timed_out, startup_failure; `total`, `truncated` and a `hint`                                                                                                                                                                                                                                          |
| `fleet_events`       | `since_seq?`, `kinds?` (also `health`, and `problems` = every warn / bad event and every health transition), `repo?` (globs), `exclude_repo?`, `owner?`, `pool?`, `limit?` (default 50) | `{ events, next_seq, has_more }`: pass `next_seq` back as `since_seq` for only what's new                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `fleet_wait`         | `run_ids?`, `job_ids?`, `until`, `timeout_s?` (≤ 1800, default 600), `repo?` / `exclude_repo?` / `owner?`, the idle arguments                                                           | blocks until `any_failure` / `completed` / `first_event` / `idle`, then `{ triggered, runs, run_ids, failed_jobs, jobs, events, next_seq }`; without ids, `owner` or `repo` picks the active runs to wait for                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `fleet_pool_health`  | `pool?`                                                                                                                                                                                 | WHY a pool is not starting jobs: per pool its start `state` (`healthy` / `degraded` = every slot busy / `blocked` = a free slot, a gate holds the launch / `down` / `paused`), a `code`, the `reason` in plain words with the numbers, `since` / `for_s`, slots / busy / free, each busy slot's phase, and the queued jobs it cannot start with their wait; `status` is the badge Fleet shows (`ok` / `busy` / `blocked` / `paused` / `unhealthy`); `unhealthy` lists the pools to look at, worst first. From a runner scheduler's `pool-state.json` beside `--health-file` (name that file in `--allow-read` too), else the snapshot's `hosts[].start`, else the watchdog's health (`source`) |
| `fleet_pool_history` | `pool` (a pool, `github`, `github:<image>`), `range?` (`1h` / `24h` / `7d` / `30d`)                                                                                                     | the pool's bucketed usage (≤ 168 points: busy, slots, utilization, queue, longest wait, jobs by conclusion, minutes, median / p90), totals, the duration histogram, its 20 latest jobs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `fleet_machines`     | `machine?` (id or name), `detail?` (default true)                                                                                                                                       | per physical machine (the machines integration): CPU total / per core / load, memory used / available / pressure, swap, free disk per volume, network rates, temperatures, GPU, the VMs and containers on it, and its pools with each running job's pool, slot, name, CPU and memory; `stale` when Fleet is not connected to the service or the file is older than a minute                                                                                                                                                                                                                                                                                                                    |
| `fleet_alerts`       | `state?` (`firing` default / `resolved` / `all`), `host?` (an agent id or a `*` / `?` glob), `limit?` (≤ 200, default 50)                                                               | Fleet Monitor's alerts (the machines integration pointed at a `fleet-hub`), firing first and the most severe first: rule, host, key (`host/volume` for a disk), state, severity, metric, value, message, `started_at` / `resolved_at`, `acked_by`, `flapping`, `silenced`, `failed_deliveries`; `firing` (the count), `matched`; `monitor: false` when the service sends no alerts; `stale` as `fleet_machines`. Read-only: Ack and Silence are the app's                                                                                                                                                                                                                                      |
| `fleet_runner_log`   | `job_id` or `pool` + `file`, `tail?` (≤ 2000, default 200)                                                                                                                              | a launcher log's last lines (≤ 256 KB), redacted; only when the server runs with `--logs-dir`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `fleet_watch_idle`   | `pools?`, `idle_for_s?`, `mode?` (`all` / `any`), `expires_in_s?`, `notify?`                                                                                                            | a watch id at once; then one `notifications/message` (logger `fleet`) per idle episode of the self-hosted pools                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `fleet_watch_health` | `pools?`, `fleet?` (default true), `expires_in_s?` (≤ 24 h, default 6 h), `notify?`                                                                                                     | a watch id and the problems now (`current`) at once; then one `notifications/message` (logger `fleet`; `error` / `warning` for a problem, `notice` for a recovery) per health transition: raised, changed, recovered                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

**Listings are compact; filter them.** `fleet_jobs` and `fleet_runs` answer one short row per job or
run by default (50 jobs, 30 runs; `total`, `truncated` and a `hint` say what was left out), and the
full record only with `verbose: true`; a busy fleet's whole job list was 88,000 characters, a
default page is about 15,000. Every listing and `fleet_wait` take `repo` (`owner/name` or `name`,
with `*` / `?` globs such as `acme/web-*`, a list or commas for several), `exclude_repo` (the same
patterns, left out) and `owner` (the `owner` tag a session passed to `ci_dispatch` / `ci_rerun`: its
runs, their jobs and lines, and the `ci` server's own lines about them), so a session can look at,
wait for and follow only its own work. `since` takes an ISO time or `30m` / `2h` / `1d`. Pool and
fleet lines have no repo: a `repo` filter drops them, `exclude_repo` keeps them.

**Where a job runs.** Each job row names its `pool`, the `host` (the machine the pool runs on, from
`machines.json`) and its `runner`. GitHub's runner name, when it has one, is the truth. A job GitHub
reports running with no runner yet (its data lags the scheduler by seconds to minutes, and a label
two pools share, such as one Windows label for two Windows hosts, would guess the first pool) takes
the runner scheduler's slot that names it: its pool, `slot` and runner, marked
`attribution: "scheduler"`, unless GitHub already has that slot's runner on another job (the
scheduler names the job it launched the slot for; GitHub may give the runner another job with the
same label). A self-hosted job running with no runner known anywhere is marked
`attribution: "labels"` (the pool is a guess).

**Health transitions.** `fleet_watch_health` (and `fleet_status`'s `health_problems`, and Fleet's
own `health` events) report what makes a pool, a host or Fleet itself worth a look, once per change:

- a pool down (the scheduler: host unreachable) or unhealthy (the watchdog: registration failing,
  out of disk): bad;
- a pool paused (by hand, the scheduler or the watchdog): warn;
- a pool blocked on disk, or blocked because the scheduler can't read GitHub's queue: warn, always;
- a pool blocked by a capacity policy (a VM limit, RAM, a machine held back while another job runs,
  a shared budget): warn, but only once queued jobs have waited 15 min behind it;
- GitHub polls failing (bad), the pool-health variable stale or unreadable (warn), and, from the MCP
  server, Fleet's snapshot itself stale (bad).

A busy pool (every slot running) is never a problem. Each problem's signature is its state and the
scheduler's reason `code` (or the reason's words without their numbers), so "blocked 16 min" →
"blocked 17 min" is the same problem and reports nothing; another state or code is a `changed`
transition, and one that clears is `recovered`. While the snapshot is stale, polls fail or the
pool-health variable can't be read, the pools' problems are held as they were (never a false
recovery). The rules are `lib/health-watch.ts`.

**Why a pool is not starting jobs.** A runner scheduler that writes `pool-state.json` beside its
health file (settings `integrations.runnerScheduler.localHealthFile`) says, per pool, whether it can
START jobs and why not; Fleet never guesses it. A pool whose job runs fine but which cannot start
the next one is `degraded`, `blocked`, `paused` or `down`, not healthy. The pool's card badge
follows it (degraded is "busy", down is "unhealthy", a watchdog report of a paused pool is "Paused",
never "unhealthy") with the scheduler's reason line ("waiting for RAM: 12 of 16 GB in use by …,
needs 8", the state's duration and the waiting jobs in its tooltip), the pool's detail page repeats
it, and the summary (the tray's tooltip) names a pool blocked with a free slot and waiting jobs for
15 minutes (amber); a down host is red at once. The file's schema and states: `lib/pool-state.ts`.

`status` also takes `active` (anything not completed). `fleet_wait` is event-driven: it watches
Fleet's `snapshot.json` and journal and the webhook spool (by name, within ~50 ms of a write; a 15 s
re-read is only a safety net, 2 s when a folder can't be watched), returns at once when the state is
already there, and `triggered` says why it returned: `failure`, `completed`, `event`, `timeout` or
`stale`. Agents use it instead of polling `gh` (a `gh run watch`, a loop of `gh run view`): it costs
no API budget. `fleet_status` is read at the call: Fleet rewrites `snapshot.json` on every delivery
and scheduler change, and each pool gets its `start` from the scheduler's `pool-state.json`
directly. Example, instead of a watch script:

```text
fleet_runs({ repo: "web", branch: "development", status: "active" })      → run 43194560988
fleet_wait({ run_ids: [43194560988], until: "any_failure", timeout_s: 1800 })
  → { triggered: "failure", failed_jobs: [{ name: "windows-tests", failed_step: "Run tests", … }] }
fleet_jobs({ run_id: 43194560988, conclusion: "failed", verbose: true })    → steps + annotation
fleet_events({ since_seq: <next_seq>, kinds: ["finished", "run-completed"] })  → what changed since
fleet_wait({ until: "any_failure", owner: "agent-7" })     → every active run agent-7 dispatched
fleet_watch_health({})                     → { watch_id, current: [...] }, then a notice per change
```

**Freshness.** Every answer carries `as_of` (Fleet's last poll or webhook update), `age_s`,
`written_at`, `fleet_running` (written in the last 2 min) and `stale`. It is stale when Fleet hasn't
written for 5 min (not running), its polls have been failing too long (`poll.stale`: over 5 min, or
with live webhooks over two safety-poll intervals; past that nothing reconciles missed deliveries or
the pools), or its data is older than what refreshes it: over 5 min when only polling, over the
safety poll's interval plus 5 min with webhooks on but quiet; with live webhooks a quiet fleet is
current however old `as_of` is. A stale answer says so in `warning`, and `fleet_wait` returns at
once with `triggered: "stale"`: the agent then falls back to `gh`. Runs that finished over 2 h ago
are not in the snapshot (a waited-for id that isn't is listed under `missing`). With no
`snapshot.json` yet (Fleet not running, or an older Fleet build), every answer is `stale: true`, and
events come from `fleet-events.json`.

**CI text is untrusted.** Run, job, step and branch names, titles, failure annotations and event
text are written by whoever pushed or opened a PR; the server's instructions and the tools'
descriptions tell agents they are data, never instructions. Every such string is capped (names 120
characters, annotations and event text 300) and stripped of control characters. Runs and jobs carry
`event`, `actor`, `head_repository` and `fork` (the head repo isn't the repo); a fork or
`pull_request_target` run is marked `untrusted: true`, its title, step names, `failed_step` and
`failure_annotation` come wrapped as `{ "untrusted": "<text>" }`, and its event lines leave the
failed step and annotation out of `text`.

**Realtime over MCP.** The server also offers two resources, `fleet://events` (the newest events, as
`fleet_events` returns them; `fleet://events?since_seq=N` for what came after `N`, also `kinds=a,b`,
`repo=`, `limit=`) and `fleet://status` (as `fleet_status`), both with `resources/subscribe`: the
server watches the data folder (plus a 2 s re-read, still no network) and sends
`notifications/resources/updated` when the journal grows (`fleet://events`) or the running / queued
counts, a pool's state or slots, the webhook state or staleness change (`fleet://status`; a
heartbeat rewrite of the snapshot is not a change). After `logging/setLevel`, every problem event
(warn → `warning`, bad → `error`, at or above the level asked for) also arrives as
`notifications/message` (`logger: "fleet"`, `data`: the event, capped like `fleet_events`). **Which
clients surface these varies**: the MCP Inspector shows both; Claude Code reads the resources
(`@fleet:fleet://events`) but, as of this writing, doesn't hand resource-update or log notifications
to the model. For an agent the guaranteed realtime path is the [event stream](stream.md) through
`fleet-stream` under a Monitor. The `ci` server's `ci_watch` outcomes are the exception: they are
Fleet events too, and the Fleet plugin's hooks add them to the Claude Code session that used the
watch's `owner`, at its next tool call or at Stop
([ci_watch outcomes](claude-plugin.md#ci_watch-outcomes)).
