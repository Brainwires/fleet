#!/bin/sh
# Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
#
# The fleet-agent image's entrypoint. Options alone mean `run` (the join line:
# `… fleet-agent:<version> --root /host --hub <url> --join <token>` joins on the first start, when
# the state volume has no finished join, then runs); a command (`status`, `join`, `--version`) runs
# as given.
set -eu
case "${1:-}" in
  "" | --root | --root=* | --hub | --hub=* | --join | --join=* | --name | --name=* | --state | \
    --state=* | --allow-http)
    exec fleet-agent run "$@"
    ;;
  *)
    exec fleet-agent "$@"
    ;;
esac
