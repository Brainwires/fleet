// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! Cross-platform command execution for push/tag deployments and pool launchers.
//!
//! Commands are exec'd directly (no shell) so interpolated values cannot inject.
//! Supports both direct commands and the `READY` -> stdin JIT config -> `VERDICT`
//! sandbox launcher protocol used by disposable Docker / Tart / QEMU runners.

use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tracing::{error, info, warn};

use crate::config::{CommandConfig, DeploymentConfig};
use crate::state::{ChildProcessState, DeploymentOutcome};

/// Exit codes matching the disposable sandbox launcher protocol.
const RC_SLOT_LOCK_BUSY: i32 = 5;
const RC_NOT_CLEAN: i32 = 6;
const RC_RUNNER_OUTDATED: i32 = 7;
const RC_NO_FIREWALL: i32 = 11;

/// Why a JIT sandbox launcher aborted before completing normally.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AbortReason {
    JobCancelledDuringBoot,
    BootTimedOut,
    JitMintFailed,
    StdinWriteFailed,
    StdoutReadFailed,
}

/// Explicit outcome of a disposable sandbox launcher run (replaces 4-bool `LauncherVerdict`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LauncherOutcome {
    Clean {
        exit_code: Option<i32>,
    },
    NotClean {
        exit_code: Option<i32>,
    },
    RunnerOutdated {
        exit_code: Option<i32>,
    },
    PreflightFailed {
        exit_code: Option<i32>,
    },
    SlotLockBusy {
        exit_code: Option<i32>,
    },
    Aborted {
        reason: AbortReason,
        reached_ready: bool,
        exit_code: Option<i32>,
    },
}

/// Default credential env vars that must never leak into spawned child processes.
const DEFAULT_SECRET_ENVS: &[&str] = &[
    "FLEET_HOOKD_SECRET",
    "FLEET_HOOKD_SECRET_FILE",
    "RMD_CI_SECRET",
    "RMD_CI_SECRET_FILE",
    "FLEET_HOOKD_ADMIN_TOKEN",
    "FLEET_HOOKD_ADMIN_TOKEN_FILE",
    "FLEET_HOOKD_GITHUB_APP_KEY",
    "FLEET_HOOKD_GITHUB_TOKEN",
];

fn scrub_secret_env(command: &mut Command, extra_secret_envs: &[String]) {
    for key in DEFAULT_SECRET_ENVS {
        command.env_remove(key);
    }
    for key in extra_secret_envs {
        command.env_remove(key);
    }
}

/// Execute a push/tag deployment with atomic cancel-vs-spawn synchronization.
pub async fn execute_deployment(
    config: DeploymentConfig,
    vars: HashMap<String, String>,
    proc_state: Arc<StdMutex<ChildProcessState>>,
    extra_secret_envs: &[String],
) -> DeploymentOutcome {
    info!(
        "deployment starting in {:?} ({} command(s))",
        config.working_dir,
        config.commands.len()
    );

    for (i, cmd_config) in config.commands.iter().enumerate() {
        let cmd = cmd_config.interpolate(&vars);
        info!(
            "command {}/{}: {} {:?}",
            i + 1,
            config.commands.len(),
            cmd.cmd,
            cmd.args
        );

        let mut command = Command::new(&cmd.cmd);
        scrub_secret_env(&mut command, extra_secret_envs);
        command
            .args(&cmd.args)
            .current_dir(&config.working_dir)
            .kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);

        // Hold `proc_state` across the synchronous `spawn()` syscall so `cancel_and_kill`
        // can never interleave between checking `Cancelled` and recording `Running { pgid }`.
        let mut child = {
            let mut st = proc_state.lock().unwrap_or_else(|e| e.into_inner());
            if matches!(*st, ChildProcessState::Cancelled) {
                info!("deployment cancelled before command {}", i + 1);
                return DeploymentOutcome::Cancelled;
            }
            match command.spawn() {
                Ok(child) => {
                    if let Some(id) = child.id() {
                        *st = ChildProcessState::Running { pgid: id as i32 };
                    }
                    child
                }
                Err(e) => {
                    return DeploymentOutcome::Failed(format!(
                        "spawning command '{}': {e}",
                        cmd.cmd
                    ));
                }
            }
        };

        let status = child.wait().await;

        let was_cancelled = {
            let mut st = proc_state.lock().unwrap_or_else(|e| e.into_inner());
            match *st {
                ChildProcessState::Cancelled => true,
                ChildProcessState::Running { .. } | ChildProcessState::SpawningOrIdle => {
                    *st = ChildProcessState::SpawningOrIdle;
                    false
                }
            }
        };

        if was_cancelled {
            info!("deployment cancelled during command {}", i + 1);
            return DeploymentOutcome::Cancelled;
        }

        match status {
            Ok(s) if s.success() => {}
            Ok(s) => {
                error!("command {:?} failed with {:?}", cmd.cmd, s.code());
                return DeploymentOutcome::Failed(format!(
                    "command '{}' failed with exit {:?}",
                    cmd.cmd,
                    s.code()
                ));
            }
            Err(e) => {
                return DeploymentOutcome::Failed(format!(
                    "waiting for command '{}': {e}",
                    cmd.cmd
                ));
            }
        }
    }

    info!("deployment completed successfully");
    DeploymentOutcome::Succeeded
}

