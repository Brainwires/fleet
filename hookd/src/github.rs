// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! GitHub App authentication, ephemeral JIT runner minting, and conditional-ETag
//! queue reconciliation for `fleet-hookd`.
//!
//! Security & state-machine properties:
//! - Prefers a GitHub App installation token (independent 5,000+/hr rate limit,
//!   auto-refreshed 10 min before GitHub's returned `expires_at` and on 401 with
//!   stampede protection via `rejected_token`).
//! - Per-organization `QuotaStatus` (`Unknown | Available | BackedOff`) backed by
//!   monotonic `Instant` so one org's rate limit never poisons or clears another org.
//! - Two-phase `PendingEtagBatch` so partial/errored scans never poison ETags, plus
//!   cached `in_progress` run tracking so `304` on `/actions/runs?status=in_progress`
//!   never masks newly queued Stage-2 jobs.
//! - Neither private keys, JWTs, tokens, nor `encoded_jit_config` are ever logged.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use base64::Engine as _;
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use reqwest::header::{ACCEPT, AUTHORIZATION, ETAG, IF_NONE_MATCH, USER_AGENT};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, RwLock};
use tracing::{debug, warn};

use crate::config::{GitHubConfig, RunTrust};
use crate::pool::UnverifiedJob;
use crate::state::now_epoch_s;

const API_VERSION_HEADER: &str = "X-GitHub-Api-Version";
const API_VERSION: &str = "2022-11-28";
const UA: &str = "fleet-hookd/0.2";
/// Refresh cached installation tokens this many seconds before GitHub's expiry.
const REFRESH_MARGIN: Duration = Duration::from_secs(600);
/// Cache verified workflow run trust metadata for 10 minutes per `run_id`.
const RUN_TRUST_TTL: Duration = Duration::from_secs(600);
/// Cap in-memory conditional ETag entries to prevent unbounded growth.
const MAX_ETAGS: usize = 2048;

/// Snapshot of the GitHub API rate-limit headers seen by this client (wire-compatible).
#[derive(Debug, Clone, Default, Serialize)]
pub struct RateLimitSnapshot {
    pub remaining: Option<u64>,
    pub limit: Option<u64>,
    pub reset_at_s: Option<u64>,
    pub limited_until_s: Option<u64>,
    pub is_limited: bool,
}

/// Explicit per-organization rate-limit quota state backed by monotonic `Instant`.
#[derive(Debug, Clone)]
enum QuotaStatus {
    Unknown,
    Available {
        remaining: Option<u64>,
        limit: Option<u64>,
        reset_at_s: Option<u64>,
    },
    BackedOff {
        until: Instant,
        until_epoch_s: u64,
        remaining: Option<u64>,
        limit: Option<u64>,
        reset_at_s: Option<u64>,
    },
}

impl QuotaStatus {
    fn snapshot(&self, now_mono: Instant) -> RateLimitSnapshot {
        match self {
            Self::Unknown => RateLimitSnapshot::default(),
            Self::Available {
                remaining,
                limit,
                reset_at_s,
            } => RateLimitSnapshot {
                remaining: *remaining,
                limit: *limit,
                reset_at_s: *reset_at_s,
                limited_until_s: None,
                is_limited: false,
            },
            Self::BackedOff {
                until,
                until_epoch_s,
                remaining,
                limit,
                reset_at_s,
            } => {
                let is_limited = now_mono < *until;
                RateLimitSnapshot {
                    remaining: *remaining,
                    limit: *limit,
                    reset_at_s: *reset_at_s,
                    limited_until_s: if is_limited {
                        Some(*until_epoch_s)
                    } else {
                        None
                    },
                    is_limited,
                }
            }
        }
    }

    fn limited_until_epoch(&self, now_mono: Instant) -> Option<u64> {
        match self {
            Self::BackedOff {
                until,
                until_epoch_s,
                ..
            } if now_mono < *until => Some(*until_epoch_s),
            _ => None,
        }
    }
}

/// Staged ETag updates grouped by repository. Committed only after a repo's entire scan
/// (and downstream verification) succeeds cleanly without rate-limit or 5xx errors.
#[derive(Debug, Default)]
pub struct PendingEtagBatch {
    per_repo: HashMap<String, Vec<(String, String)>>,
    in_progress_runs: HashMap<String, Vec<WorkflowRunSummary>>,
}

impl PendingEtagBatch {
    pub fn stage_etag(&mut self, repo: &str, url: String, etag: String) {
        self.per_repo
            .entry(repo.to_string())
            .or_default()
            .push((url, etag));
    }

    fn stage_in_progress_runs(&mut self, repo: &str, runs: Vec<WorkflowRunSummary>) {
        self.in_progress_runs.insert(repo.to_string(), runs);
    }

    /// Drop staged ETags for a single repo (e.g. when downstream `get_run_trust` failed).
    pub fn drop_repo(&mut self, repo: &str) {
        self.per_repo.remove(repo);
        self.in_progress_runs.remove(repo);
    }

    pub fn is_empty(&self) -> bool {
        self.per_repo.is_empty() && self.in_progress_runs.is_empty()
    }
}

/// Output of a staged reconciliation scan: discovered jobs plus uncommitted ETags.
pub struct ReconcileBatch {
    pub jobs: Vec<UnverifiedJob>,
    pub pending_etags: PendingEtagBatch,
}

/// Single-use JIT runner registration returned by GitHub.
/// Deliberately omits `Debug` printing of `encoded_jit_config` so secrets never hit logs.
pub struct JitRegistration {
    pub runner_id: u64,
    pub runner_name: String,
    pub encoded_jit_config: String,
}

/// Explicit installation token cache state.
enum TokenCache {
    Empty,
    Valid { token: String, expires_at: Instant },
}

enum AuthMode {
    App {
        app_id: u64,
        installation_id: u64,
        encoding_key: Arc<EncodingKey>,
        cached: RwLock<TokenCache>,
        refresh_lock: Mutex<()>,
    },
    StaticToken(String),
    Unconfigured,
}

impl AuthMode {
    fn can_refresh(&self) -> bool {
        matches!(self, Self::App { .. })
    }
}

struct OrgAuthEntry {
    auth: AuthMode,
    runner_group_id: u64,
    quota: Mutex<QuotaStatus>,
}

#[derive(Serialize)]
struct AppJwtClaims {
    iat: u64,
    exp: u64,
    iss: String,
}

#[derive(Deserialize)]
struct AccessTokenResponse {
    token: String,
    #[serde(default)]
    expires_at: Option<String>,
}

#[derive(Serialize)]
struct JitRequest<'a> {
    name: &'a str,
    runner_group_id: u64,
    labels: &'a [String],
    work_folder: &'a str,
}

#[derive(Deserialize)]
struct JitResponse {
    runner: JitRunnerInfo,
    encoded_jit_config: String,
}

#[derive(Deserialize)]
struct JitRunnerInfo {
    id: u64,
    name: String,
}

#[derive(Deserialize)]
struct RunnerDetail {
    status: String,
    busy: bool,
}

#[derive(Deserialize)]
struct WorkflowRunsResponse {
    workflow_runs: Vec<WorkflowRunSummary>,
}

