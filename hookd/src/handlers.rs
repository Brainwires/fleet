// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! HTTP handlers for `fleet-hookd`.
//!
//! Endpoints:
//! - `GET /health` — read-only liveness summary (`status`, `host_id`, `active_builds`, `busy_slots`)
//! - `GET /state`  — read-only full host state (active deployments, pools, budgets) for Fleet
//! - `POST /webhook` and `POST /github/hooks` — HMAC-verified GitHub webhook receiver
//!   handling `ping`, `push`, `delete`, `workflow_job`, and `workflow_run` events.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex as StdMutex};

use axum::body::Bytes;
use axum::extract::{ConnectInfo, Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;
use tracing::{debug, error, info, warn};

use crate::config::{PoolMode, RunTrust, TrustPolicy};
use crate::executor::{
    execute_deployment, execute_jit_launcher, execute_pool_command, AbortReason, LauncherOutcome,
};
use crate::github::RateLimitSnapshot;
use crate::pool::{
    ClaimedJob, EnqueueOutcome, HostBudgetSnapshot, PauseCause, PoolStateSnapshot, ReleaseReason,
    UnverifiedJob, VerifiedJob,
};
use crate::signature::verify_signature;
use crate::spool::SpoolWriteResult;
use crate::state::{
    now_epoch_s, AppState, ChildProcessState, DeploymentOutcome, DeploymentState, Tick,
    TrackedJobHandle,
};

/// Explicit host health status (serializes as `"ok"` or `"degraded"` for wire compatibility).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HealthStatus {
    Ok,
    Degraded,
}

#[derive(Serialize)]
pub struct HealthResponse {
    pub status: HealthStatus,
    pub host_id: String,
    pub uptime_s: u64,
    pub active_builds: usize,
    pub busy_slots: usize,
    pub total_slots: usize,
    pub paused_pools: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub github_rate_limit: Option<RateLimitSnapshot>,
}

#[derive(Serialize)]
pub struct HostStateResponse {
    pub host_id: String,
    pub uptime_s: u64,
    pub active_builds: Vec<String>,
    pub budget: HostBudgetSnapshot,
    pub pools: Vec<PoolStateSnapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub github_rate_limit: Option<RateLimitSnapshot>,
}

/// Strictly read-only liveness endpoint (never mutates warm slots or drains pending jobs).
pub async fn health_handler(State(state): State<AppState>) -> impl IntoResponse {
    let tick = Tick::now();
    let active_builds = state.active.read().await.len();
    let (busy_slots, total_slots, paused_pools) = {
        let mgr = state.pools.lock().await;
        mgr.health_summary()
    };
    let github_rate_limit = match &state.github {
        Some(gh) => Some(gh.rate_limit_snapshot().await),
        None => None,
    };
    let status = if paused_pools > 0 || github_rate_limit.as_ref().is_some_and(|rl| rl.is_limited) {
        HealthStatus::Degraded
    } else {
        HealthStatus::Ok
    };
    Json(HealthResponse {
        status,
        host_id: state.config.runner.host_id.clone(),
        uptime_s: state.uptime_s(tick.mono),
        active_builds,
        busy_slots,
        total_slots,
        paused_pools,
        github_rate_limit,
    })
}

/// Strictly read-only host state endpoint protected by `AdminAuth`.
pub async fn state_handler(State(state): State<AppState>, headers: HeaderMap) -> impl IntoResponse {
    if !authorize_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(ErrorResponse {
                error: "unauthorized".to_string(),
            }),
        )
            .into_response();
    }
    let tick = Tick::now();
    let mut active_builds: Vec<String> = state.active.read().await.keys().cloned().collect();
    active_builds.sort();
    let (budget, pools) = {
        let mgr = state.pools.lock().await;
        (mgr.budget(), mgr.snapshot(tick))
    };
    let github_rate_limit = match &state.github {
        Some(gh) => Some(gh.rate_limit_snapshot().await),
        None => None,
    };
    Json(HostStateResponse {
        host_id: state.config.runner.host_id.clone(),
        uptime_s: state.uptime_s(tick.mono),
        active_builds,
        budget,
        pools,
        github_rate_limit,
    })
    .into_response()
}

/// Explicit parsed Git ref (`refs/heads/*` vs `refs/tags/*`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GitRef {
    Branch(String),
    Tag(String),
}

impl GitRef {
    pub fn parse(raw: &str) -> Option<Self> {
        if let Some(branch) = raw.strip_prefix("refs/heads/") {
            Some(Self::Branch(branch.to_string()))
        } else {
            raw.strip_prefix("refs/tags/")
                .map(|tag| Self::Tag(tag.to_string()))
        }
    }
}

/// Tagged webhook event parsed strictly according to `x-github-event`.
enum WebhookEvent {
    Ping(PingPayload),
    Delete(DeletePayload),
    Push(PushPayload),
    WorkflowJob(WorkflowJobWebhookPayload),
    WorkflowRun(WorkflowRunWebhookPayload),
    Ignored(String),
}

