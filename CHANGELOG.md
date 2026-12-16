<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Changelog

All notable changes to Fleet are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Fleet follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **AX (Agent Experience) MCP improvements across `fleet`, `ci`, and `fleet-stream`.**
  - **Compact job views (`fleet_jobs`, `ci_status`):** always include status/conclusion `counts` and
    auto-omit passed/skipped jobs when a run has > 25 jobs (pass `include_passed: true` for all).
  - **Queue-blocker attribution & critical-path ETA (`fleet_runs`, `ci_status`):** active runs now
    report `eta_s` / `longest_job` and `blocked_by` (other active runs holding the same pool or
    GitHub-hosted family, tagged with `superseded` / `superseded_by` and `est_remaining_s`).
  - **One-call `ci_cancel_superseded` (+ `prune_superseded` on `ci_dispatch`):** atomically finds
    and cancels obsolete non-tip runs on a branch through `ci_cancel`'s full guards and audit log.
  - **One-call `ci_diagnose`:** extracts Rust/TS/Deno/MSVC/clang/test diagnostics across failed
    jobs, clusters identical cross-OS failures, and attaches 14-day `flake_hint` scores (also
    surfaced on failed jobs in `ci_status`).
  - **One-call `ci_gate_check` + `fleet-stream --until all_completed`:** checks exact-SHA workflow &
    required-job readiness in a single call before tagging/releasing.
  - **`fleet_version` & `deno task plugin:sync`:** reports running server identity/uptime and adds a
    one-command atomic plugin rebuild + sync (`scripts/sync-plugin.ts`).

### Changed

- **`ci_cancel`: allow cancelling superseded `push` runs on protected branches.** Non-tip `push`
  runs on a protected branch can now be cancelled when `superseded_by` names a newer run of the same
  workflow on the same branch at a different commit, preventing obsolete failed pushes from starving
  runner pools while the current tip waits. Runs on the current branch tip remain strictly refused.

## [0.2.4] - 2026-12-11

### Added

- **Native Antigravity (`agy`) plugin (`agy-plugin/`).** Adds an Antigravity plugin manifest,
  `fleet-ci` skill, and protojson hook support alongside the Claude Code plugin.
- **Unified per-host webhook runner daemon (`fleet-hookd`).** Receives GitHub `push`, `delete`,
  `workflow_job`, and `workflow_run` webhooks per host and launches ephemeral JIT runners with
  shared RAM/VM budgets, warm-slot same-run affinity, same-repo `workflow_run` verification,
  fail-closed preflight pause after 3 consecutive failures, JIT job-ID swap recovery, and rootless
  Podman/Docker job sandboxing (`docker-job.sh` with `--sudo`, `--seccomp`, `--env`).
- **GitHub-hosted macOS saturation is logged.** A job for GitHub-hosted macOS that waits past 10 min
  with no runner, or that GitHub cancels with "not acquired by Runner of type hosted", gets one
  `queued-long` warning (`HOSTED-MACOS SATURATED: …`) in the event log and to agents. Fleet now
  reads the annotation of a hosted macOS job cancelled before it had a runner.
- **`ci_rerun` says whether the re-run stays off GitHub's runners.** With the new
  `pools.pickPolicyVariable` setting naming the runner picker's policy variable, a re-run that
  re-runs the picker answers `hosted_saturation`: the GitHub-hosted families the picker will keep
  the run off (the family's saturation hasn't expired, or the policy lists this run), or "none".

### Fixed

- **Embedded browser Back button returns to the dashboard on the first click.** `PanelHistory` now
  ignores settling redirects and edge-only URL events so visiting a second GitHub URL no longer
  requires pressing Back twice.

## [0.2.3] - 2026-12-07

### Fixed

- **`ci_rerun` with `reroute` finds pickers that name a platform.** It only recognized a job named
  `pick runners`, so a run whose picker is `pick macOS runners` (or `pick runners (linux)`) answered
  "no picker job" and re-ran on the old routing. Up to two words may now sit between `pick` and
  `runners`.
