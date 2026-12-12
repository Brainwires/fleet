// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! Per-host runner pool scheduler with RAM/VM budgets and warm-slot run affinity.
//!
//! Pure state machine (injectable clock `now_s`) so every budget, warm-hold,
//! deduplication, and queue-drain transition is deterministically unit-tested.

use std::collections::{HashMap, HashSet, VecDeque};

use serde::Serialize;

use crate::config::{PoolConfig, RunnerConfig};

/// Incoming queued `workflow_job` metadata needed to match and launch a runner.
#[derive(Debug, Clone)]
pub struct QueuedJob {
    pub job_id: u64,
    pub run_id: u64,
    pub repo_name: String,
    pub repo_full_name: String,
    pub head_branch: Option<String>,
    pub head_sha: Option<String>,
    pub job_name: String,
    pub labels: Vec<String>,
    pub queued_at_s: u64,
    /// True when the parent `workflow_run` was verified against GitHub API (`verify_same_repo_run`).
    pub run_verified: bool,
}

/// A slot assignment ready to be spawned by the executor.
#[derive(Debug, Clone)]
pub struct ClaimedJob {
    pub pool: PoolConfig,
    pub slot: usize,
    pub job: QueuedJob,
    /// True when the job reused a warm slot reserved for its own `run_id`.
    pub warm_hit: bool,
}

#[derive(Debug, Clone)]
enum SlotState {
    Idle,
    Running {
        job: QueuedJob,
        started_at_s: u64,
        runner_name: Option<String>,
    },
    Warm {
        run_id: u64,
        expires_at_s: u64,
    },
}

struct PoolRuntime {
    config: PoolConfig,
    slots: Vec<SlotState>,
    pending: VecDeque<QueuedJob>,
    paused_reason: Option<String>,
    consecutive_preflight_failures: u32,
}

/// Serializable snapshot returned by `GET /state` for Fleet's UI and MCP servers.
#[derive(Debug, Serialize)]
pub struct PoolStateSnapshot {
    pub name: String,
    pub labels: Vec<String>,
    pub slots: usize,
    pub busy: usize,
    pub warm: usize,
    pub queued: usize,
    pub paused: bool,
    pub pause_reason: Option<String>,
    pub oldest_queued_s: Option<u64>,
    pub active_jobs: Vec<ActiveSlotSnapshot>,
}

#[derive(Debug, Serialize)]
pub struct ActiveSlotSnapshot {
    pub slot: usize,
    pub job_id: u64,
    pub run_id: u64,
    pub repo: String,
    pub job_name: String,
    pub started_at_s: u64,
}

#[derive(Debug, Serialize)]
pub struct HostBudgetSnapshot {
    pub used_ram_gb: u32,
    pub max_ram_gb: u32,
    pub used_vms: u32,
    pub max_vms: u32,
}

/// Outcome of submitting a `workflow_job` `queued` webhook.
#[derive(Debug)]
pub enum EnqueueOutcome {
    /// Claimed a slot immediately — caller should spawn the launcher.
    Claimed(Box<ClaimedJob>),
    /// Matched a pool but held in pending queue (slots, RAM, VM cap, or warm reservation).
    Queued { pool: String, depth: usize },
    /// Ignored because the job didn't match any pool on this host, failed policy, or was seen.
    Ignored(&'static str),
}

pub struct PoolManager {
    runner: RunnerConfig,
    pools: Vec<PoolRuntime>,
    /// Jobs currently running or waiting in a pending queue (deduplication).
    known_jobs: HashSet<u64>,
    /// Mapping of active `job_id` -> `(pool_idx, slot_idx)` for fast release.
    running_index: HashMap<u64, (usize, usize)>,
    /// Running jobs whose GitHub `workflow_job` already completed/cancelled while the
    /// sandbox is still booting or tearing down. The slot stays busy until the launcher exits.
    cancelled_jobs: HashSet<u64>,
    /// Mapping of minted JIT `runner_name` -> `(pool_idx, slot_idx)` so `workflow_job`
    /// `in_progress` webhooks can detect when GitHub assigned a different queued job to a
    /// JIT runner than the one this host popped from its internal queue.
    runner_index: HashMap<String, (usize, usize)>,
}

impl PoolManager {
    pub fn new(runner: RunnerConfig, pools: Vec<PoolConfig>) -> Self {
        let runtimes = pools
            .into_iter()
            .map(|config| {
                let count = config.slots.max(1);
                PoolRuntime {
                    config,
                    slots: vec![SlotState::Idle; count],
                    pending: VecDeque::new(),
                    paused_reason: None,
                    consecutive_preflight_failures: 0,
                }
            })
            .collect();
        Self {
            runner,
            pools: runtimes,
            known_jobs: HashSet::new(),
            running_index: HashMap::new(),
            cancelled_jobs: HashSet::new(),
            runner_index: HashMap::new(),
        }
    }

