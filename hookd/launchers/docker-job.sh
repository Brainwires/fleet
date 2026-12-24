#!/usr/bin/env bash
# Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
#
# Standalone disposable container launcher for `fleet-hookd` (Linux x86_64 / aarch64).
# Zero SSH, zero central scheduler coupling — works with Docker or Podman.
#
# Speaks the standard fleet-hookd JIT launcher protocol:
#   1. Acquires per-slot lock (exit 5 if busy) and scrubs leftover slot resources (exit 6 on failure).
#   2. Checks disk floor (exit 8 if below floor) and creates a fresh labelled work volume.
#   3. Prints the ready marker (default: DENEXT_RUNNER_READY) and reads ONE line from stdin:
#      - "ABORT" -> clean exit 0 (no container started)
#      - <encoded_jit_config> -> piped on stdin into the ephemeral container (never in argv/env/logs).
#   4. Holds stdin open; tears down container + volume on exit and prints VERDICT: CLEAN | NOT CLEAN.
#
# Usage:
#   docker-job.sh --pool <name> --slot <N> --image <image>
#     [--cpus 4] [--mem 6g] [--pids 4096] [--disk-floor 20] [--network <net>]
#     [--work-dir /home/runner/_work] [--ready-marker DENEXT_RUNNER_READY] [--max-seconds 21600]
#     [--sudo] [--seccomp <path>] [--env KEY=VAL]...

set -u
trap '' PIPE

CONTAINER_BIN="${CONTAINER_BIN:-docker}"
STATE_DIR="${FLEET_HOOKD_STATE_DIR:-${HOME}/.fleet-hookd}"
POOL="${FLEET_HOOKD_POOL_NAME:-${FLEET_HOOKD_POOL:-linux}}"
SLOT="${FLEET_HOOKD_SLOT:-1}"
IMAGE=""
CPUS="4"
MEM="6g"
PIDS="4096"
DISK_FLOOR_GB="20"
NETWORK=""
WORK_DIR="/home/runner/_work"
READY_MARKER="DENEXT_RUNNER_READY"
MAX_SECONDS="21600"
JOB_SUDO=0
SECCOMP=""
POLICY_FILE=""
JOB_ORG=""
ENV_ARGS=()

RC_BUSY=5
RC_NOT_CLEAN=6
RC_DISK=8
RC_STDIN_EOF=9

log() {
  printf '%s docker-job: %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
}

require_arg() {
  if [ "$1" -lt 2 ]; then
    log "missing value for $2"
    exit 2
  fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --pool) require_arg $# "$1"; POOL="$2"; shift 2 ;;
    --slot) require_arg $# "$1"; SLOT="$2"; shift 2 ;;
    --image) require_arg $# "$1"; IMAGE="$2"; shift 2 ;;
    --cpus) require_arg $# "$1"; CPUS="$2"; shift 2 ;;
    --mem) require_arg $# "$1"; MEM="$2"; shift 2 ;;
    --pids) require_arg $# "$1"; PIDS="$2"; shift 2 ;;
    --disk-floor) require_arg $# "$1"; DISK_FLOOR_GB="$2"; shift 2 ;;
    --network) require_arg $# "$1"; NETWORK="$2"; shift 2 ;;
    --work-dir) require_arg $# "$1"; WORK_DIR="$2"; shift 2 ;;
    --ready-marker) require_arg $# "$1"; READY_MARKER="$2"; shift 2 ;;
    --max-seconds) require_arg $# "$1"; MAX_SECONDS="$2"; shift 2 ;;
    --sudo) JOB_SUDO=1; shift 1 ;;
    --seccomp) require_arg $# "$1"; SECCOMP="$2"; shift 2 ;;
    --policy-file) require_arg $# "$1"; POLICY_FILE="$2"; shift 2 ;;
    --job-org) require_arg $# "$1"; JOB_ORG="$2"; shift 2 ;;
    --env) require_arg $# "$1"; ENV_ARGS+=(-e "$2"); shift 2 ;;
    *) log "unknown argument: $1"; exit 2 ;;
  esac
done

if [ -z "$IMAGE" ]; then
  log "missing required --image"
  exit 2
fi

mkdir -m 0700 -p "$STATE_DIR"
LOCK_FILE="${STATE_DIR}/lock-${POOL}-${SLOT}"
exec 9>"$LOCK_FILE"
if command -v flock >/dev/null 2>&1; then
  if ! flock -n 9; then
    log "slot ${POOL}/${SLOT} is already locked"
    exit "$RC_BUSY"
  fi
