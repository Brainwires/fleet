// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! Per-host runner pool scheduler with RAM/VM budgets and warm-slot run affinity.
//!
//! Pure state machine (injectable `Tick { mono, epoch_s }`) so every budget,
//! warm-hold, deduplication, swap, pause, and queue-drain transition is
//! deterministically unit-tested.

use std::collections::{HashMap, HashSet, VecDeque};
use std::ops::Deref;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::config::{Limit, PoolConfig, RunTrust, RunnerConfig};
use crate::state::Tick;

/// Bound on the recently-completed job tombstone set to prevent unbounded growth.
const MAX_COMPLETED_TOMBSTONES: usize = 4096;
/// Keep completed-job tombstones for 15 minutes so late/in-flight webhook verification
/// cannot launch a ghost sandbox for an already-finished job.
const COMPLETED_TOMBSTONE_TTL: Duration = Duration::from_secs(900);

/// Incoming `workflow_job` metadata prior to host trust verification.
#[derive(Debug, Clone)]
pub struct UnverifiedJob {
    pub job_id: u64,
    pub run_id: u64,
    pub repo_name: String,
    pub repo_full_name: String,
    pub head_branch: Option<String>,
    pub head_sha: Option<String>,
    pub job_name: String,
    pub labels: Vec<String>,
}

/// Typestate wrapper proving a job passed host trust policy (`RefAllowlist` or `SameRepoRun`).
///
/// The inner `UnverifiedJob` is private: external code cannot forge a `VerifiedJob` without
/// passing through `VerifiedJob::verify_ref_allowlist` or `VerifiedJob::verify_same_repo_run`.
#[derive(Debug, Clone)]
pub struct VerifiedJob {
    inner: UnverifiedJob,
}

impl VerifiedJob {
    /// Verify a job against host org/repo/ref allowlist policy (`verify_same_repo_run == false`).
    pub fn verify_ref_allowlist(
        job: UnverifiedJob,
        runner: &RunnerConfig,
    ) -> Result<Self, &'static str> {
        if runner.verify_same_repo_run {
            return Err("same-repo run verification required");
        }
        if !runner.allows_job(&job.repo_full_name, job.head_branch.as_deref()) {
            return Err("rejected by host policy");
        }
        Ok(Self { inner: job })
    }

    /// Verify a job against fetched parent `workflow_run` trust metadata (`verify_same_repo_run == true`).
    pub fn verify_same_repo_run(
        job: UnverifiedJob,
        runner: &RunnerConfig,
        trust: &RunTrust,
    ) -> Result<Self, &'static str> {
        if !runner.allows_verified_run(&job.repo_full_name, job.head_branch.as_deref(), trust) {
            return Err("rejected by same-repo run verification");
        }
        Ok(Self { inner: job })
    }
}

impl Deref for VerifiedJob {
    type Target = UnverifiedJob;

    fn deref(&self) -> &Self::Target {
        &self.inner
    }
}

/// Job occupying a running slot.
#[derive(Debug, Clone)]
pub enum ActiveJob {
    /// Locally verified job that entered through `on_job_queued`.
    Verified(VerifiedJob),
    /// Job reported by GitHub as already `in_progress` on one of our JIT runners without
    /// having passed through our local `queued` verification gate. Tracked for slot occupancy
    /// and snapshots only — NEVER re-enqueued into `pending`.
    ExternalInProgress(UnverifiedJob),
}

impl ActiveJob {
    pub fn info(&self) -> &UnverifiedJob {
        match self {
            Self::Verified(v) => v,
            Self::ExternalInProgress(u) => u,
        }
    }

    pub fn job_id(&self) -> u64 {
        self.info().job_id
    }

    pub fn run_id(&self) -> u64 {
        self.info().run_id
    }

    fn into_verified(self) -> Option<VerifiedJob> {
        match self {
            Self::Verified(v) => Some(v),
            Self::ExternalInProgress(_) => None,
        }
    }
}

/// Unique generation-tagged lease identifying one specific slot activation.
/// Keying READY callbacks, runner-name binding, and slot release by `SlotLeaseId`
/// ensures mutual job-ID swaps or late exits can never corrupt another slot or lease.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct SlotLeaseId {
    pub pool_idx: usize,
    pub slot_idx: usize,
    pub gen: u64,
}

/// Explicit lifecycle phase of a running slot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunningPhase {
    /// JIT sandbox is booting and has not yet minted a JIT runner.
    Booting { cancelled: bool },
    /// JIT runner has been minted and handed to the sandbox.
    JitMinted {
        runner_name: String,
        confirmed: bool,
        draining: bool,
    },
    /// Non-JIT direct pool launcher command is running.
    Direct { draining: bool },
}

/// Explicit reason why a running slot finished, determining whether it may enter a warm hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReleaseReason {
    CompletedClean,
    Aborted,
    PreflightFailed,
    Cancelled,
    ConfigError,
}

/// Explicit cause for a paused pool.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PauseCause {
    SandboxNotClean {
        exit_code: Option<i32>,
    },
    RunnerOutdated {
        exit_code: Option<i32>,
    },
    PreflightCircuitBreaker {
        failures: u32,
        last_exit_code: Option<i32>,
    },
    Operator {
        reason: String,
    },
}

impl PauseCause {
    pub fn is_security_hold(&self) -> bool {
        matches!(self, Self::SandboxNotClean { .. })
    }

    pub fn display_reason(&self) -> String {
        match self {
            Self::SandboxNotClean { exit_code } => format!(
                "sandbox NOT CLEAN (exit {exit_code:?}); paused fail-closed until resumed"
            ),
            Self::RunnerOutdated { .. } => {
                "runner binary outdated (exit 7); paused until image/runner updated".to_string()
            }
            Self::PreflightCircuitBreaker {
                failures,
                last_exit_code,
            } => format!(
                "launcher failed preflight {failures} times in a row (last exit {last_exit_code:?}); paused fail-closed until resumed"
            ),
            Self::Operator { reason } => reason.clone(),
        }
    }
}

/// Explicit pool operational status replacing `paused_reason: Option<String>` + `consecutive_preflight_failures: u32`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PoolStatus {
    Active {
        consecutive_preflight_failures: u32,
    },
    Paused {
        cause: PauseCause,
        paused_at_s: u64,
        sticky_security_hold: bool,
    },
}

/// A slot assignment ready to be spawned by the executor.
#[derive(Debug, Clone)]
pub struct ClaimedJob {
    pub lease: SlotLeaseId,
    pub pool: PoolConfig,
    /// 1-based slot number exported as `${SLOT}`.
    pub slot: usize,
    pub job: VerifiedJob,
    /// True when the job reused a warm slot reserved for its own `run_id`.
    pub warm_hit: bool,
}

#[derive(Debug, Clone)]
enum SlotState {
    Idle,
    Running {
        lease: SlotLeaseId,
        job: Box<ActiveJob>,
        started_at_s: u64,
        phase: RunningPhase,
    },
    Warm {
        run_id: u64,
        expires_at: Instant,
    },
}

struct PendingEntry {
    job: VerifiedJob,
    enqueued_mono: Instant,
}

struct PoolRuntime {
    config: PoolConfig,
    slots: Vec<SlotState>,
    pending: VecDeque<PendingEntry>,
    status: PoolStatus,
}

impl PoolRuntime {
    fn is_active(&self) -> bool {
        matches!(self.status, PoolStatus::Active { .. })
    }

