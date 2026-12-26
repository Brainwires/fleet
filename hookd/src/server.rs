// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! HTTP server, warm-slot expiry ticker, conditional-ETag queue reconciler,
//! and graceful shutdown lifecycle (`Serving -> Draining -> Stopped`).

use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::Path;
use std::time::Duration;

use anyhow::Result;
use tokio::net::TcpListener;
use tokio::signal;
use tower_http::trace::TraceLayer;
use tracing::{info, warn};

use crate::config::WebhookConfig;
use crate::executor::kill_process_tree;
use crate::github::GitHubClient;
use crate::handlers::{spawn_claimed_job, verify_and_enqueue_job};
use crate::pool::EnqueueOutcome;
use crate::routes::create_router;
use crate::state::{AppState, ChildProcessState, Tick};

/// Explicit daemon lifecycle state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DaemonPhase {
    Serving,
    Draining,
    Stopped,
}

pub struct DaemonServer {
    config: WebhookConfig,
    secret: String,
    admin_token: Option<String>,
    bind: String,
    port: u16,
}

impl DaemonServer {
    pub fn new(
        config_path: &Path,
        secret: String,
        admin_token: Option<String>,
        bind: Option<String>,
        port: Option<u16>,
    ) -> Result<Self> {
        let config = WebhookConfig::load(config_path)?;
        let bind = bind.unwrap_or_else(|| config.server.bind.clone());
        let port = port.unwrap_or(config.server.port);
        Ok(Self {
            config,
            secret,
            admin_token,
            bind,
            port,
        })
    }

    pub async fn run(self) -> Result<()> {
        let mut phase = DaemonPhase::Serving;
        let addr: SocketAddr = format!("{}:{}", self.bind, self.port).parse()?;
        info!(
            "fleet-hookd ({}) starting on {addr} (phase={phase:?})",
            self.config.runner.host_id
        );
        for (repo, rc) in &self.config.repos {
            for (r, d) in &rc.deployments {
                info!("  deploy {repo}/{r} -> {:?}", d.working_dir);
            }
        }
        for p in &self.config.pools {
            info!(
                "  pool {} (slots={}, mode={:?}, labels={:?})",
                p.name,
                p.slot_count(),
                p.mode(),
                p.labels
            );
        }

        let github = match &self.config.github {
            Some(gh_cfg) => Some(GitHubClient::from_config(gh_cfg)?),
            None => None,
        };

        let state = AppState::new(self.config, self.secret, github, self.admin_token);
        if !state.admin_auth.is_enabled() {
            warn!(
                "FLEET_HOOKD_ADMIN_TOKEN / FLEET_HOOKD_ADMIN_TOKEN_FILE is unset or empty; GET /state and POST /pools/{{name}}/pause|resume will reject all requests (fail-closed)"
            );
        }

        // Lightweight local timer to expire warm-slot reservations and drain queued jobs
        // when no webhook arrives after a warm hold elapses.
        let sweeper_state = state.clone();
        let sweeper = tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(5));
            loop {
                tick.tick().await;
                let drained = sweeper_state.pools.lock().await.drain_pending(Tick::now());
                for next in drained {
                    spawn_claimed_job(sweeper_state.clone(), next);
                }
            }
        });

        // Startup + periodic + resume-triggered conditional-ETag safety-net reconciliation
        // so missed webhooks or jobs queued during a pool pause never stay stranded.
        let reconciler = state.github.clone().and_then(|gh| {
            let gh_cfg = state.config.github.as_ref()?;
            let interval = gh_cfg.reconcile_interval()?;
            let repos = gh_cfg.reconcile_repos.clone();
            let rec_state = state.clone();
            let wake_notify = state.reconcile_notify.clone();
            Some(tokio::spawn(async move {
                let mut tick = tokio::time::interval(interval);
                loop {
                    tokio::select! {
                        _ = tick.tick() => {}
                        _ = wake_notify.notified() => {
                            info!("reconciler woken immediately by pool resume");
                        }
                    }
                    match gh.reconcile_queued_jobs_staged(&repos).await {
                        Ok(mut batch) => {
                            let now = Tick::now();
                            let mut failed_repos: HashSet<String> = HashSet::new();
                            for job in batch.jobs {
                                let repo = job.repo_full_name.clone();
                                match verify_and_enqueue_job(&rec_state, job, now).await {
                                    EnqueueOutcome::Claimed(claimed) => {
                                        info!(
                                            pool = %claimed.pool.name,
                                            slot = claimed.slot,
                                            job_id = claimed.job.job_id,
                                            "reconcile claimed missed queued job"
                                        );
                                        spawn_claimed_job(rec_state.clone(), *claimed);
                                    }
                                    EnqueueOutcome::VerificationFailed(_) => {
                                        failed_repos.insert(repo);
                                    }
                                    EnqueueOutcome::Queued { .. } | EnqueueOutcome::Ignored(_) => {}
                                }
                            }
                            for repo in failed_repos {
                                batch.pending_etags.drop_repo(&repo);
                            }
                            gh.commit_etags(batch.pending_etags).await;
                        }
                        Err(e) => warn!("reconcile scan failed: {e}"),
                    }
                }
            }))
        });

        let app = create_router(state.clone()).layer(TraceLayer::new_for_http());
        let listener = TcpListener::bind(addr).await?;
        info!(
            "listening on http://{addr} (POST /webhook, POST /github/hooks, GET /health, GET /state)"
        );
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(shutdown_signal())
        .await?;

        phase = DaemonPhase::Draining;
        info!("entering shutdown phase={phase:?}");

        sweeper.abort();
        if let Some(r) = reconciler {
            r.abort();
        }

        // Cancel & kill all active push/tag deployments cleanly.
        let deployments: Vec<_> = {
            let mut active = state.active.write().await;
            active.drain().collect()
        };
        for (key, dep) in deployments {
            warn!("draining active deployment {key} on shutdown");
            dep.cancel_and_kill();
        }

        // Clean up tracked runner job tasks: kill lingering child process trees and
        // best-effort delete any offline minted JIT runners so GitHub doesn't retain ghosts.
        let tracked_jobs: Vec<_> = {
            let mut tasks = state.job_tasks.lock().await;
            tasks.drain().collect()
        };
        if !tracked_jobs.is_empty() {
            info!(
                count = tracked_jobs.len(),
                "draining tracked job launcher tasks on shutdown"
            );
            for (_id, tracked) in tracked_jobs {
                let pgid = {
                    let mut st = tracked.proc_state.lock().unwrap_or_else(|e| e.into_inner());
                    let prev = *st;
                    *st = ChildProcessState::Cancelled;
                    match prev {
                        ChildProcessState::Running { pgid } => Some(pgid),
                        ChildProcessState::SpawningOrIdle | ChildProcessState::Cancelled => None,
                    }
                };
                if let Some(pgid) = pgid {
                    kill_process_tree(pgid);
                }
                tracked.handle.abort();
                if let (Some(gh), Some((org, rid))) =
                    (&state.github, tracked.minted_runner.lock().await.take())
                {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(5),
                        gh.delete_runner_if_offline(&org, rid),
                    )
                    .await;
                }
            }
        }

        phase = DaemonPhase::Stopped;
        info!("shutdown complete (phase={phase:?})");
        Ok(())
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        signal::ctrl_c().await.expect("install Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        signal::unix::signal(signal::unix::SignalKind::terminate())
            .expect("install SIGTERM handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => info!("Ctrl+C — shutting down"),
        _ = terminate => info!("SIGTERM — shutting down"),
    }
}