/// Execute a direct pool launcher command (when `pool.jit = false`).
/// Passes job metadata both via `${VAR}` interpolation and `FLEET_HOOKD_*` env vars.
pub async fn execute_pool_command(
    working_dir: &Path,
    cmd_config: &CommandConfig,
    vars: &HashMap<String, String>,
    extra_secret_envs: &[String],
    proc_state: Option<Arc<StdMutex<ChildProcessState>>>,
) -> Result<()> {
    let cmd = cmd_config.interpolate(vars);
    info!("pool launcher starting: {} {:?}", cmd.cmd, cmd.args);

    let mut command = Command::new(&cmd.cmd);
    scrub_secret_env(&mut command, extra_secret_envs);
    command
        .args(&cmd.args)
        .current_dir(working_dir)
        .kill_on_drop(true);
    for (k, v) in vars {
        command.env(format!("FLEET_HOOKD_{k}"), v);
    }
    #[cfg(unix)]
    command.process_group(0);

    let mut child = if let Some(ref ps) = proc_state {
        let mut st = ps.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(*st, ChildProcessState::Cancelled) {
            bail!("pool launcher cancelled before spawn");
        }
        let child = command.spawn()?;
        if let Some(id) = child.id() {
            *st = ChildProcessState::Running { pgid: id as i32 };
        }
        child
    } else {
        command.spawn()?
    };

    let status = child.wait().await;
    if let Some(ref ps) = proc_state {
        let mut st = ps.lock().unwrap_or_else(|e| e.into_inner());
        if !matches!(*st, ChildProcessState::Cancelled) {
            *st = ChildProcessState::SpawningOrIdle;
        }
    }
    let status = status?;
    if !status.success() {
        bail!(
            "pool launcher '{}' exited with {:?}",
            cmd.cmd,
            status.code()
        );
    }
    Ok(())
}

