// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! GitHub App authentication, ephemeral JIT runner minting, and conditional-ETag
//! queue reconciliation for `fleet-hookd`.
//!
//! Security properties:
//! - Prefers a GitHub App installation token (independent 5,000+/hr rate limit,
//!   auto-refreshed 10 min before expiry and on 401).
//! - Neither private keys, JWTs, tokens, nor `encoded_jit_config` are ever logged.
//! - Reconciliation uses `If-None-Match` ETags so unchanged polls return free 304s.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use base64::Engine as _;
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use reqwest::header::{ACCEPT, AUTHORIZATION, ETAG, IF_NONE_MATCH, USER_AGENT};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;
use tracing::{debug, warn};

use crate::config::{GitHubConfig, RunTrust};
use crate::pool::QueuedJob;
use crate::state::now_epoch_s;

const API_VERSION_HEADER: &str = "X-GitHub-Api-Version";
const API_VERSION: &str = "2022-11-28";
const UA: &str = "fleet-hookd/0.2";
/// Refresh cached installation tokens this many seconds before GitHub's 1-hour expiry.
const REFRESH_MARGIN_S: u64 = 600;
/// Cache verified workflow run trust metadata for 10 minutes per `run_id`.
const RUN_TRUST_TTL_S: u64 = 600;
/// Cap in-memory conditional ETag entries to prevent unbounded growth.
const MAX_ETAGS: usize = 2048;

/// Snapshot of the GitHub API rate-limit headers seen by this client.
#[derive(Debug, Clone, Default, Serialize)]
pub struct RateLimitSnapshot {
    pub remaining: Option<u64>,
    pub limit: Option<u64>,
    pub reset_at_s: Option<u64>,
    pub limited_until_s: Option<u64>,
    pub is_limited: bool,
}

#[derive(Default)]
struct RateLimitState {
    remaining: Option<u64>,
    limit: Option<u64>,
    reset_at_s: Option<u64>,
    limited_until_s: Option<u64>,
}

/// Single-use JIT runner registration returned by GitHub.
/// Deliberately omits `Debug` printing of `encoded_jit_config` so secrets never hit logs.
pub struct JitRegistration {
    pub runner_id: u64,
    pub runner_name: String,
    pub encoded_jit_config: String,
}

enum AuthMode {
    App {
        app_id: u64,
        installation_id: u64,
        encoding_key: Arc<EncodingKey>,
        cached: Mutex<Option<CachedToken>>,
    },
    StaticToken(String),
    Unconfigured,
}

struct OrgAuthEntry {
    auth: AuthMode,
    runner_group_id: u64,
}

