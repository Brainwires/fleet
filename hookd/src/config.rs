// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! Webhook configuration (TOML) for `fleet-hookd`.
//!
//! Supports two unified capabilities in one per-host config:
//! 1. `[repos.<name>.<branch|tags>]`: direct push/tag pipelines (drop-in compatible
//!    with `webhook.toml`).
//! 2. `[github]` + `[runner]` + `[[pools]]`: instant, webhook-driven GitHub Actions
//!    runner pools with GitHub App JIT minting, host RAM/VM budgets, ref allowlists,
//!    warm-slot run affinity, and conditional-ETag safety-net reconciliation.

use std::collections::{HashMap, HashSet};
use std::num::{NonZeroU32, NonZeroUsize};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::bail;
use serde::Deserialize;

use crate::spool::SpoolRotation;

/// Explicit resource limit replacing raw `0 = unlimited` sentinels internally.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit<T> {
    Unlimited,
    Cap(T),
}

impl Limit<NonZeroU32> {
    pub fn from_raw_u32(raw: u32) -> Self {
        match NonZeroU32::new(raw) {
            Some(cap) => Self::Cap(cap),
            None => Self::Unlimited,
        }
    }
}

/// Explicit trust verification policy derived from `[runner]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrustPolicy {
    RefAllowlist,
    SameRepoRun {
        allowed_events: Vec<String>,
        any_ref_events: Vec<String>,
    },
}

/// Explicit pool operating mode derived from `[[pools]]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PoolMode {
    Direct,
    JitSandbox {
        ready_marker: String,
        ready_timeout: Duration,
        work_folder: String,
    },
}

/// Top-level `fleet-hookd` configuration.
#[derive(Debug, Clone, Deserialize)]
pub struct WebhookConfig {
    #[serde(default)]
    pub server: ServerConfig,
    /// Optional GitHub API / GitHub App configuration for JIT runner minting and reconciliation.
    #[serde(default)]
    pub github: Option<GitHubConfig>,
    /// Direct push/tag deployments keyed by GitHub repo short name (`repository.name`)
    /// or full name (`owner/name`).
    #[serde(default)]
    pub repos: HashMap<String, RepoConfig>,
    /// Host-level runner limits and policy (optional).
    #[serde(default)]
    pub runner: RunnerConfig,
    /// Self-hosted runner pools hosted by this machine (optional).
    #[serde(default)]
    pub pools: Vec<PoolConfig>,
}

impl WebhookConfig {
    pub fn load(path: &Path) -> anyhow::Result<Self> {
        let content = std::fs::read_to_string(path)?;
        Self::from_toml_str(&content)
    }

    /// Parse TOML and enforce startup invariants fail-fast.
    pub fn from_toml_str(content: &str) -> anyhow::Result<Self> {
        let cfg: Self = toml::from_str(content)?;
        cfg.validate()?;
        Ok(cfg)
    }

    /// Validate cross-section and per-pool invariants at startup so misconfigurations
    /// fail fast instead of silently rejecting or starving jobs at runtime.
    pub fn validate(&self) -> anyhow::Result<()> {
        if self.runner.verify_same_repo_run && self.github.is_none() {
            bail!(
                "runner.verify_same_repo_run = true requires a [github] section for workflow_run trust verification"
            );
        }

        if let Some(gh) = &self.github {
            let mut seen_orgs = HashSet::new();
            for org_cfg in &gh.orgs {
                let normalized = org_cfg.org.trim().to_ascii_lowercase();
                if normalized.is_empty() {
                    bail!("github.orgs[].org must not be empty");
                }
                if !seen_orgs.insert(normalized.clone()) {
                    bail!("duplicate github.orgs entry for '{normalized}'");
                }
                if org_cfg.installation_id.is_some() && gh.app_id.is_none() {
                    bail!(
                        "github.orgs ({}) sets installation_id but github.app_id is unset",
                        org_cfg.org
                    );
                }
            }
        }

        let ram_limit = self.runner.ram_limit();
        let mut seen_pools = HashSet::new();
        for pool in &self.pools {
            if pool.name.trim().is_empty() {
                bail!("pool name must not be empty");
            }
            if !seen_pools.insert(pool.name.clone()) {
                bail!("duplicate pool name '{}'", pool.name);
            }
            if pool.labels.is_empty() || pool.labels.iter().any(|l| l.trim().is_empty()) {
                bail!(
                    "pool '{}' must define at least one non-empty label",
                    pool.name
                );
            }
            if NonZeroUsize::new(pool.slots).is_none() {
                bail!("pool '{}' must configure slots >= 1 (got 0)", pool.name);
            }
            if let Limit::Cap(max_ram) = ram_limit {
                if pool.mem_gb > max_ram.get() {
                    bail!(
                        "pool '{}' mem_gb ({}) exceeds runner.max_ram_gb ({}); jobs would starve permanently",
                        pool.name,
                        pool.mem_gb,
                        max_ram.get()
                    );
                }
            }
            match pool.mode() {
                PoolMode::Direct => {}
                PoolMode::JitSandbox {
                    ready_marker,
                    ready_timeout,
                    ..
                } => {
                    if self.github.is_none() {
                        bail!(
                            "pool '{}' has jit = true but [github] is not configured",
                            pool.name
                        );
                    }
                    if ready_marker.trim().is_empty() {
                        bail!(
                            "pool '{}' has jit = true but ready_marker is empty",
                            pool.name
                        );
                    }
                    if ready_timeout.is_zero() {
                        bail!(
                            "pool '{}' has jit = true but ready_timeout_seconds is 0",
                            pool.name
                        );
                    }
                }
            }
        }
        Ok(())
    }

