<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# The tray and the window

## Tray behaviour

- **A Dock icon only while the window is open, never in the recent apps** (macOS):
  `desktop.app.dock: "while-window-open"`. Fleet itself is accessory from the first frame to quit;
  while its window is open, denext's Dock helper (a small app Fleet copies into its data folder,
  outside /Applications) holds the Dock icon and the Cmd-Tab entry, and clicking it or switching to
  it brings the window up. Its Quit (the Dock menu, Cmd-Q while it is in front) closes the window
  and Fleet keeps running in the tray; the tray menu's Quit quits Fleet. Fleet never switches to
  "regular": an app that was ever regular gets a tile in the Dock's recent apps whenever its running
  Dock tile goes away (on quit, or on going back to accessory), and macOS has no opt-out. Opening
  brings the window to the front and makes it key through the window's `focus()`, which activates
  the app ignoring other apps without changing the policy.
- **Quit means "close to the tray"** unless Fleet asks for it: the Dock's Quit, Cmd+Q (the app menu
  or the window), and `osascript -e 'quit app "Fleet"'` close Fleet's window and leave it running in
  the tray (accessory again). It is a `DesktopRuntime.onBeforeQuit` guard (`lib/quit-guard.ts`) that
  refuses those quits. Only the tray's **Quit Fleet** ends Fleet, and logging out, restarting or
  shutting down always quits (the guard reads the quit's `reason` and lets `"session-end"` go).
- **Shortcuts**: while accessory there is no menu bar, so the window answers Cmd+W and Cmd+Q itself
  (both close the window, `lib/shortcuts.ts`); the editing shortcuts (Cmd+C / Cmd+V / Cmd+X / Cmd+A
  / Cmd+Z) go through the runtime host's built-in Edit menu.
- **Closing the window closes it**: the window is destroyed, not hidden, and Fleet keeps running in
  the tray (`desktop.app.keepAlive`). Polling, the webhook listener, the MCP files, the event log
  and notifications go on with no window (at the hidden poll rate). Opening Fleet again makes a
  fresh window that rebuilds everything from the backend's snapshot and log, at the size and place
  the last one had (`desktop.window.key` / `windows.open({ key: "fleet" })`, saved in the app's
  `windows.json`). Opening while a window is open brings that one to the front, never a second.
- **What opens it**: the tray (a click, or Open Fleet), a click on its Dock icon (the Dock helper's,
  while the window is open), opening Fleet again from Finder or Launchpad, launching it again
  (single instance), or a click on one of Fleet's notifications (also the click that launched it).
- **Quit** only through the tray's Quit Fleet, or the OS's logout / restart / shut down.
- **The icon**: a macOS template icon (status by shape) or colour art on Windows / Linux; red when a
  pool is unhealthy or a job has been queued over 15 min (a wait on a pool with every slot busy
  doesn't count, see Queued lanes). The tooltip is "N running · M queued" plus the reasons. A click
  opens the window, or closes it while it shows.
- **The menu**: Open / Close Fleet, the summary (disabled), Settings…, Pause notifications, Start at
  login, Refresh now, Quit Fleet.
- **Start at login** is opt-in: set from the wizard, the Settings view or the menu (which keeps the
  setting in step); Fleet never turns it on by itself.
- With no tray host (stock GNOME without an AppIndicator extension) the window shows instead and is
  the only way in; closing it quits, and so does any quit.

## The window

- **Header**: a 3 px severity stripe (grey, amber, red), the watched owners, running and queued
  counts, why it isn't green, how current the data is (`live · last event 2m ago` while webhooks are
  live, else `updated N ago` from the later of the last poll and the last delivery, muted when a
  poll is overdue or webhooks went quiet with jobs active and no poll has reconciled since), where
  the data comes from (`live · watch + webhooks` with the safety poll's interval secondary, the same
  as `via …` beside the live label, or `every 15 s` when only polling), API requests left (amber
  below 1,500, red below 800), the webhook state (`hooks: live`, `live (via receiver)`,
  `stale (last delivery N min ago)` while jobs are active, `quiet (…)` with nothing running, or
  `off`; hidden while the live label shows, whose tooltip then carries the delivery details),
  Refresh and Settings. With webhooks live, empty Running and Queued lanes carry a green live dot.
- **Pool cards**: one card per runner pool, then GitHub-hosted. The list follows the live data,
  rebuilt on every poll: without a pool-health variable, the organizations' self-hosted runners
  grouped by their custom labels (ok while one runner is online); with one
  ([docs/pool-health.md](pool-health.md)), its per-host `hosts` map (the runner scheduler
  integration's local health file merged in when fresher; its folder is watched, so a scheduler tick
  reaches the cards within a second, with no poll), else its labels plus the registered runners. The
  scheduler integration's declared pools are only the first render's, before any data arrives; a
  pool that leaves the data leaves the cards. Each card: slots as pips (filled = busy), a state chip
  with its reason: ok, busy (blue: every slot busy, jobs queued), blocked (amber: a free slot, a
  gate holds the launch), Paused (amber: paused by hand), unhealthy (red: a real failure, the host
  unreachable, registration failing, not clean) or no health (`lib/pool-status.ts`), and the oldest
  queued wait, red past 15 min (amber when every slot is busy: the jobs are waiting for capacity,
  not faulting). Hosts that share a runs-on label (`win-amd64` and `win-amd64-pc` on
  `denext-windows-x64`) each show their own numbers; a running job is placed by its runner's name,
  and a queued job of a shared label sits on that label's first card (its label can't say which host
  will take it). A long pool name truncates with "…" (full name on hover); the state chip stays on
  its line. A self-hosted card is compact; when its pool has running jobs, its `busy/slots` count is
  a toggle that widens the card to two columns and lists the busy runners. A pool whose host (or the
  pool itself) is draining adds an amber **draining** chip and the drain's reason: running jobs
  finish there, nothing new starts.
