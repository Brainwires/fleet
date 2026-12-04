#!/bin/sh
# Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
#
# Fleet Monitor's end-to-end test, in Docker only (nothing is installed on this machine):
#
#   monitor/e2e/run.sh
#
# 1. builds the hub and agent images from the working tree (monitor/hub/Dockerfile,
#    monitor/agent/Dockerfile) and starts the hub and the fake Slack / webhook receiver;
# 2. mints a join token for each agent, one with the hub's CLI and one through the admin API;
# 3. starts the agents (e2e-plain, and e2e-host with `--root /host`), which join on their first
#    start;
# 4. runs check.ts verify: both agents in /api/telemetry/machines within 60 s, history non-empty,
#    a disk rule at 1 % → a firing alert delivered to the webhook (HMAC checked by the receiver) and
#    to Slack, acked through the admin API, then the rule raised to 100 % → the resolve delivered;
# 5. tears everything down (containers, volumes, the work folder), also on failure, after printing
#    the logs.
#
# Exits non-zero on any failure. Needs docker with compose; E2E_KEEP=1 leaves the project up.
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
compose() { docker compose -f "$here/compose.yaml" "$@"; }

E2E_WORK="$(mktemp -d "${TMPDIR:-/tmp}/fleet-e2e.XXXXXX")"
E2E_SECRET="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
E2E_TOKEN_PLAIN=""
E2E_TOKEN_HOST=""
export E2E_WORK E2E_SECRET E2E_TOKEN_PLAIN E2E_TOKEN_HOST

status=1
teardown() {
  if [ "$status" -ne 0 ]; then
    echo "--- e2e failed; the last logs:" >&2
    compose --profile agents logs --no-color --tail 40 >&2 || true
  fi
  if [ "${E2E_KEEP:-}" = "1" ]; then
    echo "E2E_KEEP=1: left up (work folder $E2E_WORK)" >&2
  else
    compose --profile agents --profile check down -v --remove-orphans >/dev/null 2>&1 || true
    rm -rf "$E2E_WORK"
  fi
  exit "$status"
}
trap teardown EXIT
trap 'exit 1' INT TERM

step() { echo "[e2e] $*" >&2; }

# The hub's config folder, mounted read-only into the hub (the checks rewrite fleet-hub.json in it).
# World-readable: the hub runs as the image's own user.
mkdir -p "$E2E_WORK/hub"
chmod 755 "$E2E_WORK" "$E2E_WORK/hub"
printf '%s\n' "$E2E_SECRET" > "$E2E_WORK/hub/hook-secret"
printf '%s\n' "http://receiver:8080/slack" > "$E2E_WORK/hub/slack-url"
cat > "$E2E_WORK/hub/fleet-hub.json" <<'EOF'
{
  "publicUrl": "http://hub:8790",
  "offlineAfterS": 60,
  "rules": []
}
EOF
chmod 644 "$E2E_WORK/hub/"*

step "building the images from the working tree"
compose --profile agents build --quiet hub agent-plain

step "starting the hub and the receiver"
compose up -d --quiet-pull hub receiver

step "minting join tokens (admin API for e2e-host, CLI for e2e-plain)"
# The API first: it waits for the hub to answer, so the CLI then opens a database already set up.
E2E_TOKEN_HOST="$(compose --profile check run --rm -T check mint e2e-host)"
case "$E2E_TOKEN_HOST" in fj_*) ;; *) echo "no token from the admin API" >&2; exit 1 ;; esac
i=0
until out="$(compose exec -T hub fleet-hub join-token --ttl 10m --name e2e-plain \
  --config /etc/fleet-hub/fleet-hub.json 2>&1)"; do
  i=$((i + 1))
  [ "$i" -lt 30 ] || { echo "$out" >&2; exit 1; }
  sleep 1
done
E2E_TOKEN_PLAIN="$(printf '%s\n' "$out" | grep -oE 'fj_[A-Za-z0-9_-]{43}' | head -n 1)"
[ -n "$E2E_TOKEN_PLAIN" ] || { echo "no token in: $out" >&2; exit 1; }

step "starting the agents"
compose --profile agents up -d --no-build agent-plain agent-host

step "checking"
compose --profile check run --rm -T check verify

step "agents' logs"
compose --profile agents logs --no-color --tail 5 agent-plain agent-host >&2 || true
status=0
step "PASS"
