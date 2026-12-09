# `fleet-hookd`: Per-Host Webhook Receiver and Instant Runner Launcher

`hookd/` is a lightweight, cross-platform Rust daemon that runs one server per build machine (macOS,
Linux, or Windows) behind a Cloudflare Tunnel or reverse proxy. Instead of a central polling
scheduler SSHing into remote hosts, each host receives GitHub webhooks directly and acts on its own
local capacity in milliseconds.

## What One `fleet-hookd` Instance Handles

1. **Direct push / tag pipelines (`push` & `delete` events):**
   - Drop-in compatible with `[repos.<name>.tags]` / `[repos.<name>.<branch>]` TOML configs.
   - Cancels superseded builds on re-push or tag deletion and terminates the build's process tree.
   - Interpolates `${REPO_NAME}`, `${REPO_FULL_NAME}`, `${BRANCH_NAME}`, `${TAG_NAME}`,
     `${VERSION}`, and `${COMMIT_SHA}` without invoking a shell.
2. **Instant GitHub Actions runner pools (`workflow_job` & `workflow_run` events):**
   - Matches queued jobs against local `[[pools]]` labels, ref allowlists, and host-wide
     `max_ram_gb` / `max_vms` budgets.
   - **Warm-slot run affinity (`warm_hold_seconds`, default 90 s):** when a job finishes, the slot
     is briefly held for the same `run_id` so the next stage of a multi-stage workflow starts
     immediately instead of re-queueing behind unrelated runs.
   - Passes job context to the local sandbox launcher via `${POOL_NAME}`, `${SLOT}`, `${JOB_ID}`,
     `${RUN_ID}`, `${REPO_NAME}`, `${REPO_FULL_NAME}`, `${REF_NAME}`, `${COMMIT_SHA}`, `${LABELS}`
     and matching `FLEET_HOOKD_*` environment variables.
3. **Fleet observability & spooling:**
   - `GET /health` reports host id, uptime, active builds, and busy/total slots.
   - `GET /state` returns per-pool slot states, warm holds, queue depth, and host budgets.
   - Optional `[server] spool_file` appends every HMAC-verified webhook delivery as JSONL (with
     size-based rotation) for Fleet's desktop app and MCP servers.
   - Accepts webhooks on both `POST /webhook` and `POST /github/hooks`.

## Building & Running

```sh
cd hookd
cargo test
cargo build --release
FLEET_HOOKD_SECRET="<webhook-secret>" ./target/release/fleet-hookd ./hookd.example.toml
```

See [hookd/hookd.example.toml](../hookd/hookd.example.toml),
[hookd/deploy/fleet-hookd.service](../hookd/deploy/fleet-hookd.service), and
[hookd/deploy/dev.brainwires.fleet-hookd.plist](../hookd/deploy/dev.brainwires.fleet-hookd.plist).