    fn is_paused(&self) -> bool {
        matches!(self.status, PoolStatus::Paused { .. })
    }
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

/// Outcome of submitting a `workflow_job` `queued` event.
#[derive(Debug)]
pub enum EnqueueOutcome {
    /// Claimed a slot immediately — caller should spawn the launcher.
    Claimed(Box<ClaimedJob>),
    /// Matched a pool but held in pending queue (slots, RAM, VM cap, pause, or warm reservation).
    Queued { pool: String, depth: usize },
    /// Ignored because the job didn't match any pool on this host, failed policy, was seen, or already completed.
    Ignored(&'static str),
    /// Transient failure verifying parent `workflow_run` via GitHub API (caller should not commit ETag).
    VerificationFailed(&'static str),
}

pub struct PoolManager {
    runner: RunnerConfig,
    pools: Vec<PoolRuntime>,
    next_lease_gen: u64,
    /// Jobs currently running or waiting in a pending queue (deduplication).
    known_jobs: HashSet<u64>,
    /// Mapping of active `job_id` -> `(pool_idx, slot_idx)` for webhook lookups.
    running_index: HashMap<u64, (usize, usize)>,
    /// Mapping of minted JIT `runner_name` -> `(pool_idx, slot_idx)` so `workflow_job`
    /// `in_progress` webhooks can detect when GitHub assigned a different queued job to a
    /// JIT runner than the one this host popped from its internal queue.
    runner_index: HashMap<String, (usize, usize)>,
    /// Bounded tombstone set of jobs that already received `workflow_job:completed`,
    /// closing the TOCTOU window during async `get_run_trust` calls.
    recently_completed: HashMap<u64, Instant>,
    recently_completed_order: VecDeque<u64>,
}

impl PoolManager {
    pub fn new(runner: RunnerConfig, pools: Vec<PoolConfig>) -> Self {
        let runtimes = pools
            .into_iter()
            .map(|config| {
                let count = config.slot_count().get();
                PoolRuntime {
                    config,
                    slots: vec![SlotState::Idle; count],
                    pending: VecDeque::new(),
                    status: PoolStatus::Active {
                        consecutive_preflight_failures: 0,
                    },
                }
            })
            .collect();
        Self {
            runner,
            pools: runtimes,
            next_lease_gen: 1,
            known_jobs: HashSet::new(),
            running_index: HashMap::new(),
            runner_index: HashMap::new(),
            recently_completed: HashMap::new(),
            recently_completed_order: VecDeque::new(),
        }
    }

    /// Single source of truth: derived directly from `SlotState::Running` across all pools.
    pub fn busy_slots(&self) -> usize {
        self.pools
            .iter()
            .flat_map(|p| p.slots.iter())
            .filter(|s| matches!(s, SlotState::Running { .. }))
            .count()
    }

    /// Read-only `(busy_slots, total_slots, paused_pools)` summary for `GET /health`
    /// without mutating warm slots.
    pub fn health_summary(&self) -> (usize, usize, usize) {
        let busy = self.busy_slots();
        let total = self.pools.iter().map(|p| p.slots.len()).sum();
        let paused = self.pools.iter().filter(|p| p.is_paused()).count();
        (busy, total, paused)
    }

    fn record_completed_tombstone(&mut self, job_id: u64, now_mono: Instant) {
        if self.recently_completed.insert(job_id, now_mono).is_none() {
            self.recently_completed_order.push_back(job_id);
        }
        self.prune_completed_tombstones(now_mono);
    }

    fn prune_completed_tombstones(&mut self, now_mono: Instant) {
        while let Some(&front_id) = self.recently_completed_order.front() {
            let over_cap = self.recently_completed.len() > MAX_COMPLETED_TOMBSTONES;
            let expired = self.recently_completed.get(&front_id).is_none_or(|&ts| {
                now_mono.saturating_duration_since(ts) >= COMPLETED_TOMBSTONE_TTL
            });
            if over_cap || expired {
                self.recently_completed_order.pop_front();
                if let Some(&ts) = self.recently_completed.get(&front_id) {
                    if over_cap || now_mono.saturating_duration_since(ts) >= COMPLETED_TOMBSTONE_TTL
                    {
                        self.recently_completed.remove(&front_id);
                    }
                }
            } else {
                break;
            }
        }
    }

    fn is_recently_completed(&self, job_id: u64, now_mono: Instant) -> bool {
        self.recently_completed
            .get(&job_id)
            .is_some_and(|&ts| now_mono.saturating_duration_since(ts) < COMPLETED_TOMBSTONE_TTL)
    }

    /// True iff `lease` still owns its slot in `RunningPhase::Booting { cancelled: false }`.
    /// Keyed by `SlotLeaseId` (never by originally claimed `job_id`), so mutual swaps
    /// cannot confuse one slot's READY gate with another slot's state.
    pub fn is_lease_active_for_jit(&self, lease: SlotLeaseId) -> bool {
        matches!(
            self.pools
                .get(lease.pool_idx)
                .and_then(|p| p.slots.get(lease.slot_idx)),
            Some(SlotState::Running {
                lease: cur,
                phase: RunningPhase::Booting { cancelled: false },
                ..
            }) if *cur == lease
        )
    }

    /// Bind the minted ephemeral JIT `runner_name` to `lease`'s physical slot.
    /// Keyed by `SlotLeaseId` so mutual job-ID swaps never overwrite another slot's runner name.
    pub fn bind_runner_name(&mut self, lease: SlotLeaseId, runner_name: String) -> bool {
        let Some(SlotState::Running {
            lease: cur, phase, ..
        }) = self
            .pools
            .get_mut(lease.pool_idx)
            .and_then(|p| p.slots.get_mut(lease.slot_idx))
        else {
            return false;
        };
        if *cur != lease {
            return false;
        }
        let prev_draining = match phase {
            RunningPhase::Booting { cancelled } => *cancelled,
            RunningPhase::JitMinted {
                runner_name: prev,
                draining,
                ..
            } => {
                self.runner_index.remove(prev);
                *draining
            }
            RunningPhase::Direct { draining } => *draining,
        };
        *phase = RunningPhase::JitMinted {
            runner_name: runner_name.clone(),
            confirmed: false,
            draining: prev_draining,
        };
        self.runner_index
            .insert(runner_name, (lease.pool_idx, lease.slot_idx));
        true
    }

    /// Record a `workflow_job` `in_progress` webhook from GitHub.
    ///
    /// - Never forges `VerifiedJob` for jobs that haven't passed local verification.
    /// - Prevents cross-pool label corruption on swaps.
    /// - Preserves physical slot leases and `runner_name` bindings during mutual swaps.
    pub fn on_webhook_job_in_progress(
        &mut self,
        actual_job: UnverifiedJob,
        runner_name: Option<&str>,
        tick: Tick,
    ) -> (Option<u64>, Vec<ClaimedJob>) {
        let actual_id = actual_job.job_id;
        if let Some((pool_idx, slot_idx)) =
            runner_name.and_then(|rn| self.runner_index.get(rn).copied())
        {
            let (current_id, current_labels) =
                match self.pools.get(pool_idx).and_then(|p| p.slots.get(slot_idx)) {
                    Some(SlotState::Running { job, .. }) => {
                        (job.job_id(), job.info().labels.clone())
                    }
                    _ => return (None, Vec::new()),
                };

            if current_id == actual_id {
                if let SlotState::Running {
                    phase: RunningPhase::JitMinted { confirmed, .. },
                    ..
                } = &mut self.pools[pool_idx].slots[slot_idx]
                {
                    *confirmed = true;
                }
                return (None, Vec::new());
            }

            let actual_completed = self.is_recently_completed(actual_id, tick.mono);
            let current_completed = self.is_recently_completed(current_id, tick.mono);

            // Check if another slot on this host provisionally held `actual_id`.
            if let Some(&(other_pool, other_slot)) = self.running_index.get(&actual_id) {
                if (other_pool, other_slot) != (pool_idx, slot_idx) {
                    let other_job = match &self.pools[other_pool].slots[other_slot] {
                        SlotState::Running { job, .. } => (**job).clone(),
                        _ => return (None, Vec::new()),
                    };

                    let labels_compatible_for_mutual_swap = other_pool == pool_idx
                        || (self.pools[other_pool]
                            .config
                            .matches_labels(&current_labels)
                            && self.pools[pool_idx]
                                .config
                                .matches_labels(&other_job.info().labels));

                    if labels_compatible_for_mutual_swap {
                        let displaced = match &mut self.pools[pool_idx].slots[slot_idx] {
                            SlotState::Running { job, phase, .. } => {
                                if let RunningPhase::JitMinted {
                                    confirmed,
                                    draining,
                                    ..
                                } = phase
                                {
                                    *confirmed = true;
                                    *draining = actual_completed;
                                }
                                std::mem::replace(job.as_mut(), other_job)
                            }
                            _ => return (None, Vec::new()),
                        };
                        if let SlotState::Running { job, phase, .. } =
                            &mut self.pools[other_pool].slots[other_slot]
                        {
                            **job = displaced;
                            match phase {
                                RunningPhase::Booting { cancelled } => {
                                    *cancelled = current_completed;
                                }
                                RunningPhase::JitMinted { draining, .. }
                                | RunningPhase::Direct { draining } => {
                                    *draining = current_completed;
                                }
                            }
                        }
                        self.running_index.insert(actual_id, (pool_idx, slot_idx));
                        self.running_index
                            .insert(current_id, (other_pool, other_slot));
                        return (Some(current_id), Vec::new());
                    }

                    // Cross-pool handoff where `displaced` does NOT match `other_pool`'s labels:
                    // move `other_job` into `(pool_idx, slot_idx)`, mark `(other_pool, other_slot)`
                    // as cancelled/draining so it aborts if still booting, and return `displaced`
                    // to its own matching pool's pending queue.
                    let displaced = match &mut self.pools[pool_idx].slots[slot_idx] {
                        SlotState::Running { job, phase, .. } => {
                            if let RunningPhase::JitMinted {
                                confirmed,
                                draining,
                                ..
                            } = phase
                            {
                                *confirmed = true;
                                *draining = actual_completed;
                            }
                            std::mem::replace(job.as_mut(), other_job)
                        }
                        _ => return (None, Vec::new()),
                    };
                    if let SlotState::Running { phase, .. } =
                        &mut self.pools[other_pool].slots[other_slot]
                    {
                        match phase {
                            RunningPhase::Booting { cancelled } => *cancelled = true,
                            RunningPhase::JitMinted { draining, .. }
                            | RunningPhase::Direct { draining } => *draining = true,
                        }
                    }
                    if self.running_index.get(&current_id) == Some(&(pool_idx, slot_idx)) {
                        self.running_index.remove(&current_id);
                    }
                    self.running_index.insert(actual_id, (pool_idx, slot_idx));
                    self.requeue_displaced(pool_idx, displaced, current_completed, tick.mono);
                    let drained = self.drain_pending(tick);
                    return (Some(current_id), drained);
                }
            }

            // Single swap: take `actual_job` from any pending queue if present (preserving
            // its `VerifiedJob` proof), otherwise track it as `ExternalInProgress` without
            // forging `VerifiedJob`.
            let mut resolved_actual = ActiveJob::ExternalInProgress(actual_job);
            for p in &mut self.pools {
                if let Some(pos) = p.pending.iter().position(|q| q.job.job_id == actual_id) {
                    if let Some(entry) = p.pending.remove(pos) {
                        resolved_actual = ActiveJob::Verified(entry.job);
                    }
                    break;
                }
            }

            let (displaced, prev_was_draining) = match &mut self.pools[pool_idx].slots[slot_idx] {
                SlotState::Running { job, phase, .. } => {
                    let was_draining = match phase {
                        RunningPhase::Booting { cancelled } => *cancelled,
                        RunningPhase::JitMinted {
                            confirmed,
                            draining,
                            ..
                        } => {
                            let prev = *draining;
                            *confirmed = true;
                            *draining = actual_completed;
                            prev
                        }
                        RunningPhase::Direct { draining } => *draining,
                    };
                    (
                        std::mem::replace(job.as_mut(), resolved_actual),
                        was_draining,
                    )
                }
                _ => return (None, Vec::new()),
            };
            if self.running_index.get(&current_id) == Some(&(pool_idx, slot_idx)) {
                self.running_index.remove(&current_id);
            }
            self.running_index.insert(actual_id, (pool_idx, slot_idx));
            self.known_jobs.insert(actual_id);

            self.requeue_displaced(
                pool_idx,
                displaced,
                current_completed || prev_was_draining,
                tick.mono,
            );
            let drained = self.drain_pending(tick);
            return (Some(current_id), drained);
        }

        // Not one of our runners: if the job is sitting in our pending queue, drop it.
        if !self.running_index.contains_key(&actual_id) && self.known_jobs.remove(&actual_id) {
            for p in &mut self.pools {
                p.pending.retain(|q| q.job.job_id != actual_id);
            }
        }
        (None, Vec::new())
    }

    fn requeue_displaced(
        &mut self,
        origin_pool_idx: usize,
        displaced: ActiveJob,
        already_done: bool,
        now_mono: Instant,
    ) {
        let displaced_id = displaced.job_id();
        if already_done {
            self.known_jobs.remove(&displaced_id);
            return;
        }
        let Some(verified) = displaced.into_verified() else {
            // Never push an unverified `ExternalInProgress` job into `pending`.
            self.known_jobs.remove(&displaced_id);
            return;
        };
        let target_pool = if self.pools[origin_pool_idx]
            .config
            .matches_labels(&verified.labels)
        {
            Some(origin_pool_idx)
        } else {
            self.pools
                .iter()
                .position(|p| p.config.matches_labels(&verified.labels))
        };
        if let Some(idx) = target_pool {
            self.pools[idx].pending.push_front(PendingEntry {
                job: verified,
                enqueued_mono: now_mono,
            });
        } else {
            self.known_jobs.remove(&displaced_id);
        }
    }

    /// Record a `workflow_job` `completed` webhook from GitHub.
    ///
    /// - Always records a bounded tombstone so concurrent `get_run_trust` cannot launch a ghost job.
    /// - If the job is still waiting in a pending queue, drops it immediately.
    /// - If a launcher is already running for this job, keeps the slot reserved until the
    ///   launcher process exits (`on_slot_finished`), and marks the slot `cancelled`/`draining`.
    pub fn on_webhook_job_completed(&mut self, job_id: u64, tick: Tick) {
        self.record_completed_tombstone(job_id, tick.mono);
        if let Some(&(pool_idx, slot_idx)) = self.running_index.get(&job_id) {
            if let Some(SlotState::Running { phase, .. }) = self
                .pools
                .get_mut(pool_idx)
                .and_then(|p| p.slots.get_mut(slot_idx))
            {
                match phase {
                    RunningPhase::Booting { cancelled } => *cancelled = true,
                    RunningPhase::JitMinted { draining, .. }
                    | RunningPhase::Direct { draining } => *draining = true,
                }
            }
        } else {
            self.known_jobs.remove(&job_id);
            for p in &mut self.pools {
                p.pending.retain(|q| q.job.job_id != job_id);
            }
        }
    }

    /// Pause a pool with an explicit `PauseCause`.
    /// Never allows a non-security pause (e.g. operator `/pause` or `runner_outdated`) to
    /// overwrite an active `SandboxNotClean` sticky security hold.
    pub fn pause_pool_with_cause(
        &mut self,
        pool_name: &str,
        cause: PauseCause,
        now_s: u64,
    ) -> bool {
        let Some(p) = self.pools.iter_mut().find(|p| p.config.name == pool_name) else {
            return false;
        };
        if let PoolStatus::Paused {
            sticky_security_hold: true,
            ..
        } = &p.status
        {
            if !cause.is_security_hold() {
                return true;
            }
        }
        let sticky_security_hold = cause.is_security_hold();
        p.status = PoolStatus::Paused {
            cause,
            paused_at_s: now_s,
            sticky_security_hold,
        };
        true
    }

    /// Operator pause helper (wraps `PauseCause::Operator`).
    pub fn pause_pool(&mut self, pool_name: &str, reason: impl Into<String>, now_s: u64) -> bool {
        self.pause_pool_with_cause(
            pool_name,
            PauseCause::Operator {
                reason: reason.into(),
            },
            now_s,
        )
    }

    /// Resume a paused pool (explicitly clearing any sticky security hold and failure streak)
    /// and immediately drain eligible pending jobs.
    pub fn resume_pool(&mut self, pool_name: &str, tick: Tick) -> Option<Vec<ClaimedJob>> {
        let p = self.pools.iter_mut().find(|p| p.config.name == pool_name)?;
        p.status = PoolStatus::Active {
            consecutive_preflight_failures: 0,
        };
        Some(self.drain_pending(tick))
    }

    /// Reset consecutive preflight failure count after a launcher reaches READY cleanly.
    /// Does not modify an already-paused pool.
    pub fn record_preflight_ok(&mut self, pool_name: &str) {
        if let Some(p) = self.pools.iter_mut().find(|p| p.config.name == pool_name) {
            if let PoolStatus::Active {
                consecutive_preflight_failures,
            } = &mut p.status
            {
                *consecutive_preflight_failures = 0;
            }
        }
    }

    /// Record a launcher preflight failure (pre-READY exit, boot timeout, or I/O failure).
    /// Transient slot-lock busy (`exit 5`) is ignored. After 3 consecutive failures,
    /// pauses the pool fail-closed until explicitly resumed.
    pub fn record_preflight_failure(
        &mut self,
        pool_name: &str,
        exit_code: Option<i32>,
        now_s: u64,
    ) -> Option<String> {
        const THRESHOLD: u32 = 3;
        if exit_code == Some(5) {
            return None;
        }
        let p = self.pools.iter_mut().find(|p| p.config.name == pool_name)?;
        if let PoolStatus::Active {
            consecutive_preflight_failures,
        } = &mut p.status
        {
            *consecutive_preflight_failures = consecutive_preflight_failures.saturating_add(1);
            let failures = *consecutive_preflight_failures;
            if failures >= THRESHOLD {
                let cause = PauseCause::PreflightCircuitBreaker {
                    failures,
                    last_exit_code: exit_code,
                };
                let reason = cause.display_reason();
                p.status = PoolStatus::Paused {
                    cause,
                    paused_at_s: now_s,
                    sticky_security_hold: false,
                };
                return Some(reason);
            }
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
        if let Limit::Cap(max_ram) = self.runner.ram_limit() {
            if b.used_ram_gb.saturating_add(pool.mem_gb) > max_ram.get() {
                return false;
            }
        }
        if pool.uses_vm {
            if let Limit::Cap(max_vms) = self.runner.vm_limit() {
                if b.used_vms.saturating_add(1) > max_vms.get() {
                    return false;
                }
            }
        }
        true
    }

    fn expire_warm_slots(&mut self, now_mono: Instant) {
        for p in &mut self.pools {
            for s in &mut p.slots {
                if let SlotState::Warm { expires_at, .. } = *s {
                    if now_mono >= expires_at {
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

    /// Submit a verified GitHub Actions job (`VerifiedJob` enforces host policy at compile time).
    pub fn on_job_queued(&mut self, job: VerifiedJob, tick: Tick) -> EnqueueOutcome {
        self.expire_warm_slots(tick.mono);
        self.prune_completed_tombstones(tick.mono);

        if self.is_recently_completed(job.job_id, tick.mono) {
            return EnqueueOutcome::Ignored("job already completed");
        }
        if self.known_jobs.contains(&job.job_id) {
            return EnqueueOutcome::Ignored("duplicate job_id");
        }
        let Some(pool_idx) = self
            .pools
            .iter()
            .position(|p| p.config.matches_labels(&job.labels))
        else {
            return EnqueueOutcome::Ignored("no matching pool on this host");
        };

        self.known_jobs.insert(job.job_id);
        if let Some(claimed) = self.try_assign_in_pool(pool_idx, &job, tick) {
            return EnqueueOutcome::Claimed(Box::new(claimed));
        }

        let pool_name = self.pools[pool_idx].config.name.clone();
        self.pools[pool_idx].pending.push_back(PendingEntry {
            job,
            enqueued_mono: tick.mono,
        });
        let depth = self.pools[pool_idx].pending.len();
        EnqueueOutcome::Queued {
            pool: pool_name,
            depth,
        }
    }

    /// Release a slot by its exact `SlotLeaseId` when its launcher exits.
    ///
    /// - Idempotent and immune to stale-generation releases or JIT job-ID swaps.
    /// - ONLY transitions to a `Warm` hold when `reason == ReleaseReason::CompletedClean`
    ///   and the pool is `Active` (`!paused`).
    pub fn on_slot_finished(
        &mut self,
        lease: SlotLeaseId,
        reason: ReleaseReason,
        tick: Tick,
    ) -> Vec<ClaimedJob> {
        self.expire_warm_slots(tick.mono);
        let Some(pool) = self.pools.get_mut(lease.pool_idx) else {
            return Vec::new();
        };
        let pool_active = pool.is_active();
        let Some(slot) = pool.slots.get_mut(lease.slot_idx) else {
            return Vec::new();
        };
        let (active_job_id, run_id, runner_name) = match slot {
            SlotState::Running {
                lease: cur,
                job,
                phase,
                ..
            } if *cur == lease => {
                let rn = match phase {
                    RunningPhase::JitMinted { runner_name, .. } => Some(runner_name.clone()),
                    RunningPhase::Booting { .. } | RunningPhase::Direct { .. } => None,
                };
                (job.job_id(), job.run_id(), rn)
            }
            _ => return Vec::new(),
        };

        if let Some(rn) = runner_name {
            if self.runner_index.get(&rn) == Some(&(lease.pool_idx, lease.slot_idx)) {
                self.runner_index.remove(&rn);
            }
        }
        if self.running_index.get(&active_job_id) == Some(&(lease.pool_idx, lease.slot_idx)) {
            self.running_index.remove(&active_job_id);
        }
        // Only drop from `known_jobs` if no other slot now owns `active_job_id`.
        if !self.running_index.contains_key(&active_job_id) {
            self.known_jobs.remove(&active_job_id);
        }

        let warm_hold = self.runner.warm_hold();
        *slot = match (reason, pool_active, warm_hold) {
            (ReleaseReason::CompletedClean, true, Some(hold)) => SlotState::Warm {
                run_id,
                expires_at: tick.mono + hold,
            },
            _ => SlotState::Idle,
        };

        self.drain_pending(tick)
    }

    /// Clear any warm-slot reservations for a workflow run that has finished,
    /// immediately freeing those slots for waiting jobs of other runs.
    pub fn on_run_completed(&mut self, run_id: u64, tick: Tick) -> Vec<ClaimedJob> {
        for p in &mut self.pools {
            for s in &mut p.slots {
                if matches!(*s, SlotState::Warm { run_id: r, .. } if r == run_id) {
                    *s = SlotState::Idle;
                }
            }
        }
        self.drain_pending(tick)
    }

    /// Expire warm holds and drain any pending jobs that can now run.
    pub fn drain_pending(&mut self, tick: Tick) -> Vec<ClaimedJob> {
        self.expire_warm_slots(tick.mono);
        let mut claimed = Vec::new();

        // Keep scanning until a full pass assigns nothing (budget or slots full).
        loop {
            let mut progress = false;
            for pool_idx in 0..self.pools.len() {
                if self.pools[pool_idx].pending.is_empty() {
                    continue;
                }
                // First prefer a pending job whose `run_id` matches a warm slot in this pool.
                let warm_pos = self.pools[pool_idx].pending.iter().position(|entry| {
                    self.pools[pool_idx].slots.iter().any(
                        |s| matches!(*s, SlotState::Warm { run_id, .. } if run_id == entry.job.run_id),
                    )
                });
                let candidate_pos = warm_pos.unwrap_or(0);
                let job = self.pools[pool_idx].pending[candidate_pos].job.clone();
                if let Some(c) = self.try_assign_in_pool(pool_idx, &job, tick) {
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
        job: &VerifiedJob,
        tick: Tick,
    ) -> Option<ClaimedJob> {
        if self.pools[pool_idx].is_paused() {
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

        let gen = self.next_lease_gen;
        self.next_lease_gen = self.next_lease_gen.wrapping_add(1).max(1);
        let lease = SlotLeaseId {
            pool_idx,
            slot_idx,
            gen,
        };
        let phase = if pool_cfg.jit {
            RunningPhase::Booting { cancelled: false }
        } else {
            RunningPhase::Direct { draining: false }
        };

        slots[slot_idx] = SlotState::Running {
            lease,
            job: Box::new(ActiveJob::Verified(job.clone())),
            started_at_s: tick.epoch_s,
            phase,
        };
        self.running_index.insert(job.job_id, (pool_idx, slot_idx));

        Some(ClaimedJob {
            lease,
            pool: pool_cfg,
            slot: slot_idx + 1,
            job: job.clone(),
            warm_hit,
        })
    }

    /// Read-only pool snapshot (never mutates warm slots without draining).
    pub fn snapshot(&self, tick: Tick) -> Vec<PoolStateSnapshot> {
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
                            let info = job.info();
                            busy += 1;
                            active_jobs.push(ActiveSlotSnapshot {
                                slot: i + 1,
                                job_id: info.job_id,
                                run_id: info.run_id,
                                repo: info.repo_full_name.clone(),
                                job_name: info.job_name.clone(),
                                started_at_s: *started_at_s,
                            });
                        }
                        SlotState::Warm { expires_at, .. } => {
                            if tick.mono < *expires_at {
                                warm += 1;
                            }
                        }
                        SlotState::Idle => {}
                    }
                }
                let oldest_queued_s = p
                    .pending
                    .iter()
                    .map(|q| {
                        tick.mono
                            .saturating_duration_since(q.enqueued_mono)
                            .as_secs()
                    })
                    .max();
                let (paused, pause_reason) = match &p.status {
                    PoolStatus::Active { .. } => (false, None),
                    PoolStatus::Paused { cause, .. } => (true, Some(cause.display_reason())),
                };
                PoolStateSnapshot {
                    name: p.config.name.clone(),
                    labels: p.config.labels.clone(),
                    slots: p.slots.len(),
                    busy,
                    warm,
                    queued: p.pending.len(),
                    paused,
                    pause_reason,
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
            jit: true,
            ready_marker: "DENEXT_RUNNER_READY".to_string(),
            ready_timeout_seconds: 300,
            working_dir: PathBuf::from("/tmp"),
            command: CommandConfig {
                cmd: "true".to_string(),
                args: vec![],
            },
        }
    }

    fn unverified_job(job_id: u64, run_id: u64, label: &str) -> UnverifiedJob {
        UnverifiedJob {
            job_id,
            run_id,
            repo_name: "app".to_string(),
            repo_full_name: "acme/app".to_string(),
            head_branch: Some("main".to_string()),
            head_sha: Some("abcdef1".to_string()),
            job_name: format!("job-{job_id}"),
            labels: vec!["self-hosted".to_string(), label.to_string()],
        }
    }

    fn verified_job(job_id: u64, run_id: u64, label: &str) -> VerifiedJob {
        VerifiedJob::verify_ref_allowlist(
            unverified_job(job_id, run_id, label),
            &RunnerConfig::default(),
        )
        .unwrap()
    }

    #[test]
    fn enforces_shared_ram_and_vm_budgets_across_pools() {
        let base = Instant::now();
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

        let EnqueueOutcome::Claimed(_) = mgr.on_job_queued(
            verified_job(1, 10, "acme-mac-arm"),
            Tick::synthetic(base, 100),
        ) else {
            panic!("expected job 1 claimed");
        };
        let EnqueueOutcome::Claimed(c2) = mgr.on_job_queued(
            verified_job(2, 10, "acme-win-arm"),
            Tick::synthetic(base, 101),
        ) else {
            panic!("expected job 2 claimed");
        };
        // Third VM exceeds both 16 GB RAM and 2 VM cap -> queued.
        assert!(matches!(
            mgr.on_job_queued(
                verified_job(3, 11, "acme-mac-arm"),
                Tick::synthetic(base, 102)
            ),
            EnqueueOutcome::Queued { .. }
        ));
        // Finishing job 2 immediately drains job 3!
        let drained = mgr.on_slot_finished(
            c2.lease,
            ReleaseReason::CompletedClean,
            Tick::synthetic(base, 200),
        );
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].job.job_id, 3);
    }

    #[test]
    fn warm_slot_prioritizes_next_stage_of_same_run() {
        let base = Instant::now();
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
        let EnqueueOutcome::Claimed(c1) = mgr.on_job_queued(
            verified_job(1, 10, "acme-linux"),
            Tick::synthetic(base, 1_000),
        ) else {
            panic!("expected claim");
        };
        assert!(!c1.warm_hit && c1.slot == 1);
        // Unrelated run 20 queues behind it.
        assert!(matches!(
            mgr.on_job_queued(
                verified_job(2, 20, "acme-linux"),
                Tick::synthetic(base, 1_010)
            ),
            EnqueueOutcome::Queued { depth: 1, .. }
        ));
        // Stage 1 of run 10 finishes CLEAN at t=1100: slot 1 enters 90s warm hold for run 10.
        assert!(mgr
            .on_slot_finished(
                c1.lease,
                ReleaseReason::CompletedClean,
                Tick::synthetic(base, 1_100)
            )
            .is_empty());
        // Stage 2 of run 10 arrives at t=1105 and immediately reuses the warm slot!
        let EnqueueOutcome::Claimed(c3) = mgr.on_job_queued(
            verified_job(3, 10, "acme-linux"),
            Tick::synthetic(base, 1_105),
        ) else {
            panic!("expected warm hit claim");
        };
        assert!(c3.warm_hit && c3.slot == 1);
        // Stage 2 finishes at t=1200; run 10 completes at t=1201 -> run 20 immediately claims slot 1.
        assert!(mgr
            .on_slot_finished(
                c3.lease,
                ReleaseReason::CompletedClean,
                Tick::synthetic(base, 1_200)
            )
            .is_empty());
        let drained = mgr.on_run_completed(10, Tick::synthetic(base, 1_201));
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].job.job_id, 2);
    }

    #[test]
    fn failed_aborted_or_paused_release_never_enters_warm_hold() {
        let base = Instant::now();
        let runner = RunnerConfig {
            warm_hold_seconds: 90,
            ..RunnerConfig::default()
        };
        let mut mgr = PoolManager::new(runner, vec![pool("linux", "acme-linux", 1, 0, false)]);

        for reason in [
            ReleaseReason::Aborted,
            ReleaseReason::PreflightFailed,
            ReleaseReason::Cancelled,
            ReleaseReason::ConfigError,
        ] {
            let EnqueueOutcome::Claimed(c1) = mgr.on_job_queued(
                verified_job(10, 100, "acme-linux"),
                Tick::synthetic(base, 100),
            ) else {
                panic!("expected claim");
            };
            assert!(matches!(
                mgr.on_job_queued(
                    verified_job(20, 200, "acme-linux"),
                    Tick::synthetic(base, 101)
                ),
                EnqueueOutcome::Queued { .. }
            ));
            // Non-clean exit must immediately drain run 20 instead of holding slot 90s for run 100!
            let drained = mgr.on_slot_finished(c1.lease, reason, Tick::synthetic(base, 102));
            assert_eq!(drained.len(), 1, "expected immediate drain for {reason:?}");
            assert_eq!(drained[0].job.job_id, 20);
            // Reset slot cleanly to Idle via Aborted
            let _ = mgr.on_slot_finished(
                drained[0].lease,
                ReleaseReason::Aborted,
                Tick::synthetic(base, 103),
            );
        }

        // Also: if pool is paused when a clean job finishes, slot goes Idle (not Warm).
        let EnqueueOutcome::Claimed(c3) = mgr.on_job_queued(
            verified_job(30, 300, "acme-linux"),
            Tick::synthetic(base, 200),
        ) else {
            panic!("expected claim");
        };
        mgr.pause_pool("linux", "maintenance", 201);
        assert!(mgr
            .on_slot_finished(
                c3.lease,
                ReleaseReason::CompletedClean,
                Tick::synthetic(base, 202)
            )
            .is_empty());
        assert_eq!(mgr.snapshot(Tick::synthetic(base, 202))[0].warm, 0);
    }

    #[test]
    fn expired_warm_hold_drains_other_runs() {
        let base = Instant::now();
        let runner = RunnerConfig {
            warm_hold_seconds: 90,
            ..RunnerConfig::default()
        };
        let mut mgr = PoolManager::new(runner, vec![pool("linux", "acme-linux", 1, 0, false)]);
        let EnqueueOutcome::Claimed(c1) = mgr.on_job_queued(
            verified_job(1, 10, "acme-linux"),
            Tick::synthetic(base, 1_000),
        ) else {
            panic!("expected claim");
        };
        assert!(matches!(
            mgr.on_job_queued(
                verified_job(2, 20, "acme-linux"),
                Tick::synthetic(base, 1_010)
            ),
            EnqueueOutcome::Queued { .. }
        ));
        assert!(mgr
            .on_slot_finished(
                c1.lease,
                ReleaseReason::CompletedClean,
                Tick::synthetic(base, 1_100)
            )
            .is_empty());
        // Read-only snapshot at t=1190 sees 0 warm slots WITHOUT mutating internal state,
        // and drain_pending at t=1190 actually expires and drains run 20!
        assert_eq!(mgr.snapshot(Tick::synthetic(base, 1_190))[0].warm, 0);
        let drained = mgr.drain_pending(Tick::synthetic(base, 1_190));
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].job.job_id, 2);
    }

    #[test]
    fn paused_pool_holds_jobs_until_resumed_and_protects_sticky_security_hold() {
        let base = Instant::now();
        let mut mgr = PoolManager::new(
            RunnerConfig::default(),
            vec![pool("linux", "acme-linux", 1, 0, false)],
        );
        assert!(mgr.pause_pool_with_cause(
            "linux",
            PauseCause::SandboxNotClean { exit_code: Some(6) },
            100
        ));
        // Operator /pause or RunnerOutdated must NOT overwrite a sticky SandboxNotClean hold!
        assert!(mgr.pause_pool("linux", "routine maintenance", 101));
        assert!(mgr.pause_pool_with_cause(
            "linux",
            PauseCause::RunnerOutdated { exit_code: Some(7) },
            102
        ));
        let snap = mgr.snapshot(Tick::synthetic(base, 102));
        assert!(snap[0].paused);
        assert!(snap[0]
            .pause_reason
            .as_deref()
            .unwrap()
            .contains("NOT CLEAN"));

        assert!(matches!(
            mgr.on_job_queued(
                verified_job(1, 10, "acme-linux"),
                Tick::synthetic(base, 103)
            ),
            EnqueueOutcome::Queued { depth: 1, .. }
        ));
        let drained = mgr
            .resume_pool("linux", Tick::synthetic(base, 110))
            .unwrap();
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].job.job_id, 1);
    }

    #[test]
    fn webhook_completed_holds_running_slot_until_launcher_exits() {
        let base = Instant::now();
        let mut mgr = PoolManager::new(
            RunnerConfig {
                warm_hold_seconds: 0,
                ..RunnerConfig::default()
            },
            vec![pool("linux", "acme-linux", 1, 0, false)],
        );
        let EnqueueOutcome::Claimed(c1) = mgr.on_job_queued(
            verified_job(1, 10, "acme-linux"),
            Tick::synthetic(base, 100),
        ) else {
            panic!("expected claim");
        };
        assert!(mgr.is_lease_active_for_jit(c1.lease));

        // GitHub reports job 1 completed while its sandbox is still booting/tearing down.
        mgr.on_webhook_job_completed(1, Tick::synthetic(base, 100));
        // Booting sandbox must see it's cancelled (don't mint JIT), but slot stays busy!
        assert!(!mgr.is_lease_active_for_jit(c1.lease));
        assert_eq!(mgr.busy_slots(), 1);

        // Next job queues instead of colliding with the still-running teardown lock.
        assert!(matches!(
            mgr.on_job_queued(
                verified_job(2, 20, "acme-linux"),
                Tick::synthetic(base, 101)
            ),
            EnqueueOutcome::Queued { depth: 1, .. }
        ));

        // Only when launcher 1 actually exits does job 2 claim slot 1.
        let drained = mgr.on_slot_finished(
            c1.lease,
            ReleaseReason::Cancelled,
            Tick::synthetic(base, 102),
        );
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].job.job_id, 2);
        assert!(mgr.is_lease_active_for_jit(drained[0].lease));
    }