#[derive(Debug, Clone, Deserialize)]
struct RepoRef {
    full_name: String,
    #[serde(default)]
    default_branch: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct WorkflowRunSummary {
    id: u64,
    #[serde(default)]
    event: Option<String>,
    head_branch: Option<String>,
    head_sha: Option<String>,
    #[serde(default)]
    head_repository: Option<RepoRef>,
    #[serde(default)]
    repository: Option<RepoRef>,
}

#[derive(Deserialize)]
struct WorkflowRunDetail {
    event: String,
    #[serde(default)]
    head_repository: Option<RepoRef>,
    #[serde(default)]
    repository: Option<RepoRef>,
}

#[derive(Deserialize)]
struct WorkflowJobsResponse {
    jobs: Vec<WorkflowJobSummary>,
}

#[derive(Deserialize)]
struct WorkflowJobSummary {
    id: u64,
    run_id: u64,
    name: String,
    status: String,
    #[serde(default)]
    labels: Vec<String>,
}

enum ConditionalGet<T> {
    Modified { data: T, etag: Option<String> },
    NotModified,
    RateLimited,
    Error(StatusCode),
}

pub struct GitHubClient {
    http: Client,
    api_url: String,
    auth: AuthMode,
    default_quota: Mutex<QuotaStatus>,
    org_auths: HashMap<String, OrgAuthEntry>,
    runner_group_id: u64,
    runner_name_prefix: String,
    etags: Mutex<HashMap<String, String>>,
    /// Cached `in_progress` runs per repo so `304 Not Modified` on
    /// `/actions/runs?status=in_progress` still polls `/runs/{id}/jobs` for newly
    /// queued Stage-2 jobs.
    cached_in_progress_runs: Mutex<HashMap<String, Vec<WorkflowRunSummary>>>,
    run_trust_cache: Mutex<HashMap<u64, (RunTrust, Instant)>>,
}

impl GitHubClient {
    /// Construct from `[github]` config and environment/key files.
    pub fn from_config(cfg: &GitHubConfig) -> Result<Arc<Self>> {
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()
            .context("building reqwest client")?;

        let needs_app_key = cfg.app_id.is_some()
            && (cfg.installation_id.is_some()
                || cfg.orgs.iter().any(|o| o.installation_id.is_some()));
        let shared_encoding_key = if needs_app_key {
            let pem = load_private_key(
                cfg.private_key_env.as_deref(),
                cfg.private_key_file.as_deref(),
            )?;
            Some(Arc::new(
                EncodingKey::from_rsa_pem(&pem)
                    .context("parsing GitHub App RSA private key PEM")?,
            ))
        } else {
            None
        };

        let mut org_auths = HashMap::new();
        for org_cfg in &cfg.orgs {
            let org_key = org_cfg.org.trim().to_ascii_lowercase();
            anyhow::ensure!(!org_key.is_empty(), "github.orgs[].org must not be empty");
            let org_auth = if let Some(installation_id) = org_cfg.installation_id {
                let app_id = cfg.app_id.ok_or_else(|| {
                    anyhow::anyhow!(
                        "github.orgs ({}) sets installation_id but github.app_id is unset",
                        org_cfg.org
                    )
                })?;
                let encoding_key = shared_encoding_key
                    .as_ref()
                    .expect("shared encoding key loaded when installation_id is set")
                    .clone();
                AuthMode::App {
                    app_id,
                    installation_id,
                    encoding_key,
                    cached: RwLock::new(TokenCache::Empty),
                    refresh_lock: Mutex::new(()),
                }
            } else {
                let token =
                    load_static_token(org_cfg.token_env.as_deref(), org_cfg.token_file.as_deref())
                        .with_context(|| format!("loading credentials for org {}", org_cfg.org))?;
                AuthMode::StaticToken(token)
            };
            org_auths.insert(
                org_key,
                OrgAuthEntry {
                    auth: org_auth,
                    runner_group_id: org_cfg.runner_group_id.unwrap_or(cfg.runner_group_id),
                    quota: Mutex::new(QuotaStatus::Unknown),
                },
            );
        }

        let auth = if let (Some(app_id), Some(installation_id)) = (cfg.app_id, cfg.installation_id)
        {
            let encoding_key = shared_encoding_key
                .as_ref()
                .expect("shared encoding key loaded when default installation_id is set")
                .clone();
            AuthMode::App {
                app_id,
                installation_id,
                encoding_key,
                cached: RwLock::new(TokenCache::Empty),
                refresh_lock: Mutex::new(()),
            }
        } else if cfg.token_env.is_some() || cfg.token_file.is_some() || org_auths.is_empty() {
            let token = load_static_token(cfg.token_env.as_deref(), cfg.token_file.as_deref())?;
            AuthMode::StaticToken(token)
        } else {
            AuthMode::Unconfigured
        };

        Ok(Arc::new(Self {
            http,
            api_url: cfg.api_url.trim_end_matches('/').to_string(),
            auth,
            default_quota: Mutex::new(QuotaStatus::Unknown),
            org_auths,
            runner_group_id: cfg.runner_group_id,
            runner_name_prefix: cfg.runner_name_prefix.clone(),
            etags: Mutex::new(HashMap::new()),
            cached_in_progress_runs: Mutex::new(HashMap::new()),
            run_trust_cache: Mutex::new(HashMap::new()),
        }))
    }

    fn resolve_org(&self, org: Option<&str>) -> (&AuthMode, u64, &Mutex<QuotaStatus>) {
        if let Some(o) = org {
            if let Some(entry) = self.org_auths.get(&o.to_ascii_lowercase()) {
                return (&entry.auth, entry.runner_group_id, &entry.quota);
            }
        }
        (&self.auth, self.runner_group_id, &self.default_quota)
    }

    /// Clear all cached conditional ETags and cached in-progress runs (e.g. when a paused
    /// pool resumes so stranded jobs behind `304 Not Modified` are fetched immediately).
    pub async fn clear_etags(&self) {
        self.etags.lock().await.clear();
        self.cached_in_progress_runs.lock().await.clear();
    }

    /// Commit a staged `PendingEtagBatch` after a clean reconciliation pass.
    pub async fn commit_etags(&self, batch: PendingEtagBatch) {
        if batch.is_empty() {
            return;
        }
        if !batch.per_repo.is_empty() {
            let mut map = self.etags.lock().await;
            for (_, entries) in batch.per_repo {
                for (url, etag) in entries {
                    if map.len() >= MAX_ETAGS {
                        map.clear();
                    }
                    map.insert(url, etag);
                }
            }
        }
        if !batch.in_progress_runs.is_empty() {
            let mut cached = self.cached_in_progress_runs.lock().await;
            for (repo, runs) in batch.in_progress_runs {
                if runs.is_empty() {
                    cached.remove(&repo);
                } else {
                    cached.insert(repo, runs);
                }
            }
        }
    }

    /// Rate-limit snapshot for a specific org (or default auth if `None`).
    #[cfg(test)]
    pub async fn rate_limit_snapshot_for(&self, org: Option<&str>) -> RateLimitSnapshot {
        let (_, _, quota) = self.resolve_org(org);
        let q = quota.lock().await;
        q.snapshot(Instant::now())
    }

    /// Aggregate GitHub API rate-limit status across all configured orgs for `/health` and `/state`.
    pub async fn rate_limit_snapshot(&self) -> RateLimitSnapshot {
        let now_mono = Instant::now();
        let mut snapshots = Vec::with_capacity(1 + self.org_auths.len());
        snapshots.push(self.default_quota.lock().await.snapshot(now_mono));
        for entry in self.org_auths.values() {
            snapshots.push(entry.quota.lock().await.snapshot(now_mono));
        }

        // Prefer reporting any limited org; otherwise report the most constrained known org.
        let mut best: Option<RateLimitSnapshot> = None;
        for snap in snapshots {
            let has_data = snap.is_limited
                || snap.remaining.is_some()
                || snap.limit.is_some()
                || snap.reset_at_s.is_some();
            if !has_data {
                continue;
            }
            best = match best {
                None => Some(snap),
                Some(cur) => {
                    if snap.is_limited && !cur.is_limited {
                        Some(snap)
                    } else if snap.is_limited && cur.is_limited {
                        // Report the furthest backoff expiry
                        if snap.limited_until_s > cur.limited_until_s {
                            Some(snap)
                        } else {
                            Some(cur)
                        }
                    } else if !cur.is_limited {
                        match (snap.remaining, cur.remaining) {
                            (Some(a), Some(b)) if a < b => Some(snap),
                            (Some(_), None) => Some(snap),
                            _ => Some(cur),
                        }
                    } else {
                        Some(cur)
                    }
                }
            };
        }
        best.unwrap_or_default()
    }

    async fn rate_limited_until(&self, org: Option<&str>) -> Option<u64> {
        let (_, _, quota) = self.resolve_org(org);
        let q = quota.lock().await;
        q.limited_until_epoch(Instant::now())
    }