#[derive(Debug, Deserialize)]
struct PingPayload {
    #[serde(default)]
    zen: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DeletePayload {
    #[serde(rename = "ref", default)]
    ref_name: Option<String>,
    #[serde(default)]
    ref_type: Option<String>,
    #[serde(default)]
    repository: Option<Repository>,
}

#[derive(Debug, Deserialize)]
struct PushPayload {
    #[serde(rename = "ref", default)]
    ref_name: Option<String>,
    #[serde(default)]
    after: Option<String>,
    #[serde(default)]
    repository: Option<Repository>,
}

#[derive(Debug, Deserialize)]
struct WorkflowJobWebhookPayload {
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    repository: Option<Repository>,
    #[serde(default)]
    workflow_job: Option<WorkflowJobPayload>,
}

#[derive(Debug, Deserialize)]
struct WorkflowRunWebhookPayload {
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    repository: Option<Repository>,
    #[serde(default)]
    workflow_run: Option<WorkflowRunPayload>,
}

#[derive(Debug, Deserialize)]
struct Repository {
    name: String,
    full_name: String,
    #[serde(default)]
    default_branch: Option<String>,
}

#[derive(Debug, Deserialize)]
struct HeadRepository {
    full_name: String,
}

#[derive(Debug, Deserialize)]
struct WorkflowJobPayload {
    id: u64,
    run_id: u64,
    name: String,
    head_branch: Option<String>,
    head_sha: Option<String>,
    #[serde(default)]
    labels: Vec<String>,
    #[serde(default)]
    runner_name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct WorkflowRunPayload {
    id: u64,
    #[serde(default)]
    event: Option<String>,
    #[serde(default)]
    head_repository: Option<HeadRepository>,
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

#[derive(Serialize)]
struct WebhookResponse {
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    build_id: Option<String>,
}

fn msg(message: impl Into<String>, build_id: Option<String>) -> Json<WebhookResponse> {
    Json(WebhookResponse {
        message: message.into(),
        build_id,
    })
}

fn parse_webhook_event(
    event_type: &str,
    raw_json: &serde_json::Value,
) -> Result<WebhookEvent, serde_json::Error> {
    match event_type {
        "ping" => Ok(WebhookEvent::Ping(serde_json::from_value(
            raw_json.clone(),
        )?)),
        "delete" => Ok(WebhookEvent::Delete(serde_json::from_value(
            raw_json.clone(),
        )?)),
        "push" => Ok(WebhookEvent::Push(serde_json::from_value(
            raw_json.clone(),
        )?)),
        "workflow_job" => Ok(WebhookEvent::WorkflowJob(serde_json::from_value(
            raw_json.clone(),
        )?)),
        "workflow_run" => Ok(WebhookEvent::WorkflowRun(serde_json::from_value(
            raw_json.clone(),
        )?)),
        other => Ok(WebhookEvent::Ignored(other.to_string())),
    }
}

pub async fn webhook_handler(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    let client_ip = addr.ip().to_string();

    // 1. Constant-time HMAC verification (required).
    let signature = headers
        .get("x-hub-signature-256")
        .or_else(|| headers.get("x-hub-signature"))
        .and_then(|v| v.to_str().ok());
    let Some(signature) = signature else {
        warn!(%client_ip, "rejected: missing signature header");
        return (
            StatusCode::UNAUTHORIZED,
            Json(ErrorResponse {
                error: "missing signature".to_string(),
            }),
        )
            .into_response();
    };
    if !verify_signature(&state.secret, &body, signature) {
        warn!(%client_ip, "rejected: signature verification failed");
        return (
            StatusCode::UNAUTHORIZED,
            Json(ErrorResponse {
                error: "invalid signature".to_string(),
            }),
        )
            .into_response();
    }

    let event_type = headers
        .get("x-github-event")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("unknown");
    let delivery_id = headers
        .get("x-github-delivery")
        .and_then(|v| v.to_str().ok());
    info!(%client_ip, event = %event_type, delivery = ?delivery_id, "webhook received");

    let raw_json: serde_json::Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => {
            error!("invalid payload: {e}");
            return (
                StatusCode::BAD_REQUEST,
                Json(ErrorResponse {
                    error: format!("invalid payload: {e}"),
                }),
            )
                .into_response();
        }
    };

    // 2. Dispatch by `x-github-event` and validate payload shape BEFORE spooling.
    let event = match parse_webhook_event(event_type, &raw_json) {
        Ok(ev) => ev,
        Err(e) => {
            error!(event = %event_type, "payload shape mismatch: {e}");
            return (
                StatusCode::BAD_REQUEST,
                Json(ErrorResponse {
                    error: format!("invalid payload: {e}"),
                }),
            )
                .into_response();
        }
    };

    // 3. Spool only validated `workflow_job` / `workflow_run` deliveries.
    if matches!(
        event,
        WebhookEvent::WorkflowJob(_) | WebhookEvent::WorkflowRun(_)
    ) {
        if let Some(spool) = &state.spool {
            match spool.append(event_type, delivery_id, raw_json).await {
                Ok(SpoolWriteResult::Written) => {}
                Ok(SpoolWriteResult::Skipped(reason)) => {
                    debug!(event = %event_type, reason, "skipped webhook spool write");
                }
                Err(e) => error!("failed to append webhook spool: {e}"),
            }
        }
    }

    match event {
        WebhookEvent::Ping(payload) => {
            info!("ping: {:?}", payload.zen);
            msg("pong", None).into_response()
        }
        WebhookEvent::Delete(payload) => handle_delete(&state, payload).await.into_response(),
        WebhookEvent::Push(payload) => handle_push(&state, payload).await.into_response(),
        WebhookEvent::WorkflowJob(payload) => {
            handle_workflow_job(&state, payload).await.into_response()
        }
        WebhookEvent::WorkflowRun(payload) => {
            handle_workflow_run(&state, payload).await.into_response()
        }
        WebhookEvent::Ignored(other) => {
            info!("ignoring event: {other}");
            msg(format!("ignored event: {other}"), None).into_response()
        }
    }
}

async fn handle_delete(state: &AppState, payload: DeletePayload) -> Json<WebhookResponse> {
    let (Some(repo), Some(ref_name)) = (payload.repository.as_ref(), payload.ref_name.as_ref())
    else {
        return msg("delete: missing repo/ref", None);
    };
    if payload.ref_type.as_deref() != Some("tag") {
        return msg("delete: not a tag", None);
    }
    let key = AppState::key(&repo.name, ref_name);
    // Remove under lock, then drop lock before cancelling/killing.
    let existing = state.active.write().await.remove(&key);
    let cancelled = if let Some(existing) = existing {
        warn!("tag deleted — cancelling in-flight build for {key}");
        existing.cancel_and_kill();
        true
    } else {
        false
    };
    msg(
        if cancelled {
            format!("cancelled build for deleted tag {key}")
        } else {
            format!("tag {key} deleted; no active build")
        },
        None,
    )
}

async fn handle_push(state: &AppState, payload: PushPayload) -> impl IntoResponse {
    let Some(repo) = payload.repository else {
        return (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: "missing repository".to_string(),
            }),
        )
            .into_response();
    };
    let Some(ref_name) = payload.ref_name else {
        return (
            StatusCode::BAD_REQUEST,
            Json(ErrorResponse {
                error: "missing ref".to_string(),
            }),
        )
            .into_response();
    };

    let Some(git_ref) = GitRef::parse(&ref_name) else {
        warn!("unknown ref format: {ref_name}");
        return msg(format!("unknown ref: {ref_name}"), None).into_response();
    };
    let (is_tag, short_ref) = match &git_ref {
        GitRef::Branch(b) => (false, b.as_str()),
        GitRef::Tag(t) => (true, t.as_str()),
    };
    info!(repo = %repo.full_name, r = %short_ref, tag = is_tag, "push");

