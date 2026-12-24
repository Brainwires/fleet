// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! HTTP handlers for `fleet-hookd`.
//!
//! Endpoints:
//! - `GET /health` — liveness summary (`status`, `host_id`, `active_builds`, `busy_slots`)
//! - `GET /state`  — full host state (active deployments, pools, budgets) for Fleet
//! - `POST /webhook` and `POST /github/hooks` — HMAC-verified GitHub webhook receiver
//!   handling `ping`, `push`, `delete`, `workflow_job`, and `workflow_run` events.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::AtomicI32;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{ConnectInfo, Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;
use tracing::{error, info, warn};

use crate::config::RunTrust;
use crate::executor::{execute_deployment, execute_jit_launcher, execute_pool_command};
use crate::github::RateLimitSnapshot;
use crate::pool::{ClaimedJob, EnqueueOutcome, HostBudgetSnapshot, PoolStateSnapshot, QueuedJob};
use crate::signature::verify_signature;
use crate::state::{now_epoch_s, AppState, DeploymentState};

#[derive(Serialize)]
pub struct HealthResponse {
    pub status: &'static str,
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

pub async fn health_handler(State(state): State<AppState>) -> impl IntoResponse {
    let active_builds = state.active.read().await.len();
    let now = now_epoch_s();
    let (busy_slots, total_slots, paused_pools) = {
        let mut mgr = state.pools.lock().await;
        let paused = mgr.snapshot(now).iter().filter(|p| p.paused).count();
        (mgr.busy_slots(), mgr.total_slots(), paused)
    };
    let github_rate_limit = match &state.github {
        Some(gh) => Some(gh.rate_limit_snapshot().await),
        None => None,
    };
    let degraded = paused_pools > 0 || github_rate_limit.as_ref().is_some_and(|rl| rl.is_limited);
    Json(HealthResponse {
        status: if degraded { "degraded" } else { "ok" },
        host_id: state.config.runner.host_id.clone(),
        uptime_s: now.saturating_sub(state.started_at_s),
        active_builds,
        busy_slots,
        total_slots,
        paused_pools,
        github_rate_limit,
    })
}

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
    let mut active_builds: Vec<String> = state.active.read().await.keys().cloned().collect();
    active_builds.sort();
    let now = now_epoch_s();
    let (budget, pools) = {
        let mut mgr = state.pools.lock().await;
        (mgr.budget(), mgr.snapshot(now))
    };
    let github_rate_limit = match &state.github {
        Some(gh) => Some(gh.rate_limit_snapshot().await),
        None => None,
    };
    Json(HostStateResponse {
        host_id: state.config.runner.host_id.clone(),
        uptime_s: now.saturating_sub(state.started_at_s),
        active_builds,
        budget,
        pools,
        github_rate_limit,
    })
    .into_response()
}

#[derive(Debug, Deserialize)]
struct WebhookPayload {
    #[serde(rename = "ref")]
    ref_name: Option<String>,
    ref_type: Option<String>,
    after: Option<String>,
    action: Option<String>,
    repository: Option<Repository>,
    workflow_job: Option<WorkflowJobPayload>,
    workflow_run: Option<WorkflowRunPayload>,
    zen: Option<String>,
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

    // Optional append to Fleet's JSONL webhook spool before handling.
    if let Some(spool) = &state.spool {
        if let Err(e) = spool
            .append(event_type, delivery_id, raw_json.clone())
            .await
        {
            error!("failed to append webhook spool: {e}");
        }
    }

    let payload: WebhookPayload = match serde_json::from_value(raw_json) {
        Ok(p) => p,
        Err(e) => {
            error!("payload shape mismatch: {e}");
            return (
                StatusCode::BAD_REQUEST,
                Json(ErrorResponse {
                    error: format!("invalid payload: {e}"),
                }),
            )
                .into_response();
        }
    };

    match event_type {
        "ping" => {
            info!("ping: {:?}", payload.zen);
            msg("pong", None).into_response()
        }
        "delete" => handle_delete(&state, payload).await.into_response(),
        "push" => handle_push(&state, payload).await.into_response(),
        "workflow_job" => handle_workflow_job(&state, payload).await.into_response(),
        "workflow_run" => handle_workflow_run(&state, payload).await.into_response(),
        other => {
            info!("ignoring event: {other}");
            msg(format!("ignored event: {other}"), None).into_response()
        }
    }
}