    async fn record_rate_limit(
        &self,
        org: Option<&str>,
        status: StatusCode,
        headers: &reqwest::header::HeaderMap,
    ) {
        let now_mono = Instant::now();
        let now_s = now_epoch_s();
        let header_u64 = |name: &str| {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
        };
        let remaining = header_u64("x-ratelimit-remaining");
        let limit = header_u64("x-ratelimit-limit");
        let reset_at = header_u64("x-ratelimit-reset");
        let retry_after = header_u64("retry-after");

        let (_, _, quota_mutex) = self.resolve_org(org);
        let mut q = quota_mutex.lock().await;

        let (prev_rem, prev_lim, prev_reset) = match &*q {
            QuotaStatus::Unknown => (None, None, None),
            QuotaStatus::Available {
                remaining,
                limit,
                reset_at_s,
            }
            | QuotaStatus::BackedOff {
                remaining,
                limit,
                reset_at_s,
                ..
            } => (*remaining, *limit, *reset_at_s),
        };
        let merged_rem = remaining.or(prev_rem);
        let merged_lim = limit.or(prev_lim);
        let merged_reset = reset_at.or(prev_reset);

        let is_rate_error = status == StatusCode::TOO_MANY_REQUESTS
            || (status == StatusCode::FORBIDDEN && (remaining == Some(0) || retry_after.is_some()));

        if is_rate_error || remaining == Some(0) {
            // Safe against clock skew (`reset_at <= now_s` falls back to 60s instead of 0).
            let wait_s = if let Some(ra) = retry_after {
                ra.clamp(5, 3600)
            } else if let Some(reset) = reset_at {
                if reset > now_s {
                    (reset - now_s).clamp(5, 3660)
                } else {
                    60
                }
            } else {
                60
            };
            *q = QuotaStatus::BackedOff {
                until: now_mono + Duration::from_secs(wait_s),
                until_epoch_s: now_s.saturating_add(wait_s),
                remaining: merged_rem,
                limit: merged_lim,
                reset_at_s: merged_reset,
            };
        } else if (status.is_success() && remaining.is_some_and(|r| r > 0))
            || (matches!(&*q, QuotaStatus::Unknown | QuotaStatus::Available { .. })
                && (remaining.is_some() || limit.is_some() || reset_at.is_some()))
        {
            *q = QuotaStatus::Available {
                remaining: merged_rem,
                limit: merged_lim,
                reset_at_s: merged_reset,
            };
        }
    }

    /// Seed the `run_trust_cache` from an HMAC-verified `workflow_run` webhook payload so
    /// subsequent `workflow_job` deliveries for the same run require zero GitHub API calls.
    pub async fn cache_run_trust(&self, run_id: u64, trust: RunTrust) {
        let now_mono = Instant::now();
        let mut cache = self.run_trust_cache.lock().await;
        if cache.len() > 1024 {
            cache.retain(|_, (_, exp)| *exp > now_mono);
        }
        cache.insert(run_id, (trust, now_mono + RUN_TRUST_TTL));
    }

    pub fn runner_name_for(&self, pool: &str, slot: usize, now_s: u64) -> String {
        format!("{}-{}-{}-{}", self.runner_name_prefix, pool, slot, now_s)
    }

    /// Mint a single-use JIT runner configuration for an organization runner group.
    pub async fn generate_jit_config(
        &self,
        org: &str,
        runner_name: &str,
        labels: &[String],
        work_folder: &str,
    ) -> Result<JitRegistration> {
        if let Some(until) = self.rate_limited_until(Some(org)).await {
            let now = now_epoch_s();
            bail!(
                "GitHub API rate-limited for org '{org}' until epoch {until} ({}s remaining)",
                until.saturating_sub(now)
            );
        }
        let url = format!(
            "{}/orgs/{org}/actions/runners/generate-jitconfig",
            self.api_url
        );
        let (auth, runner_group_id, _) = self.resolve_org(Some(org));
        let max_attempts = if auth.can_refresh() { 2 } else { 1 };
        let body = JitRequest {
            name: runner_name,
            runner_group_id,
            labels,
            work_folder,
        };

        let mut rejected: Option<String> = None;
        for attempt in 0..max_attempts {
            let token = self
                .bearer_token_for(Some(org), rejected.as_deref())
                .await?;
            let resp = self
                .http
                .post(&url)
                .header(USER_AGENT, UA)
                .header(ACCEPT, "application/vnd.github+json")
                .header(API_VERSION_HEADER, API_VERSION)
                .header(AUTHORIZATION, format!("Bearer {token}"))
                .json(&body)
                .send()
                .await
                .context("calling generate-jitconfig")?;
            self.record_rate_limit(Some(org), resp.status(), resp.headers())
                .await;

            if resp.status() == StatusCode::UNAUTHORIZED && attempt + 1 < max_attempts {
                rejected = Some(token);
                continue;
            }
            if !resp.status().is_success() {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                bail!("generate-jitconfig failed ({status}): {text}");
            }
            let parsed: JitResponse = resp
                .json()
                .await
                .context("decoding generate-jitconfig response")?;
            return Ok(JitRegistration {
                runner_id: parsed.runner.id,
                runner_name: parsed.runner.name,
                encoded_jit_config: parsed.encoded_jit_config,
            });
        }
        bail!("generate-jitconfig failed after token refresh")
    }

    /// Best-effort cleanup of a minted JIT runner that never connected (only deletes
    /// while GitHub still reports it `offline` and `!busy`). Retries 401 on BOTH GET and DELETE
    /// for refreshable GitHub App tokens.
    pub async fn delete_runner_if_offline(&self, org: &str, runner_id: u64) -> Result<bool> {
        if self.rate_limited_until(Some(org)).await.is_some() {
            return Ok(false);
        }
        let url = format!("{}/orgs/{org}/actions/runners/{runner_id}", self.api_url);
        let (auth, _, _) = self.resolve_org(Some(org));
        let max_attempts = if auth.can_refresh() { 2 } else { 1 };

        // Step 1: GET runner status (retry 401 on refreshable App token).
        let mut rejected: Option<String> = None;
        let mut detail_opt: Option<RunnerDetail> = None;
        for attempt in 0..max_attempts {
            let token = self
                .bearer_token_for(Some(org), rejected.as_deref())
                .await?;
            let get_resp = self
                .http
                .get(&url)
                .header(USER_AGENT, UA)
                .header(ACCEPT, "application/vnd.github+json")
                .header(API_VERSION_HEADER, API_VERSION)
                .header(AUTHORIZATION, format!("Bearer {token}"))
                .send()
                .await?;
            self.record_rate_limit(Some(org), get_resp.status(), get_resp.headers())
                .await;

            if get_resp.status() == StatusCode::UNAUTHORIZED && attempt + 1 < max_attempts {
                rejected = Some(token);
                continue;
            }
            if get_resp.status() == StatusCode::NOT_FOUND || !get_resp.status().is_success() {
                return Ok(false);
            }
            detail_opt = Some(get_resp.json().await?);
            break;
        }

        let Some(detail) = detail_opt else {
            return Ok(false);
        };
        if detail.busy || !detail.status.eq_ignore_ascii_case("offline") {
            return Ok(false);
        }

        if self.rate_limited_until(Some(org)).await.is_some() {
            return Ok(false);
        }

        // Step 2: DELETE offline runner (also retries 401 on refreshable App token!).
        let mut del_rejected: Option<String> = None;
        for attempt in 0..max_attempts {
            let token = self
                .bearer_token_for(Some(org), del_rejected.as_deref())
                .await?;
            let del_resp = self
                .http
                .delete(&url)
                .header(USER_AGENT, UA)
                .header(ACCEPT, "application/vnd.github+json")
                .header(API_VERSION_HEADER, API_VERSION)
                .header(AUTHORIZATION, format!("Bearer {token}"))
                .send()
                .await?;
            self.record_rate_limit(Some(org), del_resp.status(), del_resp.headers())
                .await;

            if del_resp.status() == StatusCode::UNAUTHORIZED && attempt + 1 < max_attempts {
                del_rejected = Some(token);
                continue;
            }
            return Ok(del_resp.status().is_success());
        }
        Ok(false)
    }