    pub fn total_slots(&self) -> usize {
        self.pools.iter().map(|p| p.slots.len()).sum()
    }

    pub fn busy_slots(&self) -> usize {
        self.running_index.len()
    }

    /// True if `job_id` is still actively running and has NOT been cancelled/completed on GitHub.
    /// Used at the READY gate to avoid minting a JIT runner for an already-cancelled job.
    pub fn is_job_active_for_jit(&self, job_id: u64) -> bool {
        self.running_index.contains_key(&job_id) && !self.cancelled_jobs.contains(&job_id)
    }

    /// Bind the minted ephemeral JIT `runner_name` to the slot running `job_id`.
    pub fn bind_runner_name(&mut self, job_id: u64, runner_name: String) {
        if let Some(&(pool_idx, slot_idx)) = self.running_index.get(&job_id) {
            if let Some(SlotState::Running {
                runner_name: slot_rn,
                ..
            }) = self
                .pools
                .get_mut(pool_idx)
                .and_then(|p| p.slots.get_mut(slot_idx))
            {
                if let Some(prev) = slot_rn.replace(runner_name.clone()) {
                    self.runner_index.remove(&prev);
                }
                self.runner_index.insert(runner_name, (pool_idx, slot_idx));
            }
        }
    }

    /// Record a `workflow_job` `in_progress` webhook from GitHub.
    ///
    /// - If `runner_name` matches a JIT runner minted by one of our slots, and GitHub
    ///   actually assigned a *different* job (`actual_job.job_id`) to that runner than the
    ///   one we popped locally: swap the slot's tracked job to `actual_job`, push the
    ///   displaced job back to the front of its pool's pending queue (unless already
    ///   completed/cancelled), and immediately drain eligible pending jobs.
    /// - If `runner_name` does not belong to this host (e.g. another host or GitHub-hosted
    ///   runner picked up a job sitting in our pending queue), drop it from pending so we
    ///   don't waste a boot cycle.
    pub fn on_webhook_job_in_progress(
        &mut self,
        actual_job: QueuedJob,
        runner_name: Option<&str>,
        now_s: u64,
    ) -> (Option<u64>, Vec<ClaimedJob>) {
        let actual_id = actual_job.job_id;
        if let Some((pool_idx, slot_idx)) =
            runner_name.and_then(|rn| self.runner_index.get(rn).copied())
        {
            let current_id = match self
                .pools
                .get(pool_idx)
                .and_then(|p| p.slots.get(slot_idx))
            {
                Some(SlotState::Running { job, .. }) => job.job_id,
                _ => return (None, Vec::new()),
            };
            if current_id == actual_id {
                return (None, Vec::new());
            }

            // Mutual swap: another slot on this same host provisionally held `actual_id`.
            if let Some(&(other_pool, other_slot)) = self.running_index.get(&actual_id) {
                if (other_pool, other_slot) != (pool_idx, slot_idx) {
                    let other_job = match &self.pools[other_pool].slots[other_slot] {
                        SlotState::Running { job, .. } => job.clone(),
                        _ => return (None, Vec::new()),
                    };
                    let displaced = match &mut self.pools[pool_idx].slots[slot_idx] {
                        SlotState::Running { job, .. } => std::mem::replace(job, other_job),
                        _ => return (None, Vec::new()),
                    };
                    if let SlotState::Running { job, .. } =
                        &mut self.pools[other_pool].slots[other_slot]
                    {
                        *job = displaced;
                    }
                    self.running_index.insert(actual_id, (pool_idx, slot_idx));
                    self.running_index
                        .insert(current_id, (other_pool, other_slot));
                    return (Some(current_id), Vec::new());
                }
            }

            // Single swap: take `actual_job` from any pending queue if present, put it in
            // this slot, and re-enqueue the displaced job at the front of its pool.
            let mut resolved_actual = actual_job;
            for p in &mut self.pools {
                if let Some(pos) = p.pending.iter().position(|q| q.job_id == actual_id) {
                    if let Some(q) = p.pending.remove(pos) {
                        resolved_actual = q;
                    }
                    break;
                }
            }

            let displaced = match &mut self.pools[pool_idx].slots[slot_idx] {
                SlotState::Running { job, .. } => std::mem::replace(job, resolved_actual),
                _ => return (None, Vec::new()),
            };
            self.running_index.remove(&current_id);
            self.running_index.insert(actual_id, (pool_idx, slot_idx));
            self.known_jobs.insert(actual_id);

            if self.cancelled_jobs.remove(&current_id) {
                self.known_jobs.remove(&current_id);
            } else {
                self.pools[pool_idx].pending.push_front(displaced);
            }
            let drained = self.drain_pending(now_s);
            return (Some(current_id), drained);
        }

        // Not one of our runners: if the job is sitting in our pending queue, drop it.
        if !self.running_index.contains_key(&actual_id) && self.known_jobs.remove(&actual_id) {
            for p in &mut self.pools {
                p.pending.retain(|q| q.job_id != actual_id);
            }
        }
        (None, Vec::new())
    }