- **GitHub-hosted panel**: a wider card beside the self-hosted grid (stacked below it under 1000
  px), as tall as the cards and scrolling inside, with one row per running job's runner: the image
  label from the job's runs-on labels (`macos-15-intel`, `ubuntu-22.04`) and the short runner id
  (`#1000058781`, full name on hover), its state (running / over usual), elapsed, and the job (repo
  · workflow · job, a link to it). Self-hosted cards use the same rows when opened.
- **Running / Queued lanes**: repo → run (workflow, branch, short SHA, event) → job (name, pool
  chip, runner, elapsed or waited, ticking each second while the window shows (the clock stops while
  it is hidden); `/ ~usual`, the job's estimated length: the median of the last 10 (at least 2)
  successful runs of the same job (repo, workflow and name, whitespace and case aside) on the same
  pool from the usage history, else of that job on any pool, else of the last 10 the poller saw once
  there are three; with no history nothing is shown). A protected branch (the settings'
  `branches.rules`) gets a violet left rule and a ◆ branch chip, but only a run of the repo's own
  commit that isn't a PR: a fork PR (or any PR) from a branch named `main` isn't the protected
  branch, and a fork PR shows "fork PR from <owner>" instead. Ages (waited, elapsed, finished N min
  ago) are reckoned on GitHub's clock, from the API's `Date` headers, so a skewed local clock
  doesn't fake or hide a late job. A job queued over 15 min turns red, unless its pool is ok with
  every slot busy: that is a capacity wait, shown amber as "waiting for a free slot (pool full)" and
  counted in the header as "N waiting for capacity" (a free slot, a paused, unhealthy or no-health
  pool stay red); one running past 1.5× its usual length (and at least 3 min over) turns amber. A
  queued run GitHub hasn't expanded into jobs shows "queued, no jobs yet" for its first 10 min; past
  that it is GitHub's stale status (the jobs list never fills) and is left out. The job name takes a
  row's spare width; the runner (`#id` for GitHub's) is capped and gives way first. A long branch
  moves to its own header line before it truncates. With nothing queued, the Queued lane shrinks to
  a narrow column and Running takes the width.
