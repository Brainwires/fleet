<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Polling, the rate limit and webhooks

## The shared rate limit

Fleet usually runs on the same gh token as other tools (a runner scheduler, CI watchers), and so
shares one 5,000-an-hour REST budget with them. If Fleet starved it, queued jobs would go unseen and
a scheduler would stop launching runners. So (`lib/budget.ts`):

- every request is conditional (`If-None-Match`): an unchanged list is a free 304 (the ETag cache is
  an LRU of 2,000 URLs, and a run's URLs leave it once the run leaves the agents' 2 h window);
- below 1,500 remaining it polls at 60 s even with the window visible;
- below 800, every 5 min, with the banner "Rate limit low: slowed down to protect the runner
  scheduler.";
- below 300, not at all until the reset (once the reset time passes, that figure is forgotten and
  polling resumes: the budget has refilled);
- past 1,200 counted (non-304) requests in Fleet's own last hour, every 5 min.

What it polls, per round (every 15 s visible, 60 s hidden, unless the budget slows it; with webhooks
on, only the safety net's rounds: see [Webhooks](#webhooks)):

| What                    | Endpoint                                                           | When                                |
| ----------------------- | ------------------------------------------------------------------ | ----------------------------------- |
| Owners' repos           | `GET /orgs/{org}/repos`, `GET /user/repos` (a user owner)          | every 10 min                        |
| Active runs             | `GET /repos/{repo}/actions/runs?status=queued/in_progress/waiting` | every round*                        |
| Jobs of each active run | `GET /repos/{repo}/actions/runs/{id}/jobs`                         | when the run's `updated_at` changed |
| Runners                 | `GET /orgs/{org}/actions/runners` (organization owners)            | every round                         |
| Pool health             | `GET /orgs/{org}/actions/variables/{name}` (when configured)       | every round                         |

\*The pinned repos, any repo with an active run on one of its last 3 polls are polled every round; a
repo with no active run on its last 3 polls drops to every 5 min, and every other watched,
non-archived repo is covered by the 10-minute sweep.

Every request has a 20 s deadline: a hung connection fails that round as a timeout (retried on the
next), never a poll stuck forever; and a poll still running after 2 min (a bug) is dropped, logged
to the console, and the next one goes ahead. A 403 / 429 with a rate-limit signal (no requests left,
a `Retry-After` in seconds or as a date, or GitHub's message naming a secondary rate limit) backs
off until the reset or `Retry-After` (else 1 min, doubling to 15 min; never over an hour), then
polls at the normal interval again. A 403 that is a permission refusal (no admin read on runners,
say) skips only that endpoint, retried every 10 min, while the others keep polling; the status names
it (`no access (403)` banner, `poll.forbidden` in `snapshot.json`). Any other failed poll (a 5xx,
the network) is retried after 1 min, doubling with each failure in a row up to the poll interval.
While polls fail and the last good one is over 5 min old (with webhooks live, over two poll
intervals: the poll is then a safety net, and one failure isn't stale data), the pool cards and
lanes are dimmed and marked stale, and `snapshot.json` says `poll.stale` (and `stale` on each pool).

## Webhooks

Optional. With GitHub's `workflow_job` / `workflow_run` webhook delivered to this machine, changes
arrive in seconds and the REST poll is only a safety net: every 15 min, once when deliveries have
been quiet for 5 min (a missed delivery or a dead tunnel shows then), and on Refresh; so a missed
delivery costs a few minutes of freshness, not correctness. Without webhooks Fleet polls (the header
says `hooks: off`).

- **The receiver** listens on `127.0.0.1` (loopback only, port `webhooks.port`, 8789 by default) and
  accepts only `POST /github/hooks`: `application/json` (else 415), at most 1 MiB (else 413), and a
  valid `X-Hub-Signature-256` HMAC under the webhook secret, checked before anything is parsed (else
  401). `ping` → 200; `workflow_job` / `workflow_run` → 202, de-duplicated on `X-GitHub-Delivery`
  (the last 10,000, kept across restarts) and dropped as a replay (202 `stale`) when the event's
  newest timestamp is over 10 min old. Payloads are data only.
- **Fleet or `hooks-only.ts`.** Fleet listens itself (`hooks: live`), unless the standalone receiver
  (`denext task hooks`, or the same as a background service) already holds the port; then Fleet
  tails its spool (`hooks: live (via receiver)`): the spool's folder is watched, so each delivery is
  read within ~50 ms, with a 15 s re-read as a safety net. Port taken and no spool: polling only.
- **The spool**, `events.jsonl` in `webhooks.spoolDir` (default `hooks/` in the data folder; 0600 in
  a 0700 folder, rotated to `.1` at 20 MB), records every verified delivery; Fleet back-fills its
  event log from it at start.
- **Today** webhooks turn on only when enabled in the settings, on macOS, with the secret readable
  (the login keychain item the settings name, or Fleet's own secure store; at least 32 characters)
  and, when `webhooks.requireLaunchdJob` names one, the public endpoint's launchd job file present.
  `denext task hooks` runs the standalone receiver from the settings file (flags override it). Linux
  and Windows are planned.

**Setup, verification, troubleshooting and removal:** [docs/webhooks.md](webhooks.md).