    /// Record a `workflow_job` `completed` webhook from GitHub.
    ///
    /// - If the job is still waiting in a pending queue, drop it immediately.
    /// - If a launcher is already running for this job, DO NOT free the slot yet:
    ///   keep the slot reserved until the launcher process exits after teardown/scrub
    ///   (`on_job_finished`), and mark the job cancelled so a still-booting sandbox
    ///   sends `ABORT` instead of minting a JIT runner.
    pub fn on_webhook_job_completed(&mut self, job_id: u64) {
        if self.running_index.contains_key(&job_id) {
            self.cancelled_jobs.insert(job_id);
        } else {
            self.known_jobs.remove(&job_id);
            for p in &mut self.pools {
                p.pending.retain(|q| q.job_id != job_id);
            }
        }
    }

    /// Pause a pool (fail-closed: running jobs finish, but no new jobs start until resumed).
    pub fn pause_pool(&mut self, pool_name: &str, reason: impl Into<String>) -> bool {
        if let Some(p) = self.pools.iter_mut().find(|p| p.config.name == pool_name) {
            p.paused_reason = Some(reason.into());
            true
        } else {
            false
        }
    }

    /// Resume a paused pool and immediately drain eligible pending jobs.
    pub fn resume_pool(&mut self, pool_name: &str, now_s: u64) -> Option<Vec<ClaimedJob>> {
        let p = self.pools.iter_mut().find(|p| p.config.name == pool_name)?;
        p.paused_reason = None;
        p.consecutive_preflight_failures = 0;
        Some(self.drain_pending(now_s))
    }

    /// Reset consecutive preflight failure count after a launcher reaches READY.
    pub fn record_preflight_ok(&mut self, pool_name: &str) {
        if let Some(p) = self.pools.iter_mut().find(|p| p.config.name == pool_name) {
            p.consecutive_preflight_failures = 0;
        }
    }

    /// Record a launcher exiting before printing its READY marker (not aborted).
    /// Transient slot-lock busy (`exit 5`) is ignored. After 3 consecutive failures,
    /// pauses the pool fail-closed so Fleet immediately surfaces broken preflight
    /// (e.g. missing sudoers, dead container runtime, missing image).
    pub fn record_preflight_failure(
        &mut self,
        pool_name: &str,
        exit_code: Option<i32>,
    ) -> Option<String> {
        const THRESHOLD: u32 = 3;
        if exit_code == Some(5) {
            return None;
        }
        let p = self.pools.iter_mut().find(|p| p.config.name == pool_name)?;
        p.consecutive_preflight_failures = p.consecutive_preflight_failures.saturating_add(1);
        if p.consecutive_preflight_failures >= THRESHOLD && p.paused_reason.is_none() {
            let reason = format!(
                "launcher failed preflight {} times in a row (last exit {:?}); paused fail-closed until resumed",
                p.consecutive_preflight_failures, exit_code
            );
            p.paused_reason = Some(reason.clone());
            return Some(reason);
        }
        None
    }

    pub fn budget(&self) -> HostBudgetSnapshot {
        let mut used_ram_gb = 0u32;
        let mut used_vms = 0u32;
        for p in &self.pools {
            let busy = p
                .slots
                .iter()
                .filter(|s| matches!(s, SlotState::Running { .. }))
                .count() as u32;
            used_ram_gb = used_ram_gb.saturating_add(busy.saturating_mul(p.config.mem_gb));
            if p.config.uses_vm {
                used_vms = used_vms.saturating_add(busy);
            }
        }
        HostBudgetSnapshot {
            used_ram_gb,
            max_ram_gb: self.runner.max_ram_gb,
            used_vms,
            max_vms: self.runner.max_vms,
        }
    }

