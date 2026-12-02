#!/bin/bash
# switch-to-plugin.sh — move this machine from the hand-registered Fleet MCP servers and hooks to the
# `fleet` Claude Code plugin (2026-11-28). Run it yourself: it edits Claude Code's settings, which a
# jev tripwire keeps agents from doing. Then restart Claude Code sessions (or open /hooks and /mcp).
#
#   1. add this checkout's marketplace and install fleet@brainwires-fleet (user scope)
#   2. remove the hand-registered `fleet` and `ci` MCP servers (the plugin registers both)
#   3. remove the three fleet-nudge-hook.py hooks from ~/.claude/settings.json (backup kept)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
claude plugin marketplace add "$here"
claude plugin install fleet@brainwires-fleet --scope user
claude mcp remove fleet --scope user || true
claude mcp remove ci --scope user || true
python3 - <<'EOF'
import json, os, shutil
p = os.path.expanduser("~/.claude/settings.json")
shutil.copy2(p, p + ".bak-fleet-plugin")
d = json.load(open(p))
removed = 0
for event, entries in list(d.get("hooks", {}).items()):
    keep = []
    for e in entries:
        hs = [h for h in e.get("hooks", []) if "fleet-nudge-hook.py" not in h.get("command", "")]
        removed += len(e.get("hooks", [])) - len(hs)
        if hs:
            keep.append({**e, "hooks": hs})
    if keep:
        d["hooks"][event] = keep
    else:
        del d["hooks"][event]
with open(p + ".tmp", "w") as f:
    json.dump(d, f, indent=2)
    f.write("\n")
json.load(open(p + ".tmp"))
os.replace(p + ".tmp", p)
print(f"removed {removed} hand-installed fleet hook(s); backup: {p}.bak-fleet-plugin")
EOF
echo "done: restart Claude Code sessions so they load the plugin's servers, hooks and skill"
