<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Notifications

Native, posted from the backend so they arrive with no window open (a click opens the window):

- a pool goes unhealthy (once per outage);
- a job passes 15 min queued (once per job; more than three at once become one summary; none for a
  wait on a full pool);
- a protected-branch job fails (once per job, only failures after Fleet started): the repo's own
  commit on the branch, not a PR (a fork PR from a branch named `main` notifies nothing);
- a [Fleet Monitor](monitor.md) alert fires or resolves (with `integrations.machines` pointed at a
  hub; once per alert and state, so a reconnect to the hub repeats nothing; only alerts that started
  or resolved after Fleet started; none for a silenced or flapping alert, which the hub holds too).
  `notifications.monitorAlerts`, on by default.

Each kind can be turned off in the settings (`notifications`). Posted keys are kept for 48 h in
`fleet-state.json`, so a relaunch doesn't repeat them (a monitor alert's keys are kept in memory:
after a relaunch only alerts newer than the launch are told); a kind turned off is still marked, so
turning it back on doesn't replay the past. Pause notifications in the tray menu silences them all
(the setting persists).

## Fleet Notifier (macOS)

The macOS package embeds a helper app, `Contents/Helpers/Fleet Notifier.app` (bundle id Fleet's +
`.notifier`, Fleet's icon, no Dock icon, never a window), so shell scripts can post a notification
whose click opens Fleet (an `osascript` notification belongs to Script Editor, and its click opens
an untitled script). The runner watchdog's `alert_notify` uses it:

```sh
"…/Fleet.app/Contents/Helpers/Fleet Notifier.app/Contents/MacOS/fleet-notify" \
  --title T --body B [--subtitle S] [--id KEY] [--url fleet:LINK] [--dry-run]
```

**First run: allow its notifications.** After installing a new Fleet, open Fleet once. It registers
the helper with LaunchServices (a `ditto` or Finder copy registers only Fleet.app itself, and the
notification center refuses an unregistered helper with no prompt), then starts the helper through
LaunchServices to ask: macOS asks whether **Fleet Notifier** may send notifications. Choose
**Allow** (to change it later: System Settings > Notifications > Fleet Notifier). Only an instance
LaunchServices starts gets that prompt; a post exec'd from a shell while permission is undetermined
starts one the same way (`open -n -g -a "…/Fleet Notifier.app" --args --request-authorization`) and
waits up to 60 s for the answer. Until it is allowed, every post exits 3. The helper carries Fleet's
icon as an `.icns` and, when Xcode's `actool` is there at packaging, as an asset catalog
(`Assets.car`, `CFBundleIconName`) too.

`--id` replaces an earlier notification with the same id (the watchdog passes its condition key). It
exits once the post is accepted, within 2 s once allowed (the first run waits up to 60 s for the
permission prompt's answer): 0 posted, 1 not accepted, 3 not authorized (denied, or the prompt not
answered in time), 4 bad arguments. `--dry-run` validates and prints the notification as JSON,
posting nothing. A click runs `open -b <Fleet's id> --args --show-window`: a running Fleet opens its
window (a reopen), a stopped one starts with it shown. Fleet has no deep links yet, so `--url` is
kept in the notification but not acted on.

Where the watchdog notifies through the helper (the runner scheduler integration is configured and
this bundle embeds it), Fleet leaves out its own "queued over 15 min" notice for a self-hosted
pool's job: that is the watchdog's `stuck:<pool>` alert, shown once. Sources: `notifier/` (Swift),
`tools/notifier.ts` (build + embed, called by `scripts/package-macos.ts` before signing),
`lib/notifier.ts`.
