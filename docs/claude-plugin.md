<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# The Claude Code plugin

Fleet ships its agent integration as a Claude Code plugin named `fleet`, in a marketplace named
`brainwires-fleet`. Installing it gives Claude Code, in one step:

- **the `ci` MCP server**: dispatch, re-run, cancel and watch GitHub Actions runs, guarded and
  audited ([The `ci` MCP server](ci-server.md));
- **the `fleet` MCP server**: read-only CI state (runs, jobs, runner pools, events) from the Fleet
  app's cache, with event-driven waits instead of polling ([MCP for agents](agents-mcp.md));
- **the idle-runner hooks** (`hooks/hooks.json`, [below](#the-idle-runner-hooks)), which point a
  session that uses CI at self-hosted pools left idle, and hand it the outcomes of its `ci_watch`
  watches ([below](#ci_watch-outcomes));
- **the `fleet-ci` skill** (`skills/fleet-ci/SKILL.md`), which tells the session to use these tools
  instead of polling `gh`.

Both servers get this machine's paths at start (`.mcp.json`). Fleet itself must be running for fresh
answers.

## Prerequisites

**`deno` on PATH.** Claude Code starts both servers and the hooks with `deno`; without it neither
server starts. Install it with one of:

| OS           | Install                                                                                               |
| ------------ | ----------------------------------------------------------------------------------------------------- |
| macOS        | `brew install deno`, or `curl -fsSL https://deno.land/install.sh \| sh`                               |
| Linux        | `curl -fsSL https://deno.land/install.sh \| sh` (then open a new shell, or add `~/.deno/bin` to PATH) |
| Windows      | `winget install DenoLand.Deno`, or in PowerShell `irm https://deno.land/install.ps1 \| iex`           |
| denext users | `denext runtime link` puts denext's Deno on PATH                                                      |

Check with `deno --version` in the shell Claude Code starts from.

**The Fleet app is optional.**

- The `ci` server works on its own: it talks to GitHub's API with the GitHub CLI's token
  (`gh auth
  login`) or `GH_TOKEN` / `GITHUB_TOKEN`.
- The `fleet` server needs the app: it answers from the snapshot the Fleet app keeps in its data
  folder, and its answers are only as fresh as that snapshot (each says when it is stale).
- The hooks stay silent when the app isn't installed or its data is old.

## Install

```sh
claude plugin marketplace add Brainwires/fleet
claude plugin install fleet@brainwires-fleet
```

The first command adds the marketplace from this repository on GitHub (Claude Code clones it); the
second installs the plugin from it. The marketplace installs the plugin from this repository's
`plugin` branch: the self-contained plugin, with its servers bundled, as of the latest published
release (each published release refreshes it). Add `--scope user` to the install to have it in every
project. `claude plugin marketplace update brainwires-fleet` picks up a newer version. The Settings
view (Integrations → Install for Claude Code) shows both lines.

**Registered the servers by hand before?** Remove those entries first, or Claude Code runs each
server twice: `claude mcp remove fleet` and `claude mcp remove ci` (add `--scope user` or
`--scope project` for where you added them). Remove any idle-runner hooks you added to
`~/.claude/settings.json` by hand, and a personal copy of the skill in `~/.claude/skills/fleet-ci/`.
The plugin's tools are named `mcp__plugin_fleet_fleet__<tool>` and `mcp__plugin_fleet_ci__<tool>`
(Claude Code's names for a plugin's servers), so a permission rule written for `mcp__fleet__…` /
`mcp__ci__…` needs the new names.

### From a local checkout

To run the plugin from a checkout you work on (your edits take effect in new sessions):

```sh
claude plugin marketplace add <path to fleet>/claude-plugin
claude plugin install fleet@brainwires-fleet --scope user
```

The plugin then loads in place from the checkout (a marketplace added from a local path), so the
servers are the checkout's `mcp/`.

### From a release archive

Each GitHub release has a `fleet-plugin-<version>.zip`: a marketplace folder, with
`.claude-plugin/marketplace.json` and the self-contained plugin in `fleet/` (its servers bundled
into one file each). Unzip it and add the unzipped folder as a marketplace
(`claude plugin marketplace add <folder>`), then install as above.

Claude Code copies only a plugin's own folder into its plugin cache, so the installed plugin can't
reach a checkout's `lib/` and `mcp/`. The `plugin` branch and the archive's `fleet/` are staged by
`scripts/plugin-tree.ts` (`deno task plugin:tree <folder> [--bundle]`): `claude-plugin/` with
`lib/`, `mcp/` and the licenses copied beside it, its scripts pointed at those copies.

## How the servers start

Each server runs `claude-plugin/scripts/fleet-mcp-launch.ts` under `deno`, which finds Fleet's data
folder, reads Fleet's settings and the plugin's config, and starts the server with only the
permissions it needs (the `fleet` server reads its files; the `ci` server reads its files, writes
only its ledger, connects only to GitHub, and runs only `gh`).

The launcher starts a server's bundled file in the plugin's `dist/` when it is there (the GitHub
install and the release archive), else the source in `mcp/` beside the plugin (a checkout). If
neither is there it stops with the install lines above.

Fleet's data folder is `~/Library/Application Support/dev.brainwires.fleet` on macOS,
`$XDG_DATA_HOME/dev.brainwires.fleet` (else `~/.local/share/dev.brainwires.fleet`) on Linux and
`%APPDATA%\dev.brainwires.fleet` on Windows. `FLEET_DATA_DIR` overrides it.

In detail: each entry runs `scripts/fleet-mcp-launch.ts fleet|ci` under `deno` with `--allow-env`
for the home and data-folder variables, an unscoped `--allow-read` (the data folder is only known at
run time; it reads Fleet's settings and the plugin's config, nothing else) and `--allow-run=deno`;
no network, no write. It resolves Fleet's data folder as above, reads `fleet-settings.json` (else
`fleet-local-config.json`) the way the Settings view does (the webhook spool while webhooks are on,
the runner scheduler's local health file with its `pool-state.json`, its log folder; the scheduler's
folder is the health file's), then starts the server with exactly the grants its own doc gives:
`fleet-mcp.ts` with one read grant over those paths (no network, environment or subprocess;
[MCP for agents](agents-mcp.md)), and `ci-mcp.ts` with the command its `--print-command` prints
([The `ci` MCP server](ci-server.md)). The server inherits stdio; the launcher only waits for it.

## Configuration

An optional `claude-plugin.json` in Fleet's data folder holds what Fleet's settings don't. Fleet
never writes it, and every key is optional:

```json
{
  "ci": {
    "allowlist": "~/runners/allowlist.json",
    "tunables": "~/runners/tunables.conf",
    "sharedBudget": "<machine>:<pool>,<pool>:<KEY or N>",
    "fullGates": ["<owner/name>:<workflow file>"],
    "runnersDir": "~/runners"
  },
  "nudge": {
    "enabled": true,
    "context": true,
    "postTool": true,
    "stop": true,
    "watch": true,
    "ignorePools": ["<a pool idle by design>"]
  }
}
```

The `ci` keys are the `ci` server's own flags (`runnersDir` only when the scheduler's folder isn't
the health file's; with neither, the `ci` ledger is in the data folder). A malformed `sharedBudget`
or `fullGates` entry stops the `ci` server with its usage line. The `nudge` keys turn the
idle-runner hooks off, all of them or one at a time; `watch` turns off only the
[ci_watch outcomes](#ci_watch-outcomes) and `enabled: false` turns off those too. `FLEET_NUDGE=0` in
the environment does the same for every hook.

## The idle-runner hooks

The hooks (`scripts/fleet-nudge.ts`, decisions in `scripts/nudge.ts`) keep a session looking at the
self-hosted pools, so idle runners are never left unnoticed while it watches single runs. **They
stay silent in a session until it calls a Fleet or `ci` tool** (any `mcp__plugin_fleet_*` or
hand-registered `mcp__fleet__` / `mcp__ci__` tool): a session that never touches CI never hears
about the fleet. That first call gets the pools' summary (what SessionStart gives below); from then
on, and when that session resumes or is compacted, the hooks speak as listed (the session ids live
in the memo, dropped after 48 h unused):

| Event                                                             | Does                                                                                                                                                                                          |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SessionStart (resume, compact; startup once active)               | the pools' state and the standing instruction to arm `fleet_watch_idle` and check `fleet_pool_health` on every monitor re-arm, plus the pools idle 15 min or more                             |
| PostToolUse (Monitor, ScheduleWakeup, the `fleet` and `ci` tools) | the pools idle 15 min or more, at most once every 10 min                                                                                                                                      |
| Stop                                                              | a pool idle 30 min or more blocks the stop **once per idle episode** (the pools and the times they went idle), so the turn queues work or says why; never while a Stop hook is already active |

A pool is idle when the scheduler's code is `idle`, it has slots, runs nothing and has nothing
queued; paused pools and `nudge.ignorePools` are left out, and so is a free pool on a machine
(`machines.json`) where another pool is held by a host limit (`vm-limit`, `macos-vm-limit`, `ram`,
`shared-budget`, `intel-first`): its slot can't start a job either. The pools come from Fleet's
`snapshot.json` (each host's `start`) first, else the scheduler's `pool-state.json`; either is
ignored when over 10 min old. The hook is silent, and returns at once, when Fleet isn't installed,
the data is stale, or anything fails; it gives up after 2 s and never exits non-zero. It writes only
its memos (`nudge.json`, and the [watch memos](#ci_watch-outcomes), in the plugin's data folder,
`${CLAUDE_PLUGIN_DATA}`), with no network or subprocess. **Opt out**: `FLEET_NUDGE=0` in the
environment for every hook, `nudge.enabled: false` (or `context` / `postTool` / `stop: false` for
one) in `claude-plugin.json`, or `claude plugin disable fleet@brainwires-fleet` for the whole
plugin.

### ci_watch outcomes

A `ci_watch` that fires sends an MCP `notifications/message`, which Claude Code doesn't hand to the
model, and the `ci` server writes a notice that Fleet logs as an event in its journal
(`fleet-events.jsonl` in the data folder): `ci[<owner>] watch <id>: run N failed: <jobs>`. The hooks
bring that event to the session that asked:

- **The owner.** A second PostToolUse entry runs on every tool (`--watch`). When the tool is
  `ci_watch`, `ci_dispatch` or `ci_rerun`, it records the call's `owner` in a memo for that session
  (`watch-<session id>.json` in `${CLAUDE_PLUGIN_DATA}`; memos unused for 48 h are removed). A
  session delivers only the outcomes for owners it used, and only those logged after it first used
  the owner. A session with no owner gets nothing.
- **The delivery.** At the session's next tool call (any tool), at SessionStart (resume, compact)
  and at Stop, the hook reads the last 256 KiB of the journal (and the end of the rotated
  `fleet-events.1.jsonl` when the live file is shorter) and adds each new outcome once, as one line:
  `[fleet] ci_watch w-1e839a77 (owner agent-7): acme/web run 47274459796 failed: lint`. PostToolUse
  and SessionStart add it to the context (after the idle note when there is one). Stop **blocks
  once** with the outcomes as the reason, so the turn sees a failure before it ends; never while a
  Stop hook is already active (the outcomes then wait for the next hook). Outcomes over 6 h old are
  never delivered.
- **Untrusted text.** Repository and job names are CI output: each line is stripped of control and
  bidirectional characters, capped at 300 characters and followed by a note that it is data, not
  instructions.

The fast path is cheap: with no memo for the session, or no owner in it, the hook reads only its
stdin and that memo and exits (about 6 ms more than starting `deno` itself). `nudge.watch: false`
turns the outcomes off; `/fleet:pause` doesn't (the session asked for them).

## The skill's Monitor line

The `fleet-ci` skill's Monitor line runs the [event stream](stream.md) through the same launcher
(`fleet-mcp-launch.ts stream --kinds problems …`: `fleet-stream.ts` with a read grant on the data
folder and a connection to 127.0.0.1 only).

## Uninstall

```sh
claude plugin uninstall fleet@brainwires-fleet
claude plugin marketplace remove brainwires-fleet
```

`claude plugin validate claude-plugin` checks the manifests.