- **macOS: no more stray tray tooltips near the pointer.** With Fleet's window closed, the tray
  tooltip ("N running · M queued" and its reasons) could pop up wherever the pointer was. Fleet is
  now built on denext 4.25.1, whose runtime shows the tray tooltip only while the pointer is on the
  menu bar icon.

## [0.2.2] - 2026-12-07

### Fixed

- **One failed safety poll no longer marks everything stale.** With webhooks live, the 15-minute
  poll is only a safety net, yet a single failure (a GitHub 502) marked the pools and queue stale
  and every MCP answer said to fall back to gh. Now, with webhooks live, failing polls make the data
  stale only once the last good poll is two poll intervals old; polling only, still 5 min. A failed
  poll (a 5xx, the network) is retried after 1 min, doubling up to the poll interval, instead of
  waiting for the next interval.

## [0.2.1] - 2026-12-04

### Changed

- **ci_cancel: a superseded dispatch on a protected branch.** Your own `workflow_dispatch` run on a
  commit that is no longer the branch's tip can be cancelled when `superseded_by` names a newer run
  of the same workflow on that branch, so a dispatch's concurrency group no longer holds the new
  gate until the stale one finishes. Push runs and runs on the tip are still never cancelled.

### Fixed

- **One-off scheduler alerts were hidden for a day.** Fleet logs a standing alert once until it
  recovers, matching alerts with their numbers blanked. That also blanked run ids, so a "spilled to
  GitHub" or re-route line about one run counted as a repeat of the last one about another run and
  was dropped. The run id now stays in the match: the same run's re-raise is still logged once,
  another run's alert is logged.

## [0.2.0] - 2026-12-04

### Added

- **Degraded pools.** A healthy pool the watchdog marks `degraded` (jobs waiting past their spill
  threshold behind a gate, such as a VM limit with a free slot) shows as **blocked** with the
  watchdog's reason, on the card, in the summary and in the MCP answers. `degraded` is an optional
  field of the pool-health document and the watchdog's health file.
- **Fleet Monitor (preview).** Monitoring for any machine, with or without runner pools:
  `fleet-agent` on each machine (Linux, macOS, Windows, or the Docker image) pushes CPU, memory,
  swap, disks, network, temperatures, GPU and the top processes every 10 seconds to `fleet-hub`,
  which stores them in SQLite with minute and hour rollups, evaluates threshold and absence rules,
  and notifies Slack, a webhook, email or ntfy (silences, acknowledgements, flapping held). Agents
  join with a single-use token and sign every push. The hub serves the machines API Fleet already
  reads, so `integrations.machines` pointed at it shows the machines. In the app: an **Alerts**
  panel on the Machines screen (firing first, Ack and Silence 1 h, failed deliveries flagged), OS
  notifications when an alert fires or resolves (`notifications.monitorAlerts`, on by default),
  **Add a server** in Settings → Integrations → Machines (a join token and the three join lines),
  and the `fleet_alerts` MCP tool. Machines whose agent doesn't report CPU or memory yet show "—".
  [Fleet Monitor](docs/monitor.md).
- **Host drain.** Drain host / Resume host on a pool's detail screen take a whole machine out of
  service: running jobs finish, nothing new launches on any of its pools, and the drain lasts until
  it is resumed. Through the runners API (`POST /api/v1/hosts/{host}/drain | resume`) or the
  scheduler's drain helper (the new `integrations.runnerScheduler.controls.drainHost` setting). Pool
  cards and detail screens show a **draining** chip with its reason.
- **Host releases.** When the scheduler reports its hosts, the pool detail's host line and the
  Machines cards show each host's release (the first 12 characters of the release id) and **upgrade
  pending** when it runs another release than it should.
- **Runner contracts.** The pool-state document gains an optional `hosts` map (pools, `release`,
  `release_wanted`, `draining`) and a per-pool `draining`, additive to v1, with the host drain and
  resume endpoints, the helper's exit codes and their fixtures.

