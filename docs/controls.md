<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Controls

GitHub controls go through the backend with the same token, never from page JS:

- per run (hover it): Cancel, Re-run failed jobs, Re-run all;
- per finished job that didn't succeed: Re-run;
- Dispatch…: repo → a workflow that declares `workflow_dispatch` → ref → its declared inputs (read
  from that block of the workflow YAML).

Pool controls, only with the runner scheduler integration (`integrations.runnerScheduler.controls`)
and its pause script present on this machine: per pool Pause (1m / 2m / 3m, a segmented group on the
card's last row; the script's own expiry still applies) and Resume, Restart scheduler
(`launchctl kickstart -k gui/<uid>/<launchdLabel>`, when a label is set) and Run watchdog pass now
(when a watchdog is set).

Guardrails, as code in `lib/controls.ts` (unit-tested):

- every control asks in the OS's own dialog, naming exactly what will happen (the run id, the full
  `owner/repo`, workflow, branch and job count, then who started it and whether it is a fork PR);
  run, job and branch names are quoted, stripped of control characters and newlines and capped at 80
  characters; the safe button is the default, and a runtime without native message boxes refuses
  rather than act unconfirmed;
- controls act on the watched repos only (the configured owners', past the allow / deny lists);
- Cancel on a protected branch warns or is refused, per its rule (`branches.rules`; by default each
  repo's own default branch, warn), with the reason shown: a run of the repo's own commit that isn't
  a PR (a fork PR from a branch named `main` is a plain cancel);
- Dispatch when the workflow already has a live run on that commit SHA warns or is refused per the
  protecting rule (else `branches.otherDuplicateDispatch`); if every such run was cancelled, it only
  notes it;
- a re-run on `rel/*` warns that a failed attempt on a release commit blocks its tag;
- pool commands run exact absolute paths with argv built in code (no shell, no free text), for known
  pools only; nothing restarts a VM or deletes anything;
- host controls take a host id that can't read as a flag (no leading `-`) and a sanitized reason;
- every action and every refusal goes to the event log, marked "you".

## Host drain

Drain host and Resume host, on a pool detail screen's host line, with the runners API
(`integrations.runners`) or the scheduler's drain helper
(`integrations.runnerScheduler.controls.drainHost`). A drain takes the whole host out of service:
jobs running there finish, and nothing new launches on any of its pools until it is resumed. It
never expires (a pause lasts at most 180 s), so it suits maintenance that takes as long as it takes.
Drain takes an optional reason (the field beside the button; letters, digits and `.,:-`, at most 300
characters, else `fleet`), asks in the OS dialog, then runs `drain-host <host> --reason R --actor A`
or `POST /api/v1/hosts/<host>/drain`; Resume runs `drain-host --resume <host> --actor A` or
`POST /api/v1/hosts/<host>/resume`. An unknown host is refused by the scheduler; a host already in
that state is said plainly ("It was already draining."). The contract is
[docs/contracts/runners-api.md](contracts/runners-api.md#hosts).

## Dry-run mode

Launch Fleet with `FLEET_CONTROLS_DRY_RUN=1` in its environment and every control shows its dialog
(saying it's a dry run) and sends nothing, whichever button is pressed. This is the mode for GUI
tests.