    let deployment_config =
        match state
            .config
            .get_deployment(&repo.name, Some(&repo.full_name), short_ref, is_tag)
        {
            Some(config) => config.clone(),
            None => {
                info!("no deployment configured for {}/{}", repo.name, short_ref);
                return msg(
                    format!("no deployment configured for {}/{}", repo.name, short_ref),
                    None,
                )
                .into_response();
            }
        };

    let key = AppState::key(&repo.name, short_ref);

    let mut vars = HashMap::new();
    vars.insert("REPO_NAME".to_string(), repo.name.clone());
    vars.insert("REPO_FULL_NAME".to_string(), repo.full_name.clone());
    vars.insert("BRANCH_NAME".to_string(), short_ref.to_string());
    if let Some(sha) = payload.after {
        vars.insert("COMMIT_SHA".to_string(), sha);
    }
    if let GitRef::Tag(tag) = &git_ref {
        vars.insert("TAG_NAME".to_string(), tag.clone());
        let version = tag.strip_prefix('v').unwrap_or(tag);
        vars.insert("VERSION".to_string(), version.to_string());
    }

    let secret_envs = state.config.secret_env_vars();
    let deploy_id = state.next_deploy_id();
    let proc_state = Arc::new(StdMutex::new(ChildProcessState::SpawningOrIdle));
    let proc_state_task = proc_state.clone();
    let state_task = state.clone();
    let key_task = key.clone();

    // Swap entry under the write lock, then drop the lock BEFORE cancelling the superseded build.
    let superseded = {
        let mut active = state.active.write().await;
        let prev = active.remove(&key);
        let handle = tokio::spawn(async move {
            let outcome =
                execute_deployment(deployment_config, vars, proc_state_task, &secret_envs).await;
            let mut active = state_task.active.write().await;
            if active
                .get(&key_task)
                .is_some_and(|entry| entry.deploy_id == deploy_id)
            {
                active.remove(&key_task);
            }
            drop(active);
            match outcome {
                DeploymentOutcome::Succeeded => info!("build finished for {key_task}"),
                DeploymentOutcome::Cancelled => info!("build cancelled for {key_task}"),
                DeploymentOutcome::Failed(e) => error!("build failed for {key_task}: {e}"),
            }
        });
        active.insert(
            key.clone(),
            DeploymentState::new(deploy_id, handle, proc_state),
        );
        prev
    };
    if let Some(existing) = superseded {
        warn!("cancelling in-flight build for {key} (superseded)");
        existing.cancel_and_kill();
    }

    info!("build started for {key}");
    msg(format!("build started for {key}"), Some(key)).into_response()
}

async fn handle_workflow_job(
    state: &AppState,
    payload: WorkflowJobWebhookPayload,
) -> Json<WebhookResponse> {
    let Some(job) = payload.workflow_job else {
        return msg("workflow_job: missing payload", None);
    };
    let action = payload.action.as_deref().unwrap_or("");
    let tick = Tick::now();

    match action {
        "queued" => {
            let Some(repo) = payload.repository else {
                return msg("workflow_job: missing repository", None);
            };
            let queued = UnverifiedJob {
                job_id: job.id,
                run_id: job.run_id,
                repo_name: repo.name,
                repo_full_name: repo.full_name,
                head_branch: job.head_branch,
                head_sha: job.head_sha,
                job_name: job.name,
                labels: job.labels,
            };
            let outcome = verify_and_enqueue_job(state, queued, tick).await;
            match outcome {
                EnqueueOutcome::Claimed(claimed) => {
                    let id = format!("{}/slot-{}", claimed.pool.name, claimed.slot);
                    info!(
                        pool = %claimed.pool.name,
                        slot = claimed.slot,
                        job_id = claimed.job.job_id,
                        run_id = claimed.job.run_id,
                        warm = claimed.warm_hit,
                        "claimed workflow_job"
                    );
                    spawn_claimed_job(state.clone(), *claimed);
                    msg(format!("launched runner {id}"), Some(id))
                }
                EnqueueOutcome::Queued { pool, depth } => {
                    info!(pool = %pool, depth, job_id = job.id, "queued workflow_job locally");
                    msg(format!("queued on {pool} (depth {depth})"), None)
                }
                EnqueueOutcome::Ignored(reason) | EnqueueOutcome::VerificationFailed(reason) => {
                    msg(format!("ignored: {reason}"), None)
                }
            }
        }
        "in_progress" => {
            let (repo_name, repo_full_name) = match payload.repository {
                Some(r) => (r.name, r.full_name),
                None => (String::new(), String::new()),
            };
            // Never forge `VerifiedJob`: pass `UnverifiedJob` to `on_webhook_job_in_progress`.
            let actual_job = UnverifiedJob {
                job_id: job.id,
                run_id: job.run_id,
                repo_name,
                repo_full_name,
                head_branch: job.head_branch,
                head_sha: job.head_sha,
                job_name: job.name,
                labels: job.labels,
            };
            let (displaced, drained) = state.pools.lock().await.on_webhook_job_in_progress(
                actual_job,
                job.runner_name.as_deref(),
                tick,
            );
            if let Some(old_id) = displaced {
                info!(
                    actual_job_id = job.id,
                    displaced_job_id = old_id,
                    runner = ?job.runner_name,
                    "detected JIT job-ID swap; re-enqueued displaced job"
                );
            }
            for next in drained {
                spawn_claimed_job(state.clone(), next);
            }
            msg(format!("in_progress job {}", job.id), None)
        }
        "completed" => {
            state
                .pools
                .lock()
                .await
                .on_webhook_job_completed(job.id, tick);
            msg(format!("completed job {}", job.id), None)
        }
        other => msg(format!("workflow_job {other} noted"), None),
    }
}