### Fixed

- **ci_watch outcomes reach the session.** Claude Code doesn't show MCP log notifications to the
  model, so a fired watch went unseen. The plugin's hooks now record the `owner` of a session's
  `ci_watch` / `ci_dispatch` / `ci_rerun` calls and hand that session its owners' outcomes from
  Fleet's event journal, once each: in the context at the next tool call or SessionStart, and as a
  one-time Stop block. `nudge.watch: false` in `claude-plugin.json` turns it off. The `ci_watch`
  description, the `ci` server's instructions and the watch's `delivery` field now say how the
  outcome arrives.
- The `fleet` and `ci` MCP servers report the release's version in `initialize`; the release script
  now sets it.

## [0.1.1] - 2026-12-02

### Fixed

- **The Claude Code plugin starts when installed from GitHub or the release archive.** Claude Code
  copies only the plugin's folder into its cache, so the hooks and both MCP servers couldn't load
  the modules they import from the rest of the repository. The plugin is now staged self-contained
  (`scripts/plugin-tree.ts`): the marketplace installs it from the `plugin` branch, which each
  published release refreshes, and the release archive is a marketplace folder with the plugin in
  `fleet/`.

## [0.1.0] - 2026-12-02

The first release.

### Added

- **The tray app.** A menu-bar / tray icon with a summary and a window that shows, live, every
  running and queued GitHub Actions run and job for the organizations and accounts you choose, with
  a first-run wizard (who to watch, protected branches, start at login, integrations). Nothing about
  any one team's infrastructure is built in. macOS, Windows and Linux builds.
- **Self-hosted runner pools.** A card per pool with slots, busy runners, state (ok, busy, blocked,
  paused, unhealthy) and the oldest queued wait, grouped from the registered runners or a runner
  scheduler integration's health data; GitHub-hosted families with their saturation; per-pool detail
  screens with usage history, logs and controls (pause, resume, restart) when a scheduler provides
  them.
- **Notifications and the event log.** Job queued, started, finished, stalled and queued too long,
  run completions, pool health transitions with hold-down, and alerts, as native notifications and a
  searchable, filterable event log that survives restarts and back-fills what happened while Fleet
  was closed.
- **Webhooks.** An optional loopback receiver for GitHub's `workflow_job` / `workflow_run`
  deliveries (signature-verified, spooled), so the window updates within a second; REST polling
  stays the safety net, within a shared rate budget.
- **Machines screen.** Hardware telemetry per machine that hosts runner pools, from an optional
  agent on each host.
- **The `fleet` MCP server.** Read-only CI state for agents from Fleet's cache (runs, jobs, events,
  pool health and history, machines, runner logs), with event-driven waits, idle-runner and health
  watches, and realtime resource subscriptions; no network and no token.
- **The `ci` MCP server.** The guarded, audited way for agents to dispatch, re-run, cancel, watch
  and wait on GitHub Actions (see [the CI dispatch contract](docs/ci-dispatch-contract.md)). Works
  without a runner scheduler; a scheduler's folder, allowlist and budgets add optional guards.
- **The Claude Code plugin.** Both MCP servers with this machine's paths, hooks that keep a session
  aware of idle self-hosted runners, and the `fleet-ci` skill, installed in one step.
- **`fleet-stream`.** A command-line client of Fleet's loopback event stream: one line per event,
  filtered by kind, repo, owner, pool or branch, reconnecting without gaps; made for an agent's
  monitor.
- **Runner contracts and the runners API.** Versioned contracts and JSON Schemas for what Fleet
  exchanges with a runner side (state, pool controls, routing, runner settings, logs, events, pool
  health, the webhook spool and the ci ledger), with conformance fixtures; `integrations.runners`
  lets Fleet drive a runners service over HTTP instead of local helper programs.
- **Demo mode.** `FLEET_DEMO=1` runs Fleet on built-in data with no token and no network; the
  screenshots come from it.