    #[test]
    fn recently_completed_tombstone_prevents_toctou_ghost_launch() {
        let base = Instant::now();
        let mut mgr = PoolManager::new(
            RunnerConfig::default(),
            vec![pool("linux", "acme-linux", 1, 0, false)],
        );
        // Suppose `completed` webhook arrives while `verify_and_enqueue_job` is awaiting `get_run_trust`.
        mgr.on_webhook_job_completed(42, Tick::synthetic(base, 100));
        // When verification finishes 1s later, `on_job_queued` MUST ignore the completed job!
        assert!(matches!(
            mgr.on_job_queued(
                verified_job(42, 7, "acme-linux"),
                Tick::synthetic(base, 101)
            ),
            EnqueueOutcome::Ignored("job already completed")
        ));
        assert_eq!(mgr.busy_slots(), 0);
    }

    #[test]
    fn three_consecutive_preflight_failures_pause_pool_fail_closed() {
        let base = Instant::now();
        let mut mgr = PoolManager::new(
            RunnerConfig::default(),
            vec![pool("mac-x64", "acme-mac-x64", 2, 0, false)],
        );
        // Transient rc=5 (slot lock busy) does not count toward preflight pause.
        assert!(mgr
            .record_preflight_failure("mac-x64", Some(5), 100)
            .is_none());
        assert!(mgr
            .record_preflight_failure("mac-x64", Some(1), 101)
            .is_none());
        assert!(mgr
            .record_preflight_failure("mac-x64", Some(1), 102)
            .is_none());
        // A successful READY resets the streak.
        mgr.record_preflight_ok("mac-x64");
        assert!(mgr
            .record_preflight_failure("mac-x64", Some(1), 103)
            .is_none());
        assert!(mgr
            .record_preflight_failure("mac-x64", Some(1), 104)
            .is_none());
        let reason = mgr.record_preflight_failure("mac-x64", Some(1), 105);
        assert!(reason.as_deref().unwrap().contains("3 times in a row"));
        assert!(mgr.snapshot(Tick::synthetic(base, 105))[0].paused);
        // Concurrent preflight_ok cannot unpause or corrupt paused pool.
        mgr.record_preflight_ok("mac-x64");
        assert!(mgr.snapshot(Tick::synthetic(base, 106))[0].paused);
        // Resuming clears both pause and streak.
        mgr.resume_pool("mac-x64", Tick::synthetic(base, 200))
            .unwrap();
        assert!(!mgr.snapshot(Tick::synthetic(base, 200))[0].paused);
        assert!(mgr
            .record_preflight_failure("mac-x64", Some(1), 201)
            .is_none());
    }

