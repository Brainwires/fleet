<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# The Claude Code plugin

Fleet ships its agent integration as a Claude Code plugin named `fleet`, in a marketplace named
`brainwires-fleet`. Installing it gives Claude Code, in one step:

- **the `ci` MCP server**: dispatch, re-run, cancel and watch GitHub Actions runs, guarded and
  audited;
- **the `fleet` MCP server**: read-only CI state (runs, jobs, runner pools, events) from the Fleet
  app's cache, with event-driven waits instead of polling;
- **the idle-runner hooks**, which point a session that uses CI at self-hosted pools left idle;
- **the `fleet-ci` skill**, which tells the session to use these tools instead of polling `gh`.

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
second installs the plugin from it. Add `--scope user` to the install to have it in every project.
`claude plugin marketplace update brainwires-fleet` picks up a newer version.

### From a local checkout

To run the plugin from a checkout you work on (your edits take effect in new sessions):

```sh
claude plugin marketplace add <path to fleet>/claude-plugin
claude plugin install fleet@brainwires-fleet
```

### From a release archive

Each GitHub release has a `fleet-plugin-<version>.zip`: the plugin with its servers bundled into one
file each. Unzip it and add the unzipped folder as a marketplace
(`claude plugin marketplace add <folder>`), then install as above.

## How the servers start

Each server runs `claude-plugin/scripts/fleet-mcp-launch.ts` under `deno`, which finds Fleet's data
folder, reads Fleet's settings and the plugin's config, and starts the server with only the
permissions it needs (the `fleet` server reads its files; the `ci` server reads its files, writes
only its ledger, connects only to GitHub, and runs only `gh`).

The launcher starts a server's bundled file in `claude-plugin/dist/` when it is there (a release
archive), else the source in `mcp/` (a checkout, or the GitHub install). If neither is there it
stops with the install lines above.

Fleet's data folder is `~/Library/Application Support/dev.brainwires.fleet` on macOS,
`$XDG_DATA_HOME/dev.brainwires.fleet` (else `~/.local/share/dev.brainwires.fleet`) on Linux and
`%APPDATA%\dev.brainwires.fleet` on Windows. `FLEET_DATA_DIR` overrides it.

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
    "ignorePools": ["<a pool idle by design>"]
  }
}
```

The `ci` keys are the `ci` server's own flags. The `nudge` keys turn the idle-runner hooks off, all
of them or one at a time; `FLEET_NUDGE=0` in the environment does the same for every hook.

## Uninstall

```sh
claude plugin uninstall fleet@brainwires-fleet
claude plugin marketplace remove brainwires-fleet
```