async fn handle_workflow_run(
    state: &AppState,
    payload: WorkflowRunWebhookPayload,
) -> Json<WebhookResponse> {
    let action = payload.action.as_deref().unwrap_or("");
    if let Some(run) = payload.workflow_run {
        // Seed run_trust_cache directly from the HMAC-verified workflow_run webhook so
        // subsequent workflow_job deliveries for this run need zero GitHub API calls.
        if let (Some(gh), Some(repo), Some(event)) = (
            &state.github,
            payload.repository.as_ref(),
            run.event.clone(),
        ) {
            let same_repo = run
                .head_repository
                .as_ref()
                .map(|hr| hr.full_name.eq_ignore_ascii_case(&repo.full_name))
                .unwrap_or(false);
            gh.cache_run_trust(
                run.id,
                RunTrust {
                    same_repo,
                    event,
                    default_branch: repo.default_branch.clone(),
                },
            )
            .await;
        }
        if action == "completed" {
            let tick = Tick::now();
            let drained = state.pools.lock().await.on_run_completed(run.id, tick);
            for next in drained {
                spawn_claimed_job(state.clone(), next);
            }
            return msg(format!("released warm slots for run {}", run.id), None);
        }
    }
    msg(format!("workflow_run {action} noted"), None)
}

#[derive(Debug, Deserialize)]
pub struct PauseRequest {
    #[serde(default)]
    pub reason: Option<String>,
}

fn authorize_admin(state: &AppState, headers: &HeaderMap) -> bool {
    let header = headers.get("authorization").and_then(|v| v.to_str().ok());
    state.admin_auth.authorize_bearer(header)
}

pub async fn pause_pool_handler(
    State(state): State<AppState>,
    AxumPath(pool_name): AxumPath<String>,
    headers: HeaderMap,
    body: Option<Json<PauseRequest>>,
) -> impl IntoResponse {
    if !authorize_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(ErrorResponse {
                error: "unauthorized".to_string(),
            }),
        )
            .into_response();
    }
    let reason = body
        .and_then(|b| b.0.reason)
        .filter(|r| !r.trim().is_empty())
        .unwrap_or_else(|| "paused by operator".to_string());
    if state
        .pools
        .lock()
        .await
        .pause_pool(&pool_name, reason, now_epoch_s())
    {
        msg(format!("paused pool {pool_name}"), None).into_response()
    } else {
        (
            StatusCode::NOT_FOUND,
            Json(ErrorResponse {
                error: format!("unknown pool '{pool_name}'"),
            }),
        )
            .into_response()
    }
}

pub async fn resume_pool_handler(
    State(state): State<AppState>,
    AxumPath(pool_name): AxumPath<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if !authorize_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(ErrorResponse {
                error: "unauthorized".to_string(),
            }),
        )
            .into_response();
    }
    let tick = Tick::now();
    let drained = state.pools.lock().await.resume_pool(&pool_name, tick);
    match drained {
        Some(jobs) => {
            for next in jobs {
                spawn_claimed_job(state.clone(), next);
            }
            // Clear cached ETags and immediately wake the reconciler so any queued jobs
            // missed while the pool was paused are fetched right away (not hidden behind 304).
            if let Some(gh) = &state.github {
                gh.clear_etags().await;
            }
            state.reconcile_notify.notify_one();
            msg(format!("resumed pool {pool_name}"), None).into_response()
        }
        None => (
            StatusCode::NOT_FOUND,
            Json(ErrorResponse {
                error: format!("unknown pool '{pool_name}'"),
            }),
        )
            .into_response(),
    }
}

pub async fn verify_and_enqueue_job(
    state: &AppState,
    queued: UnverifiedJob,
    tick: Tick,
) -> EnqueueOutcome {
    let verified = match state.config.runner.trust_policy() {
        TrustPolicy::RefAllowlist => {
            match VerifiedJob::verify_ref_allowlist(queued, &state.config.runner) {
                Ok(v) => v,
                Err(reason) => return EnqueueOutcome::Ignored(reason),
            }
        }
        TrustPolicy::SameRepoRun { .. } => {
            // Skip API calls for jobs that don't match any pool on this host.
            let matches = state
                .pools
                .lock()
                .await
                .matches_any_pool(&queued.repo_full_name, &queued.labels);
            if !matches {
                return EnqueueOutcome::Ignored("no matching pool on this host");
            }
            let Some(gh) = &state.github else {
                warn!(
                    job_id = queued.job_id,
                    "verify_same_repo_run=true but [github] is not configured; rejecting fail-closed"
                );
                return EnqueueOutcome::VerificationFailed(
                    "github client missing for run verification",
                );
            };
            match gh
                .get_run_trust(&queued.repo_full_name, queued.run_id)
                .await
            {
                Ok(trust) => {
                    match VerifiedJob::verify_same_repo_run(queued, &state.config.runner, &trust) {
                        Ok(v) => v,
                        Err(reason) => {
                            warn!(
                                event = %trust.event,
                                same_repo = trust.same_repo,
                                "rejected job by same-repo run verification"
                            );
                            return EnqueueOutcome::Ignored(reason);
                        }
                    }
                }
                Err(e) => {
                    warn!(
                        job_id = queued.job_id,
                        run_id = queued.run_id,
                        repo = %queued.repo_full_name,
                        "failed to verify parent workflow_run (fail-closed): {e}"
                    );
                    return EnqueueOutcome::VerificationFailed(
                        "failed to verify parent workflow_run",
                    );
                }
            }
        }
    };

    state.pools.lock().await.on_job_queued(verified, tick)
}

