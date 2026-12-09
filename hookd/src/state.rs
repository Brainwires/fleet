// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! Shared application state for `fleet-hookd`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use tokio::sync::{Mutex, RwLock};
use tokio::task::JoinHandle;

use crate::config::WebhookConfig;
use crate::executor::kill_process_tree;
use crate::github::GitHubClient;
use crate::pool::PoolManager;
use crate::spool::WebhookSpool;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<WebhookConfig>,
    pub secret: Arc<String>,
    /// Optional admin bearer token (`FLEET_HOOKD_ADMIN_TOKEN`) protecting pause/resume endpoints.
    pub admin_token: Option<Arc<String>>,
    pub started_at_s: u64,
    /// In-flight push/tag builds keyed by "repo/ref".
    pub active: Arc<RwLock<HashMap<String, DeploymentState>>>,
    /// Local GitHub Actions runner pool scheduler.
    pub pools: Arc<Mutex<PoolManager>>,
    /// Optional GitHub client for JIT runner minting and ETag queue reconciliation.
    pub github: Option<Arc<GitHubClient>>,
    /// Optional JSONL spool for Fleet.
    pub spool: Option<Arc<WebhookSpool>>,
}

impl AppState {
    pub fn new(
        config: WebhookConfig,
        secret: String,
        github: Option<Arc<GitHubClient>>,
        admin_token: Option<String>,
    ) -> Self {
        let spool = config
            .server
            .spool_file
            .clone()
            .map(|p| Arc::new(WebhookSpool::new(p, config.server.spool_max_bytes)));
        let pools = PoolManager::new(config.runner.clone(), config.pools.clone());
        Self {
            config: Arc::new(config),
            secret: Arc::new(secret),
            admin_token: admin_token.map(Arc::new),
            started_at_s: now_epoch_s(),
            active: Arc::new(RwLock::new(HashMap::new())),
            pools: Arc::new(Mutex::new(pools)),
            github,
            spool,
        }
    }

    pub fn key(repo: &str, ref_name: &str) -> String {
        format!("{repo}/{ref_name}")
    }
}

pub fn now_epoch_s() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// A running push/tag deployment task, its cancel flag, and child PID/PGID.
pub struct DeploymentState {
    pub handle: JoinHandle<()>,
    pub cancel: Arc<Mutex<bool>>,
    pub pgid: Arc<AtomicI32>,
}

impl DeploymentState {
    pub fn new(handle: JoinHandle<()>, cancel: Arc<Mutex<bool>>, pgid: Arc<AtomicI32>) -> Self {
        Self {
            handle,
            cancel,
            pgid,
        }
    }

    pub async fn cancel(&self) {
        *self.cancel.lock().await = true;
    }

    pub fn kill_tree(&self) {
        kill_process_tree(self.pgid.load(Ordering::SeqCst));
    }
}