- **Zoom** (larger text): View → Zoom In (Cmd/Ctrl + or =), Zoom Out (Cmd/Ctrl −) and Actual Size
  (Cmd/Ctrl 0), 80% to 200% in 10% steps. The keys work in the window itself too (where a menu
  accelerator doesn't reach). The level is kept in `fleet-view.json` ([Data files](data-files.md)),
  every window opens at it, and a change in one reaches the others. Fleet's page scales itself (CSS
  `zoom`; at the larger levels the narrow window layouts take over), and the in-app GitHub browser's
  page follows through the web view's own page zoom where its engine has one.
- **Side**: the pool-health variable's recent alerts (each clamped to three lines; a click expands
  it, the full text is also the tooltip), and jobs finished in the last 30 min with ✓ / ✕ / ⊘.
- A click on a run or job opens it on github.com: in the in-app GitHub browser where the window can
  host embedded web views, else in the system browser (see below). Links from the wizard, the
  Settings view and the token screen always open in the system browser. Only `https://github.com/`
  links open at all.
- A click on a pool card (or its name, a button) or on the GitHub-hosted panel opens that pool's
  [detail screen](#pool-detail-screens).

## In-app GitHub browser

A GitHub link opens in a panel that covers the main view instead of leaving Fleet. It runs on
denext's embedded web view (`createWebView` / `attachWebView` from `denext/desktop/window`, in
denext and its desktop runtime). Fleet checks at run time: on an engine that doesn't report
`webViewCapabilities().supported`, or if the view can't be created, the link opens in the system
browser instead.

- **GitHub only**: `desktop.webViews.allowedOrigins` in `denext.config.ts` is `https://github.com`,
  so the only pages Fleet itself loads in the view are on github.com (GitHub's sign-in, two-factor
  and passkey pages are there too). Links you follow stay in the view on GitHub's own site
  (github.com and its subdomains, such as docs.github.com, over https). A link to another site (a
  README's link, a redirect such as an organization's SAML sign-in) is stopped and opened in the
  system browser; if it had already loaded, the view returns to the GitHub page you were on. The
  view is another site's page: it never gets Fleet's desktop bridge, Fleet's storage or its
  settings.
- **Toolbar**: Back, Forward, Reload, **Fleet** (back to the main view), the page's title and URL,
  and **Open in browser** (the current page in the system browser). A bar under the toolbar shows
  while a page loads; a failed load shows its error there.