/// Execute a disposable sandbox launcher speaking the `READY` -> stdin JIT config -> `VERDICT` protocol:
/// 1. Spawns the launcher with piped stdin and stdout.
/// 2. Streams stdout lines until `ready_marker` (e.g. `DENEXT_RUNNER_READY`) appears within `ready_timeout`.
/// 3. Calls `on_ready()` to mint the single-use JIT config (`Ok(Some(jit))`) or abort (`Ok(None)`).
/// 4. Writes `<jit>\n` (or `ABORT\n`) to stdin and **keeps stdin open** until the launcher exits
///    (closing stdin early signals sandbox teardown).
/// 5. On any I/O or boot-timeout error, always closes stdin, kills the process group, and reaps
///    the child before returning an explicit `LauncherOutcome`.
#[allow(clippy::too_many_arguments)]
pub async fn execute_jit_launcher<F, Fut>(
    working_dir: &Path,
    cmd_config: &CommandConfig,
    vars: &HashMap<String, String>,
    extra_secret_envs: &[String],
    ready_marker: &str,
    ready_timeout: Duration,
    proc_state: Option<Arc<StdMutex<ChildProcessState>>>,
    on_ready: F,
) -> Result<LauncherOutcome>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<Option<String>>>,
{
    let cmd = cmd_config.interpolate(vars);
    info!("jit launcher starting: {} {:?}", cmd.cmd, cmd.args);

    let mut command = Command::new(&cmd.cmd);
    scrub_secret_env(&mut command, extra_secret_envs);
    command
        .args(&cmd.args)
        .current_dir(working_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    for (k, v) in vars {
        command.env(format!("FLEET_HOOKD_{k}"), v);
    }
    #[cfg(unix)]
    command.process_group(0);

    let mut child = if let Some(ref ps) = proc_state {
        let mut st = ps.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(*st, ChildProcessState::Cancelled) {
            bail!("jit launcher cancelled before spawn");
        }
        let child = command
            .spawn()
            .with_context(|| format!("spawning jit launcher '{}'", cmd.cmd))?;
        if let Some(id) = child.id() {
            *st = ChildProcessState::Running { pgid: id as i32 };
        }
        child
    } else {
        command
            .spawn()
            .with_context(|| format!("spawning jit launcher '{}'", cmd.cmd))?
    };

    let child_pid = child.id().map(|id| id as i32);
    let mut stdin = Some(child.stdin.take().context("missing piped stdin")?);
    let stdout = child.stdout.take().context("missing piped stdout")?;
    let mut lines = BufReader::new(stdout).lines();

    let mut verdict_not_clean = false;
    let mut reached_ready = false;
    let mut abort_reason: Option<AbortReason> = None;
    let mut should_drain_stdout = true;

    // Phase 1: wait for ready_marker with a bounded boot timeout.
    let wait_res = tokio::time::timeout(ready_timeout, async {
        while let Some(line) = lines.next_line().await? {
            let trimmed = line.trim();
            if is_verdict_not_clean(trimmed) {
                verdict_not_clean = true;
            }
            if trimmed == ready_marker || trimmed.ends_with(&format!(" {ready_marker}")) {
                reached_ready = true;
                break;
            }
            info!(launcher = %cmd.cmd, "{trimmed}");
        }
        anyhow::Ok(())
    })
    .await;

    match wait_res {
        Ok(Ok(())) if reached_ready => {
            // Phase 2: sandbox is READY; mint JIT config or send ABORT.
            match on_ready().await {
                Ok(Some(jit_config)) => {
                    let payload = format!("{jit_config}\n");
                    let write_res = if let Some(ref mut s) = stdin {
                        match s.write_all(payload.as_bytes()).await {
                            Ok(()) => s.flush().await,
                            Err(e) => Err(e),
                        }
                    } else {
                        Err(std::io::Error::new(
                            std::io::ErrorKind::BrokenPipe,
                            "stdin closed",
                        ))
                    };
                    if let Err(e) = write_res {
                        warn!("failed writing JIT config to launcher stdin: {e}");
                        abort_reason = Some(AbortReason::StdinWriteFailed);
                        // Drop stdin, kill process tree, and reap child cleanly — never leak!
                        stdin.take();
                        if let Some(pid) = child_pid {
                            kill_process_tree(pid);
                        }
                    }
                }
                Ok(None) => {
                    abort_reason = Some(AbortReason::JobCancelledDuringBoot);
                    if let Some(ref mut s) = stdin {
                        let _ = s.write_all(b"ABORT\n").await;
                        let _ = s.flush().await;
                    }
                }
                Err(e) => {
                    abort_reason = Some(AbortReason::JitMintFailed);
                    warn!("failed to mint JIT config after READY; aborting sandbox: {e}");
                    if let Some(ref mut s) = stdin {
                        let _ = s.write_all(b"ABORT\n").await;
                        let _ = s.flush().await;
                    }
                }
            }
        }
        Ok(Ok(())) => {
            warn!("jit launcher exited before printing {ready_marker}");
            // Drop stdin immediately so child cannot block if anything is still open.
            stdin.take();
            should_drain_stdout = false;
        }
        Ok(Err(e)) => {
            warn!("error reading jit launcher stdout before READY: {e}");
            abort_reason = Some(AbortReason::StdoutReadFailed);
            // Close stdin and kill process tree to prevent deadlock awaiting child.wait().
            stdin.take();
            should_drain_stdout = false;
            if let Some(pid) = child_pid {
                kill_process_tree(pid);
            }
        }
        Err(_) => {
            warn!("jit launcher timed out waiting for {ready_marker}");
            abort_reason = Some(AbortReason::BootTimedOut);
            if let Some(ref mut s) = stdin {
                let _ = tokio::time::timeout(Duration::from_secs(1), async {
                    let _ = s.write_all(b"ABORT\n").await;
                    let _ = s.flush().await;
                })
                .await;
            }
            stdin.take();
            should_drain_stdout = false;
            if let Some(pid) = child_pid {
                kill_process_tree(pid);
            }
        }
    }

    // Phase 3: drain remaining stdout while keeping `stdin` open (for active runs) until EOF.
    if should_drain_stdout {
        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if is_verdict_not_clean(trimmed) {
                verdict_not_clean = true;
            }
            info!(launcher = %cmd.cmd, "{trimmed}");
        }
    }

    let status = child.wait().await?;
    drop(stdin);

    if let Some(ref ps) = proc_state {
        let mut st = ps.lock().unwrap_or_else(|e| e.into_inner());
        if !matches!(*st, ChildProcessState::Cancelled) {
            *st = ChildProcessState::SpawningOrIdle;
        }
    }

    let exit_code = status.code();
    let rc_not_clean = matches!(exit_code, Some(RC_NOT_CLEAN) | Some(RC_NO_FIREWALL));

    // Security verdict (`NotClean`) always takes highest precedence.
    if verdict_not_clean || rc_not_clean {
        return Ok(LauncherOutcome::NotClean { exit_code });
    }
    if exit_code == Some(RC_RUNNER_OUTDATED) {
        return Ok(LauncherOutcome::RunnerOutdated { exit_code });
    }
    if let Some(reason) = abort_reason {
        return Ok(LauncherOutcome::Aborted {
            reason,
            reached_ready,
            exit_code,
        });
    }
    if !reached_ready {
        if exit_code == Some(RC_SLOT_LOCK_BUSY) {
            return Ok(LauncherOutcome::SlotLockBusy { exit_code });
        }
        return Ok(LauncherOutcome::PreflightFailed { exit_code });
    }

    Ok(LauncherOutcome::Clean { exit_code })
}