    #[test]
    fn jit_job_id_swap_re_enqueues_displaced_job_and_drains_on_exit() {
        let base = Instant::now();
        let mut mgr = PoolManager::new(
            RunnerConfig {
                warm_hold_seconds: 0,
                ..RunnerConfig::default()
            },
            vec![pool("win", "acme-win", 1, 0, false)],
        );
        let EnqueueOutcome::Claimed(c1) = mgr.on_job_queued(
            verified_job(100, 10, "acme-win"),
            Tick::synthetic(base, 100),
        ) else {
            panic!("expected claim");
        };
        assert_eq!(c1.slot, 1);
        assert!(matches!(
            mgr.on_job_queued(
                verified_job(200, 20, "acme-win"),
                Tick::synthetic(base, 101)
            ),
            EnqueueOutcome::Queued { depth: 1, .. }
        ));
        assert!(mgr.bind_runner_name(c1.lease, "acme-win-1-1000".to_string()));

        // GitHub hands job 200 (not 100!) to our JIT runner.
        let (displaced, drained) = mgr.on_webhook_job_in_progress(
            unverified_job(200, 20, "acme-win"),
            Some("acme-win-1-1000"),
            Tick::synthetic(base, 102),
        );
        assert_eq!(displaced, Some(100));
        assert!(drained.is_empty()); // slot 1 still busy
        let snap = mgr.snapshot(Tick::synthetic(base, 102));
        assert_eq!(snap[0].active_jobs[0].job_id, 200);
        assert_eq!(snap[0].queued, 1);

        // When the runner finishes job 200 and exits, slot 1 releases 200 and IMMEDIATELY
        // launches the displaced job 100.
        let next = mgr.on_slot_finished(
            c1.lease,
            ReleaseReason::CompletedClean,
            Tick::synthetic(base, 200),
        );
        assert_eq!(next.len(), 1);
        assert_eq!(next[0].job.job_id, 100);
        assert_eq!(
            mgr.snapshot(Tick::synthetic(base, 200))[0].active_jobs[0].job_id,
            100
        );
        assert_eq!(mgr.snapshot(Tick::synthetic(base, 200))[0].queued, 0);
    }