/// Apply an explicit `LauncherOutcome` to pool state and return the exact `ReleaseReason`.
pub(crate) async fn apply_jit_outcome(
    state: &AppState,
    pool_name: &str,
    slot: usize,
    job_id: u64,
    res: anyhow::Result<LauncherOutcome>,
) -> ReleaseReason {
    let now_s = now_epoch_s();
    match res {
        Ok(LauncherOutcome::Clean { exit_code }) => {
            state.pools.lock().await.record_preflight_ok(pool_name);
            info!(
                pool = %pool_name,
                slot,
                job_id,
                exit = ?exit_code,
                "jit launcher finished CLEAN"
            );
            ReleaseReason::CompletedClean
        }
        Ok(LauncherOutcome::NotClean { exit_code }) => {
            let cause = PauseCause::SandboxNotClean { exit_code };
            let reason = cause.display_reason();
            error!(pool = %pool_name, "{reason}");
            state
                .pools
                .lock()
                .await
                .pause_pool_with_cause(pool_name, cause, now_s);
            ReleaseReason::Aborted
        }
        Ok(LauncherOutcome::RunnerOutdated { exit_code }) => {
            let cause = PauseCause::RunnerOutdated { exit_code };
            let reason = cause.display_reason();
            error!(pool = %pool_name, "{reason}");
            state
                .pools
                .lock()
                .await
                .pause_pool_with_cause(pool_name, cause, now_s);
            ReleaseReason::Aborted
        }
        Ok(LauncherOutcome::SlotLockBusy { exit_code }) => {
            warn!(
                pool = %pool_name,
                slot,
                job_id,
                exit = ?exit_code,
                "jit launcher reported transient slot lock busy"
            );
            ReleaseReason::Aborted
        }
        Ok(LauncherOutcome::PreflightFailed { exit_code }) => {
            warn!(
                pool = %pool_name,
                slot,
                job_id,
                exit = ?exit_code,
                "jit launcher failed preflight before READY"
            );
            if let Some(reason) = state
                .pools
                .lock()
                .await
                .record_preflight_failure(pool_name, exit_code, now_s)
            {
                error!(pool = %pool_name, "{reason}");
            }
            ReleaseReason::PreflightFailed
        }
        Ok(LauncherOutcome::Aborted {
            reason,
            reached_ready,
            exit_code,
        }) => match reason {
            AbortReason::JobCancelledDuringBoot => {
                if reached_ready {
                    state.pools.lock().await.record_preflight_ok(pool_name);
                }
                info!(
                    pool = %pool_name,
                    slot,
                    job_id,
                    exit = ?exit_code,
                    reached_ready,
                    "jit launcher aborted: job cancelled during boot"
                );
                ReleaseReason::Cancelled
            }
            AbortReason::BootTimedOut => {
                warn!(
                    pool = %pool_name,
                    slot,
                    job_id,
                    exit = ?exit_code,
                    "jit launcher aborted: timed out waiting for READY"
                );
                if let Some(pause_msg) = state
                    .pools
                    .lock()
                    .await
                    .record_preflight_failure(pool_name, exit_code, now_s)
                {
                    error!(pool = %pool_name, "{pause_msg}");
                }
                ReleaseReason::PreflightFailed
            }
            AbortReason::JitMintFailed => {
                // Do NOT reset preflight failure streak and do NOT log CLEAN.
                warn!(
                    pool = %pool_name,
                    slot,
                    job_id,
                    exit = ?exit_code,
                    "jit launcher aborted after READY: JIT mint failed"
                );
                ReleaseReason::Aborted
            }
            AbortReason::StdinWriteFailed | AbortReason::StdoutReadFailed => {
                error!(
                    pool = %pool_name,
                    slot,
                    job_id,
                    exit = ?exit_code,
                    ?reason,
                    "jit launcher aborted due to launcher I/O error"
                );
                if let Some(pause_msg) = state
                    .pools
                    .lock()
                    .await
                    .record_preflight_failure(pool_name, exit_code, now_s)
                {
                    error!(pool = %pool_name, "{pause_msg}");
                }
                ReleaseReason::PreflightFailed
            }
        },
        Err(e) => {
            error!(
                pool = %pool_name,
                slot,
                job_id,
                "jit launcher spawn/execution error: {e}"
            );
            if let Some(pause_msg) = state
                .pools
                .lock()
                .await
                .record_preflight_failure(pool_name, None, now_s)
            {
                error!(pool = %pool_name, "{pause_msg}");
            }
            ReleaseReason::PreflightFailed
        }
    }
}

