// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! Shared application state for `fleet-hookd`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::{Mutex, Notify, RwLock};
use tokio::task::JoinHandle;

use crate::config::WebhookConfig;
use crate::executor::kill_process_tree;
use crate::github::GitHubClient;
use crate::pool::PoolManager;
use crate::spool::WebhookSpool;

/// Paired monotonic and wall-clock timestamps captured together so relative TTLs/holds
/// are immune to NTP jumps while serialized API responses keep Unix epoch seconds.
#[derive(Debug, Clone, Copy)]
pub struct Tick {
    pub mono: Instant,
    pub epoch_s: u64,
}

impl Tick {
    pub fn now() -> Self {
        Self {
            mono: Instant::now(),
            epoch_s: now_epoch_s(),
        }
    }

    #[cfg(test)]
    pub fn synthetic(base: Instant, secs: u64) -> Self {
        Self {
            mono: base + std::time::Duration::from_secs(secs),
            epoch_s: secs,
        }
    }
}

/// Non-empty trimmed secret value (rejects empty/whitespace strings at construction).
#[derive(Clone)]
pub struct NonEmptySecret(Arc<String>);

impl NonEmptySecret {
    pub fn new(raw: impl Into<String>) -> Option<Self> {
        let trimmed = raw.into().trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(Self(Arc::new(trimmed)))
        }
    }

    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }
}

impl std::fmt::Debug for NonEmptySecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("NonEmptySecret(<redacted>)")
    }
}

/// Explicit admin endpoint authentication mode (fail-closed when unset or empty).
#[derive(Clone, Debug)]
pub enum AdminAuth {
    DisabledFailClosed,
    BearerToken(NonEmptySecret),
}

impl AdminAuth {
    pub fn from_option(token: Option<String>) -> Self {
        match token.and_then(NonEmptySecret::new) {
            Some(secret) => Self::BearerToken(secret),
            None => Self::DisabledFailClosed,
        }
    }

    pub fn is_enabled(&self) -> bool {
        matches!(self, Self::BearerToken(_))
    }

    pub fn authorize_bearer(&self, auth_header: Option<&str>) -> bool {
        let Self::BearerToken(expected) = self else {
            return false;
        };
        let Some(provided) = auth_header.and_then(|v| v.strip_prefix("Bearer ")) else {
            return false;
        };
        let auth_digest = Sha256::digest(provided.as_bytes());
        let expected_digest = Sha256::digest(expected.as_str().as_bytes());
        auth_digest.ct_eq(&expected_digest).into()
    }
}

/// Atomic child-process lifecycle state for push/tag deployments and tracked launchers.
/// Checked and updated under a single `std::sync::Mutex` around `spawn()` so cancellation
/// can never race between checking cancel state and storing the child PGID.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChildProcessState {
    SpawningOrIdle,
    Running { pgid: i32 },
    Cancelled,
}

/// Explicit outcome of a push/tag deployment execution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeploymentOutcome {
    Succeeded,
    Cancelled,
    Failed(String),
}