    /// Fetch (and cache) trust metadata for a parent `workflow_run` so the host can
    /// reject fork PRs and disallowed events while allowing any same-repo branch.
    pub async fn get_run_trust(&self, repo_full_name: &str, run_id: u64) -> Result<RunTrust> {
        let now_mono = Instant::now();
        {
            let cache = self.run_trust_cache.lock().await;
            if let Some((trust, expires_at)) = cache.get(&run_id) {
                if now_mono < *expires_at {
                    return Ok(trust.clone());
                }
            }
        }
        let org = repo_full_name.split('/').next();
        if let Some(until) = self.rate_limited_until(org).await {
            let now = now_epoch_s();
            bail!(
                "GitHub API rate-limited until epoch {until} ({}s remaining)",
                until.saturating_sub(now)
            );
        }

        let (auth, _, _) = self.resolve_org(org);
        let max_attempts = if auth.can_refresh() { 2 } else { 1 };
        let url = format!(
            "{}/repos/{repo_full_name}/actions/runs/{run_id}",
            self.api_url
        );
        let mut rejected: Option<String> = None;
        for attempt in 0..max_attempts {
            let token = self.bearer_token_for(org, rejected.as_deref()).await?;
            let resp = self
                .http
                .get(&url)
                .header(USER_AGENT, UA)
                .header(ACCEPT, "application/vnd.github+json")
                .header(API_VERSION_HEADER, API_VERSION)
                .header(AUTHORIZATION, format!("Bearer {token}"))
                .send()
                .await
                .context("fetching workflow_run trust metadata")?;
            self.record_rate_limit(org, resp.status(), resp.headers())
                .await;
            if resp.status() == StatusCode::UNAUTHORIZED && attempt + 1 < max_attempts {
                rejected = Some(token);
                continue;
            }
            if !resp.status().is_success() {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                bail!("GET {url} failed ({status}): {text}");
            }
            let detail: WorkflowRunDetail =
                resp.json().await.context("decoding workflow_run detail")?;
            let base_name = detail
                .repository
                .as_ref()
                .map(|r| r.full_name.as_str())
                .unwrap_or(repo_full_name);
            let same_repo = detail
                .head_repository
                .as_ref()
                .map(|hr| hr.full_name.eq_ignore_ascii_case(base_name))
                .unwrap_or(false);
            let trust = RunTrust {
                same_repo,
                event: detail.event,
                default_branch: detail.repository.and_then(|r| r.default_branch),
            };
            self.cache_run_trust(run_id, trust.clone()).await;
            return Ok(trust);
        }
        bail!("GET {url} failed after token refresh")
    }

    /// Two-phase conditional-ETag scan of active `queued` and `in_progress` workflow runs across
    /// `repos`. ETags are staged in `ReconcileBatch.pending_etags` and ONLY included for repos
    /// whose entire scan completed without rate-limit aborts or HTTP errors.
    pub async fn reconcile_queued_jobs_staged(&self, repos: &[String]) -> Result<ReconcileBatch> {
        let mut found = Vec::new();
        let mut batch = PendingEtagBatch::default();
        let now = now_epoch_s();

        for full_name in repos {
            let org = full_name.split('/').next();
            let short = full_name.split('/').nth(1).unwrap_or(full_name).to_string();

            // Per-org rate-limit check: skip rate-limited orgs without blocking other orgs.
            if let Some(until) = self.rate_limited_until(org).await {
                warn!(
                    repo = %full_name,
                    reset_at_s = until,
                    wait_s = until.saturating_sub(now),
                    "skipping reconcile for repo: org GitHub API rate-limited"
                );
                continue;
            }

            let mut repo_etags: Vec<(String, String)> = Vec::new();
            let mut repo_in_progress_runs: Option<Vec<WorkflowRunSummary>> = None;
            let mut seen_run_ids: std::collections::HashSet<u64> = std::collections::HashSet::new();
            let mut repo_clean = true;

            'status_loop: for status in ["queued", "in_progress"] {
                if self.rate_limited_until(org).await.is_some() {
                    repo_clean = false;
                    break;
                }
                let runs_url = format!(
                    "{}/repos/{full_name}/actions/runs?status={status}&per_page=30",
                    self.api_url
                );
                let runs_to_scan: Vec<WorkflowRunSummary> = match self
                    .get_conditional::<WorkflowRunsResponse>(org, &runs_url)
                    .await
                {
                    Ok(ConditionalGet::Modified { data, etag }) => {
                        if let Some(et) = etag {
                            repo_etags.push((runs_url.clone(), et));
                        }
                        if status == "in_progress" {
                            repo_in_progress_runs = Some(data.workflow_runs.clone());
                        }
                        data.workflow_runs
                    }
                    Ok(ConditionalGet::NotModified) => {
                        if status == "in_progress" {
                            // Never let a 304 on `/actions/runs?status=in_progress` mask newly
                            // queued Stage-2 jobs: still conditionally poll `/runs/{id}/jobs`
                            // for each cached active run!
                            self.cached_in_progress_runs
                                .lock()
                                .await
                                .get(full_name)
                                .cloned()
                                .unwrap_or_default()
                        } else {
                            continue;
                        }
                    }
                    Ok(ConditionalGet::RateLimited) => {
                        repo_clean = false;
                        break;
                    }
                    Ok(ConditionalGet::Error(status)) => {
                        debug!(repo = %full_name, %status, "reconcile runs GET error status");
                        repo_clean = false;
                        break;
                    }
                    Err(e) => {
                        warn!(repo = %full_name, status, "reconcile runs GET error: {e}");
                        repo_clean = false;
                        break;
                    }
                };

                for run in runs_to_scan {
                    if !seen_run_ids.insert(run.id) {
                        continue;
                    }
                    if self.rate_limited_until(org).await.is_some() {
                        repo_clean = false;
                        break 'status_loop;
                    }
                    if let Some(event) = run.event.clone() {
                        let base_name = run
                            .repository
                            .as_ref()
                            .map(|r| r.full_name.as_str())
                            .unwrap_or(full_name.as_str());
                        let same_repo = run
                            .head_repository
                            .as_ref()
                            .map(|hr| hr.full_name.eq_ignore_ascii_case(base_name))
                            .unwrap_or(false);
                        let trust = RunTrust {
                            same_repo,
                            event,
                            default_branch: run.repository.and_then(|r| r.default_branch),
                        };
                        self.cache_run_trust(run.id, trust).await;
                    }
                    let jobs_url = format!(
                        "{}/repos/{full_name}/actions/runs/{}/jobs?per_page=100",
                        self.api_url, run.id
                    );
                    let jobs = match self
                        .get_conditional::<WorkflowJobsResponse>(org, &jobs_url)
                        .await
                    {
                        Ok(ConditionalGet::Modified { data, etag }) => {
                            if let Some(et) = etag {
                                repo_etags.push((jobs_url.clone(), et));
                            }
                            data
                        }
                        Ok(ConditionalGet::NotModified) => continue,
                        Ok(ConditionalGet::RateLimited) => {
                            repo_clean = false;
                            break 'status_loop;
                        }
                        Ok(ConditionalGet::Error(status)) => {
                            debug!(repo = %full_name, run_id = run.id, %status, "reconcile jobs GET error status");
                            repo_clean = false;
                            break 'status_loop;
                        }
                        Err(e) => {
                            warn!(repo = %full_name, run_id = run.id, "reconcile jobs GET error: {e}");
                            repo_clean = false;
                            break 'status_loop;
                        }
                    };
                    for job in jobs.jobs {
                        if job.status == "queued" {
                            found.push(UnverifiedJob {
                                job_id: job.id,
                                run_id: job.run_id,
                                repo_name: short.clone(),
                                repo_full_name: full_name.clone(),
                                head_branch: run.head_branch.clone(),
                                head_sha: run.head_sha.clone(),
                                job_name: job.name,
                                labels: job.labels,
                            });
                        }
                    }
                }
            }

            // Two-phase commit: ONLY stage ETags for repos whose entire scan completed cleanly!
            if repo_clean {
                for (url, etag) in repo_etags {
                    batch.stage_etag(full_name, url, etag);
                }
                if let Some(runs) = repo_in_progress_runs {
                    batch.stage_in_progress_runs(full_name, runs);
                }
            } else {
                debug!(
                    repo = %full_name,
                    "discarding staged ETags for incomplete/errored repo scan"
                );
            }
        }

        Ok(ReconcileBatch {
            jobs: found,
            pending_etags: batch,
        })
    }

    /// Convenience wrapper that reconciles and immediately commits clean repo ETags.
    #[cfg(test)]
    pub async fn reconcile_queued_jobs(&self, repos: &[String]) -> Result<Vec<UnverifiedJob>> {
        let batch = self.reconcile_queued_jobs_staged(repos).await?;
        self.commit_etags(batch.pending_etags).await;
        Ok(batch.jobs)
    }

