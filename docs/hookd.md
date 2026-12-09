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
   - **GitHub App JIT minting (`[github]` + `jit = true`):** signs RS256 App JWTs (independent
     5,000+/hr rate limit), waits for the disposable sandbox to print `DENEXT_RUNNER_READY`, mints a
     single-use JIT runner config via `generate-jitconfig`, and hands it to the launcher on stdin
     (never in argv, env, or logs).
   - **Fail-closed safety:** detects `VERDICT: NOT CLEAN` and exit codes `5/6/11` (not clean) or `7`
     (runner outdated) and automatically pauses the affected pool until resumed via
     `POST /pools/{name}/resume`.
   - **Warm-slot run affinity (`warm_hold_seconds`, default 90 s):** when a job finishes, the slot
     is briefly held for the same `run_id` so the next stage of a multi-stage workflow starts
     immediately instead of re-queueing behind unrelated runs.
   - **Conditional-ETag safety-net reconcile:** scans `reconcile_repos` on startup and every
     `reconcile_seconds` using `If-None-Match` ETags (free 304s when unchanged) so a webhook dropped
     during a restart never strands a queued job.
3. **Fleet observability & spooling:**
   - `GET /health` reports host id, uptime, active builds, and busy/total slots.
   - `GET /state` returns per-pool slot states, warm holds, queue depth, pause state, and host
     budgets.
   - `POST /pools/{name}/pause` and `POST /pools/{name}/resume` (guarded by
     `FLEET_HOOKD_ADMIN_TOKEN` bearer auth when set).
   - Optional `[server] spool_file` appends every HMAC-verified webhook delivery as JSONL (with
     size-based rotation) for Fleet's desktop app and MCP servers.
   - Accepts webhooks on both `POST /webhook` and `POST /github/hooks`.

## Building & Running

```sh
cd hookd
cargo test
cargo build --release
FLEET_HOOKD_SECRET="<webhook-secret>" \
  FLEET_HOOKD_GITHUB_APP_KEY="<base64-or-pem>" \
  ./target/release/fleet-hookd ./hookd.example.toml
```

See [hookd/hookd.example.toml](../hookd/hookd.example.toml),
[hookd/launchers/docker-job.sh](../hookd/launchers/docker-job.sh),
[hookd/deploy/fleet-hookd.service](../hookd/deploy/fleet-hookd.service), and
[hookd/deploy/dev.brainwires.fleet-hookd.plist](../hookd/deploy/dev.brainwires.fleet-hookd.plist).