fi

LABEL="fleet.hookd.slot=${POOL}-${SLOT}"
CNAME="fleet-hookd-${POOL}-${SLOT}-$(date +%s)-$$"
VOL="fleet-hookd-${POOL}-${SLOT}-work-$$"

scrub_slot() {
  local cids vids
  cids=$("$CONTAINER_BIN" ps -aq --filter "label=${LABEL}" 2>/dev/null || true)
  if [ -n "$cids" ]; then
    # shellcheck disable=SC2086
    "$CONTAINER_BIN" rm -f $cids >/dev/null 2>&1 || true
  fi
  vids=$("$CONTAINER_BIN" volume ls -q --filter "label=${LABEL}" 2>/dev/null || true)
  if [ -n "$vids" ]; then
    # shellcheck disable=SC2086
    "$CONTAINER_BIN" volume rm -f $vids >/dev/null 2>&1 || true
  fi
  cids=$("$CONTAINER_BIN" ps -aq --filter "label=${LABEL}" 2>/dev/null || true)
  vids=$("$CONTAINER_BIN" volume ls -q --filter "label=${LABEL}" 2>/dev/null || true)
  if [ -n "$cids" ] || [ -n "$vids" ]; then
    return 1
  fi
  return 0
}

free_gb() {
  df -P -k "${STATE_DIR}" 2>/dev/null | awk 'NR==2 { printf "%d\n", int($4 / 1048576) }'
}

# Preflight: runtime available, image present, disk floor, clean slot.
if ! "$CONTAINER_BIN" info >/dev/null 2>&1; then
  log "${CONTAINER_BIN} daemon is not reachable"
  exit 3
fi
if ! "$CONTAINER_BIN" image inspect "$IMAGE" >/dev/null 2>&1; then
  log "image not found locally: ${IMAGE}"
  exit 3
fi
if [ -n "$SECCOMP" ] && [ ! -r "$SECCOMP" ]; then
  log "seccomp profile not readable: ${SECCOMP}"
  exit 3
fi
AVAIL=$(free_gb || echo 0)
if [ "${AVAIL:-0}" -lt "$DISK_FLOOR_GB" ]; then
  log "disk free ${AVAIL}G < floor ${DISK_FLOOR_GB}G"
  exit "$RC_DISK"
fi
if ! scrub_slot; then
  log "VERDICT: NOT CLEAN (pre-job scrub left resources on ${POOL}/${SLOT})"
  exit "$RC_NOT_CLEAN"
fi

"$CONTAINER_BIN" volume create --label "$LABEL" "$VOL" >/dev/null || exit 3

CLEANED=0
POLICY_TMP=""
cleanup() {
  if [ "$CLEANED" = "1" ]; then
    return 0
  fi
  CLEANED=1
  "$CONTAINER_BIN" stop -t 15 "$CNAME" >/dev/null 2>&1 || true
  "$CONTAINER_BIN" rm -f "$CNAME" >/dev/null 2>&1 || true
  if [ -n "$POLICY_TMP" ]; then
    rm -f "$POLICY_TMP" 2>/dev/null || true
  fi
  if scrub_slot; then
    log "VERDICT: CLEAN"
  else
    log "VERDICT: NOT CLEAN"
    exit "$RC_NOT_CLEAN"
  fi
}

on_signal() {
  cleanup
  exit 143
}
trap on_signal INT TERM HUP

# Signal readiness and read JIT config (or ABORT) on stdin.
printf '%s\n' "$READY_MARKER"
if ! IFS= read -r JIT_CONFIG; then
  log "stdin closed before JIT config arrived"
  cleanup
  exit "$RC_STDIN_EOF"
fi
if [ "$JIT_CONFIG" = "ABORT" ] || [ -z "$JIT_CONFIG" ]; then
  log "aborted before launch"
  cleanup
  exit 0
fi

NET_ARGS=()
if [ -n "$NETWORK" ]; then
  NET_ARGS=(--network "$NETWORK")
fi

SECCOMP_ARGS=()
if [ -n "$SECCOMP" ]; then
  SECCOMP_ARGS=(--security-opt "seccomp=${SECCOMP}")
fi