    /// Deployment for a repo + ref. Checks `full_name` first, then short `repo` name.
    /// Tags prefer the `tags` deployment (falling back to `production`); branches look up
    /// the branch name directly.
    pub fn get_deployment(
        &self,
        repo: &str,
        full_name: Option<&str>,
        ref_name: &str,
        is_tag: bool,
    ) -> Option<&DeploymentConfig> {
        let repo_config = full_name
            .and_then(|f| self.repos.get(f))
            .or_else(|| self.repos.get(repo))?;
        if is_tag {
            repo_config
                .deployments
                .get("tags")
                .or_else(|| repo_config.deployments.get("production"))
        } else {
            repo_config.deployments.get(ref_name)
        }
    }

    /// Environment variable names that hold `fleet-hookd` credentials and must be scrubbed
    /// before spawning any deployment or runner launcher subprocess.
    pub fn secret_env_vars(&self) -> Vec<String> {
        let mut keys = vec![
            "FLEET_HOOKD_SECRET".to_string(),
            "FLEET_HOOKD_SECRET_FILE".to_string(),
            "RMD_CI_SECRET".to_string(),
            "RMD_CI_SECRET_FILE".to_string(),
            "FLEET_HOOKD_ADMIN_TOKEN".to_string(),
            "FLEET_HOOKD_ADMIN_TOKEN_FILE".to_string(),
            "FLEET_HOOKD_GITHUB_APP_KEY".to_string(),
            "FLEET_HOOKD_GITHUB_TOKEN".to_string(),
        ];
        if let Some(gh) = &self.github {
            if let Some(k) = &gh.private_key_env {
                if !k.trim().is_empty() && !keys.iter().any(|existing| existing == k) {
                    keys.push(k.clone());
                }
            }
            if let Some(k) = &gh.token_env {
                if !k.trim().is_empty() && !keys.iter().any(|existing| existing == k) {
                    keys.push(k.clone());
                }
            }
            for org_cfg in &gh.orgs {
                if let Some(k) = &org_cfg.token_env {
                    if !k.trim().is_empty() && !keys.iter().any(|existing| existing == k) {
                        keys.push(k.clone());
                    }
                }
            }
        }
        keys
    }
}

/// Server bind and optional JSONL webhook spool configuration.
#[derive(Debug, Clone, Deserialize)]
pub struct ServerConfig {
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default = "default_bind")]
    pub bind: String,
    /// Optional JSONL spool file where verified webhook envelopes are appended for Fleet.
    #[serde(default)]
    pub spool_file: Option<PathBuf>,
    /// Rotate the spool file to `<spool_file>.1` once it exceeds this size (bytes; 0 = disabled).
    #[serde(default = "default_spool_max_bytes")]
    pub spool_max_bytes: u64,
}

impl ServerConfig {
    pub fn spool_rotation(&self) -> SpoolRotation {
        SpoolRotation::from_raw(self.spool_max_bytes)
    }
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            port: default_port(),
            bind: default_bind(),
            spool_file: None,
            spool_max_bytes: default_spool_max_bytes(),
        }
    }
}

fn default_port() -> u16 {
    3033
}

