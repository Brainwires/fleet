#!/bin/sh
# Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
#
# Compiles fleet-agent or fleet-hub for one target with `deno compile`, with the permissions each
# needs and nothing more (docs/monitor-agent.md, "Permissions"). The agent's `--allow-run` list is
# the target OS's own programs only, so a binary never names a program its OS doesn't have.
# Used by .github/workflows/release.yml, the Dockerfiles and monitor/e2e/run.sh.
#
#   monitor/compile.sh <agent|hub> <target triple> <output file>
#
# Targets: x86_64-unknown-linux-gnu, aarch64-unknown-linux-gnu, x86_64-apple-darwin,
# aarch64-apple-darwin, x86_64-pc-windows-msvc. Run from the repository root; DENO names the deno
# to use (default: deno).
set -eu

if [ $# -ne 3 ]; then
  echo "usage: monitor/compile.sh <agent|hub> <target> <output>" >&2
  exit 2
fi
what="$1"
target="$2"
out="$3"
deno="${DENO:-deno}"

case "$target" in
  *-unknown-linux-gnu)
    # Probes: df, getconf, nvidia-smi. Service install: id, useradd, userdel, chown, systemctl.
    # (The Linux agent itself is compiled with --allow-all, below; the hub doesn't run programs.)
    run="df,getconf,nvidia-smi,id,useradd,userdel,chown,systemctl"
    ;;
  *-apple-darwin)
    # Probes: df, sysctl, top, vm_stat, memory_pressure, netstat, ps, sw_vers. Service: launchctl.
    run="df,sysctl,top,vm_stat,memory_pressure,netstat,ps,sw_vers,launchctl"
    ;;
  *-pc-windows-msvc)
    # Probes: powershell. Elevation check: fltmc. Service install: schtasks, icacls.
    run="powershell,fltmc,schtasks,icacls"
    ;;
  *)
    echo "compile.sh: unknown target: $target" >&2
    exit 2
    ;;
esac

case "$what" in
  agent)
    case "$target" in
      *-linux-*)
        # Deno answers "Requires all access" to any read under /proc or /sys unless the program
        # runs with --allow-all; --allow-read alone isn't enough, and the Linux probes read
        # /proc/stat, /proc/meminfo, /proc/[pid]/stat and /sys/class/thermal. So the Linux agent
        # is compiled with every permission.
        exec "$deno" compile --no-config --target "$target" --output "$out" --allow-all \
          monitor/agent/main.ts
        ;;
    esac
    exec "$deno" compile --no-config --target "$target" --output "$out" \
      --allow-read --allow-write --allow-net --allow-sys=hostname,uid \
      --allow-env=HOME,XDG_DATA_HOME,LOCALAPPDATA,USERPROFILE,ProgramData,ProgramFiles \
      --allow-run="$run" \
      monitor/agent/main.ts
    ;;
  hub)
    exec "$deno" compile --no-config --target "$target" --output "$out" \
      --allow-net --allow-read --allow-write \
      monitor/hub/main.ts
    ;;
  *)
    echo "compile.sh: unknown program: $what (agent or hub)" >&2
    exit 2
    ;;
esac
