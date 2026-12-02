<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Permissions

Baked into the binary from `denext.config.ts` (least privilege, derived by the package scripts):
`--allow-net` connect to `api.github.com`, plus the hosts its job-log downloads redirect to
(`productionresultssa0`–`19.blob.core.windows.net`, `pipelines.actions.githubusercontent.com`:
fetched without the token, any other redirect refused), plus the loopback listen every desktop app
has (the webhook port and the event stream's port are inside it); `--allow-run` only the `gh` paths
in [GitHub token](install.md#github-token) and `/usr/bin/security` (a keychain webhook secret);
`--allow-write` only the app's data folder. denext adds its baseline read / env grants and the
unscoped `--allow-sys` that the secure store, notifications and start at login need.

**An internal build** (`FLEET_INTERNAL=1`, `denext task desktop:package:internal`) also bakes what
the build machine's `fleet-local-config.json` (or `$FLEET_LOCAL_CONFIG`) calls for: the runner
scheduler integration's programs (`pausePool`, `watchdog`, the configuration, routing and drain
helpers, `/bin/launchctl` with a `launchdLabel`), a webhook spool outside the data folder, and a
connection to the machines service's address (`lib/build-grants.ts`). It fails without a readable,
valid local config. A release build bakes none of it: no ops paths, no launchctl, nothing of the
builder's home. An internal build rewrites `.deno-desktop/config.json` with those grants: restore it
(`git checkout .deno-desktop/config.json`) rather than commit it.