    async fn get_conditional<T: for<'de> Deserialize<'de>>(
        &self,
        org: Option<&str>,
        url: &str,
    ) -> Result<ConditionalGet<T>> {
        if self.rate_limited_until(org).await.is_some() {
            return Ok(ConditionalGet::RateLimited);
        }
        let prev_etag = self.etags.lock().await.get(url).cloned();
        let (auth, _, _) = self.resolve_org(org);
        let max_attempts = if auth.can_refresh() { 2 } else { 1 };
        let mut rejected: Option<String> = None;

        for attempt in 0..max_attempts {
            let token = self.bearer_token_for(org, rejected.as_deref()).await?;
            let mut req = self
                .http
                .get(url)
                .header(USER_AGENT, UA)
                .header(ACCEPT, "application/vnd.github+json")
                .header(API_VERSION_HEADER, API_VERSION)
                .header(AUTHORIZATION, format!("Bearer {token}"));
            if let Some(ref etag) = prev_etag {
                req = req.header(IF_NONE_MATCH, etag);
            }
            let resp = req.send().await?;
            let status = resp.status();
            self.record_rate_limit(org, status, resp.headers()).await;
            if status == StatusCode::UNAUTHORIZED && attempt + 1 < max_attempts {
                rejected = Some(token);
                continue;
            }
            if status == StatusCode::NOT_MODIFIED {
                debug!(%url, "304 Not Modified");
                return Ok(ConditionalGet::NotModified);
            }
            if self.rate_limited_until(org).await.is_some()
                && (status == StatusCode::TOO_MANY_REQUESTS || status == StatusCode::FORBIDDEN)
            {
                return Ok(ConditionalGet::RateLimited);
            }
            if !status.is_success() {
                warn!(%url, %status, "reconcile GET failed");
                return Ok(ConditionalGet::Error(status));
            }
            let new_etag = resp
                .headers()
                .get(ETAG)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let parsed = resp.json::<T>().await?;
            return Ok(ConditionalGet::Modified {
                data: parsed,
                etag: new_etag,
            });
        }
        Ok(ConditionalGet::Error(StatusCode::UNAUTHORIZED))
    }

    async fn bearer_token_for(
        &self,
        org: Option<&str>,
        rejected_token: Option<&str>,
    ) -> Result<String> {
        let (auth, _, _) = self.resolve_org(org);
        match auth {
            AuthMode::StaticToken(t) => Ok(t.clone()),
            AuthMode::Unconfigured => {
                bail!(
                    "no GitHub credentials configured for org '{}'",
                    org.unwrap_or("<default>")
                )
            }
            AuthMode::App {
                app_id,
                installation_id,
                encoding_key,
                cached,
                refresh_lock,
            } => {
                // Fast path: non-blocking read lock; reuse cached token if valid and not rejected.
                {
                    let guard = cached.read().await;
                    if let TokenCache::Valid { token, expires_at } = &*guard {
                        let not_rejected = rejected_token != Some(token.as_str());
                        if not_rejected && Instant::now() + REFRESH_MARGIN < *expires_at {
                            return Ok(token.clone());
                        }
                    }
                }

                // Slow path: serialize refresh per-org and double-check cache to prevent
                // concurrent 401 refresh stampedes without holding `cached` across HTTP I/O.
                let _refresh_guard = refresh_lock.lock().await;
                {
                    let guard = cached.read().await;
                    if let TokenCache::Valid { token, expires_at } = &*guard {
                        let not_rejected = rejected_token != Some(token.as_str());
                        if not_rejected && Instant::now() + REFRESH_MARGIN < *expires_at {
                            return Ok(token.clone());
                        }
                    }
                }

                if let Some(until) = self.rate_limited_until(org).await {
                    let now = now_epoch_s();
                    bail!(
                        "GitHub API rate-limited until epoch {until} ({}s remaining)",
                        until.saturating_sub(now)
                    );
                }

                let now_s = now_epoch_s();
                let jwt = sign_app_jwt(*app_id, encoding_key, now_s)?;
                let url = format!(
                    "{}/app/installations/{installation_id}/access_tokens",
                    self.api_url
                );
                let resp = self
                    .http
                    .post(&url)
                    .header(USER_AGENT, UA)
                    .header(ACCEPT, "application/vnd.github+json")
                    .header(API_VERSION_HEADER, API_VERSION)
                    .header(AUTHORIZATION, format!("Bearer {jwt}"))
                    .send()
                    .await
                    .context("exchanging GitHub App JWT for installation token")?;
                self.record_rate_limit(org, resp.status(), resp.headers())
                    .await;
                if !resp.status().is_success() {
                    let status = resp.status();
                    let text = resp.text().await.unwrap_or_default();
                    bail!("GitHub App token exchange failed ({status}): {text}");
                }
                let parsed: AccessTokenResponse = resp.json().await?;
                let ttl_s = parsed
                    .expires_at
                    .as_deref()
                    .and_then(parse_iso8601_utc_secs)
                    .and_then(|exp| exp.checked_sub(now_s))
                    .map(|s| s.clamp(60, 7200))
                    .unwrap_or(3600);
                let token = parsed.token;
                let expires_at = Instant::now() + Duration::from_secs(ttl_s);
                *cached.write().await = TokenCache::Valid {
                    token: token.clone(),
                    expires_at,
                };
                Ok(token)
            }
        }
    }
}

/// Parse an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ` or `.sssZ` or `+00:00`) into Unix seconds.
fn parse_iso8601_utc_secs(s: &str) -> Option<u64> {
    let s = s.trim();
    let s = s.strip_suffix('Z').or_else(|| s.strip_suffix("+00:00"))?;
    let (date, time_raw) = s.split_once('T')?;
    let time = time_raw.split('.').next()?;
    let mut d_parts = date.split('-');
    let year: i64 = d_parts.next()?.parse().ok()?;
    let month: u32 = d_parts.next()?.parse().ok()?;
    let day: u32 = d_parts.next()?.parse().ok()?;
    if d_parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut t_parts = time.split(':');
    let hour: u64 = t_parts.next()?.parse().ok()?;
    let minute: u64 = t_parts.next()?.parse().ok()?;
    let second: u64 = t_parts.next()?.parse().ok()?;
    if t_parts.next().is_some() || hour >= 24 || minute >= 60 || second >= 60 {
        return None;
    }
    // Howard Hinnant's days_from_civil algorithm (days since 1970-01-01).
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + (doe as i64) - 719_468;
    if days < 0 {
        return None;
    }
    Some((days as u64) * 86_400 + hour * 3_600 + minute * 60 + second)
}

fn sign_app_jwt(app_id: u64, key: &EncodingKey, now_s: u64) -> Result<String> {
    let claims = AppJwtClaims {
        iat: now_s.saturating_sub(60),
        exp: now_s.saturating_add(540),
        iss: app_id.to_string(),
    };
    jsonwebtoken::encode(&Header::new(Algorithm::RS256), &claims, key)
        .context("signing GitHub App RS256 JWT")
}

/// Decode raw PEM text OR single-line base64-encoded PEM (handy for macOS Keychain).
pub fn decode_pem_bytes(raw: &str) -> Result<Vec<u8>> {
    let trimmed = raw.trim();
    if trimmed.contains("-----BEGIN ") {
        return Ok(trimmed.as_bytes().to_vec());
    }
    let compact: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .context("decoding base64 GitHub App private key")?;
    let text = std::str::from_utf8(&decoded).context("decoded private key is not UTF-8 PEM")?;
    anyhow::ensure!(
        text.contains("-----BEGIN "),
        "private key is neither raw PEM nor base64-encoded PEM"
    );
    Ok(decoded)
}

fn load_private_key(env_name: Option<&str>, file: Option<&Path>) -> Result<Vec<u8>> {
    let env_key = env_name.unwrap_or("FLEET_HOOKD_GITHUB_APP_KEY");
    if let Ok(val) = std::env::var(env_key) {
        if !val.trim().is_empty() {
            return decode_pem_bytes(&val);
        }
    }
    if let Some(path) = file {
        let content = std::fs::read_to_string(path)
            .with_context(|| format!("reading GitHub App private key {}", path.display()))?;
        return decode_pem_bytes(&content);
    }
    bail!("GitHub App configured but neither ${env_key} nor github.private_key_file is set")
}

fn load_static_token(env_name: Option<&str>, file: Option<&Path>) -> Result<String> {
    let env_key = env_name.unwrap_or("FLEET_HOOKD_GITHUB_TOKEN");
    if let Ok(val) = std::env::var(env_key) {
        if !val.trim().is_empty() {
            return Ok(val.trim().to_string());
        }
    }
    if let Some(path) = file {
        let content = std::fs::read_to_string(path)
            .with_context(|| format!("reading GitHub token {}", path.display()))?;
        let trimmed = content.trim().to_string();
        anyhow::ensure!(
            !trimmed.is_empty(),
            "token file {} is empty",
            path.display()
        );
        return Ok(trimmed);
    }
    bail!("no GitHub App credentials and neither ${env_key} nor github.token_file is set")
}