    fn budget_allows(&self, pool: &PoolConfig) -> bool {
        let b = self.budget();
        if b.max_ram_gb > 0 && b.used_ram_gb.saturating_add(pool.mem_gb) > b.max_ram_gb {
            return false;
        }
        if pool.uses_vm && b.max_vms > 0 && b.used_vms.saturating_add(1) > b.max_vms {
            return false;
        }
        true
    }

    fn expire_warm_slots(&mut self, now_s: u64) {
        for p in &mut self.pools {
            for s in &mut p.slots {
                if let SlotState::Warm { expires_at_s, .. } = *s {
                    if now_s >= expires_at_s {
                        *s = SlotState::Idle;
                    }
                }
            }
        }
    }

    /// Fast pre-check before making external API calls: returns true iff this host
    /// allows `repo_full_name` (org/repo) and has a pool matching `labels`.
    pub fn matches_any_pool(&self, repo_full_name: &str, labels: &[String]) -> bool {
        self.runner.allows_org_and_repo(repo_full_name)
            && self.pools.iter().any(|p| p.config.matches_labels(labels))
    }

    /// Submit a newly queued GitHub Actions job.
    pub fn on_job_queued(&mut self, job: QueuedJob, now_s: u64) -> EnqueueOutcome {
        self.expire_warm_slots(now_s);
        if self.known_jobs.contains(&job.job_id) {
            return EnqueueOutcome::Ignored("duplicate job_id");
        }
        if self.runner.verify_same_repo_run {
            if !job.run_verified || !self.runner.allows_org_and_repo(&job.repo_full_name) {
                return EnqueueOutcome::Ignored("rejected by same-repo run verification");
            }
        } else if !self
            .runner
            .allows_job(&job.repo_full_name, job.head_branch.as_deref())
        {
            return EnqueueOutcome::Ignored("rejected by host policy");
        }
        let Some(pool_idx) = self
            .pools
            .iter()
            .position(|p| p.config.matches_labels(&job.labels))
        else {
            return EnqueueOutcome::Ignored("no matching pool on this host");
        };

        self.known_jobs.insert(job.job_id);
        if let Some(claimed) = self.try_assign_in_pool(pool_idx, &job, now_s) {
            return EnqueueOutcome::Claimed(Box::new(claimed));
        }

        let pool_name = self.pools[pool_idx].config.name.clone();
        self.pools[pool_idx].pending.push_back(job);
        let depth = self.pools[pool_idx].pending.len();
        EnqueueOutcome::Queued {
            pool: pool_name,
            depth,
        }
    }

    /// Mark a job's launcher process exited after sandbox teardown/scrub.
    /// Releases its slot into a warm reservation for `run_id`, then drains any
    /// eligible pending jobs across all pools.
    pub fn on_job_finished(&mut self, job_id: u64, now_s: u64) -> Vec<ClaimedJob> {
        self.expire_warm_slots(now_s);
        self.known_jobs.remove(&job_id);
        self.cancelled_jobs.remove(&job_id);

        if let Some((pool_idx, slot_idx)) = self.running_index.remove(&job_id) {
            self.release_running_slot(pool_idx, slot_idx, now_s);
        } else {
            // If it was still pending when completed/cancelled on GitHub, drop it.
            for p in &mut self.pools {
                p.pending.retain(|q| q.job_id != job_id);
            }
        }

        self.drain_pending(now_s)
    }

    /// Release a slot by `(pool_name, 1-based slot)` when its launcher exits.
    /// Safe across JIT job-ID swaps because it releases whatever `job_id` is currently
    /// bound to that slot rather than the originally claimed job (which may have been
    /// re-enqueued or moved to another slot).
    pub fn on_slot_finished(
        &mut self,
        pool_name: &str,
        slot: usize,
        fallback_job_id: u64,
        now_s: u64,
    ) -> Vec<ClaimedJob> {
        self.expire_warm_slots(now_s);
        let slot_idx = slot.saturating_sub(1);
        if let Some(pool_idx) = self.pools.iter().position(|p| p.config.name == pool_name) {
            if let Some(SlotState::Running { job, .. }) = self.pools[pool_idx].slots.get(slot_idx)
            {
                let active_job_id = job.job_id;
                self.known_jobs.remove(&active_job_id);
                self.cancelled_jobs.remove(&active_job_id);
                self.running_index.remove(&active_job_id);
                self.release_running_slot(pool_idx, slot_idx, now_s);
                return self.drain_pending(now_s);
            }
        }
        self.on_job_finished(fallback_job_id, now_s)
    }