/// Loopback by default — meant to sit behind a tunnel or reverse proxy.
fn default_bind() -> String {
    "127.0.0.1".to_string()
}

fn default_spool_max_bytes() -> u64 {
    20 * 1024 * 1024
}

/// Per-organization GitHub authentication and runner group override.
#[derive(Debug, Clone, Deserialize)]
pub struct GitHubOrgConfig {
    /// GitHub organization/owner login (matched case-insensitively).
    pub org: String,
    /// GitHub App installation ID for this org (uses `[github].app_id` and private key).
    #[serde(default)]
    pub installation_id: Option<u64>,
    /// Optional environment variable holding a token for this org.
    #[serde(default)]
    pub token_env: Option<String>,
    /// Optional file holding a token for this org.
    #[serde(default)]
    pub token_file: Option<PathBuf>,
    /// Organization runner group id for JIT runner registration (falls back to `[github].runner_group_id`).
    #[serde(default)]
    pub runner_group_id: Option<u64>,
}

/// GitHub API authentication (GitHub App installation token preferred; PAT fallback)
/// and safety-net reconciliation settings.
#[derive(Debug, Clone, Deserialize)]
pub struct GitHubConfig {
    /// GitHub REST API base URL (overridable for tests or GitHub Enterprise).
    #[serde(default = "default_github_api_url")]
    pub api_url: String,
    /// GitHub App ID (paired with `installation_id` and private key).
    #[serde(default)]
    pub app_id: Option<u64>,
    /// GitHub App installation ID for the default organization.
    #[serde(default)]
    pub installation_id: Option<u64>,
    /// Environment variable holding the GitHub App private key (PEM or single-line base64 PEM).
    #[serde(default)]
    pub private_key_env: Option<String>,
    /// File containing the GitHub App private key (PEM or single-line base64 PEM).
    #[serde(default)]
    pub private_key_file: Option<PathBuf>,
    /// Fallback environment variable holding a fine-grained PAT (if not using a GitHub App).
    #[serde(default)]
    pub token_env: Option<String>,
    /// Fallback file holding a fine-grained PAT.
    #[serde(default)]
    pub token_file: Option<PathBuf>,
    /// Organization runner group id for JIT runner registration (default 1 = Default group).
    #[serde(default = "default_runner_group_id")]
    pub runner_group_id: u64,
    /// Prefix for ephemeral JIT runner names (`<prefix>-<pool>-<slot>-<epoch>`).
    #[serde(default = "default_runner_name_prefix")]
    pub runner_name_prefix: String,
    /// Interval in seconds for conditional-ETag safety-net queue reconciliation (0 = disabled).
    #[serde(default = "default_reconcile_seconds")]
    pub reconcile_seconds: u64,
    /// Repositories (`owner/name`) scanned during startup & periodic reconciliation.
    #[serde(default)]
    pub reconcile_repos: Vec<String>,
    /// Optional per-organization auth & runner group overrides for multi-org hosts.
    #[serde(default)]
    pub orgs: Vec<GitHubOrgConfig>,
}

impl GitHubConfig {
    pub fn reconcile_interval(&self) -> Option<Duration> {
        if self.reconcile_seconds == 0 || self.reconcile_repos.is_empty() {
            None
        } else {
            Some(Duration::from_secs(self.reconcile_seconds))
        }
    }
}

fn default_github_api_url() -> String {
    "https://api.github.com".to_string()
}

fn default_runner_group_id() -> u64 {
    1
}

fn default_runner_name_prefix() -> String {
    "fleet".to_string()
}

fn default_reconcile_seconds() -> u64 {
    300
}