    #[test]
    fn mutual_swap_while_slot2_booting_preserves_slot_lease_bind_runner_name() {
        let base = Instant::now();
        let mut mgr = PoolManager::new(
            RunnerConfig {
                warm_hold_seconds: 0,
                ..RunnerConfig::default()
            },
            vec![pool("linux", "acme-linux", 2, 0, false)],
        );
        let EnqueueOutcome::Claimed(c1) = mgr.on_job_queued(
            verified_job(100, 10, "acme-linux"),
            Tick::synthetic(base, 100),
        ) else {
            panic!("expected claim 1");
        };
        let EnqueueOutcome::Claimed(c2) = mgr.on_job_queued(
            verified_job(200, 20, "acme-linux"),
            Tick::synthetic(base, 101),
        ) else {
            panic!("expected claim 2");
        };

        // Slot 1 reaches READY first and mints runner-1. Slot 2 is STILL Booting!
        assert!(mgr.bind_runner_name(c1.lease, "acme-linux-1-1000".to_string()));

        // GitHub assigns job 200 to runner-1 -> mutual swap puts 200 in slot 1 and 100 in slot 2.
        let (displaced, _) = mgr.on_webhook_job_in_progress(
            unverified_job(200, 20, "acme-linux"),
            Some("acme-linux-1-1000"),
            Tick::synthetic(base, 102),
        );
        assert_eq!(displaced, Some(100));

        // Now Slot 2 reaches READY! Because callbacks are keyed by `c2.lease` (NOT job_id 200),
        // `is_lease_active_for_jit(c2.lease)` is true and `bind_runner_name(c2.lease, ...)` binds
        // runner-2 to Slot 2 WITHOUT overwriting Slot 1's runner-1!
        assert!(mgr.is_lease_active_for_jit(c2.lease));
        assert!(mgr.bind_runner_name(c2.lease, "acme-linux-2-1000".to_string()));
        assert_eq!(mgr.runner_index.get("acme-linux-1-1000"), Some(&(0, 0)));
        assert_eq!(mgr.runner_index.get("acme-linux-2-1000"), Some(&(0, 1)));

        // GitHub confirms runner-2 got job 100 -> already matches Slot 2!
        let (displaced2, _) = mgr.on_webhook_job_in_progress(
            unverified_job(100, 10, "acme-linux"),
            Some("acme-linux-2-1000"),
            Tick::synthetic(base, 103),
        );
        assert_eq!(displaced2, None);
        let snap = mgr.snapshot(Tick::synthetic(base, 103));
        assert_eq!(snap[0].active_jobs[0].job_id, 200);
        assert_eq!(snap[0].active_jobs[1].job_id, 100);
        assert_eq!(snap[0].queued, 0);
    }