    fn release_running_slot(&mut self, pool_idx: usize, slot_idx: usize, now_s: u64) {
        let hold = self.runner.warm_hold_seconds;
        if let Some(pool) = self.pools.get_mut(pool_idx) {
            if let Some(slot) = pool.slots.get_mut(slot_idx) {
                let (run_id, rn) = match slot {
                    SlotState::Running {
                        job, runner_name, ..
                    } => (Some(job.run_id), runner_name.take()),
                    _ => (None, None),
                };
                if let Some(rn) = rn {
                    self.runner_index.remove(&rn);
                }
                *slot = match (run_id, hold > 0) {
                    (Some(rid), true) => SlotState::Warm {
                        run_id: rid,
                        expires_at_s: now_s.saturating_add(hold),
                    },
                    _ => SlotState::Idle,
                };
            }
        }
    }

    /// Clear any warm-slot reservations for a workflow run that has finished,
    /// immediately freeing those slots for waiting jobs of other runs.
    pub fn on_run_completed(&mut self, run_id: u64, now_s: u64) -> Vec<ClaimedJob> {
        for p in &mut self.pools {
            for s in &mut p.slots {
                if matches!(*s, SlotState::Warm { run_id: r, .. } if r == run_id) {
                    *s = SlotState::Idle;
                }
            }
        }
        self.drain_pending(now_s)
    }

    /// Expire warm holds and drain any pending jobs that can now run.
    pub fn drain_pending(&mut self, now_s: u64) -> Vec<ClaimedJob> {
        self.expire_warm_slots(now_s);
        let mut claimed = Vec::new();

        // Keep scanning until a full pass assigns nothing (budget or slots full).
        loop {
            let mut progress = false;
            for pool_idx in 0..self.pools.len() {
                if self.pools[pool_idx].pending.is_empty() {
                    continue;
                }
                // First prefer a pending job whose `run_id` matches a warm slot in this pool.
                let warm_pos = self.pools[pool_idx].pending.iter().position(|job| {
                    self.pools[pool_idx].slots.iter().any(|s| {
                        matches!(*s, SlotState::Warm { run_id, .. } if run_id == job.run_id)
                    })
                });
                let candidate_pos = warm_pos.unwrap_or(0);
                let job = self.pools[pool_idx].pending[candidate_pos].clone();
                if let Some(c) = self.try_assign_in_pool(pool_idx, &job, now_s) {
                    self.pools[pool_idx].pending.remove(candidate_pos);
                    claimed.push(c);
                    progress = true;
                }
            }
            if !progress {
                break;
            }
        }
        claimed
    }

    fn try_assign_in_pool(
        &mut self,
        pool_idx: usize,
        job: &QueuedJob,
        now_s: u64,
    ) -> Option<ClaimedJob> {
        if self.pools[pool_idx].paused_reason.is_some() {
            return None;
        }
        let pool_cfg = self.pools[pool_idx].config.clone();
        if !self.budget_allows(&pool_cfg) {
            return None;
        }
        let slots = &mut self.pools[pool_idx].slots;
        // 1. Prefer a warm slot reserved for the exact same workflow run.
        let (slot_idx, warm_hit) = if let Some(idx) = slots
            .iter()
            .position(|s| matches!(*s, SlotState::Warm { run_id, .. } if run_id == job.run_id))
        {
            (idx, true)
        } else {
            let idx = slots.iter().position(|s| matches!(*s, SlotState::Idle))?;
            (idx, false)
        };

        slots[slot_idx] = SlotState::Running {
            job: job.clone(),
            started_at_s: now_s,
            runner_name: None,
        };
        self.running_index.insert(job.job_id, (pool_idx, slot_idx));

        Some(ClaimedJob {
            pool: pool_cfg,
            slot: slot_idx + 1,
            job: job.clone(),
            warm_hit,
        })
    }

