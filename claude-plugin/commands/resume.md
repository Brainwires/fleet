---
description: Turn Fleet's idle-runner nudges back on after /fleet:pause
allowed-tools: Bash(deno run --no-config --no-prompt --allow-read --allow-write=*fleet-nudge.ts --resume *)
---

Run exactly this, then say the nudges are back on:

```
deno run --no-config --no-prompt --allow-read --allow-write="${CLAUDE_PLUGIN_DATA}" "${CLAUDE_PLUGIN_ROOT}/scripts/fleet-nudge.ts" --resume --memo "${CLAUDE_PLUGIN_DATA}/nudge.json"
```