    #[test]
    fn cross_pool_in_progress_swap_never_corrupts_other_pool_labels() {
        let base = Instant::now();
        let mut p_gpu = pool("linux-gpu", "gpu", 1, 0, false);
        p_gpu.labels = vec!["linux".to_string(), "gpu".to_string()];
        let p_cpu = pool("linux-cpu", "linux", 1, 0, false);
        let mut mgr = PoolManager::new(
            RunnerConfig {
                warm_hold_seconds: 0,
                ..RunnerConfig::default()
            },
            vec![p_gpu, p_cpu],
        );

        // Job 1 requires [linux, gpu] -> claims linux-gpu (pool 0).
        let mut j1 = unverified_job(1, 10, "linux");
        j1.labels.push("gpu".to_string());
        let j1 = VerifiedJob::verify_ref_allowlist(j1, &RunnerConfig::default()).unwrap();
        let EnqueueOutcome::Claimed(c_gpu) = mgr.on_job_queued(j1, Tick::synthetic(base, 100))
        else {
            panic!("expected gpu claim");
        };
        assert_eq!(c_gpu.pool.name, "linux-gpu");

        // Job 2 only has [linux] -> claims linux-cpu (pool 1).
        let EnqueueOutcome::Claimed(c_cpu) =
            mgr.on_job_queued(verified_job(2, 20, "linux"), Tick::synthetic(base, 101))
        else {
            panic!("expected cpu claim");
        };
        assert_eq!(c_cpu.pool.name, "linux-cpu");
        assert!(mgr.bind_runner_name(c_cpu.lease, "cpu-runner-1".to_string()));

        // Suppose GitHub assigns job 1 ([linux, gpu]) to cpu-runner-1 while linux-gpu is still booting.
        // Displaced job 2 ([linux]) does NOT match linux-gpu's [linux, gpu] labels, so it must
        // NOT be swapped into linux-gpu; it must go to linux-cpu's pending queue and linux-gpu's
        // booting slot must abort!
        let mut actual = unverified_job(1, 10, "linux");
        actual.labels.push("gpu".to_string());
        let (displaced, _) = mgr.on_webhook_job_in_progress(
            actual,
            Some("cpu-runner-1"),
            Tick::synthetic(base, 102),
        );
        assert_eq!(displaced, Some(2));
        assert!(!mgr.is_lease_active_for_jit(c_gpu.lease));
        let snap = mgr.snapshot(Tick::synthetic(base, 102));
        assert_eq!(snap[0].queued, 0); // linux-gpu did NOT get job 2!
        assert_eq!(snap[1].queued, 1); // linux-cpu got job 2!
    }