/// Host-wide runner settings and resource budgets.
#[derive(Debug, Clone, Deserialize)]
pub struct RunnerConfig {
    /// Human-readable host identifier reported by `/health` and `/state`.
    #[serde(default = "default_host_id")]
    pub host_id: String,
    /// Optional GitHub organization/owner restriction (case-insensitive). Empty = any owner (unless `orgs` is set).
    #[serde(default)]
    pub org: Option<String>,
    /// Optional list of allowed GitHub organizations/owners (case-insensitive, combined with `org`).
    #[serde(default)]
    pub orgs: Vec<String>,
    /// Shared RAM budget across all pools on this host (GiB; 0 = unlimited).
    #[serde(default)]
    pub max_ram_gb: u32,
    /// Shared VM slot cap across pools with `uses_vm = true` (0 = unlimited).
    #[serde(default)]
    pub max_vms: u32,
    /// Seconds to reserve a just-finished slot for the same `run_id` so the next stage
    /// of a multi-stage workflow starts without re-queueing (0 = disable warm affinity).
    #[serde(default = "default_warm_hold_seconds")]
    pub warm_hold_seconds: u64,
    /// Allowed repositories (`owner/repo` or short `repo`). Empty = all repos in `org`.
    #[serde(default)]
    pub allowed_repos: Vec<String>,
    /// Allowed branch/tag patterns (exact or trailing `*` prefix, e.g. `train/*`).
    /// Empty = allow all refs.
    #[serde(default)]
    pub allowed_refs: Vec<String>,
    /// Verify each job's parent `workflow_run` via GitHub API before launching:
    /// requires `head_repository == repository` (blocks fork PRs), requires `event`
    /// to be in `allowed_events`, and allows any same-repo branch for `any_ref_events`.
    #[serde(default)]
    pub verify_same_repo_run: bool,
    /// Allowed GitHub Actions trigger events when `verify_same_repo_run = true`.
    #[serde(default = "default_allowed_events")]
    pub allowed_events: Vec<String>,
    /// Subset of `allowed_events` permitted on any branch of a same-repo run.
    #[serde(default = "default_any_ref_events")]
    pub any_ref_events: Vec<String>,
}

/// Verified trust metadata fetched for a parent `workflow_run`.
#[derive(Debug, Clone)]
pub struct RunTrust {
    /// True iff `head_repository.full_name == repository.full_name` (never a fork).
    pub same_repo: bool,
    /// GitHub Actions trigger event (`push`, `pull_request`, `workflow_dispatch`, `schedule`, ...).
    pub event: String,
    /// Repository default branch name (e.g. `main`, `master`).
    pub default_branch: Option<String>,
}

fn default_allowed_events() -> Vec<String> {
    vec![
        "push".to_string(),
        "workflow_dispatch".to_string(),
        "schedule".to_string(),
        "pull_request".to_string(),
    ]
}

fn default_any_ref_events() -> Vec<String> {
    vec![
        "push".to_string(),
        "workflow_dispatch".to_string(),
        "pull_request".to_string(),
    ]
}

impl Default for RunnerConfig {
    fn default() -> Self {
        Self {
            host_id: default_host_id(),
            org: None,
            orgs: Vec::new(),
            max_ram_gb: 0,
            max_vms: 0,
            warm_hold_seconds: default_warm_hold_seconds(),
            allowed_repos: Vec::new(),
            allowed_refs: Vec::new(),
            verify_same_repo_run: false,
            allowed_events: default_allowed_events(),
            any_ref_events: default_any_ref_events(),
        }
    }
}

impl RunnerConfig {
    pub fn ram_limit(&self) -> Limit<NonZeroU32> {
        Limit::from_raw_u32(self.max_ram_gb)
    }

    pub fn vm_limit(&self) -> Limit<NonZeroU32> {
        Limit::from_raw_u32(self.max_vms)
    }

    pub fn warm_hold(&self) -> Option<Duration> {
        if self.warm_hold_seconds == 0 {
            None
        } else {
            Some(Duration::from_secs(self.warm_hold_seconds))
        }
    }

    pub fn trust_policy(&self) -> TrustPolicy {
        if self.verify_same_repo_run {
            TrustPolicy::SameRepoRun {
                allowed_events: self.allowed_events.clone(),
                any_ref_events: self.any_ref_events.clone(),
            }
        } else {
            TrustPolicy::RefAllowlist
        }
    }

    /// Check organization and repository allowlist without evaluating branch rules.
    pub fn allows_org_and_repo(&self, repo_full_name: &str) -> bool {
        if self.org.is_some() || !self.orgs.is_empty() {
            let owner = repo_full_name.split('/').next().unwrap_or("");
            let org_ok = self
                .org
                .as_deref()
                .is_some_and(|o| owner.eq_ignore_ascii_case(o))
                || self.orgs.iter().any(|o| owner.eq_ignore_ascii_case(o));
            if !org_ok {
                return false;
            }
        }
        if !self.allowed_repos.is_empty() {
            let short = repo_full_name.split('/').nth(1).unwrap_or(repo_full_name);
            let ok = self
                .allowed_repos
                .iter()
                .any(|r| r.eq_ignore_ascii_case(repo_full_name) || r.eq_ignore_ascii_case(short));
            if !ok {
                return false;
            }
        }
        true
    }

