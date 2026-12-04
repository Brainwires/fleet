<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Settings and the first-run wizard

Fleet's settings are one typed, versioned JSON document, `fleet-settings.json` in the app's data
folder (0600, written atomically), validated on every read and save (`lib/settings.ts`). The first
launch shows a wizard in the window; afterwards the same sections are in the Settings view (the
header's Settings button, or Settings… in the tray menu), where "Run setup again" re-runs the
wizard. Both are keyboard-navigable (every control labelled, focus moved to each step's heading),
and follow the light and dark themes.

| Wizard step             | Settings                                                                                                                                                                                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign in                 | (the token; see [GitHub token](install.md#github-token))                                                                                                                                                                                                             |
| Owners and repos        | `owners` (organizations or users, several allowed); `repos.allow` (only these; empty: all of the owners'), `repos.deny`, `repos.pinned` (polled every round, listed first)                                                                                           |
| Protected branches      | `branches.rules`: each `{ branch, repo?, cancel, duplicateDispatch }`, `branch` being `:default` (each repo's default branch, from the API), a name or a `*` pattern; `warn` or `refuse`. `branches.otherDuplicateDispatch`: `allow` / `warn` / `refuse`             |
| Start and notifications | `startAtLogin` (opt-in), `notifications.poolUnhealthy` / `queuedLong` / `protectedFailure` / `monitorAlerts` (Fleet Monitor's alerts; acts only with `integrations.machines` pointed at a hub)                                                                       |
| Integrations            | `webhooks` ([docs/webhooks.md](webhooks.md)), `pools.healthVariable` ([docs/pool-health.md](pool-health.md)), the runners API, Machines (the address, and **Add a server** for a [Fleet Monitor](monitor.md) hub), and the MCP registration command for this machine |

The defaults watch nobody (the wizard asks), protect each repo's default branch with `warn`, group
pools from the runners, and leave webhooks, start at login and every integration off.

Four more sections are file-only, kept as they are by the UI:

- `stream`: the [realtime event stream](stream.md),
  `{ enabled, port, heartbeatSeconds,
  maxClients }` (on, 8790, 60, 8 by default).

- `runnerHosts`: [runner-host workflows](#runner-host-jobs),
  `{ repo, workflow, runnerPrefix, pool }`.
- `integrations.runnerScheduler`: a self-hosted runner scheduler Fleet works with: its declared
  `pools` (`{ id, label, runnerPrefix?, slots?, host? }`, the first render's list; pools with the
  same `host` share one machine, and their detail screens add a combined usage chart),
  `runnerNamePrefix` (runner names `<prefix><pool>-<slot>-<epoch>`), `labelPrefix`, the watchdog's
  `localHealthFile` and `pausedDir`, `logsDir` (the scheduler's log folder, read-only: the
  [Logs tab](window.md#pool-detail-screens)), and `controls` (`pausePool`, `watchdog`,
  `launchdLabel`: the [pool controls](controls.md); `configHelper`: the runner settings;
  `routingHelper`: the [routing rules](window.md#machines-and-routing); `drainHost`: the
  [host drain](controls.md#host-drain) helper, `drain-host <host> --reason R --actor A` /
  `drain-host --resume <host> --actor A`, absent: no Drain host). Inactive unless configured.
  Legacy: `integrations.runners` replaces it.
- `integrations.runners`: a runners service Fleet drives over HTTP (the
  [runners admin API](contracts/runners-api.md)), `{ url, tokenFile }`. When set it wins over
  `integrations.runnerScheduler`'s helpers and files for pool pause and resume, host drain and
  resume, routing rules, runner settings, pool state and launcher logs. `url` is an http(s) origin
  without a path; `tokenFile` holds the admin token (`~/` allowed) and is read per request, never
  copied. Also editable in Settings → Integrations → Runners API.
- `integrations.machines`: a machines service ([Machines](window.md#machines-and-routing)),
  `{ url, tokenFile }`. Inactive unless configured; picked up without a restart. A
  [Fleet Monitor](monitor.md) hub is one (its admin token in `tokenFile`): its alerts then show on
  the Machines screen, and Settings → Integrations → Machines can add a server.

**A machine's own config.** When there is no settings file yet and `fleet-local-config.json` (a
complete settings document) sits beside it in the data folder, Fleet starts from it, marked set up,
and writes `fleet-settings.json` from it: no wizard. That is how a team ships its integrations to
its own machines without putting them in this repo. A settings file that doesn't parse is reported
in the console and never overwritten until new settings are saved. Paths in the settings may start
with `~/`.

## Runner-host jobs

Some GitHub-hosted jobs exist only to host a self-hosted runner for a while: for example a
`helper / helper (N)` workflow whose GitHub-hosted job registers an ephemeral runner
`gh-helper-<slot>-<ts>` and waits for one job. They are long-lived by design, so Fleet never raises
STALLED, "over usual" or a notification for them. The lanes and the GitHub-hosted panel show
`hosting gh-helper-1 · idle`, or `hosting gh-helper-1 · running <repo> · <workflow> · <job>` when a
running job's runner is the one of that slot (`helper (1)` ↔ `gh-helper-1-…`). A job on such a
runner counts in the rule's pool, marked "(GitHub helper)". The rules are the settings'
`runnerHosts` (`{ repo, workflow, runnerPrefix, pool }`); add one for each workflow of this kind.
