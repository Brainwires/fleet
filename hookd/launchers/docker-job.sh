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
POOL="${FLEET_HOOKD_POOL:-linux}"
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
ENV_ARGS=()

RC_BUSY=5
RC_NOT_CLEAN=6
RC_DISK=8
RC_STDIN_EOF=9

log() {
  printf '%s docker-job: %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --pool) POOL="$2"; shift 2 ;;
    --slot) SLOT="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    --cpus) CPUS="$2"; shift 2 ;;
    --mem) MEM="$2"; shift 2 ;;
    --pids) PIDS="$2"; shift 2 ;;
    --disk-floor) DISK_FLOOR_GB="$2"; shift 2 ;;
    --network) NETWORK="$2"; shift 2 ;;
    --work-dir) WORK_DIR="$2"; shift 2 ;;
    --ready-marker) READY_MARKER="$2"; shift 2 ;;
    --max-seconds) MAX_SECONDS="$2"; shift 2 ;;
    --sudo) JOB_SUDO=1; shift 1 ;;
    --seccomp) SECCOMP="$2"; shift 2 ;;
    --env) ENV_ARGS+=(-e "$2"); shift 2 ;;
    *) log "unknown argument: $1"; exit 2 ;;
  esac
done

if [ -z "$IMAGE" ]; then
  log "missing required --image"
  exit 2
fi

mkdir -p "$STATE_DIR"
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
  df -BG "${STATE_DIR}" 2>/dev/null | awk 'NR==2 { gsub(/G/, "", $4); print $4 }'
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

cleanup() {
  "$CONTAINER_BIN" rm -f "$CNAME" >/dev/null 2>&1 || true
  if scrub_slot; then
    log "VERDICT: CLEAN"
  else
    log "VERDICT: NOT CLEAN"
    exit "$RC_NOT_CLEAN"
  fi
}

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
    fi
  fi
fi

# Run the ephemeral container; pass JIT config only via container stdin (never argv/env).
RC=0
printf '%s\n' "$JIT_CONFIG" | timeout --signal=TERM --kill-after=30 "$MAX_SECONDS" \
  "$CONTAINER_BIN" run --rm -i --init \
    --name "$CNAME" \
    --label "$LABEL" \
    "${CAP_ARGS[@]}" \
    "${SECCOMP_ARGS[@]}" \
    --cpus "$CPUS" \
    --memory "$MEM" \
    --pids-limit "$PIDS" \
    -v "${VOL}:${WORK_DIR}" \
    "${ENV_ARGS[@]}" \
    "${NET_ARGS[@]}" \
    "${ENTRYPOINT_ARGS[@]}" \
    "$IMAGE" \
    "${CMD_ARGS[@]}" || RC=$?

unset JIT_CONFIG
cleanup
exit "$RC"