struct CachedToken {
    token: String,
    expires_at_s: u64,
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

#[derive(Deserialize)]
struct RepoRef {
    full_name: String,
    #[serde(default)]
    default_branch: Option<String>,
}

#[derive(Deserialize)]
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

pub struct GitHubClient {
    http: Client,
    api_url: String,
    auth: AuthMode,
    org_auths: HashMap<String, OrgAuthEntry>,
    runner_group_id: u64,
    runner_name_prefix: String,
    etags: Mutex<HashMap<String, String>>,
    run_trust_cache: Mutex<HashMap<u64, (RunTrust, u64)>>,
    rate_limit: Mutex<RateLimitState>,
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
                    cached: Mutex::new(None),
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
                cached: Mutex::new(None),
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
            org_auths,
            runner_group_id: cfg.runner_group_id,
            runner_name_prefix: cfg.runner_name_prefix.clone(),
            etags: Mutex::new(HashMap::new()),
            run_trust_cache: Mutex::new(HashMap::new()),
            rate_limit: Mutex::new(RateLimitState::default()),
        }))
    }

    fn resolve_org(&self, org: Option<&str>) -> (&AuthMode, u64) {
        if let Some(o) = org {
            if let Some(entry) = self.org_auths.get(&o.to_ascii_lowercase()) {
                return (&entry.auth, entry.runner_group_id);
            }
        }
        (&self.auth, self.runner_group_id)
    }

    /// Current GitHub API rate-limit status for `/health` and `/state`.
    pub async fn rate_limit_snapshot(&self) -> RateLimitSnapshot {
        let now = now_epoch_s();
        let rl = self.rate_limit.lock().await;
        let is_limited = rl.limited_until_s.is_some_and(|u| now < u);
        RateLimitSnapshot {
            remaining: rl.remaining,
            limit: rl.limit,
            reset_at_s: rl.reset_at_s,
            limited_until_s: if is_limited { rl.limited_until_s } else { None },
            is_limited,
        }
    }

    async fn rate_limited_until(&self, now: u64) -> Option<u64> {
        let rl = self.rate_limit.lock().await;
        rl.limited_until_s.filter(|&u| now < u)
    }

    async fn record_rate_limit(&self, status: StatusCode, headers: &reqwest::header::HeaderMap) {
        let now = now_epoch_s();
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

        let mut rl = self.rate_limit.lock().await;
        if let Some(r) = remaining {
            rl.remaining = Some(r);
        }
        if let Some(l) = limit {
            rl.limit = Some(l);
        }
        if let Some(ts) = reset_at {
            rl.reset_at_s = Some(ts);
        }

        let is_rate_error = status == StatusCode::TOO_MANY_REQUESTS
            || (status == StatusCode::FORBIDDEN && (remaining == Some(0) || retry_after.is_some()));
        if is_rate_error || remaining == Some(0) {
            let until = retry_after
                .map(|s| now.saturating_add(s.clamp(5, 3600)))
                .or(reset_at)
                .unwrap_or_else(|| now.saturating_add(60));
            // Bound backoff to at most 1 hour + 60s in case of clock skew.
            let capped = until.min(now.saturating_add(3660));
            if capped > now {
                rl.limited_until_s = Some(capped);
            }
        } else if status.is_success() && remaining.is_some_and(|r| r > 0) {
            rl.limited_until_s = None;
        }
    }

    /// Seed the `run_trust_cache` from an HMAC-verified `workflow_run` webhook payload so
    /// subsequent `workflow_job` deliveries for the same run require zero GitHub API calls.
    pub async fn cache_run_trust(&self, run_id: u64, trust: RunTrust) {
        let now = now_epoch_s();
        let mut cache = self.run_trust_cache.lock().await;
        if cache.len() > 1024 {
            cache.retain(|_, (_, exp)| *exp > now);
        }
        cache.insert(run_id, (trust, now.saturating_add(RUN_TRUST_TTL_S)));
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
        let url = format!(
            "{}/orgs/{org}/actions/runners/generate-jitconfig",
            self.api_url
        );
        let (_, runner_group_id) = self.resolve_org(Some(org));
        let body = JitRequest {
            name: runner_name,
            runner_group_id,
            labels,
            work_folder,
        };

        for attempt in 0..2 {
            let token = self.bearer_token_for(Some(org), attempt > 0).await?;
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
            self.record_rate_limit(resp.status(), resp.headers()).await;

            if resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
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
    /// while GitHub still reports it `offline` and `!busy`).
    pub async fn delete_runner_if_offline(&self, org: &str, runner_id: u64) -> Result<bool> {
        let url = format!("{}/orgs/{org}/actions/runners/{runner_id}", self.api_url);
        for attempt in 0..2 {
            let token = self.bearer_token_for(Some(org), attempt > 0).await?;
            let get_resp = self
                .http
                .get(&url)
                .header(USER_AGENT, UA)
                .header(ACCEPT, "application/vnd.github+json")
                .header(API_VERSION_HEADER, API_VERSION)
                .header(AUTHORIZATION, format!("Bearer {token}"))
                .send()
                .await?;
            self.record_rate_limit(get_resp.status(), get_resp.headers())
                .await;

            if get_resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            if get_resp.status() == StatusCode::NOT_FOUND || !get_resp.status().is_success() {
                return Ok(false);
            }
            let detail: RunnerDetail = get_resp.json().await?;
            if detail.busy || !detail.status.eq_ignore_ascii_case("offline") {
                return Ok(false);
            }

            let del_resp = self
                .http
                .delete(&url)
                .header(USER_AGENT, UA)
                .header(ACCEPT, "application/vnd.github+json")
                .header(API_VERSION_HEADER, API_VERSION)
                .header(AUTHORIZATION, format!("Bearer {token}"))
                .send()
                .await?;
            self.record_rate_limit(del_resp.status(), del_resp.headers())
                .await;
            return Ok(del_resp.status().is_success());
        }
        Ok(false)
    }

    /// Fetch (and cache) trust metadata for a parent `workflow_run` so the host can
    /// reject fork PRs and disallowed events while allowing any same-repo branch.
    pub async fn get_run_trust(&self, repo_full_name: &str, run_id: u64) -> Result<RunTrust> {
        let now = now_epoch_s();
        {
            let cache = self.run_trust_cache.lock().await;
            if let Some((trust, expires_at)) = cache.get(&run_id) {
                if now < *expires_at {
                    return Ok(trust.clone());
                }
            }
        }
        if let Some(until) = self.rate_limited_until(now).await {
            bail!(
                "GitHub API rate-limited until epoch {until} ({}s remaining)",
                until.saturating_sub(now)
            );
        }

        let org = repo_full_name.split('/').next();
        let url = format!(
            "{}/repos/{repo_full_name}/actions/runs/{run_id}",
            self.api_url
        );
        for attempt in 0..2 {
            let token = self.bearer_token_for(org, attempt > 0).await?;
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
            self.record_rate_limit(resp.status(), resp.headers()).await;
            if resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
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

    /// Conditional-ETag scan of active `queued` and `in_progress` workflow runs across `repos`
    /// to recover any `workflow_job` `queued` events missed during downtime or webhook drops.
    pub async fn reconcile_queued_jobs(&self, repos: &[String]) -> Result<Vec<QueuedJob>> {
        let mut found = Vec::new();
        let now = now_epoch_s();
        if let Some(until) = self.rate_limited_until(now).await {
            warn!(
                reset_at_s = until,
                wait_s = until.saturating_sub(now),
                "skipping reconcile: GitHub API rate-limited"
            );
            return Ok(found);
        }

        for full_name in repos {
            let org = full_name.split('/').next();
            let short = full_name.split('/').nth(1).unwrap_or(full_name).to_string();
            for status in ["queued", "in_progress"] {
                if self.rate_limited_until(now_epoch_s()).await.is_some() {
                    return Ok(found);
                }
                let runs_url = format!(
                    "{}/repos/{full_name}/actions/runs?status={status}&per_page=30",
                    self.api_url
                );
                let Some(runs) = self
                    .get_conditional::<WorkflowRunsResponse>(org, &runs_url)
                    .await?
                else {
                    // 304 Not Modified — nothing changed for this repo/status.
                    continue;
                };
                for run in runs.workflow_runs {
                    if self.rate_limited_until(now_epoch_s()).await.is_some() {
                        return Ok(found);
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
                    let Some(jobs) = self
                        .get_conditional::<WorkflowJobsResponse>(org, &jobs_url)
                        .await?
                    else {
                        continue;
                    };
                    for job in jobs.jobs {
                        if job.status == "queued" {
                            found.push(QueuedJob {
                                job_id: job.id,
                                run_id: job.run_id,
                                repo_name: short.clone(),
                                repo_full_name: full_name.clone(),
                                head_branch: run.head_branch.clone(),
                                head_sha: run.head_sha.clone(),
                                job_name: job.name,
                                labels: job.labels,
                                queued_at_s: now,
                                run_verified: false,
                            });
                        }
                    }
                }
            }
        }
        Ok(found)
    }

    async fn get_conditional<T: for<'de> Deserialize<'de>>(
        &self,
        org: Option<&str>,
        url: &str,
    ) -> Result<Option<T>> {
        if self.rate_limited_until(now_epoch_s()).await.is_some() {
            return Ok(None);
        }
        let prev_etag = self.etags.lock().await.get(url).cloned();
        for attempt in 0..2 {
            let token = self.bearer_token_for(org, attempt > 0).await?;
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
            self.record_rate_limit(resp.status(), resp.headers()).await;
            if resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            if resp.status() == StatusCode::NOT_MODIFIED {
                debug!(%url, "304 Not Modified");
                return Ok(None);
            }
            if !resp.status().is_success() {
                warn!(%url, status = %resp.status(), "reconcile GET failed");
                return Ok(None);
            }
            if let Some(etag) = resp.headers().get(ETAG).and_then(|v| v.to_str().ok()) {
                let mut map = self.etags.lock().await;
                if map.len() >= MAX_ETAGS {
                    map.clear();
                }
                map.insert(url.to_string(), etag.to_string());
            }
            let parsed = resp.json::<T>().await?;
            return Ok(Some(parsed));
        }
        Ok(None)
    }

    async fn bearer_token_for(&self, org: Option<&str>, force_refresh: bool) -> Result<String> {
        let (auth, _) = self.resolve_org(org);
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
            } => {
                let mut guard = cached.lock().await;
                let now = now_epoch_s();
                if !force_refresh {
                    if let Some(ref c) = *guard {
                        if now + REFRESH_MARGIN_S < c.expires_at_s {
                            return Ok(c.token.clone());
                        }
                    }
                }
                let jwt = sign_app_jwt(*app_id, encoding_key, now)?;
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
                if !resp.status().is_success() {
                    let status = resp.status();
                    let text = resp.text().await.unwrap_or_default();
                    bail!("GitHub App token exchange failed ({status}): {text}");
                }
                let parsed: AccessTokenResponse = resp.json().await?;
                let expires_at_s = now.saturating_add(3600);
                let token = parsed.token;
                *guard = Some(CachedToken {
                    token: token.clone(),
                    expires_at_s,
                });
                Ok(token)
            }
        }
    }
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
    let _ = SystemTime::now().duration_since(UNIX_EPOCH);
    bail!("no GitHub App credentials and neither ${env_key} nor github.token_file is set")
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::State;
    use axum::http::HeaderMap;
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    #[test]
    fn decodes_raw_and_base64_pem() {
        let pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----\n";
        assert_eq!(decode_pem_bytes(pem).unwrap(), pem.trim().as_bytes());
        let b64 = base64::engine::general_purpose::STANDARD.encode(pem.as_bytes());
        assert_eq!(decode_pem_bytes(&b64).unwrap(), pem.as_bytes());
        assert!(decode_pem_bytes("not-a-key").is_err());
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
                get(|| async {
                    Json(serde_json::json!({
                        "jobs": [
                            { "id": 901, "run_id": 500, "name": "build", "status": "queued", "labels": ["self-hosted", "acme-linux-arm64"] },
                            { "id": 902, "run_id": 500, "name": "done", "status": "completed", "labels": ["self-hosted", "acme-linux-arm64"] }
                        ]
                    }))
                }),
            )
            .with_state(hits_clone);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = Arc::new(GitHubClient {
            http: Client::new(),
            api_url: format!("http://{addr}"),
            auth: AuthMode::StaticToken("test-pat".to_string()),
            org_auths: HashMap::new(),
            runner_group_id: 3,
            runner_name_prefix: "acme".to_string(),
            etags: Mutex::new(HashMap::new()),
            run_trust_cache: Mutex::new(HashMap::new()),
            rate_limit: Mutex::new(RateLimitState::default()),
        });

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

        let client = GitHubClient {
            http: Client::new(),
            api_url: format!("http://{addr}"),
            auth: AuthMode::StaticToken("test-pat".to_string()),
            org_auths: HashMap::new(),
            runner_group_id: 3,
            runner_name_prefix: "acme".to_string(),
            etags: Mutex::new(HashMap::new()),
            run_trust_cache: Mutex::new(HashMap::new()),
            rate_limit: Mutex::new(RateLimitState::default()),
        };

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
    async fn backs_off_on_rate_limit_without_hammering_api() {
        use axum::http::HeaderMap;
        use axum::response::IntoResponse;
        use axum::routing::get;
        use axum::Router;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::net::TcpListener;

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = hits.clone();
        let reset_at = now_epoch_s() + 300;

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
                        headers.insert("x-ratelimit-reset", reset_at.to_string().parse().unwrap());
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

        let client = GitHubClient {
            http: Client::new(),
            api_url: format!("http://{addr}"),
            auth: AuthMode::StaticToken("test-pat".to_string()),
            org_auths: HashMap::new(),
            runner_group_id: 3,
            runner_name_prefix: "acme".to_string(),
            etags: Mutex::new(HashMap::new()),
            run_trust_cache: Mutex::new(HashMap::new()),
            rate_limit: Mutex::new(RateLimitState::default()),
        };

        // First reconcile hits 403 on the first repo/status and immediately stops.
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

        let mut org_auths = HashMap::new();
        org_auths.insert(
            "rtci-dev".to_string(),
            OrgAuthEntry {
                auth: AuthMode::StaticToken("tok-rtci".to_string()),
                runner_group_id: 7,
            },
        );
        let client = GitHubClient {
            http: Client::new(),
            api_url: format!("http://{addr}"),
            auth: AuthMode::StaticToken("tok-brainwires".to_string()),
            org_auths,
            runner_group_id: 3,
            runner_name_prefix: "denext".to_string(),
            etags: Mutex::new(HashMap::new()),
            run_trust_cache: Mutex::new(HashMap::new()),
            rate_limit: Mutex::new(RateLimitState::default()),
        };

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
}