async fn handle_delete(state: &AppState, payload: WebhookPayload) -> Json<WebhookResponse> {
    let (Some(repo), Some(ref_name)) = (payload.repository.as_ref(), payload.ref_name.as_ref())
    else {
        return msg("delete: missing repo/ref", None);
    };
    if payload.ref_type.as_deref() != Some("tag") {
        return msg("delete: not a tag", None);
    }
    let key = AppState::key(&repo.name, ref_name);
    let cancelled = {
        let mut active = state.active.write().await;
        if let Some(existing) = active.remove(&key) {
            warn!("tag deleted — cancelling in-flight build for {key}");
            existing.cancel().await;
            existing.kill_tree();
            existing.handle.abort();
            true
        } else {
            false
        }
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

async fn handle_push(state: &AppState, payload: WebhookPayload) -> impl IntoResponse {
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

    let (is_tag, short_ref) = if let Some(branch) = ref_name.strip_prefix("refs/heads/") {
        (false, branch.to_string())
    } else if let Some(tag) = ref_name.strip_prefix("refs/tags/") {
        (true, tag.to_string())
    } else {
        warn!("unknown ref format: {ref_name}");
        return msg(format!("unknown ref: {ref_name}"), None).into_response();
    };
    info!(repo = %repo.full_name, r = %short_ref, tag = is_tag, "push");

    let deployment_config =
        match state
            .config
            .get_deployment(&repo.name, Some(&repo.full_name), &short_ref, is_tag)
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

    let key = AppState::key(&repo.name, &short_ref);

    // Cancel any superseded build for the same repo/ref key.
    let mut vars = HashMap::new();
    vars.insert("REPO_NAME".to_string(), repo.name.clone());
    vars.insert("REPO_FULL_NAME".to_string(), repo.full_name.clone());
    vars.insert("BRANCH_NAME".to_string(), short_ref.clone());
    if let Some(sha) = payload.after {
        vars.insert("COMMIT_SHA".to_string(), sha);
    }
    if is_tag {
        vars.insert("TAG_NAME".to_string(), short_ref.clone());
        let version = short_ref.strip_prefix('v').unwrap_or(&short_ref);
        vars.insert("VERSION".to_string(), version.to_string());
    }

    let secret_envs = state.config.secret_env_vars();
    let cancel = Arc::new(Mutex::new(false));
    let pgid = Arc::new(AtomicI32::new(0));
    let cancel_task = cancel.clone();
    let pgid_task = pgid.clone();
    let state_task = state.clone();
    let key_task = key.clone();

    {
        let mut active = state.active.write().await;
        if let Some(existing) = active.remove(&key) {
            warn!("cancelling in-flight build for {key} (superseded)");
            existing.cancel().await;
            existing.kill_tree();
            existing.handle.abort();
        }
        let handle = tokio::spawn(async move {
            let result = execute_deployment(
                deployment_config,
                vars,
                cancel_task.clone(),
                pgid_task,
                &secret_envs,
            )
            .await;
            let mut active = state_task.active.write().await;
            if active
                .get(&key_task)
                .is_some_and(|entry| Arc::ptr_eq(&entry.cancel, &cancel_task))
            {
                active.remove(&key_task);
            }
            match result {
                Ok(()) => info!("build finished for {key_task}"),
                Err(e) => error!("build failed for {key_task}: {e}"),
            }
        });
        active.insert(key.clone(), DeploymentState::new(handle, cancel, pgid));
    }

    info!("build started for {key}");
    msg(format!("build started for {key}"), Some(key)).into_response()
}

async fn handle_workflow_job(state: &AppState, payload: WebhookPayload) -> Json<WebhookResponse> {
    let Some(job) = payload.workflow_job else {
        return msg("workflow_job: missing payload", None);
    };
    let action = payload.action.as_deref().unwrap_or("");
    let now = now_epoch_s();

    match action {
        "queued" => {
            let Some(repo) = payload.repository else {
                return msg("workflow_job: missing repository", None);
            };
            let queued = QueuedJob {
                job_id: job.id,
                run_id: job.run_id,
                repo_name: repo.name,
                repo_full_name: repo.full_name,
                head_branch: job.head_branch,
                head_sha: job.head_sha,
                job_name: job.name,
                labels: job.labels,
                queued_at_s: now,
                run_verified: false,
            };
            let outcome = verify_and_enqueue_job(state, queued, now).await;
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
                EnqueueOutcome::Ignored(reason) => msg(format!("ignored: {reason}"), None),
            }
        }
        "in_progress" => {
            let (repo_name, repo_full_name) = match payload.repository {
                Some(r) => (r.name, r.full_name),
                None => (String::new(), String::new()),
            };
            let actual_job = QueuedJob {
                job_id: job.id,
                run_id: job.run_id,
                repo_name,
                repo_full_name,
                head_branch: job.head_branch,
                head_sha: job.head_sha,
                job_name: job.name,
                labels: job.labels,
                queued_at_s: now,
                run_verified: true,
            };
            let (displaced, drained) = state.pools.lock().await.on_webhook_job_in_progress(
                actual_job,
                job.runner_name.as_deref(),
                now,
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
            state.pools.lock().await.on_webhook_job_completed(job.id);
            msg(format!("completed job {}", job.id), None)
        }
        other => msg(format!("workflow_job {other} noted"), None),
    }
}

async fn handle_workflow_run(state: &AppState, payload: WebhookPayload) -> Json<WebhookResponse> {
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
            let now = now_epoch_s();
            let drained = state.pools.lock().await.on_run_completed(run.id, now);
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
    let Some(expected) = &state.admin_token else {
        return false;
    };
    let Some(auth) = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    else {
        return false;
    };
    let auth_digest = Sha256::digest(auth.as_bytes());
    let expected_digest = Sha256::digest(expected.as_bytes());
    auth_digest.ct_eq(&expected_digest).into()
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
    if state.pools.lock().await.pause_pool(&pool_name, reason) {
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
    let now = now_epoch_s();
    let drained = state.pools.lock().await.resume_pool(&pool_name, now);
    match drained {
        Some(jobs) => {
            for next in jobs {
                spawn_claimed_job(state.clone(), next);
            }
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
    mut queued: QueuedJob,
    now: u64,
) -> EnqueueOutcome {
    if state.config.runner.verify_same_repo_run {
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
            return EnqueueOutcome::Ignored("github client missing for run verification");
        };
        match gh
            .get_run_trust(&queued.repo_full_name, queued.run_id)
            .await
        {
            Ok(trust) => {
                if !state.config.runner.allows_verified_run(
                    &queued.repo_full_name,
                    queued.head_branch.as_deref(),
                    &trust,
                ) {
                    warn!(
                        job_id = queued.job_id,
                        run_id = queued.run_id,
                        repo = %queued.repo_full_name,
                        event = %trust.event,
                        same_repo = trust.same_repo,
                        branch = ?queued.head_branch,
                        "rejected job by same-repo run verification"
                    );
                    return EnqueueOutcome::Ignored("rejected by same-repo run verification");
                }
                queued.run_verified = true;
            }
            Err(e) => {
                warn!(
                    job_id = queued.job_id,
                    run_id = queued.run_id,
                    repo = %queued.repo_full_name,
                    "failed to verify parent workflow_run (fail-closed): {e}"
                );
                return EnqueueOutcome::Ignored("failed to verify parent workflow_run");
            }
        }
    }
    state.pools.lock().await.on_job_queued(queued, now)
}

pub fn spawn_claimed_job(state: AppState, claimed: ClaimedJob) {
    tokio::spawn(async move {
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
            .or_else(|| state.config.runner.org.clone())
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

        if claimed.pool.jit {
            let Some(gh) = state.github.clone() else {
                error!(
                    pool = %claimed.pool.name,
                    "pool has jit=true but [github] is not configured"
                );
                let now = now_epoch_s();
                let drained = state
                    .pools
                    .lock()
                    .await
                    .on_job_finished(claimed.job.job_id, now);
                for next in drained {
                    spawn_claimed_job(state.clone(), next);
                }
                return;
            };
            let org = repo_org.clone();
            let minted_id = Arc::new(Mutex::new(None::<u64>));
            let minted_id_for_cb = minted_id.clone();
            let state_for_cb = state.clone();
            let gh_for_cb = gh.clone();
            let org_for_cb = org.clone();
            let pool_for_cb = claimed.pool.clone();
            let slot_for_cb = claimed.slot;
            let job_id_for_cb = claimed.job.job_id;

            let secret_envs = state.config.secret_env_vars();
            let res = execute_jit_launcher(
                &claimed.pool.working_dir,
                &claimed.pool.command,
                &vars,
                &secret_envs,
                &claimed.pool.ready_marker,
                Duration::from_secs(claimed.pool.ready_timeout_seconds),
                move || async move {
                    // Verify the job was not already completed/cancelled while the sandbox booted.
                    if !state_for_cb
                        .pools
                        .lock()
                        .await
                        .is_job_active_for_jit(job_id_for_cb)
                    {
                        info!(
                            job_id = job_id_for_cb,
                            "job finished during sandbox boot; aborting"
                        );
                        return Ok(None);
                    }
                    let name =
                        gh_for_cb.runner_name_for(&pool_for_cb.name, slot_for_cb, now_epoch_s());
                    let labels = pool_for_cb.jit_labels();
                    let reg = gh_for_cb
                        .generate_jit_config(&org_for_cb, &name, &labels, &pool_for_cb.work_folder)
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
                        .bind_runner_name(job_id_for_cb, reg.runner_name.clone());
                    *minted_id_for_cb.lock().await = Some(reg.runner_id);
                    Ok(Some(reg.encoded_jit_config))
                },
            )
            .await;

            match res {
                Ok(verdict) => {
                    if !verdict.clean {
                        let reason = format!(
                            "sandbox NOT CLEAN (exit {:?}); paused fail-closed until resumed",
                            verdict.exit_code
                        );
                        error!(pool = %claimed.pool.name, "{reason}");
                        state
                            .pools
                            .lock()
                            .await
                            .pause_pool(&claimed.pool.name, reason);
                    } else if verdict.runner_outdated {
                        let reason =
                            "runner binary outdated (exit 7); paused until image/runner updated"
                                .to_string();
                        error!(pool = %claimed.pool.name, "{reason}");
                        state
                            .pools
                            .lock()
                            .await
                            .pause_pool(&claimed.pool.name, reason);
                    } else if !verdict.reached_ready && !verdict.aborted {
                        warn!(
                            pool = %claimed.pool.name,
                            slot = claimed.slot,
                            job_id = claimed.job.job_id,
                            exit = ?verdict.exit_code,
                            "jit launcher failed preflight before READY"
                        );
                        if let Some(reason) = state
                            .pools
                            .lock()
                            .await
                            .record_preflight_failure(&claimed.pool.name, verdict.exit_code)
                        {
                            error!(pool = %claimed.pool.name, "{reason}");
                        }
                    } else {
                        if verdict.reached_ready {
                            state
                                .pools
                                .lock()
                                .await
                                .record_preflight_ok(&claimed.pool.name);
                        }
                        info!(
                            pool = %claimed.pool.name,
                            slot = claimed.slot,
                            job_id = claimed.job.job_id,
                            exit = ?verdict.exit_code,
                            reached_ready = verdict.reached_ready,
                            aborted = verdict.aborted,
                            "jit launcher finished CLEAN"
                        );
                    }
                }
                Err(e) => {
                    error!(
                        pool = %claimed.pool.name,
                        slot = claimed.slot,
                        job_id = claimed.job.job_id,
                        "jit launcher error: {e}"
                    );
                }
            }
            let rid = *minted_id.lock().await;
            if let Some(rid) = rid {
                let _ = gh.delete_runner_if_offline(&org, rid).await;
            }
        } else {
            let secret_envs = state.config.secret_env_vars();
            let res = execute_pool_command(
                &claimed.pool.working_dir,
                &claimed.pool.command,
                &vars,
                &secret_envs,
            )
            .await;
            match res {
                Ok(()) => info!(
                    pool = %claimed.pool.name,
                    slot = claimed.slot,
                    job_id = claimed.job.job_id,
                    "pool launcher finished"
                ),
                Err(e) => error!(
                    pool = %claimed.pool.name,
                    slot = claimed.slot,
                    job_id = claimed.job.job_id,
                    "pool launcher failed: {e}"
                ),
            }
        }

        // Ensure slot is released even if the `workflow_job` completed webhook was missed.
        let now = now_epoch_s();
        let drained = state.pools.lock().await.on_slot_finished(
            &claimed.pool.name,
            claimed.slot,
            claimed.job.job_id,
            now,
        );
        for next in drained {
            spawn_claimed_job(state.clone(), next);
        }
    });
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    use hmac::{Hmac, Mac};
    use sha2::Sha256;
    use tokio::net::TcpListener;

    use crate::config::WebhookConfig;
    use crate::routes::create_router;
    use crate::state::AppState;

    type HmacSha256 = Hmac<Sha256>;

    fn sign_sha256(secret: &str, body: &[u8]) -> String {
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(body);
        format!("sha256={}", hex::encode(mac.finalize().into_bytes()))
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
        toml::from_str(&raw).unwrap()
    }

    #[tokio::test]
    async fn admin_endpoints_fail_closed_when_token_unset() {
        let base = spawn_test_server(sample_config(None), "webhook-secret-1234567890", None).await;
        let client = reqwest::Client::new();

        // /health remains reachable as liveness probe
        let health = client.get(format!("{base}/health")).send().await.unwrap();
        assert_eq!(health.status(), reqwest::StatusCode::OK);

        // /state and /pools/*/pause|resume must fail closed (401)
        let st = client.get(format!("{base}/state")).send().await.unwrap();
        assert_eq!(st.status(), reqwest::StatusCode::UNAUTHORIZED);

        let pause = client
            .post(format!("{base}/pools/linux/pause"))
            .send()
            .await
            .unwrap();
        assert_eq!(pause.status(), reqwest::StatusCode::UNAUTHORIZED);

        let resume = client
            .post(format!("{base}/pools/linux/resume"))
            .send()
            .await
            .unwrap();
        assert_eq!(resume.status(), reqwest::StatusCode::UNAUTHORIZED);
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
    async fn webhook_enforces_hmac_and_writes_v1_spool() {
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