pub fn spawn_claimed_job(state: AppState, claimed: ClaimedJob) {
    let task_id = state.next_job_task_id();
    let proc_state = Arc::new(StdMutex::new(ChildProcessState::SpawningOrIdle));
    let minted_runner = Arc::new(Mutex::new(None::<(String, u64)>));

    let proc_state_task = proc_state.clone();
    let minted_runner_task = minted_runner.clone();
    let state_task = state.clone();
    let state_reg = state.clone();

    let handle = tokio::spawn(async move {
        let mut vars = HashMap::new();
        vars.insert("POOL_NAME".to_string(), claimed.pool.name.clone());
        vars.insert("SLOT".to_string(), claimed.slot.to_string());
        vars.insert("JOB_ID".to_string(), claimed.job.job_id.to_string());
        vars.insert("RUN_ID".to_string(), claimed.job.run_id.to_string());
        let repo_org = claimed
            .job
            .repo_full_name
            .split('/')
            .next()
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| state_task.config.runner.org.clone())
            .unwrap_or_default();
        vars.insert("REPO_ORG".to_string(), repo_org.clone());
        vars.insert("REPO_NAME".to_string(), claimed.job.repo_name.clone());
        vars.insert(
            "REPO_FULL_NAME".to_string(),
            claimed.job.repo_full_name.clone(),
        );
        vars.insert(
            "REF_NAME".to_string(),
            claimed.job.head_branch.clone().unwrap_or_default(),
        );
        vars.insert(
            "COMMIT_SHA".to_string(),
            claimed.job.head_sha.clone().unwrap_or_default(),
        );
        vars.insert("LABELS".to_string(), claimed.job.labels.join(","));

        let release_reason = match claimed.pool.mode() {
            PoolMode::JitSandbox {
                ready_marker,
                ready_timeout,
                work_folder,
            } => {
                let Some(gh) = state_task.github.clone() else {
                    error!(
                        pool = %claimed.pool.name,
                        "pool has jit=true but [github] is not configured"
                    );
                    let drained = state_task.pools.lock().await.on_slot_finished(
                        claimed.lease,
                        ReleaseReason::ConfigError,
                        Tick::now(),
                    );
                    state_task.job_tasks.lock().await.remove(&task_id);
                    for next in drained {
                        spawn_claimed_job(state_task.clone(), next);
                    }
                    return;
                };
                let org = repo_org.clone();
                let minted_for_cb = minted_runner_task.clone();
                let state_for_cb = state_task.clone();
                let gh_for_cb = gh.clone();
                let org_for_cb = org.clone();
                let pool_for_cb = claimed.pool.clone();
                let slot_for_cb = claimed.slot;
                let lease_for_cb = claimed.lease;

                let secret_envs = state_task.config.secret_env_vars();
                let res = execute_jit_launcher(
                    &claimed.pool.working_dir,
                    &claimed.pool.command,
                    &vars,
                    &secret_envs,
                    &ready_marker,
                    ready_timeout,
                    Some(proc_state_task.clone()),
                    move || async move {
                        // Keyed by `SlotLeaseId` (never `job_id`) so mutual swaps never corrupt READY gate.
                        if !state_for_cb
                            .pools
                            .lock()
                            .await
                            .is_lease_active_for_jit(lease_for_cb)
                        {
                            info!(
                                pool = %pool_for_cb.name,
                                slot = slot_for_cb,
                                "slot lease cancelled during sandbox boot; aborting"
                            );
                            return Ok(None);
                        }
                        let name = gh_for_cb.runner_name_for(
                            &pool_for_cb.name,
                            slot_for_cb,
                            now_epoch_s(),
                        );
                        let labels = pool_for_cb.jit_labels();
                        let reg = gh_for_cb
                            .generate_jit_config(&org_for_cb, &name, &labels, &work_folder)
                            .await?;
                        info!(
                            pool = %pool_for_cb.name,
                            slot = slot_for_cb,
                            org = %org_for_cb,
                            runner = %reg.runner_name,
                            runner_id = reg.runner_id,
                            "minted ephemeral JIT runner"
                        );
                        state_for_cb
                            .pools
                            .lock()
                            .await
                            .bind_runner_name(lease_for_cb, reg.runner_name.clone());
                        *minted_for_cb.lock().await = Some((org_for_cb, reg.runner_id));
                        Ok(Some(reg.encoded_jit_config))
                    },
                )
                .await;

                let reason = apply_jit_outcome(
                    &state_task,
                    &claimed.pool.name,
                    claimed.slot,
                    claimed.job.job_id,
                    res,
                )
                .await;

                if let Some((minted_org, rid)) = minted_runner_task.lock().await.take() {
                    let _ = gh.delete_runner_if_offline(&minted_org, rid).await;
                }
                reason
            }
            PoolMode::Direct => {
                let secret_envs = state_task.config.secret_env_vars();
                let res = execute_pool_command(
                    &claimed.pool.working_dir,
                    &claimed.pool.command,
                    &vars,
                    &secret_envs,
                    Some(proc_state_task.clone()),
                )
                .await;
                match res {
                    Ok(()) => {
                        info!(
                            pool = %claimed.pool.name,
                            slot = claimed.slot,
                            job_id = claimed.job.job_id,
                            "pool launcher finished"
                        );
                        ReleaseReason::CompletedClean
                    }
                    Err(e) => {
                        error!(
                            pool = %claimed.pool.name,
                            slot = claimed.slot,
                            job_id = claimed.job.job_id,
                            "pool launcher failed: {e}"
                        );
                        ReleaseReason::Aborted
                    }
                }
            }
        };

        // Release slot using its exact `SlotLeaseId` and `ReleaseReason`.
        let drained = state_task.pools.lock().await.on_slot_finished(
            claimed.lease,
            release_reason,
            Tick::now(),
        );
        state_task.job_tasks.lock().await.remove(&task_id);
        for next in drained {
            spawn_claimed_job(state_task.clone(), next);
        }
    });

    // Register spawned task handle for graceful shutdown cleanup.
    tokio::spawn(async move {
        let mut tasks = state_reg.job_tasks.lock().await;
        if !handle.is_finished() {
            tasks.insert(
                task_id,
                TrackedJobHandle {
                    handle,
                    proc_state,
                    minted_runner,
                },
            );
        }
    });
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use axum::http::HeaderMap;
    use axum::response::IntoResponse;
    use axum::routing::get;
    use axum::{Json, Router};
    use hmac::{Hmac, Mac};
    use reqwest::header::{ETAG, IF_NONE_MATCH};
    use sha2::Sha256;
    use tokio::net::TcpListener;

    use super::*;
    use crate::config::WebhookConfig;
    use crate::github::test_client;
    use crate::routes::create_router;
    use crate::state::AppState;

    type HmacSha256 = Hmac<Sha256>;

    fn sign_sha256(secret: &str, body: &[u8]) -> String {
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(body);
        format!("sha256={}", hex::encode(mac.finalize().into_bytes()))
    }

    async fn spawn_test_server_with_state(state: AppState) -> String {
        let app = create_router(state);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await;
        });
        format!("http://{addr}")
    }

    async fn spawn_test_server(
        config: WebhookConfig,
        secret: &str,
        admin_token: Option<&str>,
    ) -> String {
        let state = AppState::new(
            config,
            secret.to_string(),
            None,
            admin_token.map(str::to_string),
        );
        spawn_test_server_with_state(state).await
    }

    fn sample_config(spool_file: Option<PathBuf>) -> WebhookConfig {
        let spool_toml = spool_file
            .map(|p| format!("spool_file = \"{}\"\n", p.display()))
            .unwrap_or_default();
        let raw = format!(
            r#"
[server]
bind = "127.0.0.1"
port = 0
{spool_toml}
[runner]
host_id = "test-host"

[[pools]]
name = "linux"
slots = 1
labels = ["self-hosted", "linux"]
working_dir = "/tmp"
command = {{ cmd = "true", args = [] }}
"#
        );
        WebhookConfig::from_toml_str(&raw).unwrap()
    }

    #[tokio::test]
    async fn admin_endpoints_fail_closed_when_token_unset_or_empty() {
        for tok in [None, Some(""), Some("   ")] {
            let base =
                spawn_test_server(sample_config(None), "webhook-secret-1234567890", tok).await;
            let client = reqwest::Client::new();

            let health = client.get(format!("{base}/health")).send().await.unwrap();
            assert_eq!(health.status(), reqwest::StatusCode::OK);

            let st = client
                .get(format!("{base}/state"))
                .header("authorization", "Bearer ")
                .send()
                .await
                .unwrap();
            assert_eq!(st.status(), reqwest::StatusCode::UNAUTHORIZED);

            let pause = client
                .post(format!("{base}/pools/linux/pause"))
                .header("authorization", "Bearer ")
                .send()
                .await
                .unwrap();
            assert_eq!(pause.status(), reqwest::StatusCode::UNAUTHORIZED);

            let resume = client
                .post(format!("{base}/pools/linux/resume"))
                .header("authorization", "Bearer ")
                .send()
                .await
                .unwrap();
            assert_eq!(resume.status(), reqwest::StatusCode::UNAUTHORIZED);
        }
    }

    #[tokio::test]
    async fn admin_endpoints_enforce_bearer_token() {
        let base = spawn_test_server(
            sample_config(None),
            "webhook-secret-1234567890",
            Some("super-secret-admin-token"),
        )
        .await;
        let client = reqwest::Client::new();

        assert_eq!(
            client
                .get(format!("{base}/state"))
                .header("authorization", "Bearer wrong-token")
                .send()
                .await
                .unwrap()
                .status(),
            reqwest::StatusCode::UNAUTHORIZED
        );

        let ok_state = client
            .get(format!("{base}/state"))
            .header("authorization", "Bearer super-secret-admin-token")
            .send()
            .await
            .unwrap();
        assert_eq!(ok_state.status(), reqwest::StatusCode::OK);
        let body: serde_json::Value = ok_state.json().await.unwrap();
        assert_eq!(body["host_id"], "test-host");

        let ok_pause = client
            .post(format!("{base}/pools/linux/pause"))
            .header("authorization", "Bearer super-secret-admin-token")
            .json(&serde_json::json!({ "reason": "maintenance" }))
            .send()
            .await
            .unwrap();
        assert_eq!(ok_pause.status(), reqwest::StatusCode::OK);

        let ok_resume = client
            .post(format!("{base}/pools/linux/resume"))
            .header("authorization", "Bearer super-secret-admin-token")
            .send()
            .await
            .unwrap();
        assert_eq!(ok_resume.status(), reqwest::StatusCode::OK);
    }

    #[tokio::test]
    async fn resume_pool_clears_github_etags_and_wakes_reconciler() {
        let runs_hits = Arc::new(AtomicUsize::new(0));
        let runs_hits_c = runs_hits.clone();
        let gh_app = Router::new()
            .route(
                "/repos/acme/app/actions/runs",
                get(move |headers: HeaderMap| {
                    let runs_hits_c = runs_hits_c.clone();
                    async move {
                        runs_hits_c.fetch_add(1, Ordering::SeqCst);
                        if headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok())
                            == Some("\"etag-1\"")
                        {
                            return reqwest::StatusCode::NOT_MODIFIED.into_response();
                        }
                        let mut h = HeaderMap::new();
                        h.insert(ETAG, "\"etag-1\"".parse().unwrap());
                        (
                            reqwest::StatusCode::OK,
                            h,
                            Json(serde_json::json!({
                                "workflow_runs": [
                                    { "id": 10, "head_branch": "main", "head_sha": "abc" }
                                ]
                            })),
                        )
                            .into_response()
                    }
                }),
            )
            .route(
                "/repos/acme/app/actions/runs/10/jobs",
                get(|headers: HeaderMap| async move {
                    if headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok())
                        == Some("\"etag-j1\"")
                    {
                        return reqwest::StatusCode::NOT_MODIFIED.into_response();
                    }
                    let mut h = HeaderMap::new();
                    h.insert(ETAG, "\"etag-j1\"".parse().unwrap());
                    (
                        reqwest::StatusCode::OK,
                        h,
                        Json(serde_json::json!({
                            "jobs": [
                                { "id": 55, "run_id": 10, "name": "build", "status": "queued", "labels": ["self-hosted", "linux"] }
                            ]
                        })),
                    )
                        .into_response()
                }),
            );
        let gh_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gh_addr = gh_listener.local_addr().unwrap();
        let gh_srv = tokio::spawn(async move {
            let _ = axum::serve(gh_listener, gh_app).await;
        });

        let gh = test_client(format!("http://{gh_addr}"), "tok", vec![]);
        // Prime ETag cache so a second reconcile returns empty (304).
        let first = gh
            .reconcile_queued_jobs(&["acme/app".to_string()])
            .await
            .unwrap();
        assert_eq!(first.len(), 1);
        assert!(gh
            .reconcile_queued_jobs(&["acme/app".to_string()])
            .await
            .unwrap()
            .is_empty());

        let state = AppState::new(
            sample_config(None),
            "secret".to_string(),
            Some(gh.clone()),
            Some("admin-tok".to_string()),
        );
        state
            .pools
            .lock()
            .await
            .pause_pool("linux", "paused", now_epoch_s());

        let notify = state.reconcile_notify.clone();
        let notified = tokio::spawn(async move {
            notify.notified().await;
        });
        // Yield briefly so the waiter registers on `Notify`.
        tokio::task::yield_now().await;

        let base = spawn_test_server_with_state(state).await;
        let http = reqwest::Client::new();
        let resp = http
            .post(format!("{base}/pools/linux/resume"))
            .header("authorization", "Bearer admin-tok")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::OK);

        // 1. Reconciler was woken immediately!
        tokio::time::timeout(Duration::from_secs(2), notified)
            .await
            .expect("reconcile_notify should be signalled on pool resume")
            .unwrap();

        // 2. GitHub ETags were cleared, so reconciling immediately rediscovers job 55!
        let after_resume = gh
            .reconcile_queued_jobs(&["acme/app".to_string()])
            .await
            .unwrap();
        assert!(after_resume.iter().any(|j| j.job_id == 55));

        gh_srv.abort();
    }

    #[tokio::test]
    async fn boot_timeout_trips_three_strike_breaker_and_mint_failure_does_not_reset_streak() {
        let state = AppState::new(sample_config(None), "secret".to_string(), None, None);

        // Two boot timeouts accumulate 2 strikes.
        for _ in 0..2 {
            let reason = apply_jit_outcome(
                &state,
                "linux",
                1,
                100,
                Ok(LauncherOutcome::Aborted {
                    reason: AbortReason::BootTimedOut,
                    reached_ready: false,
                    exit_code: None,
                }),
            )
            .await;
            assert_eq!(reason, ReleaseReason::PreflightFailed);
        }
        assert!(!state.pools.lock().await.snapshot(Tick::now())[0].paused);

        // A post-READY JIT mint failure must NOT reset the preflight failure streak!
        let mint_reason = apply_jit_outcome(
            &state,
            "linux",
            1,
            101,
            Ok(LauncherOutcome::Aborted {
                reason: AbortReason::JitMintFailed,
                reached_ready: true,
                exit_code: Some(0),
            }),
        )
        .await;
        assert_eq!(mint_reason, ReleaseReason::Aborted);
        assert!(!state.pools.lock().await.snapshot(Tick::now())[0].paused);

        // Third boot timeout trips the 3-strike breaker and pauses the pool fail-closed!
        let reason3 = apply_jit_outcome(
            &state,
            "linux",
            1,
            102,
            Ok(LauncherOutcome::Aborted {
                reason: AbortReason::BootTimedOut,
                reached_ready: false,
                exit_code: None,
            }),
        )
        .await;
        assert_eq!(reason3, ReleaseReason::PreflightFailed);
        let snap = state.pools.lock().await.snapshot(Tick::now());
        assert!(snap[0].paused);
        assert!(snap[0]
            .pause_reason
            .as_deref()
            .unwrap()
            .contains("3 times in a row"));
    }

    #[tokio::test]
    async fn get_health_is_strictly_read_only_and_does_not_mutate_warm_slots() {
        let raw = r#"
[server]
bind = "127.0.0.1"
port = 0

[runner]
host_id = "ro-host"
warm_hold_seconds = 1

[[pools]]
name = "linux"
slots = 1
labels = ["self-hosted", "linux"]
working_dir = "/tmp"
command = { cmd = "true", args = [] }
"#;
        let cfg = WebhookConfig::from_toml_str(raw).unwrap();
        let state = AppState::new(cfg, "secret".to_string(), None, None);

        // Put slot 1 into Warm hold and queue job 2 behind it.
        {
            let mut mgr = state.pools.lock().await;
            let tick = Tick::now();
            let j1 = VerifiedJob::verify_ref_allowlist(
                UnverifiedJob {
                    job_id: 1,
                    run_id: 10,
                    repo_name: "app".into(),
                    repo_full_name: "acme/app".into(),
                    head_branch: Some("main".into()),
                    head_sha: None,
                    job_name: "j1".into(),
                    labels: vec!["self-hosted".into(), "linux".into()],
                },
                &state.config.runner,
            )
            .unwrap();
            let EnqueueOutcome::Claimed(c1) = mgr.on_job_queued(j1, tick) else {
                panic!("expected claim");
            };
            let j2 = VerifiedJob::verify_ref_allowlist(
                UnverifiedJob {
                    job_id: 2,
                    run_id: 20,
                    repo_name: "app".into(),
                    repo_full_name: "acme/app".into(),
                    head_branch: Some("main".into()),
                    head_sha: None,
                    job_name: "j2".into(),
                    labels: vec!["self-hosted".into(), "linux".into()],
                },
                &state.config.runner,
            )
            .unwrap();
            assert!(matches!(
                mgr.on_job_queued(j2, tick),
                EnqueueOutcome::Queued { .. }
            ));
            assert!(mgr
                .on_slot_finished(c1.lease, ReleaseReason::CompletedClean, tick)
                .is_empty());
        }

        let base = spawn_test_server_with_state(state.clone()).await;
        tokio::time::sleep(Duration::from_millis(1100)).await;

        // Calling GET /health after warm hold expiry must NOT mutate internal slots.
        let health: serde_json::Value = reqwest::Client::new()
            .get(format!("{base}/health"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(health["status"], "ok");
        assert_eq!(health["busy_slots"], 0);

        // The sweeper/drain_pending still finds and drains job 2 cleanly.
        let drained = state.pools.lock().await.drain_pending(Tick::now());
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].job.job_id, 2);
    }

    #[tokio::test]
    async fn webhook_enforces_hmac_validates_by_event_before_spooling_and_ignores_unrelated() {
        let dir = std::env::temp_dir().join(format!(
            "fleet-hookd-http-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let spool_path = dir.join("events.jsonl");
        let secret = "webhook-secret-1234567890-abcdef";
        let base = spawn_test_server(sample_config(Some(spool_path.clone())), secret, None).await;
        let client = reqwest::Client::new();

        let payload = br#"{"action":"completed","repository":{"name":"app","full_name":"acme/app"},"workflow_job":{"id":42,"run_id":7,"name":"test","labels":["self-hosted","other"]}}"#;

        // Missing signature -> 401
        let no_sig = client
            .post(format!("{base}/webhook"))
            .header("x-github-event", "workflow_job")
            .header("x-github-delivery", "deliv-1")
            .body(payload.as_slice())
            .send()
            .await
            .unwrap();
        assert_eq!(no_sig.status(), reqwest::StatusCode::UNAUTHORIZED);

        // Wrong signature -> 401
        let bad_sig = client
            .post(format!("{base}/webhook"))
            .header("x-github-event", "workflow_job")
            .header("x-github-delivery", "deliv-1")
            .header("x-hub-signature-256", "sha256=deadbeef")
            .body(payload.as_slice())
            .send()
            .await
            .unwrap();
        assert_eq!(bad_sig.status(), reqwest::StatusCode::UNAUTHORIZED);

        // Unrelated event with non-standard field types (e.g. ref as integer) -> 200 ignored, NOT 400!
        let unrelated = br#"{"ref":12345,"repository":"not-an-object"}"#;
        let ignored = client
            .post(format!("{base}/webhook"))
            .header("x-github-event", "issues")
            .header("x-github-delivery", "deliv-issues")
            .header("x-hub-signature-256", sign_sha256(secret, unrelated))
            .body(unrelated.as_slice())
            .send()
            .await
            .unwrap();
        assert_eq!(ignored.status(), reqwest::StatusCode::OK);
        assert!(!spool_path.exists());

        // Malformed workflow_job payload -> 400 and NOT written to spool!
        let bad_shape = br#"{"action":"queued","workflow_job":"not-an-object"}"#;
        let rejected = client
            .post(format!("{base}/webhook"))
            .header("x-github-event", "workflow_job")
            .header("x-github-delivery", "deliv-bad")
            .header("x-hub-signature-256", sign_sha256(secret, bad_shape))
            .body(bad_shape.as_slice())
            .send()
            .await
            .unwrap();
        assert_eq!(rejected.status(), reqwest::StatusCode::BAD_REQUEST);
        assert!(!spool_path.exists());

        // Valid signature -> 200 and v1 spool written
        let good = client
            .post(format!("{base}/github/hooks"))
            .header("x-github-event", "workflow_job")
            .header("x-github-delivery", "deliv-1")
            .header("x-hub-signature-256", sign_sha256(secret, payload))
            .body(payload.as_slice())
            .send()
            .await
            .unwrap();
        assert_eq!(good.status(), reqwest::StatusCode::OK);

        let line = std::fs::read_to_string(&spool_path).unwrap();
        let entry: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(entry["delivery"], "deliv-1");
        assert_eq!(entry["event"], "workflow_job");
        assert!(entry["received_at"].as_str().unwrap().ends_with('Z'));
        assert!(entry["payload"].is_object());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
