# The pool-health variable (optional)

Without it, Fleet groups an organization's self-hosted runners into pools by their custom labels
(`GET /orgs/{org}/actions/runners`): one pool per distinct set of custom labels, its slots the
runners registered, ok while one of them is online. That needs nothing but a token that may read the
runners (organization admin; fine-grained: Administration read, or "Self-hosted runners" read).

A runner scheduler or watchdog that knows more (pools that share a label, paused pools, why a pool
is unhealthy, recent alerts) can publish it as an organization **Actions variable**, and Fleet reads
that instead. Name it in the settings:

```json
"pools": { "healthVariable": { "org": "example-org", "name": "POOL_HEALTH" } }
```

Fleet reads it with `GET /orgs/{org}/actions/variables/{name}` every poll (conditional, so an
unchanged value is free). The token needs read access to the organization's Actions variables.

## The picker's policy variable (optional)

A runner picker that keeps jobs off a saturated GitHub-hosted family can publish that in its own org
variable, under a top-level `hosted_saturation` key: per family (`macos`, `windows`, `linux`),
`expires` (epoch seconds) and optionally `reason` and `runs` (`[{ repo, run_id }]`, runs it keeps
off that family even after `expires`). Name it in the settings and `ci_rerun` reports, when it
re-runs a picker, which families the re-run stays off (`hosted_saturation`):

```json
"pools": { "healthVariable": { "org": "example-org", "name": "POOL_HEALTH" },
           "pickPolicyVariable": { "org": "example-org", "name": "PICK_POLICY" } }
```

## The variable's value

One JSON object, version 1: `v`, `checked_at`, health per runs-on label (`pools`), optionally per
pool (`hosts`, which becomes the card list) and where each label's next job goes (`routing`), and
recent `alerts`. The normative contract, with every field, is
[docs/contracts/pool-health.md](contracts/pool-health.md). Anything else in the object is ignored; a
missing variable (404), an unreadable one or bad JSON shows as "pool health unavailable" /
"invalid", never a crash.

## A local health file (the runner scheduler integration)

Where the scheduler runs, its watchdog's own file is fresher than the variable it publishes. The
settings' `integrations.runnerScheduler.localHealthFile` names it (`~/` allowed); when its
`checked_at_epoch` is newer than the variable's `checked_at`, its pools win:

```json
{
  "checked_at_epoch": 1794418060,
  "pools": {
    "linux-amd64": {
      "healthy": true,
      "reason": "",
      "since_epoch": 1794300000,
      "label": "example-linux-amd64",
      "slots": 3,
      "runner_prefix": "example-linux-amd64-"
    }
  }
}
```

A pool is paused while a file `paused-<pool>` exists in `integrations.runnerScheduler.pausedDir`.
Slots in use stay the variable's.

Fleet watches these files rather than waiting for its next poll (`lib/state-watch.ts`): the health
file's folder (the health file, `pool-state.json` and `health-published` beside it) and the paused
folder. The scheduler replaces its files by rename, so the folders are watched and events matched by
name; a burst of writes is coalesced (300 ms quiet, 1 s at most), then the files are re-merged over
the variable's last read, with no GitHub request, and the cards, the tray and `snapshot.json` follow
within about a second. The status line says `watch` among its sources while it runs; a folder that
can't be watched is retried every 30 s, and the poll still reads the files.