    #[test]
    fn external_in_progress_job_never_forges_verified_pending_entry() {
        let base = Instant::now();
        let runner = RunnerConfig {
            verify_same_repo_run: true,
            warm_hold_seconds: 0,
            ..RunnerConfig::default()
        };
        let mut mgr = PoolManager::new(
            runner.clone(),
            vec![pool("linux", "acme-linux", 1, 0, false)],
        );

        let trust = RunTrust {
            same_repo: true,
            event: "push".to_string(),
            default_branch: Some("main".to_string()),
        };
        let j1 = VerifiedJob::verify_same_repo_run(
            unverified_job(100, 10, "acme-linux"),
            &runner,
            &trust,
        )
        .unwrap();
        let EnqueueOutcome::Claimed(c1) = mgr.on_job_queued(j1, Tick::synthetic(base, 100)) else {
            panic!("expected claim");
        };
        assert!(mgr.bind_runner_name(c1.lease, "acme-linux-1-1000".to_string()));

        // An unknown job 999 (never locally verified) shows up in_progress on our runner.
        let (displaced, _) = mgr.on_webhook_job_in_progress(
            unverified_job(999, 99, "acme-linux"),
            Some("acme-linux-1-1000"),
            Tick::synthetic(base, 101),
        );
        assert_eq!(displaced, Some(100));
        // Job 100 (verified) was re-queued; job 999 is tracked as ExternalInProgress.
        assert_eq!(mgr.snapshot(Tick::synthetic(base, 101))[0].queued, 1);

        // If another swap occurs, ExternalInProgress job 999 MUST NOT be pushed into pending!
        let (displaced2, _) = mgr.on_webhook_job_in_progress(
            unverified_job(888, 88, "acme-linux"),
            Some("acme-linux-1-1000"),
            Tick::synthetic(base, 102),
        );
        assert_eq!(displaced2, Some(999));
        // Pending queue still has ONLY verified job 100 (NOT unverified 999).
        assert_eq!(mgr.snapshot(Tick::synthetic(base, 102))[0].queued, 1);
    }