- **Never blank**: the view stays hidden until the link's page has loaded; meanwhile the panel shows
  its own loading state (a spinner and the page's URL). A new link in the reused view hides it
  first, so neither a blank page nor the previous link's page shows.
- **Back to Fleet**: Back (the button, Cmd+[ or the Go menu) on the link's own page closes the panel
  and returns to the screen the link was clicked on: the dashboard or that pool's detail screen,
  with its range, tab and scroll position. Further in, Back steps through GitHub's pages as usual.
  Esc and **Fleet** return to the same screen.
- **One view, kept**: every GitHub link uses the same view. Leaving the panel hides the view without
  closing it; it closes when the window does. The view is hidden while the wizard, the Settings view
  or the token screen replaces the main view (a native view draws above all of the page's HTML).
- **Reopen where you left it**: clicking the same link again reopens the panel at once on the page
  and history you were on (Back then returns to the screen you clicked from this time). A hidden
  page can miss live updates, so it reloads in place (same URL, `#step` links included, history
  kept; the loading bar only if the reload is slow) when Fleet's data says the run or job is still
  queued or running, or finished while the panel was hidden. A finished run or job reopens as it
  was. A page Fleet knows no status for reloads if the panel was hidden for more than 30 seconds.
  Another link always starts fresh.
- **Session**: the view keeps its cookies in its own persistent storage partition (`fleet-github`,
  apart from Fleet's page), so a GitHub sign-in survives restarts. Pop-ups open in the same view,
  downloads go to the system browser, and camera, microphone, location and notification prompts are
  refused.
- **Keys** (Ctrl instead of Cmd on Windows and Linux): Cmd+[ and Cmd+] go back and forward whether
  the keyboard is in GitHub's page or in Fleet's toolbar (as app-menu items while GitHub's page has
  it). Esc returns to Fleet only while the keyboard is in Fleet's own part of the panel (click the
  toolbar first): in GitHub's page, Esc stays with GitHub's own menus and dialogs. Fleet sets its
  app menu (Edit, View and Go, the editing items kept) when the window opens; on Windows and Linux
  that menu is a menu bar in the window.

## Pool detail screens

Self-hosted runners are ephemeral (a new runner name per job), so history is kept per pool, the
cards' unit. A pool's screen (Back or Esc returns; every control is keyboard-reachable; both themes)
has a header (name, state and reason, labels, slots, the machine, busy and queued now with the
oldest wait, the pause controls) and two tabs. When the scheduler reports the pool's host, a
**host** line names it with its chips: draining (with the reason and who drained it), its release
(the first 12 characters of the release id) and **upgrade pending** when the host runs another
release than it should; with host controls offered, **Drain host** (an optional reason beside it) or
**Resume host** (see [Controls](controls.md#host-drain)).

**Usage**: a range picker (1 h / 24 h / 7 d / 30 d: 1-minute, 15-minute, 1-hour and 6-hour points),
a summary row (share of slot time busy, jobs finished, failed / cancelled, median and p90 length,
the longest wait, the average queue wait), then the charts. Each is hand-drawn SVG with one y scale,
labelled axes, a faint grid, the latest point marked, a tooltip with the bucket's exact values on
hover or keyboard focus (arrow keys move it), a legend when it has more than one series, a "Show as
a table" view, and an empty state when the range has no data:

- **Utilization**: average busy slots per point (filled area) against the pool's capacity (dashed
  line), in slots; the subtitle gives the share of slot time busy. For pools that share a machine
  (the settings' `host`), a second chart adds their busy slots and capacities together.
- **Queue length** (average jobs waiting per point) and **Oldest wait** (the longest any queued job
  had waited, in minutes): two charts, since they don't share a unit.
- **Throughput**: jobs finished per point, stacked by conclusion (succeeded green, failed red,
  cancelled grey, other light grey).
- **Job duration**: the median and p90 length of the jobs finished per point (minutes), and a
  **duration distribution** histogram of the whole range with the median and p90 marked.
- GitHub-hosted: **running jobs by image** (stacked areas, the five busiest runs-on images and
  "other") instead of utilization, and **minutes used** per point (each job rounded up to a whole
  minute, as billed).

Below the charts: the pool's recent jobs (finish time, repo · workflow · job linking to GitHub,
runner, duration, conclusion, "View log") and its recent events.

**Logs**: GitHub's log of any recent job, fetched on demand
(`GET
/repos/{repo}/actions/jobs/{id}/logs`, one request of the shared budget, refused while fewer
than 1,500 remain, at most 30 an hour, finished jobs cached in memory) and shown in the log viewer
with its `##[group]` steps folding. With the runner scheduler's `logsDir` configured, also: the
pool's launcher logs `jobs/<pool>-<slot>-<epoch>.log` newest first (start, slot, runner, the job and
run it took, result `rc`, duration, disk before → after, from the log's own markers and the
scheduler's `job done` lines), each opening in the viewer (a running job's log can be followed
live), a "Runner log" button per recent job, and the scheduler's and the watchdog's lines about the
pool (`scheduler.log`, `alerts.log`, refreshed every 5 s while the tab shows).

The viewer is monospace and virtualized (only the visible rows are in the page), with search (next /
previous), copy, follow for a live log, and ANSI colours. Logs are read-only and bounded: a file's
last 512 KB at a time ("Load earlier lines" pages back), a GitHub log's last 4 MB, at most 60,000
lines in the page. **Secrets never reach the page**: every line is redacted in the backend first
(`lib/redact.ts`): `--jitconfig` values and JIT configs, GitHub tokens (`ghp_` / `ghs_` / … /
`github_pat_`), bearer / basic credentials, JWTs, credentials in URLs, signed-URL signatures, values
of secret-named keys, and any long token-shaped string (git SHAs and paths are kept).

**The history** lives in `fleet-history.json` ([Data files](data-files.md)): per pool (and per
GitHub image) 1-minute buckets for 24 h and 15-minute buckets for 30 days, each holding the pool
samples Fleet takes as it polls and receives webhooks (busy, capacity, queue, the oldest wait,
paused / unhealthy) and the jobs that started and finished in it (by conclusion, minutes, a fixed
log-scale duration histogram for the percentiles, queue waits); the last 200 finished jobs per pool.
It is written atomically every 2 minutes and at quit, pruned past each tier's retention, and capped
(64 series, 16 GitHub images). On its first run Fleet back-fills it from the event journal
(`fleet-events.jsonl`) and the webhook spool (GitHub's own times), so the charts start with what
Fleet already saw; capacity for that past is today's slot count.

## Machines and routing

![The Machines screen: one card per machine with CPU, memory, swap, network and its pools](images/fleet-machines.png)

With a machines service configured (`integrations.machines`: its address and the file holding its
read token; [docs/machines.md](machines.md) has the API a service must serve), the header gets a
**Machines** button. The screen has one card per **physical machine**, with the machine's pools
nested inside:

- CPU, memory, swap and network, each with the current value and a sparkline of the last 15 minutes
  (hover any point for its value and time); per-core bars; free disk per volume; temperature and GPU
  where the machine reports them; whether its readings are live and where they come from.
- The scheduler's host chips when it reports the machine (the same host id, else the host running
  one of its pools): draining with the reason, the release, upgrade pending.
- Its pools: state, busy slots, and the pool's share of the machine right now (a VM that is always
  up counts with no job running). Under each pool its jobs: slot, job and repo, phase and how long,
  CPU (in cores) and memory. A machine that hosts a pool's VM beside another pool shows both on the
  one card.
- Every VM, container and runner process tree on the machine, with CPU and memory (collapsed).
- **1 h / 24 h / 7 d**: per machine the history as charts (CPU average and peak, memory, swap,
  network, free disk, CPU per pool), drawn with the pool detail's charts (hover, keyboard, a data
  table). **Compare machines** puts every machine on one chart: CPU, memory, swap or network.

Fleet reads the service's live stream (reconnecting by itself, asking for what it missed) and writes
`machines.json` for agents (`fleet_machines`, `fleet_alerts`). Nothing is collected by Fleet itself.
A value a machine doesn't report (a [Fleet Monitor](monitor.md) agent's first CPU reading, memory it
can't read) shows as "—".

**Alerts.** When the service is a [Fleet Monitor](monitor.md) hub, an **Alerts** panel sits above
the cards, from the stream's alerts:

- The firing alerts first, the most severe first: severity, rule, host (or `host/volume` for a
  disk), the latest value, how long it has fired, and chips for silenced, flapping and acknowledged.
  When the hub's newest try to tell a channel failed, a small warning names the channel (hover for
  why).