#[cfg(test)]
pub(crate) fn test_client(
    api_url: String,
    default_token: &str,
    org_tokens: Vec<(&str, &str, u64)>,
) -> Arc<GitHubClient> {
    let mut org_auths = HashMap::new();
    for (org, tok, group_id) in org_tokens {
        org_auths.insert(
            org.to_ascii_lowercase(),
            OrgAuthEntry {
                auth: AuthMode::StaticToken(tok.to_string()),
                runner_group_id: group_id,
                quota: Mutex::new(QuotaStatus::Unknown),
            },
        );
    }
    Arc::new(GitHubClient {
        http: Client::new(),
        api_url,
        auth: AuthMode::StaticToken(default_token.to_string()),
        default_quota: Mutex::new(QuotaStatus::Unknown),
        org_auths,
        runner_group_id: 3,
        runner_name_prefix: "acme".to_string(),
        etags: Mutex::new(HashMap::new()),
        cached_in_progress_runs: Mutex::new(HashMap::new()),
        run_trust_cache: Mutex::new(HashMap::new()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::State;
    use axum::http::HeaderMap;
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    #[test]
    fn decodes_raw_and_base64_pem() {
        let pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----\n";
        assert_eq!(decode_pem_bytes(pem).unwrap(), pem.trim().as_bytes());
        let b64 = base64::engine::general_purpose::STANDARD.encode(pem.as_bytes());
        assert_eq!(decode_pem_bytes(&b64).unwrap(), pem.as_bytes());
        assert!(decode_pem_bytes("not-a-key").is_err());
    }

    #[test]
    fn parses_iso8601_utc_timestamps() {
        assert_eq!(parse_iso8601_utc_secs("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_iso8601_utc_secs("2026-11-18T10:00:00.123Z"),
            Some(1_794_996_000)
        );
        assert_eq!(
            parse_iso8601_utc_secs("2026-11-18T10:00:00+00:00"),
            Some(1_794_996_000)
        );
        assert_eq!(parse_iso8601_utc_secs("not-a-date"), None);
    }

    #[tokio::test]
    async fn mints_jit_config_and_reconciles_with_etag_304() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = hits.clone();

        let app = Router::new()
            .route(
                "/orgs/acme/actions/runners/generate-jitconfig",
                post(|Json(body): Json<serde_json::Value>| async move {
                    assert_eq!(body["runner_group_id"], 3);
                    Json(serde_json::json!({
                        "runner": { "id": 77, "name": body["name"] },
                        "encoded_jit_config": "ENCODED_JIT_SECRET"
                    }))
                }),
            )
            .route(
                "/repos/acme/app/actions/runs",
                get(
                    |State(hits): State<Arc<AtomicUsize>>, headers: HeaderMap| async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        if headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok())
                            == Some("\"etag-runs-1\"")
                        {
                            return StatusCode::NOT_MODIFIED.into_response();
                        }
                        let mut out_headers = HeaderMap::new();
                        out_headers.insert(ETAG, "\"etag-runs-1\"".parse().unwrap());
                        (
                            StatusCode::OK,
                            out_headers,
                            Json(serde_json::json!({
                                "workflow_runs": [
                                    { "id": 500, "head_branch": "main", "head_sha": "abc123" }
                                ]
                            })),
                        )
                            .into_response()
                    },
                ),
            )
            .route(
                "/repos/acme/app/actions/runs/500/jobs",
                get(|headers: HeaderMap| async move {
                    if headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok())
                        == Some("\"etag-jobs-1\"")
                    {
                        return StatusCode::NOT_MODIFIED.into_response();
                    }
                    let mut out_headers = HeaderMap::new();
                    out_headers.insert(ETAG, "\"etag-jobs-1\"".parse().unwrap());
                    (
                        StatusCode::OK,
                        out_headers,
                        Json(serde_json::json!({
                            "jobs": [
                                { "id": 901, "run_id": 500, "name": "build", "status": "queued", "labels": ["self-hosted", "acme-linux-arm64"] },
                                { "id": 902, "run_id": 500, "name": "done", "status": "completed", "labels": ["self-hosted", "acme-linux-arm64"] }
                            ]
                        })),
                    )
                        .into_response()
                }),
            )
            .with_state(hits_clone);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = test_client(format!("http://{addr}"), "test-pat", vec![]);

        let jit = client
            .generate_jit_config(
                "acme",
                "acme-linux-1-100",
                &["self-hosted".to_string(), "acme-linux-arm64".to_string()],
                "_work",
            )
            .await
            .unwrap();
        assert_eq!(jit.runner_id, 77);
        assert_eq!(jit.encoded_jit_config, "ENCODED_JIT_SECRET");

        // First reconcile returns the queued job; second gets 304 Not Modified (0 jobs re-parsed).
        let first = client
            .reconcile_queued_jobs(&["acme/app".to_string()])
            .await
            .unwrap();
        assert!(first.iter().any(|j| j.job_id == 901 && j.run_id == 500));
        assert!(!first.iter().any(|j| j.job_id == 902));

        let second = client
            .reconcile_queued_jobs(&["acme/app".to_string()])
            .await
            .unwrap();
        assert!(second.is_empty());
        assert!(hits.load(Ordering::SeqCst) >= 4);

        // Clearing ETags forces a fresh fetch returning job 901 again!
        client.clear_etags().await;
        let third = client
            .reconcile_queued_jobs(&["acme/app".to_string()])
            .await
            .unwrap();
        assert!(third.iter().any(|j| j.job_id == 901));

        srv.abort();
    }

    #[tokio::test]
    async fn in_progress_304_still_discovers_stage2_queued_jobs() {
        let stage2_ready = Arc::new(AtomicBool::new(false));
        let stage2_flag = stage2_ready.clone();

        let app = Router::new()
            .route(
                "/repos/acme/app/actions/runs",
                get(
                    |axum::extract::RawQuery(q): axum::extract::RawQuery, headers: HeaderMap| async move {
                        if q.as_deref().unwrap_or("").contains("status=queued") {
                            return Json(serde_json::json!({ "workflow_runs": [] })).into_response();
                        }
                        if headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok())
                            == Some("\"etag-inprog\"")
                        {
                            return StatusCode::NOT_MODIFIED.into_response();
                        }
                        let mut out_headers = HeaderMap::new();
                        out_headers.insert(ETAG, "\"etag-inprog\"".parse().unwrap());
                        (
                            StatusCode::OK,
                            out_headers,
                            Json(serde_json::json!({
                                "workflow_runs": [
                                    { "id": 600, "head_branch": "main", "head_sha": "abc123" }
                                ]
                            })),
                        )
                            .into_response()
                    },
                ),
            )
            .route(
                "/repos/acme/app/actions/runs/600/jobs",
                get(move |headers: HeaderMap| {
                    let stage2_flag = stage2_flag.clone();
                    async move {
                        let is_stage2 = stage2_flag.load(Ordering::SeqCst);
                        let expected_etag = if is_stage2 {
                            "\"etag-jobs-stage2\""
                        } else {
                            "\"etag-jobs-stage1\""
                        };
                        if headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok())
                            == Some(expected_etag)
                        {
                            return StatusCode::NOT_MODIFIED.into_response();
                        }
                        let mut out_headers = HeaderMap::new();
                        out_headers.insert(ETAG, expected_etag.parse().unwrap());
                        let jobs = if is_stage2 {
                            serde_json::json!([
                                { "id": 601, "run_id": 600, "name": "stage1", "status": "completed", "labels": ["self-hosted", "linux"] },
                                { "id": 602, "run_id": 600, "name": "stage2", "status": "queued", "labels": ["self-hosted", "linux"] }
                            ])
                        } else {
                            serde_json::json!([
                                { "id": 601, "run_id": 600, "name": "stage1", "status": "in_progress", "labels": ["self-hosted", "linux"] }
                            ])
                        };
                        (
                            StatusCode::OK,
                            out_headers,
                            Json(serde_json::json!({ "jobs": jobs })),
                        )
                            .into_response()
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = test_client(format!("http://{addr}"), "test-pat", vec![]);

        // Poll 1: run 600 is in_progress with stage1 in_progress (no queued jobs).
        let first = client
            .reconcile_queued_jobs(&["acme/app".to_string()])
            .await
            .unwrap();
        assert!(first.is_empty());

        // Stage 2 queues inside run 600; `/actions/runs?status=in_progress` STILL returns 304!
        stage2_ready.store(true, Ordering::SeqCst);
        let second = client
            .reconcile_queued_jobs(&["acme/app".to_string()])
            .await
            .unwrap();
        assert!(
            second.iter().any(|j| j.job_id == 602),
            "Stage-2 job must be discovered even when /actions/runs?status=in_progress returns 304"
        );

        srv.abort();
    }

    #[tokio::test]
    async fn partial_scan_error_does_not_poison_etag_cache() {
        let fail_jobs = Arc::new(AtomicBool::new(true));
        let fail_flag = fail_jobs.clone();

        let app = Router::new()
            .route(
                "/repos/acme/app/actions/runs",
                get(|headers: HeaderMap| async move {
                    if headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok())
                        == Some("\"etag-runs-partial\"")
                    {
                        return StatusCode::NOT_MODIFIED.into_response();
                    }
                    let mut out_headers = HeaderMap::new();
                    out_headers.insert(ETAG, "\"etag-runs-partial\"".parse().unwrap());
                    (
                        StatusCode::OK,
                        out_headers,
                        Json(serde_json::json!({
                            "workflow_runs": [
                                { "id": 700, "head_branch": "main", "head_sha": "abc" }
                            ]
                        })),
                    )
                        .into_response()
                }),
            )
            .route(
                "/repos/acme/app/actions/runs/700/jobs",
                get(move || {
                    let fail_flag = fail_flag.clone();
                    async move {
                        if fail_flag.load(Ordering::SeqCst) {
                            return (StatusCode::INTERNAL_SERVER_ERROR, "github 500")
                                .into_response();
                        }
                        Json(serde_json::json!({
                            "jobs": [
                                { "id": 701, "run_id": 700, "name": "build", "status": "queued", "labels": ["self-hosted", "linux"] }
                            ]
                        }))
                        .into_response()
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = test_client(format!("http://{addr}"), "test-pat", vec![]);

        // First scan: `/runs` returned 200 + ETag, but `/runs/700/jobs` returned 500.
        // ETag MUST NOT be committed!
        let first = client
            .reconcile_queued_jobs(&["acme/app".to_string()])
            .await
            .unwrap();
        assert!(first.is_empty());

        // Second scan after GitHub recovers: must NOT get stuck on 304; must discover job 701!
        fail_jobs.store(false, Ordering::SeqCst);
        let second = client
            .reconcile_queued_jobs(&["acme/app".to_string()])
            .await
            .unwrap();
        assert!(
            second.iter().any(|j| j.job_id == 701),
            "ETag from failed partial scan must not hide job 701 on retry"
        );

        srv.abort();
    }

    #[tokio::test]
    async fn per_org_rate_limit_isolation_between_brainwires_and_rtci_dev() {
        let reset_at = now_epoch_s() + 300;
        let bw_hits = Arc::new(AtomicUsize::new(0));
        let rtci_hits = Arc::new(AtomicUsize::new(0));
        let bw_hits_c = bw_hits.clone();
        let rtci_hits_c = rtci_hits.clone();

        let app = Router::new()
            .route(
                "/repos/Brainwires/app/actions/runs",
                get(move || {
                    let bw_hits_c = bw_hits_c.clone();
                    async move {
                        bw_hits_c.fetch_add(1, Ordering::SeqCst);
                        let mut headers = HeaderMap::new();
                        headers.insert("x-ratelimit-remaining", "0".parse().unwrap());
                        headers.insert("x-ratelimit-limit", "5000".parse().unwrap());
                        headers.insert("x-ratelimit-reset", reset_at.to_string().parse().unwrap());
                        (StatusCode::FORBIDDEN, headers, "rate limit exceeded").into_response()
                    }
                }),
            )
            .route(
                "/repos/rtci-dev/rtci/actions/runs",
                get(move || {
                    let rtci_hits_c = rtci_hits_c.clone();
                    async move {
                        rtci_hits_c.fetch_add(1, Ordering::SeqCst);
                        let mut headers = HeaderMap::new();
                        headers.insert("x-ratelimit-remaining", "4999".parse().unwrap());
                        headers.insert("x-ratelimit-limit", "5000".parse().unwrap());
                        (
                            StatusCode::OK,
                            headers,
                            Json(serde_json::json!({ "workflow_runs": [] })),
                        )
                            .into_response()
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = test_client(
            format!("http://{addr}"),
            "tok-brainwires",
            vec![("rtci-dev", "tok-rtci", 7)],
        );

        // Scan Brainwires (hits 403 rate limit) AND rtci-dev (returns 200 with remaining=4999).
        let _ = client
            .reconcile_queued_jobs(&["Brainwires/app".to_string(), "rtci-dev/rtci".to_string()])
            .await
            .unwrap();

        // rtci-dev MUST have been scanned despite Brainwires being rate-limited!
        assert_eq!(bw_hits.load(Ordering::SeqCst), 1);
        assert_eq!(rtci_hits.load(Ordering::SeqCst), 2); // queued + in_progress

        // Brainwires MUST STILL be rate-limited (rtci-dev's 200 did NOT clear Brainwires' backoff!).
        let bw_snap = client.rate_limit_snapshot_for(Some("Brainwires")).await;
        assert!(bw_snap.is_limited);
        let rtci_snap = client.rate_limit_snapshot_for(Some("rtci-dev")).await;
        assert!(!rtci_snap.is_limited);
        assert_eq!(rtci_snap.remaining, Some(4999));

        // Second scan skips Brainwires (0 new hits) while still scanning rtci-dev.
        let _ = client
            .reconcile_queued_jobs(&["Brainwires/app".to_string(), "rtci-dev/rtci".to_string()])
            .await
            .unwrap();
        assert_eq!(bw_hits.load(Ordering::SeqCst), 1);
        assert_eq!(rtci_hits.load(Ordering::SeqCst), 4);

        // generate_jit_config for Brainwires also respects Brainwires' rate limit without hitting HTTP.
        assert!(client
            .generate_jit_config("Brainwires", "r-1", &["self-hosted".into()], "_work")
            .await
            .is_err());

        srv.abort();
    }

    #[tokio::test]
    async fn verifies_same_repo_runs_and_caches_trust() {
        use crate::config::RunnerConfig;

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = hits.clone();

        let app = Router::new()
            .route(
                "/repos/acme/app/actions/runs/1001",
                get(|State(hits): State<Arc<AtomicUsize>>| async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    Json(serde_json::json!({
                        "event": "pull_request",
                        "head_repository": { "full_name": "acme/app" },
                        "repository": { "full_name": "acme/app", "default_branch": "main" }
                    }))
                }),
            )
            .route(
                "/repos/acme/app/actions/runs/1002",
                get(|| async {
                    Json(serde_json::json!({
                        "event": "pull_request",
                        "head_repository": { "full_name": "evil-fork/app" },
                        "repository": { "full_name": "acme/app", "default_branch": "main" }
                    }))
                }),
            )
            .route(
                "/repos/acme/app/actions/runs/1003",
                get(|| async {
                    Json(serde_json::json!({
                        "event": "pull_request_target",
                        "head_repository": { "full_name": "acme/app" },
                        "repository": { "full_name": "acme/app", "default_branch": "main" }
                    }))
                }),
            )
            .route(
                "/repos/acme/app/actions/runs/1004",
                get(|| async {
                    Json(serde_json::json!({
                        "event": "schedule",
                        "head_repository": { "full_name": "acme/app" },
                        "repository": { "full_name": "acme/app", "default_branch": "main" }
                    }))
                }),
            )
            .with_state(hits_clone);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = test_client(format!("http://{addr}"), "test-pat", vec![]);

        let runner = RunnerConfig {
            org: Some("acme".to_string()),
            allowed_refs: vec!["train/*".to_string()],
            verify_same_repo_run: true,
            ..RunnerConfig::default()
        };

        // Same-repo PR on an arbitrary branch is allowed, and second lookup hits cache.
        let t1 = client.get_run_trust("acme/app", 1001).await.unwrap();
        let t1_cached = client.get_run_trust("acme/app", 1001).await.unwrap();
        assert!(t1.same_repo && t1_cached.same_repo);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert!(runner.allows_verified_run("acme/app", Some("my-random-branch"), &t1));

        // Fork PR is rejected fail-closed.
        let t2 = client.get_run_trust("acme/app", 1002).await.unwrap();
        assert!(!t2.same_repo);
        assert!(!runner.allows_verified_run("acme/app", Some("main"), &t2));

        // pull_request_target is rejected even if same-repo.
        let t3 = client.get_run_trust("acme/app", 1003).await.unwrap();
        assert!(!runner.allows_verified_run("acme/app", Some("main"), &t3));

        // schedule is allowed on default branch or allowed_refs, rejected on random branch.
        let t4 = client.get_run_trust("acme/app", 1004).await.unwrap();
        assert!(runner.allows_verified_run("acme/app", Some("main"), &t4));
        assert!(runner.allows_verified_run("acme/app", Some("train/v2"), &t4));
        assert!(!runner.allows_verified_run("acme/app", Some("random-branch"), &t4));

        srv.abort();
    }

    #[tokio::test]
    async fn backs_off_on_rate_limit_without_hammering_api_even_with_clock_skew() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = hits.clone();
        // Simulate clock skew: x-ratelimit-reset is in the past (reset_at <= now)!
        let skewed_reset_at = now_epoch_s().saturating_sub(10);

        let app = Router::new()
            .route(
                "/repos/acme/app/actions/runs",
                get(move || {
                    let hits = hits_clone.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        let mut headers = HeaderMap::new();
                        headers.insert("x-ratelimit-remaining", "0".parse().unwrap());
                        headers.insert("x-ratelimit-limit", "5000".parse().unwrap());
                        headers.insert(
                            "x-ratelimit-reset",
                            skewed_reset_at.to_string().parse().unwrap(),
                        );
                        (StatusCode::FORBIDDEN, headers, "rate limit exceeded").into_response()
                    }
                }),
            )
            .route(
                "/repos/acme/app/actions/runs/999",
                get(|| async { StatusCode::OK }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = test_client(format!("http://{addr}"), "test-pat", vec![]);

        // First reconcile hits 403 on the first repo/status and backs off even with clock skew.
        let _ = client
            .reconcile_queued_jobs(&["acme/app".to_string(), "acme/other".to_string()])
            .await
            .unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        let snap = client.rate_limit_snapshot().await;
        assert!(snap.is_limited);
        assert_eq!(snap.remaining, Some(0));
        assert_eq!(snap.limit, Some(5000));

        // Subsequent reconcile and uncached get_run_trust skip HTTP entirely.
        let _ = client
            .reconcile_queued_jobs(&["acme/app".to_string()])
            .await
            .unwrap();
        assert!(client.get_run_trust("acme/app", 999).await.is_err());
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        // Cached trust from webhook still succeeds with zero API calls!
        client
            .cache_run_trust(
                999,
                RunTrust {
                    same_repo: true,
                    event: "push".to_string(),
                    default_branch: Some("main".to_string()),
                },
            )
            .await;
        let cached = client.get_run_trust("acme/app", 999).await.unwrap();
        assert!(cached.same_repo);
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        srv.abort();
    }

    #[tokio::test]
    async fn static_token_does_not_retry_on_401() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_c = hits.clone();
        let app = Router::new().route(
            "/orgs/acme/actions/runners/generate-jitconfig",
            post(move || {
                let hits_c = hits_c.clone();
                async move {
                    hits_c.fetch_add(1, Ordering::SeqCst);
                    StatusCode::UNAUTHORIZED
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = test_client(format!("http://{addr}"), "bad-pat", vec![]);
        assert!(client
            .generate_jit_config("acme", "r-1", &["self-hosted".into()], "_work")
            .await
            .is_err());
        assert_eq!(
            hits.load(Ordering::SeqCst),
            1,
            "StaticToken must not retry identical token on 401"
        );
        srv.abort();
    }

    #[tokio::test]
    async fn selects_per_org_auth_and_runner_group_id() {
        let app = Router::new()
            .route(
                "/orgs/Brainwires/actions/runners/generate-jitconfig",
                post(
                    |headers: HeaderMap, Json(body): Json<serde_json::Value>| async move {
                        assert_eq!(
                            headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()),
                            Some("Bearer tok-brainwires")
                        );
                        assert_eq!(body["runner_group_id"], 3);
                        Json(serde_json::json!({
                            "runner": { "id": 11, "name": body["name"] },
                            "encoded_jit_config": "JIT_BW"
                        }))
                    },
                ),
            )
            .route(
                "/orgs/rtci-dev/actions/runners/generate-jitconfig",
                post(
                    |headers: HeaderMap, Json(body): Json<serde_json::Value>| async move {
                        assert_eq!(
                            headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()),
                            Some("Bearer tok-rtci")
                        );
                        assert_eq!(body["runner_group_id"], 7);
                        Json(serde_json::json!({
                            "runner": { "id": 22, "name": body["name"] },
                            "encoded_jit_config": "JIT_RTCI"
                        }))
                    },
                ),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = test_client(
            format!("http://{addr}"),
            "tok-brainwires",
            vec![("rtci-dev", "tok-rtci", 7)],
        );

        let bw = client
            .generate_jit_config(
                "Brainwires",
                "denext-mac-1-1",
                &["self-hosted".into()],
                "_work",
            )
            .await
            .unwrap();
        assert_eq!(bw.runner_id, 11);

        let rtci = client
            .generate_jit_config(
                "rtci-dev",
                "denext-mac-1-2",
                &["self-hosted".into()],
                "_work",
            )
            .await
            .unwrap();
        assert_eq!(rtci.runner_id, 22);

        srv.abort();
    }

    #[tokio::test]
    async fn staged_etag_drop_repo_prevents_commit_on_downstream_verification_failure() {
        let app = Router::new()
            .route(
                "/repos/acme/app/actions/runs",
                get(|headers: HeaderMap| async move {
                    if headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok())
                        == Some("\"etag-drop\"")
                    {
                        return StatusCode::NOT_MODIFIED.into_response();
                    }
                    let mut h = HeaderMap::new();
                    h.insert(ETAG, "\"etag-drop\"".parse().unwrap());
                    (
                        StatusCode::OK,
                        h,
                        Json(serde_json::json!({
                            "workflow_runs": [
                                { "id": 800, "head_branch": "main", "head_sha": "abc" }
                            ]
                        })),
                    )
                        .into_response()
                }),
            )
            .route(
                "/repos/acme/app/actions/runs/800/jobs",
                get(|headers: HeaderMap| async move {
                    if headers.get(IF_NONE_MATCH).and_then(|v| v.to_str().ok())
                        == Some("\"etag-drop-jobs\"")
                    {
                        return StatusCode::NOT_MODIFIED.into_response();
                    }
                    let mut h = HeaderMap::new();
                    h.insert(ETAG, "\"etag-drop-jobs\"".parse().unwrap());
                    (
                        StatusCode::OK,
                        h,
                        Json(serde_json::json!({
                            "jobs": [
                                { "id": 801, "run_id": 800, "name": "build", "status": "queued", "labels": ["self-hosted", "linux"] }
                            ]
                        })),
                    )
                        .into_response()
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = test_client(format!("http://{addr}"), "test-pat", vec![]);

        // Scan 1 succeeds, but downstream verification fails -> caller drops repo before commit.
        let mut batch1 = client
            .reconcile_queued_jobs_staged(&["acme/app".to_string()])
            .await
            .unwrap();
        assert_eq!(batch1.jobs.len(), 1);
        batch1.pending_etags.drop_repo("acme/app");
        client.commit_etags(batch1.pending_etags).await;

        // Scan 2 MUST re-discover job 801 (no poisoned 304!), and once committed, Scan 3 gets 304.
        let batch2 = client
            .reconcile_queued_jobs_staged(&["acme/app".to_string()])
            .await
            .unwrap();
        assert_eq!(batch2.jobs.len(), 1);
        assert_eq!(batch2.jobs[0].job_id, 801);
        client.commit_etags(batch2.pending_etags).await;

        let batch3 = client
            .reconcile_queued_jobs_staged(&["acme/app".to_string()])
            .await
            .unwrap();
        assert!(batch3.jobs.is_empty());

        srv.abort();
    }
}