    #[test]
    fn external_runner_in_progress_drops_pending_job() {
        let base = Instant::now();
        let mut mgr = PoolManager::new(
            RunnerConfig::default(),
            vec![pool("win", "acme-win", 1, 0, false)],
        );
        assert!(matches!(
            mgr.on_job_queued(
                verified_job(100, 10, "acme-win"),
                Tick::synthetic(base, 100)
            ),
            EnqueueOutcome::Claimed(_)
        ));
        assert!(matches!(
            mgr.on_job_queued(
                verified_job(200, 20, "acme-win"),
                Tick::synthetic(base, 101)
            ),
            EnqueueOutcome::Queued { depth: 1, .. }
        ));
        // Another host picked up job 200.
        let (displaced, _) = mgr.on_webhook_job_in_progress(
            unverified_job(200, 20, "acme-win"),
            Some("other-host-win-1"),
            Tick::synthetic(base, 102),
        );
        assert_eq!(displaced, None);
        assert_eq!(mgr.snapshot(Tick::synthetic(base, 102))[0].queued, 0);
    }

    #[test]
    fn verified_job_typestate_enforces_policy_gates() {
        let strict_runner = RunnerConfig {
            org: Some("acme".to_string()),
            verify_same_repo_run: true,
            ..RunnerConfig::default()
        };
        // Ref-allowlist path MUST reject when verify_same_repo_run is enabled.
        assert!(
            VerifiedJob::verify_ref_allowlist(unverified_job(1, 10, "linux"), &strict_runner)
                .is_err()
        );
        // Fork PR trust MUST be rejected.
        let fork_trust = RunTrust {
            same_repo: false,
            event: "pull_request".to_string(),
            default_branch: Some("main".to_string()),
        };
        assert!(VerifiedJob::verify_same_repo_run(
            unverified_job(1, 10, "linux"),
            &strict_runner,
            &fork_trust
        )
        .is_err());
        // Same-repo trust succeeds.
        let same_repo_trust = RunTrust {
            same_repo: true,
            event: "pull_request".to_string(),
            default_branch: Some("main".to_string()),
        };
        assert!(VerifiedJob::verify_same_repo_run(
            unverified_job(1, 10, "linux"),
            &strict_runner,
            &same_repo_trust
        )
        .is_ok());
    }
}