    /// Whether `repo_full_name` (`owner/repo`) and optional `head_branch` pass this host's policy.
    pub fn allows_job(&self, repo_full_name: &str, head_branch: Option<&str>) -> bool {
        if !self.allows_org_and_repo(repo_full_name) {
            return false;
        }
        if !self.allowed_refs.is_empty() {
            let Some(branch) = head_branch else {
                return false;
            };
            let ok = self.allowed_refs.iter().any(|pat| matches_ref(pat, branch));
            if !ok {
                return false;
            }
        }
        true
    }

    /// Evaluate org-wide same-repo vetting against a fetched `RunTrust` record.
    pub fn allows_verified_run(
        &self,
        repo_full_name: &str,
        head_branch: Option<&str>,
        trust: &RunTrust,
    ) -> bool {
        if !self.allows_org_and_repo(repo_full_name) {
            return false;
        }
        if !trust.same_repo {
            return false;
        }
        let event_allowed = self
            .allowed_events
            .iter()
            .any(|e| e.eq_ignore_ascii_case(&trust.event));
        if !event_allowed {
            return false;
        }
        let any_ref = self
            .any_ref_events
            .iter()
            .any(|e| e.eq_ignore_ascii_case(&trust.event));
        if any_ref {
            return true;
        }
        if self.allowed_refs.is_empty() {
            return true;
        }
        let Some(branch) = head_branch else {
            return false;
        };
        if trust.default_branch.as_deref() == Some(branch) {
            return true;
        }
        self.allowed_refs.iter().any(|pat| matches_ref(pat, branch))
    }
}

fn matches_ref(pattern: &str, value: &str) -> bool {
    if let Some(prefix) = pattern.strip_suffix('*') {
        value.starts_with(prefix)
    } else {
        pattern == value
    }
}

fn default_host_id() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| "local-host".to_string())
}

fn default_warm_hold_seconds() -> u64 {
    90
}

/// One runner pool served by this host in response to `workflow_job` webhooks.
#[derive(Debug, Clone, Deserialize)]
pub struct PoolConfig {
    /// Pool name (e.g. `linux-arm64`, `mac-arm`).
    pub name: String,
    /// Labels that a queued job must request for this pool to match.
    /// Every label listed here must appear in the job's `labels` array.
    pub labels: Vec<String>,
    /// Additional labels attached to minted JIT runners (optional).
    #[serde(default)]
    pub extra_labels: Vec<String>,
    /// Concurrent slots for this pool.
    #[serde(default = "default_slots")]
    pub slots: usize,
    /// RAM budget consumed by each busy slot (GiB, counted against `runner.max_ram_gb`).
    #[serde(default)]
    pub mem_gb: u32,
    /// Whether each busy slot counts against `runner.max_vms`.
    #[serde(default)]
    pub uses_vm: bool,
    /// Runner work directory passed to GitHub's `generate-jitconfig` (default `_work`).
    #[serde(default = "default_work_folder")]
    pub work_folder: String,
    /// Enable the `READY` -> mint JIT -> stdin handoff -> `VERDICT` launcher protocol.
    #[serde(default)]
    pub jit: bool,
    /// Marker printed by the launcher once its disposable sandbox is ready for the JIT config.
    #[serde(default = "default_ready_marker")]
    pub ready_marker: String,
    /// Seconds to wait for `ready_marker` before aborting the sandbox boot.
    #[serde(default = "default_ready_timeout_seconds")]
    pub ready_timeout_seconds: u64,
    /// Working directory for the launcher command.
    pub working_dir: PathBuf,
    /// Command executed to launch an ephemeral sandbox/runner for a claimed job.
    pub command: CommandConfig,
}

impl PoolConfig {
    /// Explicit operating mode (`Direct` vs `JitSandbox`).
    pub fn mode(&self) -> PoolMode {
        if self.jit {
            PoolMode::JitSandbox {
                ready_marker: self.ready_marker.clone(),
                ready_timeout: Duration::from_secs(self.ready_timeout_seconds),
                work_folder: self.work_folder.clone(),
            }
        } else {
            PoolMode::Direct
        }
    }

    /// Validated non-zero slot count (defaults to 1 if called on an unvalidated test struct).
    pub fn slot_count(&self) -> NonZeroUsize {
        NonZeroUsize::new(self.slots).unwrap_or(NonZeroUsize::MIN)
    }