    pub fn snapshot(&mut self, now_s: u64) -> Vec<PoolStateSnapshot> {
        self.expire_warm_slots(now_s);
        self.pools
            .iter()
            .map(|p| {
                let mut busy = 0usize;
                let mut warm = 0usize;
                let mut active_jobs = Vec::new();
                for (i, s) in p.slots.iter().enumerate() {
                    match s {
                        SlotState::Running {
                            job, started_at_s, ..
                        } => {
                            busy += 1;
                            active_jobs.push(ActiveSlotSnapshot {
                                slot: i + 1,
                                job_id: job.job_id,
                                run_id: job.run_id,
                                repo: job.repo_full_name.clone(),
                                job_name: job.job_name.clone(),
                                started_at_s: *started_at_s,
                            });
                        }
                        SlotState::Warm { .. } => warm += 1,
                        SlotState::Idle => {}
                    }
                }
                let oldest_queued_s = p
                    .pending
                    .iter()
                    .map(|q| now_s.saturating_sub(q.queued_at_s))
                    .max();
                PoolStateSnapshot {
                    name: p.config.name.clone(),
                    labels: p.config.labels.clone(),
                    slots: p.slots.len(),
                    busy,
                    warm,
                    queued: p.pending.len(),
                    paused: p.paused_reason.is_some(),
                    pause_reason: p.paused_reason.clone(),
                    oldest_queued_s,
                    active_jobs,
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::CommandConfig;
    use std::path::PathBuf;

    fn pool(name: &str, label: &str, slots: usize, mem_gb: u32, uses_vm: bool) -> PoolConfig {
        PoolConfig {
            name: name.to_string(),
            labels: vec![label.to_string()],
            extra_labels: vec![],
            slots,
            mem_gb,
            uses_vm,
            work_folder: "_work".to_string(),
            jit: false,
            ready_marker: "DENEXT_RUNNER_READY".to_string(),
            ready_timeout_seconds: 300,
            working_dir: PathBuf::from("/tmp"),
            command: CommandConfig {
                cmd: "true".to_string(),
                args: vec![],
            },
        }
    }

    fn job(job_id: u64, run_id: u64, label: &str) -> QueuedJob {
        QueuedJob {
            job_id,
            run_id,
            repo_name: "app".to_string(),
            repo_full_name: "acme/app".to_string(),
            head_branch: Some("main".to_string()),
            head_sha: Some("abcdef1".to_string()),
            job_name: format!("job-{job_id}"),
            labels: vec!["self-hosted".to_string(), label.to_string()],
            queued_at_s: 1_000,
            run_verified: false,
        }
    }

    #[test]
    fn enforces_shared_ram_and_vm_budgets_across_pools() {
        let runner = RunnerConfig {
            host_id: "arm-host".to_string(),
            org: Some("acme".to_string()),
            max_ram_gb: 16,
            max_vms: 2,
            warm_hold_seconds: 0,
            allowed_repos: vec![],
            allowed_refs: vec!["main".to_string()],
            ..RunnerConfig::default()
        };
        let mut mgr = PoolManager::new(
            runner,
            vec![
                pool("mac-arm", "acme-mac-arm", 2, 8, true),
                pool("win-arm", "acme-win-arm", 2, 8, true),
            ],
        );

        assert!(matches!(
            mgr.on_job_queued(job(1, 10, "acme-mac-arm"), 100),
            EnqueueOutcome::Claimed(_)
        ));
        assert!(matches!(
            mgr.on_job_queued(job(2, 10, "acme-win-arm"), 101),
            EnqueueOutcome::Claimed(_)
        ));
        // Third VM exceeds both 16 GB RAM and 2 VM cap -> queued.
        assert!(matches!(
            mgr.on_job_queued(job(3, 11, "acme-mac-arm"), 102),
            EnqueueOutcome::Queued { .. }
        ));
        // Finishing job 2 immediately drains job 3!
        let drained = mgr.on_job_finished(2, 200);
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].job.job_id, 3);
    }

    #[test]
    fn warm_slot_prioritizes_next_stage_of_same_run() {
        let runner = RunnerConfig {
            host_id: "box".to_string(),
            org: Some("acme".to_string()),
            max_ram_gb: 0,
            max_vms: 0,
            warm_hold_seconds: 90,
            allowed_repos: vec![],
            allowed_refs: vec![],
            ..RunnerConfig::default()
        };
        let mut mgr = PoolManager::new(runner, vec![pool("linux", "acme-linux", 1, 0, false)]);

        // Run 10 stage 1 claims slot 1.
        assert!(matches!(
            mgr.on_job_queued(job(1, 10, "acme-linux"), 1_000),
            EnqueueOutcome::Claimed(c) if !c.warm_hit && c.slot == 1
        ));
        // Unrelated run 20 queues behind it.
        assert!(matches!(
            mgr.on_job_queued(job(2, 20, "acme-linux"), 1_010),
            EnqueueOutcome::Queued { depth: 1, .. }
        ));
        // Stage 1 of run 10 finishes at t=1100: slot 1 enters 90s warm hold for run 10.
        assert!(mgr.on_job_finished(1, 1_100).is_empty());
        // Stage 2 of run 10 arrives at t=1105 and immediately reuses the warm slot!
        assert!(matches!(
            mgr.on_job_queued(job(3, 10, "acme-linux"), 1_105),
            EnqueueOutcome::Claimed(c) if c.warm_hit && c.slot == 1
        ));
        // Stage 2 finishes at t=1200; run 10 completes at t=1201 -> run 20 immediately claims slot 1.
        assert!(mgr.on_job_finished(3, 1_200).is_empty());
        let drained = mgr.on_run_completed(10, 1_201);
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].job.job_id, 2);
    }

