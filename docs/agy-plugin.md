# Fleet plugin for Antigravity (`agy`)

Fleet ships a native Antigravity plugin (`agy-plugin/`) containing:

- **`fleet` MCP server** (read-only, backed by Fleet's local cache and event journal)
- **`ci` MCP server** (guarded `ci_dispatch`, `ci_rerun`, `ci_cancel`, `ci_watch`, `ci_logs`,
  `ci_status`)
- **Lifecycle hooks** (`hooks.json`): `SessionStart`, `PreInvocation`, `PostToolUse`, and `Stop` —
  using Antigravity's camelCase protojson contract (`conversationId`, `toolCall`,
  `continuationActive`, `injectSteps`, `decision: "continue"`) to surface idle self-hosted pools and
  `ci_watch` outcomes
- **`fleet-ci` skill** (`skills/fleet-ci/SKILL.md`): teaches Antigravity to use the `fleet` and `ci`
  MCP tools and background commands instead of polling `gh`

## Prerequisites

- `deno` on `PATH`
- The Fleet app running for fresh snapshots and `machines.json` (optional for `ci` tools)

## Build and install from a checkout

Stage the self-contained Antigravity plugin tree and install it with `agy`:

```sh
deno task plugin:tree:agy /tmp/fleet-agy-plugin --bundle
agy plugin validate /tmp/fleet-agy-plugin --strict
agy plugin install /tmp/fleet-agy-plugin
```

Verify installation:

```sh
agy plugin list
```

## Configuration

The plugin reads the same Fleet data directory and optional `claude-plugin.json` settings file as
the Claude Code plugin (see [claude-plugin.md](./claude-plugin.md)). Set `FLEET_NUDGE=0` to disable
lifecycle hook nudges.