POLICY_MOUNT_ARGS=()
if [ -n "$POLICY_FILE" ]; then
  if [ ! -r "$POLICY_FILE" ]; then
    log "policy file not readable: ${POLICY_FILE}"
    cleanup
    exit 3
  fi
  POLICY_TMP="${STATE_DIR}/policy-${POOL}-${SLOT}-$$.json"
  if [ -n "$JOB_ORG" ] && command -v jq >/dev/null 2>&1; then
    jq -ce --arg org "$JOB_ORG" '
      with_entries(select(.key | startswith("_") | not))
      | ([.owner] + (.owners // [])) as $allowed
      | if ($allowed | any(.[]; ascii_downcase == ($org | ascii_downcase)))
        then .owner = $org
        else . end
    ' "$POLICY_FILE" >"$POLICY_TMP" || {
      log "failed to render policy from ${POLICY_FILE}"
      cleanup
      exit 3
    }
  else
    cp "$POLICY_FILE" "$POLICY_TMP" || {
      log "failed to copy policy from ${POLICY_FILE}"
      cleanup
      exit 3
    }
  fi
  chmod 0644 "$POLICY_TMP"
  POLICY_MOUNT_ARGS=(-v "${POLICY_TMP}:/usr/local/libexec/denext-ci/allowlist.json:ro,z")
fi

CAP_ARGS=(--cap-drop ALL --security-opt no-new-privileges)
ENTRYPOINT_ARGS=()
CMD_ARGS=()
if [ "$JOB_SUDO" = "1" ]; then
  # Minimal capability set allowing `sudo` inside the disposable container without
  # granting NET_RAW, MKNOD, SYS_ADMIN, or any host-level privilege.
  CAP_ARGS=(
    --cap-drop ALL
    --cap-add CHOWN
    --cap-add DAC_OVERRIDE
    --cap-add FOWNER
    --cap-add FSETID
    --cap-add SETUID
    --cap-add SETGID
    --cap-add AUDIT_WRITE
    --cap-add KILL
  )
  # Podman promotes `--cap-add` into ambient/effective capabilities for non-root
  # users, unlike Docker which only populates CapBnd (leaving CapEff=0 until
  # setuid `sudo`). Drop inherited/ambient caps via `setpriv` when running under
  # Podman so unprivileged job steps cannot bypass file permissions via DAC_OVERRIDE.
  if "$CONTAINER_BIN" --version 2>/dev/null | grep -qi podman; then
    IMG_CMD=()
    while IFS= read -r line; do
      [ -n "$line" ] && IMG_CMD+=("$line")
    done < <("$CONTAINER_BIN" image inspect "$IMAGE" \
      --format '{{range .Config.Entrypoint}}{{.}}{{"\n"}}{{end}}{{range .Config.Cmd}}{{.}}{{"\n"}}{{end}}' 2>/dev/null)
    if [ "${#IMG_CMD[@]}" -gt 0 ]; then
      ENTRYPOINT_ARGS=(--entrypoint /usr/bin/setpriv)
      CMD_ARGS=(--inh-caps=-all --ambient-caps=-all -- "${IMG_CMD[@]}")
    else
      log "could not inspect image entrypoint/cmd under Podman --sudo; failing closed"
      cleanup
      exit 3
    fi
  fi
fi

# Run the ephemeral container; pass JIT config only via container stdin (never argv/env).
# Redirect container stdout to stderr so untrusted job output cannot spoof launcher
# protocol markers (`VERDICT: NOT CLEAN`, `READY_MARKER`) on stdout.
RC=0
(
  JIT_PAYLOAD="$JIT_CONFIG"
  unset JIT_CONFIG
  printf '%s\n' "$JIT_PAYLOAD"
) | timeout --signal=TERM --kill-after=30 "$MAX_SECONDS" \
  "$CONTAINER_BIN" run --rm -i --init \
    --name "$CNAME" \
    --label "$LABEL" \
    "${CAP_ARGS[@]}" \
    "${SECCOMP_ARGS[@]}" \
    --cpus "$CPUS" \
    --memory "$MEM" \
    --memory-swap "$MEM" \
    --pids-limit "$PIDS" \
    -v "${VOL}:${WORK_DIR}" \
    "${POLICY_MOUNT_ARGS[@]}" \
    "${ENV_ARGS[@]}" \
    "${NET_ARGS[@]}" \
    "${ENTRYPOINT_ARGS[@]}" \
    "$IMAGE" \
    "${CMD_ARGS[@]}" >&2 || RC=$?

unset JIT_CONFIG
cleanup
exit "$RC"