fn is_verdict_not_clean(line: &str) -> bool {
    if line.starts_with("VERDICT: NOT CLEAN") {
        return true;
    }
    // Match the launchers' standard timestamped log prefix: `YYYY-MM-DD HH:MM:SS <tag>: VERDICT: NOT CLEAN`
    if let Some((_, rest)) = line.split_once(": VERDICT: ") {
        return rest.starts_with("NOT CLEAN");
    }
    false
}

/// Best-effort termination of an active deployment's entire process tree.
pub fn kill_process_tree(pid: i32) {
    if pid <= 0 {
        return;
    }
    #[cfg(unix)]
    unsafe {
        libc::kill(-pid, libc::SIGKILL);
    }
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .status();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[cfg(unix)]
    #[tokio::test]
    async fn runs_a_simple_command() {
        let config = DeploymentConfig {
            working_dir: PathBuf::from("/tmp"),
            commands: vec![CommandConfig {
                cmd: "true".to_string(),
                args: vec![],
            }],
        };
        let state = Arc::new(StdMutex::new(ChildProcessState::SpawningOrIdle));
        assert_eq!(
            execute_deployment(config, HashMap::new(), state, &[]).await,
            DeploymentOutcome::Succeeded
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pre_cancelled_returns_cancelled_and_skips() {
        let config = DeploymentConfig {
            working_dir: PathBuf::from("/tmp"),
            commands: vec![CommandConfig {
                cmd: "false".to_string(),
                args: vec![],
            }],
        };
        let state = Arc::new(StdMutex::new(ChildProcessState::Cancelled));
        assert_eq!(
            execute_deployment(config, HashMap::new(), state, &[]).await,
            DeploymentOutcome::Cancelled
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn failing_command_returns_failed() {
        let config = DeploymentConfig {
            working_dir: PathBuf::from("/tmp"),
            commands: vec![CommandConfig {
                cmd: "false".to_string(),
                args: vec![],
            }],
        };
        let state = Arc::new(StdMutex::new(ChildProcessState::SpawningOrIdle));
        assert!(matches!(
            execute_deployment(config, HashMap::new(), state, &[]).await,
            DeploymentOutcome::Failed(_)
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn atomic_cancel_kills_running_process_group_and_returns_cancelled() {
        let config = DeploymentConfig {
            working_dir: PathBuf::from("/tmp"),
            commands: vec![CommandConfig {
                cmd: "sh".to_string(),
                args: vec!["-c".to_string(), "sleep 30".to_string()],
            }],
        };
        let state = Arc::new(StdMutex::new(ChildProcessState::SpawningOrIdle));
        let state_task = state.clone();
        let handle = tokio::spawn(async move {
            execute_deployment(config, HashMap::new(), state_task, &[]).await
        });

        // Wait until child is recorded Running { pgid }
        let pgid = loop {
            if let ChildProcessState::Running { pgid } = *state.lock().unwrap() {
                break pgid;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        // Atomically transition to Cancelled and kill the process tree
        {
            let mut st = state.lock().unwrap();
            *st = ChildProcessState::Cancelled;
        }
        kill_process_tree(pgid);

        let outcome = tokio::time::timeout(Duration::from_secs(3), handle)
            .await
            .expect("deployment should exit promptly after cancel")
            .unwrap();
        assert_eq!(outcome, DeploymentOutcome::Cancelled);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn jit_launcher_protocol_clean_not_clean_timeout_and_errors() {
        let clean_cmd = CommandConfig {
            cmd: "sh".to_string(),
            args: vec![
                "-c".to_string(),
                "echo DENEXT_RUNNER_READY; read line; test \"$line\" = \"JIT_SECRET\" && echo 'VERDICT: CLEAN'".to_string(),
            ],
        };
        let v = execute_jit_launcher(
            Path::new("/tmp"),
            &clean_cmd,
            &HashMap::new(),
            &[],
            "DENEXT_RUNNER_READY",
            Duration::from_secs(5),
            None,
            || async { Ok(Some("JIT_SECRET".to_string())) },
        )
        .await
        .unwrap();
        assert_eq!(v, LauncherOutcome::Clean { exit_code: Some(0) });

        let dirty_cmd = CommandConfig {
            cmd: "sh".to_string(),
            args: vec![
                "-c".to_string(),
                "echo DENEXT_RUNNER_READY; read line; echo '2026-12-08 00:00:00 run-job: VERDICT: NOT CLEAN'; exit 6".to_string(),
            ],
        };
        let v2 = execute_jit_launcher(
            Path::new("/tmp"),
            &dirty_cmd,
            &HashMap::new(),
            &[],
            "DENEXT_RUNNER_READY",
            Duration::from_secs(5),
            None,
            || async { Ok(Some("JIT_SECRET".to_string())) },
        )
        .await
        .unwrap();
        assert_eq!(v2, LauncherOutcome::NotClean { exit_code: Some(6) });

        // Boot timeout returns Aborted { reason: BootTimedOut, reached_ready: false } and kills child.
        let timeout_cmd = CommandConfig {
            cmd: "sh".to_string(),
            args: vec!["-c".to_string(), "sleep 30".to_string()],
        };
        let v3 = execute_jit_launcher(
            Path::new("/tmp"),
            &timeout_cmd,
            &HashMap::new(),
            &[],
            "DENEXT_RUNNER_READY",
            Duration::from_millis(80),
            None,
            || async { Ok(Some("JIT_SECRET".to_string())) },
        )
        .await
        .unwrap();
        assert!(matches!(
            v3,
            LauncherOutcome::Aborted {
                reason: AbortReason::BootTimedOut,
                reached_ready: false,
                ..
            }
        ));

        // Post-READY mint failure returns Aborted { reason: JitMintFailed, reached_ready: true }.
        let abort_cmd = CommandConfig {
            cmd: "sh".to_string(),
            args: vec![
                "-c".to_string(),
                "echo DENEXT_RUNNER_READY; read line; test \"$line\" = \"ABORT\"".to_string(),
            ],
        };
        let v4 = execute_jit_launcher(
            Path::new("/tmp"),
            &abort_cmd,
            &HashMap::new(),
            &[],
            "DENEXT_RUNNER_READY",
            Duration::from_secs(5),
            None,
            || async { anyhow::bail!("github 500") },
        )
        .await
        .unwrap();
        assert_eq!(
            v4,
            LauncherOutcome::Aborted {
                reason: AbortReason::JitMintFailed,
                reached_ready: true,
                exit_code: Some(0),
            }
        );

        // Stdin write failure (child closes stdin / exits right after READY) reaps child cleanly
        // and returns Aborted { reason: StdinWriteFailed } instead of leaking child!
        let broken_pipe_cmd = CommandConfig {
            cmd: "sh".to_string(),
            args: vec![
                "-c".to_string(),
                "echo DENEXT_RUNNER_READY; exit 0".to_string(),
            ],
        };
        let v5 = execute_jit_launcher(
            Path::new("/tmp"),
            &broken_pipe_cmd,
            &HashMap::new(),
            &[],
            "DENEXT_RUNNER_READY",
            Duration::from_secs(5),
            None,
            || async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                Ok(Some("X".repeat(256 * 1024)))
            },
        )
        .await
        .unwrap();
        assert!(matches!(
            v5,
            LauncherOutcome::Aborted {
                reason: AbortReason::StdinWriteFailed,
                reached_ready: true,
                ..
            }
        ));

        // Pre-READY exit 5 -> SlotLockBusy, exit 1 -> PreflightFailed, exit 7 -> RunnerOutdated.
        let lock_cmd = CommandConfig {
            cmd: "sh".to_string(),
            args: vec!["-c".to_string(), "exit 5".to_string()],
        };
        assert_eq!(
            execute_jit_launcher(
                Path::new("/tmp"),
                &lock_cmd,
                &HashMap::new(),
                &[],
                "READY",
                Duration::from_secs(5),
                None,
                || async { Ok(None) }
            )
            .await
            .unwrap(),
            LauncherOutcome::SlotLockBusy { exit_code: Some(5) }
        );
        let preflight_cmd = CommandConfig {
            cmd: "sh".to_string(),
            args: vec!["-c".to_string(), "exit 1".to_string()],
        };
        assert_eq!(
            execute_jit_launcher(
                Path::new("/tmp"),
                &preflight_cmd,
                &HashMap::new(),
                &[],
                "READY",
                Duration::from_secs(5),
                None,
                || async { Ok(None) }
            )
            .await
            .unwrap(),
            LauncherOutcome::PreflightFailed { exit_code: Some(1) }
        );
        let outdated_cmd = CommandConfig {
            cmd: "sh".to_string(),
            args: vec!["-c".to_string(), "exit 7".to_string()],
        };
        assert_eq!(
            execute_jit_launcher(
                Path::new("/tmp"),
                &outdated_cmd,
                &HashMap::new(),
                &[],
                "READY",
                Duration::from_secs(5),
                None,
                || async { Ok(None) }
            )
            .await
            .unwrap(),
            LauncherOutcome::RunnerOutdated { exit_code: Some(7) }
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn scrubs_hookd_secret_env_vars_from_child() {
        std::env::set_var("FLEET_HOOKD_SECRET", "top-secret-webhook");
        std::env::set_var("FLEET_HOOKD_ADMIN_TOKEN", "top-secret-admin");
        std::env::set_var("FLEET_HOOKD_GITHUB_APP_KEY", "top-secret-pem");
        std::env::set_var("CUSTOM_GH_APP_KEY", "custom-secret-pem");

        let extra = vec!["CUSTOM_GH_APP_KEY".to_string()];
        let check_script = "test -z \"$FLEET_HOOKD_SECRET\" && test -z \"$FLEET_HOOKD_ADMIN_TOKEN\" && test -z \"$FLEET_HOOKD_GITHUB_APP_KEY\" && test -z \"$CUSTOM_GH_APP_KEY\"";

        let dep_cfg = DeploymentConfig {
            working_dir: PathBuf::from("/tmp"),
            commands: vec![CommandConfig {
                cmd: "sh".to_string(),
                args: vec!["-c".to_string(), check_script.to_string()],
            }],
        };
        assert_eq!(
            execute_deployment(
                dep_cfg,
                HashMap::new(),
                Arc::new(StdMutex::new(ChildProcessState::SpawningOrIdle)),
                &extra,
            )
            .await,
            DeploymentOutcome::Succeeded
        );

        let pool_cmd = CommandConfig {
            cmd: "sh".to_string(),
            args: vec!["-c".to_string(), check_script.to_string()],
        };
        execute_pool_command(Path::new("/tmp"), &pool_cmd, &HashMap::new(), &extra, None)
            .await
            .expect("pool launcher child should not inherit hookd secret env vars");

        let jit_cmd = CommandConfig {
            cmd: "sh".to_string(),
            args: vec![
                "-c".to_string(),
                format!("echo READY; read line; {check_script} && echo 'VERDICT: CLEAN'"),
            ],
        };
        let v = execute_jit_launcher(
            Path::new("/tmp"),
            &jit_cmd,
            &HashMap::new(),
            &extra,
            "READY",
            Duration::from_secs(5),
            None,
            || async { Ok(Some("JIT".to_string())) },
        )
        .await
        .expect("jit launcher should succeed");
        assert_eq!(v, LauncherOutcome::Clean { exit_code: Some(0) });

        std::env::remove_var("FLEET_HOOKD_SECRET");
        std::env::remove_var("FLEET_HOOKD_ADMIN_TOKEN");
        std::env::remove_var("FLEET_HOOKD_GITHUB_APP_KEY");
        std::env::remove_var("CUSTOM_GH_APP_KEY");
    }
}