    /// True if all of this pool's required `labels` are present in `job_labels`.
    pub fn matches_labels(&self, job_labels: &[String]) -> bool {
        !self.labels.is_empty()
            && self
                .labels
                .iter()
                .all(|req| job_labels.iter().any(|l| l.eq_ignore_ascii_case(req)))
    }

    /// Labels to register on a minted JIT runner (`self-hosted` + `labels` + `extra_labels`, deduplicated).
    pub fn jit_labels(&self) -> Vec<String> {
        let mut out = vec!["self-hosted".to_string()];
        for l in self.labels.iter().chain(self.extra_labels.iter()) {
            if !out.iter().any(|x| x.eq_ignore_ascii_case(l)) {
                out.push(l.clone());
            }
        }
        out
    }
}

fn default_slots() -> usize {
    1
}

fn default_work_folder() -> String {
    "_work".to_string()
}

fn default_ready_marker() -> String {
    "DENEXT_RUNNER_READY".to_string()
}

fn default_ready_timeout_seconds() -> u64 {
    300
}

#[derive(Debug, Clone, Deserialize)]
pub struct RepoConfig {
    /// Deployments keyed by branch name or "tags".
    #[serde(flatten)]
    pub deployments: HashMap<String, DeploymentConfig>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeploymentConfig {
    pub working_dir: PathBuf,
    pub commands: Vec<CommandConfig>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CommandConfig {
    pub cmd: String,
    #[serde(default)]
    pub args: Vec<String>,
}

impl CommandConfig {
    /// Interpolate `${VAR}` placeholders from `vars`.
    pub fn interpolate(&self, vars: &HashMap<String, String>) -> CommandConfig {
        CommandConfig {
            cmd: interpolate_string(&self.cmd, vars),
            args: self
                .args
                .iter()
                .map(|a| interpolate_string(a, vars))
                .collect(),
        }
    }
}

fn interpolate_string(s: &str, vars: &HashMap<String, String>) -> String {
    let mut result = s.to_string();
    for (key, value) in vars {
        result = result.replace(&format!("${{{key}}}"), value);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interpolates_vars() {
        let mut vars = HashMap::new();
        vars.insert("VERSION".to_string(), "1.2.3".to_string());
        let cmd = CommandConfig {
            cmd: "bash".to_string(),
            args: vec!["build.sh".to_string(), "${VERSION}".to_string()],
        };
        assert_eq!(cmd.interpolate(&vars).args, vec!["build.sh", "1.2.3"]);
    }

    #[test]
    fn parses_push_tags_github_and_runner_pools() {
        let toml_str = r#"
[server]
bind = "127.0.0.1"
port = 3033

[github]
app_id = 12345
installation_id = 67890
runner_group_id = 3
runner_name_prefix = "acme"
reconcile_seconds = 180
reconcile_repos = ["acme/app"]

[runner]
host_id = "arm-box"
org = "acme"
max_ram_gb = 16
max_vms = 2
warm_hold_seconds = 90
allowed_refs = ["main", "train/*", "feat/*"]

[repos.app.tags]
working_dir = "/srv/ci"
commands = [
    { cmd = "bash", args = ["scripts/release.sh", "${VERSION}"] }
]

[[pools]]
name = "linux-arm64"
labels = ["acme-linux-arm64"]
slots = 2
mem_gb = 6
jit = true
working_dir = "/srv/runners"
command = { cmd = "bash", args = ["launch.sh", "--slot", "${SLOT}", "--job", "${JOB_ID}"] }
"#;
        let config = WebhookConfig::from_toml_str(toml_str).unwrap();
        assert_eq!(config.server.port, 3033);
        let gh = config.github.as_ref().expect("github config");
        assert_eq!(gh.app_id, Some(12345));
        assert_eq!(gh.installation_id, Some(67890));
        assert_eq!(gh.runner_group_id, 3);
        assert_eq!(gh.reconcile_repos, vec!["acme/app"]);
        assert_eq!(config.runner.host_id, "arm-box");
        assert_eq!(config.pools.len(), 1);
        assert!(matches!(
            config.pools[0].mode(),
            PoolMode::JitSandbox { .. }
        ));
        assert_eq!(
            config.pools[0].jit_labels(),
            vec!["self-hosted", "acme-linux-arm64"]
        );
        assert!(config.pools[0]
            .matches_labels(&["self-hosted".to_string(), "acme-linux-arm64".to_string()]));
        assert!(!config.pools[0].matches_labels(&["ubuntu-latest".to_string()]));

        assert!(config.runner.allows_job("acme/app", Some("main")));
        assert!(config.runner.allows_job("acme/app", Some("train/v43")));
        assert!(!config.runner.allows_job("acme/app", Some("untrusted-pr")));
        assert!(!config.runner.allows_job("other/app", Some("main")));

        let d = config
            .get_deployment("app", Some("acme/app"), "v1.0.0", true)
            .expect("tags deployment");
        assert_eq!(d.commands[0].cmd, "bash");
        assert!(config
            .get_deployment("app", Some("acme/app"), "main", false)
            .is_none());
    }

    #[test]
    fn parses_multi_org_config_and_allowlist() {
        let toml_str = r#"
[github]
app_id = 12345
installation_id = 67890
runner_group_id = 3
reconcile_repos = ["Brainwires/rtci", "rtci-dev/rtci"]

[[github.orgs]]
org = "rtci-dev"
token_env = "RTCI_DEV_TOKEN"
runner_group_id = 5

[runner]
host_id = "multi-org-host"
org = "Brainwires"
orgs = ["rtci-dev"]
"#;
        let config = WebhookConfig::from_toml_str(toml_str).unwrap();
        let gh = config.github.as_ref().unwrap();
        assert_eq!(gh.orgs.len(), 1);
        assert_eq!(gh.orgs[0].org, "rtci-dev");
        assert_eq!(gh.orgs[0].runner_group_id, Some(5));
        assert!(config
            .secret_env_vars()
            .iter()
            .any(|k| k == "RTCI_DEV_TOKEN"));
        assert!(config.runner.allows_org_and_repo("Brainwires/deno"));
        assert!(config.runner.allows_org_and_repo("RTCI-DEV/rtci"));
        assert!(!config.runner.allows_org_and_repo("evil/rtci"));
    }

    #[test]
    fn validates_startup_invariants_fail_fast() {
        // verify_same_repo_run = true without [github]
        let err = WebhookConfig::from_toml_str(
            r#"
[runner]
verify_same_repo_run = true
"#,
        )
        .unwrap_err();
        assert!(err.to_string().contains("verify_same_repo_run"));

        // jit = true without [github]
        let err = WebhookConfig::from_toml_str(
            r#"
[[pools]]
name = "linux"
labels = ["linux"]
jit = true
working_dir = "/tmp"
command = { cmd = "true" }
"#,
        )
        .unwrap_err();
        assert!(err.to_string().contains("jit = true"));

        // slots = 0 rejected
        let err = WebhookConfig::from_toml_str(
            r#"
[[pools]]
name = "linux"
labels = ["linux"]
slots = 0
working_dir = "/tmp"
command = { cmd = "true" }
"#,
        )
        .unwrap_err();
        assert!(err.to_string().contains("slots >= 1"));

        // empty labels rejected
        let err = WebhookConfig::from_toml_str(
            r#"
[[pools]]
name = "linux"
labels = []
working_dir = "/tmp"
command = { cmd = "true" }
"#,
        )
        .unwrap_err();
        assert!(err.to_string().contains("label"));

        // mem_gb > max_ram_gb rejected
        let err = WebhookConfig::from_toml_str(
            r#"
[runner]
max_ram_gb = 8

[[pools]]
name = "linux"
labels = ["linux"]
mem_gb = 16
working_dir = "/tmp"
command = { cmd = "true" }
"#,
        )
        .unwrap_err();
        assert!(err.to_string().contains("exceeds runner.max_ram_gb"));

        // empty ready_marker / zero ready_timeout_seconds on JIT pool rejected
        let err = WebhookConfig::from_toml_str(
            r#"
[github]
token_env = "TOK"

[[pools]]
name = "linux"
labels = ["linux"]
jit = true
ready_marker = "  "
working_dir = "/tmp"
command = { cmd = "true" }
"#,
        )
        .unwrap_err();
        assert!(err.to_string().contains("ready_marker"));

        let err = WebhookConfig::from_toml_str(
            r#"
[github]
token_env = "TOK"

[[pools]]
name = "linux"
labels = ["linux"]
jit = true
ready_timeout_seconds = 0
working_dir = "/tmp"
command = { cmd = "true" }
"#,
        )
        .unwrap_err();
        assert!(err.to_string().contains("ready_timeout_seconds"));
    }
}