/// Handle for a spawned runner job task tracked for graceful shutdown.
pub struct TrackedJobHandle {
    pub handle: JoinHandle<()>,
    pub proc_state: Arc<std::sync::Mutex<ChildProcessState>>,
    pub minted_runner: Arc<Mutex<Option<(String, u64)>>>,
}

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<WebhookConfig>,
    pub secret: Arc<String>,
    /// Admin bearer authentication (`FLEET_HOOKD_ADMIN_TOKEN`) protecting `/state` and pause/resume.
    pub admin_auth: AdminAuth,
    pub started_at: Instant,
    /// In-flight push/tag builds keyed by "repo/ref".
    pub active: Arc<RwLock<HashMap<String, DeploymentState>>>,
    next_deploy_id: Arc<AtomicU64>,
    /// Local GitHub Actions runner pool scheduler.
    pub pools: Arc<Mutex<PoolManager>>,
    /// Optional GitHub client for JIT runner minting and ETag queue reconciliation.
    pub github: Option<Arc<GitHubClient>>,
    /// Optional JSONL spool for Fleet.
    pub spool: Option<Arc<WebhookSpool>>,
    /// Wakes the periodic reconciler immediately (e.g. when an operator resumes a paused pool).
    pub reconcile_notify: Arc<Notify>,
    /// Tracked in-flight runner job tasks for graceful drain/cleanup on shutdown.
    pub job_tasks: Arc<Mutex<HashMap<u64, TrackedJobHandle>>>,
    next_job_task_id: Arc<AtomicU64>,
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
            .map(|p| Arc::new(WebhookSpool::new(p, config.server.spool_rotation())));
        let pools = PoolManager::new(config.runner.clone(), config.pools.clone());
        Self {
            config: Arc::new(config),
            secret: Arc::new(secret),
            admin_auth: AdminAuth::from_option(admin_token),
            started_at: Instant::now(),
            active: Arc::new(RwLock::new(HashMap::new())),
            next_deploy_id: Arc::new(AtomicU64::new(1)),
            pools: Arc::new(Mutex::new(pools)),
            github,
            spool,
            reconcile_notify: Arc::new(Notify::new()),
            job_tasks: Arc::new(Mutex::new(HashMap::new())),
            next_job_task_id: Arc::new(AtomicU64::new(1)),
        }
    }

    pub fn key(repo: &str, ref_name: &str) -> String {
        format!("{repo}/{ref_name}")
    }

    pub fn next_deploy_id(&self) -> u64 {
        self.next_deploy_id.fetch_add(1, Ordering::Relaxed)
    }

    pub fn next_job_task_id(&self) -> u64 {
        self.next_job_task_id.fetch_add(1, Ordering::Relaxed)
    }

    pub fn uptime_s(&self, now: Instant) -> u64 {
        now.saturating_duration_since(self.started_at).as_secs()
    }
}

pub fn now_epoch_s() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// A running push/tag deployment task with monotonic ID and atomic child-process state.
pub struct DeploymentState {
    pub deploy_id: u64,
    pub handle: JoinHandle<()>,
    pub proc_state: Arc<std::sync::Mutex<ChildProcessState>>,
}

impl DeploymentState {
    pub fn new(
        deploy_id: u64,
        handle: JoinHandle<()>,
        proc_state: Arc<std::sync::Mutex<ChildProcessState>>,
    ) -> Self {
        Self {
            deploy_id,
            handle,
            proc_state,
        }
    }

    /// Atomically mark cancelled, kill any running child process group, and abort the task.
    /// Synchronous so callers never hold an async lock across `.await`.
    pub fn cancel_and_kill(&self) {
        let pgid = {
            let mut st = self.proc_state.lock().unwrap_or_else(|e| e.into_inner());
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
        self.handle.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admin_auth_rejects_empty_and_whitespace_tokens() {
        assert!(NonEmptySecret::new("").is_none());
        assert!(NonEmptySecret::new("   \t\n").is_none());

        let empty = AdminAuth::from_option(Some(String::new()));
        assert!(!empty.is_enabled());
        assert!(!empty.authorize_bearer(Some("Bearer ")));
        assert!(!empty.authorize_bearer(None));

        let whitespace = AdminAuth::from_option(Some("   ".to_string()));
        assert!(!whitespace.is_enabled());
        assert!(!whitespace.authorize_bearer(Some("Bearer    ")));

        let valid = AdminAuth::from_option(Some("  secret-token  ".to_string()));
        assert!(valid.is_enabled());
        assert!(valid.authorize_bearer(Some("Bearer secret-token")));
        assert!(!valid.authorize_bearer(Some("Bearer wrong-token")));
        assert!(!valid.authorize_bearer(Some("Basic secret-token")));
    }
}