    #[test]
    fn expired_warm_hold_drains_other_runs() {
        let runner = RunnerConfig {
            warm_hold_seconds: 90,
            ..RunnerConfig::default()
        };
        let mut mgr = PoolManager::new(runner, vec![pool("linux", "acme-linux", 1, 0, false)]);
        assert!(matches!(
            mgr.on_job_queued(job(1, 10, "acme-linux"), 1_000),
            EnqueueOutcome::Claimed(_)
        ));
        assert!(matches!(
            mgr.on_job_queued(job(2, 20, "acme-linux"), 1_010),
            EnqueueOutcome::Queued { .. }
        ));
        assert!(mgr.on_job_finished(1, 1_100).is_empty());
        // At t=1190 the warm reservation expires and run 20 claims the slot.
        let drained = mgr.drain_pending(1_190);
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].job.job_id, 2);
    }

    #[test]
    fn paused_pool_holds_jobs_until_resumed() {
        let mut mgr = PoolManager::new(
            RunnerConfig::default(),
            vec![pool("linux", "acme-linux", 1, 0, false)],
        );
        assert!(mgr.pause_pool("linux", "VERDICT: NOT CLEAN"));
        assert!(matches!(
            mgr.on_job_queued(job(1, 10, "acme-linux"), 100),
            EnqueueOutcome::Queued { depth: 1, .. }
        ));
        let drained = mgr.resume_pool("linux", 110).unwrap();
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].job.job_id, 1);
    }

    #[test]
    fn webhook_completed_holds_running_slot_until_launcher_exits() {
        let mut mgr = PoolManager::new(
            RunnerConfig {
                warm_hold_seconds: 0,
                ..RunnerConfig::default()
            },
            vec![pool("linux", "acme-linux", 1, 0, false)],
        );
        assert!(matches!(
            mgr.on_job_queued(job(1, 10, "acme-linux"), 100),
            EnqueueOutcome::Claimed(_)
        ));
        assert!(mgr.is_job_active_for_jit(1));

        // GitHub reports job 1 completed while its sandbox is still tearing down.
        mgr.on_webhook_job_completed(1);
        // Booting sandbox must see it's cancelled (don't mint JIT), but slot stays busy!
        assert!(!mgr.is_job_active_for_jit(1));
        assert_eq!(mgr.busy_slots(), 1);

        // Next job queues instead of colliding with the still-running teardown lock.
        assert!(matches!(
            mgr.on_job_queued(job(2, 20, "acme-linux"), 101),
            EnqueueOutcome::Queued { depth: 1, .. }
        ));

        // Only when launcher 1 actually exits does job 2 claim slot 1.
        let drained = mgr.on_job_finished(1, 102);
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].job.job_id, 2);
        assert!(mgr.is_job_active_for_jit(2));
    }

    #[test]
    fn three_consecutive_preflight_failures_pause_pool_fail_closed() {
        let mut mgr = PoolManager::new(
            RunnerConfig::default(),
            vec![pool("mac-x64", "acme-mac-x64", 2, 0, false)],
        );
        // Transient rc=5 (slot lock busy) does not count toward preflight pause.
        assert!(mgr.record_preflight_failure("mac-x64", Some(5)).is_none());
        assert!(mgr.record_preflight_failure("mac-x64", Some(1)).is_none());
        assert!(mgr.record_preflight_failure("mac-x64", Some(1)).is_none());
        // A successful READY resets the streak.
        mgr.record_preflight_ok("mac-x64");
        assert!(mgr.record_preflight_failure("mac-x64", Some(1)).is_none());
        assert!(mgr.record_preflight_failure("mac-x64", Some(1)).is_none());
        let reason = mgr.record_preflight_failure("mac-x64", Some(1));
        assert!(reason.as_deref().unwrap().contains("3 times in a row"));
        assert!(mgr.snapshot(100)[0].paused);
        // Resuming clears both pause and streak.
        mgr.resume_pool("mac-x64", 200).unwrap();
        assert!(!mgr.snapshot(200)[0].paused);
        assert!(mgr.record_preflight_failure("mac-x64", Some(1)).is_none());
    }

    #[test]
    fn jit_job_id_swap_re_enqueues_displaced_job_and_drains_on_exit() {
        let mut mgr = PoolManager::new(
            RunnerConfig {
                warm_hold_seconds: 0,
                ..RunnerConfig::default()
            },
            vec![pool("win", "acme-win", 1, 0, false)],
        );
        // Job 100 claims slot 1; job 200 queues behind it.
        assert!(matches!(
            mgr.on_job_queued(job(100, 10, "acme-win"), 100),
            EnqueueOutcome::Claimed(c) if c.slot == 1
        ));
        assert!(matches!(
            mgr.on_job_queued(job(200, 20, "acme-win"), 101),
            EnqueueOutcome::Queued { depth: 1, .. }
        ));
        mgr.bind_runner_name(100, "acme-win-1-1000".to_string());

        // GitHub hands job 200 (not 100!) to our JIT runner.
        let (displaced, drained) =
            mgr.on_webhook_job_in_progress(job(200, 20, "acme-win"), Some("acme-win-1-1000"), 102);
        assert_eq!(displaced, Some(100));
        assert!(drained.is_empty()); // slot 1 still busy
        let snap = mgr.snapshot(102);
        assert_eq!(snap[0].active_jobs[0].job_id, 200);
        assert_eq!(snap[0].queued, 1);

        // When the runner finishes job 200 and exits, slot 1 releases 200 and IMMEDIATELY
        // launches the displaced job 100 (no 5-minute reconcile wait!).
        let next = mgr.on_slot_finished("win", 1, 100, 200);
        assert_eq!(next.len(), 1);
        assert_eq!(next[0].job.job_id, 100);
        assert_eq!(mgr.snapshot(200)[0].active_jobs[0].job_id, 100);
        assert_eq!(mgr.snapshot(200)[0].queued, 0);
    }

    #[test]
    fn jit_job_id_mutual_swap_between_two_slots() {
        let mut mgr = PoolManager::new(
            RunnerConfig {
                warm_hold_seconds: 0,
                ..RunnerConfig::default()
            },
            vec![pool("linux", "acme-linux", 2, 0, false)],
        );
        assert!(matches!(
            mgr.on_job_queued(job(100, 10, "acme-linux"), 100),
            EnqueueOutcome::Claimed(c) if c.slot == 1
        ));
        assert!(matches!(
            mgr.on_job_queued(job(200, 20, "acme-linux"), 101),
            EnqueueOutcome::Claimed(c) if c.slot == 2
        ));
        mgr.bind_runner_name(100, "acme-linux-1-1000".to_string());
        mgr.bind_runner_name(200, "acme-linux-2-1000".to_string());

        // Runner 1 gets 200; runner 2 gets 100.
        let (displaced, _) = mgr.on_webhook_job_in_progress(
            job(200, 20, "acme-linux"),
            Some("acme-linux-1-1000"),
            102,
        );
        assert_eq!(displaced, Some(100));
        let (displaced2, _) = mgr.on_webhook_job_in_progress(
            job(100, 10, "acme-linux"),
            Some("acme-linux-2-1000"),
            103,
        );
        assert_eq!(displaced2, None); // already swapped cleanly!
        let snap = mgr.snapshot(103);
        assert_eq!(snap[0].active_jobs[0].job_id, 200);
        assert_eq!(snap[0].active_jobs[1].job_id, 100);
        assert_eq!(snap[0].queued, 0);
    }

    #[test]
    fn external_runner_in_progress_drops_pending_job() {
        let mut mgr = PoolManager::new(
            RunnerConfig::default(),
            vec![pool("win", "acme-win", 1, 0, false)],
        );
        assert!(matches!(
            mgr.on_job_queued(job(100, 10, "acme-win"), 100),
            EnqueueOutcome::Claimed(_)
        ));
        assert!(matches!(
            mgr.on_job_queued(job(200, 20, "acme-win"), 101),
            EnqueueOutcome::Queued { depth: 1, .. }
        ));
        // Another host picked up job 200.
        let (displaced, _) = mgr.on_webhook_job_in_progress(
            job(200, 20, "acme-win"),
            Some("other-host-win-1"),
            102,
        );
        assert_eq!(displaced, None);
        assert_eq!(mgr.snapshot(102)[0].queued, 0);
    }
}
