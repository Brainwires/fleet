// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! HTTP server, warm-slot expiry ticker, and conditional-ETag queue reconciler.

use std::net::SocketAddr;
use std::path::Path;
use std::time::Duration;

use anyhow::Result;
use tokio::net::TcpListener;
use tokio::signal;
use tower_http::trace::TraceLayer;
use tracing::{info, warn};

use crate::config::WebhookConfig;
use crate::github::GitHubClient;
use crate::handlers::{spawn_claimed_job, verify_and_enqueue_job};
use crate::pool::EnqueueOutcome;
use crate::routes::create_router;
use crate::state::{now_epoch_s, AppState};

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
        let addr: SocketAddr = format!("{}:{}", self.bind, self.port).parse()?;
        info!(
            "fleet-hookd ({}) starting on {addr}",
            self.config.runner.host_id
        );
        for (repo, rc) in &self.config.repos {
            for (r, d) in &rc.deployments {
                info!("  deploy {repo}/{r} -> {:?}", d.working_dir);
            }
        }
        for p in &self.config.pools {
            info!(
                "  pool {} (slots={}, jit={}, labels={:?})",
                p.name, p.slots, p.jit, p.labels
            );
        }

        let github = match &self.config.github {
            Some(gh_cfg) => Some(GitHubClient::from_config(gh_cfg)?),
            None => None,
        };

        if self.admin_token.is_none() {
            warn!(
                "FLEET_HOOKD_ADMIN_TOKEN / FLEET_HOOKD_ADMIN_TOKEN_FILE is unset; GET /state and POST /pools/{{name}}/pause|resume will reject all requests (fail-closed)"
            );
        }

        let state = AppState::new(self.config, self.secret, github, self.admin_token);

        // Lightweight local timer to expire warm-slot reservations and drain queued jobs
        // when no webhook arrives after a warm hold elapses.
        let sweeper_state = state.clone();
        let sweeper = tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(5));
            loop {
                tick.tick().await;
                let now = now_epoch_s();
                let drained = sweeper_state.pools.lock().await.drain_pending(now);
                for next in drained {
                    spawn_claimed_job(sweeper_state.clone(), next);
                }
            }
        });

        // Startup + periodic conditional-ETag safety-net reconciliation so a missed
        // webhook during a restart never leaves a queued job stranded.
        let reconciler = state.github.clone().and_then(|gh| {
            let gh_cfg = state.config.github.as_ref()?;
            if gh_cfg.reconcile_seconds == 0 || gh_cfg.reconcile_repos.is_empty() {
                return None;
            }
            let repos = gh_cfg.reconcile_repos.clone();
            let interval = Duration::from_secs(gh_cfg.reconcile_seconds);
            let rec_state = state.clone();
            Some(tokio::spawn(async move {
                let mut tick = tokio::time::interval(interval);
                loop {
                    tick.tick().await;
                    match gh.reconcile_queued_jobs(&repos).await {
                        Ok(jobs) => {
                            let now = now_epoch_s();
                            for job in jobs {
                                let outcome = verify_and_enqueue_job(&rec_state, job, now).await;
                                if let EnqueueOutcome::Claimed(claimed) = outcome {
                                    info!(
                                        pool = %claimed.pool.name,
                                        slot = claimed.slot,
                                        job_id = claimed.job.job_id,
                                        "reconcile claimed missed queued job"
                                    );
                                    spawn_claimed_job(rec_state.clone(), *claimed);
                                }
                            }
                        }
                        Err(e) => warn!("reconcile scan failed: {e}"),
                    }
                }
            }))
        });

        let app = create_router(state).layer(TraceLayer::new_for_http());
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

        sweeper.abort();
        if let Some(r) = reconciler {
            r.abort();
        }
        info!("shutdown complete");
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
