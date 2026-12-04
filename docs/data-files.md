<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Data files

In the app's data folder (on macOS `~/Library/Application Support/dev.brainwires.fleet`, made 0700),
never the GitHub token or any GitHub secret (only the local event stream's own token); every file is
0600, and the JSON files are written to a random temp name and renamed over:

| File                                         | What                                                                                                                                                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `fleet-settings.json`                        | the settings ([Settings](settings.md))                                                                                                                                               |
| `fleet-local-config.json`                    | optional, never written by Fleet: a machine's own settings, read once when there is no settings file                                                                                 |
| `fleet-state.json`                           | usual job lengths (the last 10 successful runs per job), posted notification keys (48 h), prefs (first launch done, start at login defaulted, notifications paused)                  |
| `fleet-events.json`                          | the window's event log: the last 2,000 lines and the tracker, rewritten whole                                                                                                        |
| `fleet-events.jsonl`, `fleet-events.1.jsonl` | the event log as an append-only journal for agents: one event a line, `seq` increasing across restarts, `run_id` / `job_id` on job and run lines; rotated at 5 MB                    |
| `fleet-history.json`                         | the usage history per pool ([Pool detail screens](window.md#pool-detail-screens)): two bucket tiers, 24 h and 30 days, and the last 200 jobs per pool; rewritten every 2 min         |
| `snapshot.json`                              | the agents' snapshot, written atomically after every poll and webhook update and at least once a minute (a heartbeat that bumps `written_at` only)                                   |
| `fleet-stream-token`                         | the [event stream](stream.md)'s bearer token: random per install, made on the first start (the one secret here; 0600)                                                                |
| `fleet-stream.json`                          | where the event stream listens (`{ port, pid, started_at }`), written when it starts                                                                                                 |
| `fleet-view.json`                            | the window zoom (`{ version: 1, zoom }`, percent; [The window](window.md#the-window)), written when it changes                                                                       |
| `machines.json`                              | the machines integration's latest stats per machine and per-job usage, and a Fleet Monitor hub's alerts, for agents (`fleet_machines`, `fleet_alerts`); rewritten at most every 10 s |

`snapshot.json` is
`{ v: 1, updated_at, written_at, source: "poll" | "hook", auth, poll, rate, hooks, health, summary, pools, hosts, alerts, event_seq, clock_offset_ms, runs, jobs }`.
Runs and jobs are every active run plus those finished in the last 2 h (repo, run id, workflow,
branch, sha, event, actor, `head_repository`, `fork`, `untrusted`, status, conclusion, times,
`html_url`; jobs also name, labels, `runner_name`, pool, steps, and for a failure `failed_step` and
the first failure annotation). `clock_offset_ms` is GitHub's clock minus the Mac's.

Outside it, only where the settings say: a webhook spool outside the data folder
(`webhooks.spoolDir`). Fleet reads, never writes, the runner scheduler integration's local health
file and `paused-<pool>` files, and the `ci` server's ledger beside the health file (`ci-audit.log`,
`ci-notices.jsonl`; without a scheduler folder the `ci` server writes them in the data folder).
