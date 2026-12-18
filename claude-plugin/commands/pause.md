---
description: Silence Fleet's idle-runner nudges (all hooks) for a while, e.g. /fleet:pause 8h
argument-hint: "[duration: 8h, 90m, 2h30m, 1d; default 8h, at most 7d]"
allowed-tools: Bash(deno run --no-config --no-prompt --allow-read --allow-write=*fleet-nudge.ts --pause *)
---

Validate that `$ARGUMENTS` is empty or matches `^[0-9dhm]+$` (if not, refuse and ask the user for a
valid duration like `8h` or `90m`). Never pass shell metacharacters. Then run:

```
deno run --no-config --no-prompt --allow-read --allow-write="${CLAUDE_PLUGIN_DATA}" "${CLAUDE_PLUGIN_ROOT}/scripts/fleet-nudge.ts" --pause '<validated duration>' --memo "${CLAUDE_PLUGIN_DATA}/nudge.json"
```

While paused, the SessionStart, PostToolUse and Stop hooks stay silent. Don't arm or re-arm Fleet
watches or queue CI because of a nudge until it ends or /fleet:resume.