- **Ack** acknowledges the alert (the hub stops repeating its notification); **Silence 1 h**
  silences its rule on its host for an hour (the alert still shows, the hub sends nothing). Each
  asks in the OS dialog first, acts as Fleet's actor (`fleet-<user>`), and is logged to the event
  log like every control.
- The alerts resolved in the last 24 hours, collapsed under the firing ones.

Fleet also posts an OS notification when an alert fires and when it resolves
(`notifications.monitorAlerts`, [notifications](notifications.md)).

**Add a server.** Settings → Integrations → Machines has **Add a server** while
`integrations.machines` is set: an optional name (letters, digits and `. _ + -`, it fixes the
machine's id), then Fleet asks the hub for a single-use join token valid for an hour and shows the
three join lines (Linux / macOS, Windows PowerShell, Docker), each with a copy button, and when the
token expires. The token is shown once and never logged
([adding a machine](monitor.md#adding-a-machine)).

**Routing** (a second tab; only with the runner scheduler's routing helper,
`integrations.runnerScheduler.controls.routingHelper`): which pool takes which job, as a form.

- The form is built from the helper's JSON Schema at run time: job classes in order (a job belongs
  to the first class that matches it: a runs-on label, a job-name pattern, a repository, a workflow
  file), each with the pools that serve it as a ranked list (move up / down, add, remove;
  GitHub-hosted only as the last entry, or not at all), per pool "only while these pools are idle"
  and "never takes jobs named like", per machine "jobs at once, at most". Every field is a typed
  widget; there is no raw text box for the document.
- Every edit is checked by the helper (after 0.4 s) and previewed: **"With these rules, the next
  Windows job goes to: …"** per class, with why each pool can or cannot take it right now.
- **Save…** asks in the OS dialog (what changes, where the next jobs go), then hands the helper the
  draft with Fleet's caller token on stdin. The helper validates, writes the file and its audit
  entry; the scheduler reads it at its next tick. The newest change can be reverted. Each save and
  refusal is in the event log, marked "you". No pool, label or class name is built into Fleet.

## Event log

The bottom pane: one line per event, newest at the bottom, following new lines unless you scrolled
up. Events: job queued / started (pool, runner) / finished (conclusion; for a failure the failed
step and the first failure annotation, except on a fork or `pull_request_target` run, whose text is
someone else's), STALLED (running past 75 min) and QUEUED-LONG (queued past 25 min with no runner;
logged as info and marked "capacity wait" when its pool is full), each repeated every 30 min while
it lasts, HOSTED-MACOS SATURATED (kind `queued-long`, once per job: a GitHub-hosted macOS job waited
past 10 min with no runner, or GitHub cancelled it with "not acquired by Runner of type hosted"),
run completed, a burst of cancelled jobs from one run as one line ("run N cancelled (14 jobs)"),
pool health changes, the health variable's alerts, health transitions (kind `health`:
`HEALTH pool mac-aarch64: blocked on disk: …` once when a problem starts or changes,
`RECOVERED pool
mac-aarch64 (was …; 12 min)` once when it clears; the rules are under
[MCP for agents](agents-mcp.md)), and every control you used or that was refused (marked "you"). An
alert the watchdog keeps raising is logged once: again only when its words change beyond its numbers
("BLOCKED for 15 min" → "for 45 min" is the same alert; another reason is not), when its `RECOVERED`
line has cleared it, or as a reminder a day later. Job and run lines of a run an agent dispatched
through the `ci` server carry its `owner`.

Each line: local time, a severity glyph (✓ ✕ ▲ • ⊘, coloured too), repo, workflow / job (the wider
column), the text, a link. A start reads short, `started · GitHub #1000058781` or
`started · mac-aarch64
· denext-mac-aarch64-1-…`, the runner trimmed apart with its full name on
hover (the recorded text, for agents and the search, is unchanged: `started on <pool> on <runner>`).
Filters: all / problems, repo, search. The first poll only records the state (no flood). The log
survives a restart (see [Data files](data-files.md)); state older than 15 min at a restart is
re-seeded silently. Where the webhook spool exists, startup back-fills the gap from it: the job
queued / started / finished lines and run completions received after the log's last line (the last
24 h, at most 500 lines), at their real times, marked ↺ ("while Fleet was closed"), never duplicated
and never notified (`lib/backfill.ts`).
