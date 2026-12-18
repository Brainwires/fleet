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
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::Mutex;
use tracing::{error, info, warn};

use crate::config::{CommandConfig, DeploymentConfig};

/// Exit codes matching the disposable sandbox launcher protocol.
const RC_NOT_CLEAN: i32 = 6;
const RC_RUNNER_OUTDATED: i32 = 7;
const RC_NO_FIREWALL: i32 = 11;

/// Parsed outcome of a disposable sandbox launcher run.
#[derive(Debug, Clone)]
pub struct LauncherVerdict {
    pub exit_code: Option<i32>,
    pub clean: bool,
    pub runner_outdated: bool,
    pub reached_ready: bool,
    pub aborted: bool,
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

pub async fn execute_deployment(
    config: DeploymentConfig,
    vars: HashMap<String, String>,
    cancel: Arc<Mutex<bool>>,
    pgid: Arc<AtomicI32>,
    extra_secret_envs: &[String],
) -> Result<()> {
    info!(
        "deployment starting in {:?} ({} command(s))",
        config.working_dir,
        config.commands.len()
    );

    for (i, cmd_config) in config.commands.iter().enumerate() {
        if *cancel.lock().await {
            info!("deployment cancelled before command {}", i + 1);
            return Ok(());
        }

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

        let mut child = command.spawn()?;
        if let Some(id) = child.id() {
            pgid.store(id as i32, Ordering::SeqCst);
        }
        let status = child.wait().await;
        pgid.store(0, Ordering::SeqCst);
        let status = status?;

        if !status.success() {
            error!("command {:?} failed with {:?}", cmd.cmd, status.code());
            bail!("command '{}' failed with exit {:?}", cmd.cmd, status.code());
        }
    }

    info!("deployment completed successfully");
    Ok(())
}

/// Execute a direct pool launcher command (when `pool.jit = false`).
/// Passes job metadata both via `${VAR}` interpolation and `FLEET_HOOKD_*` env vars.
pub async fn execute_pool_command(
    working_dir: &Path,
    cmd_config: &CommandConfig,
    vars: &HashMap<String, String>,
    extra_secret_envs: &[String],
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

    let status = command.status().await?;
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
/// 5. Parses `VERDICT: NOT CLEAN` and exit codes `5/6/11` (not clean) or `7` (runner outdated).
pub async fn execute_jit_launcher<F, Fut>(
    working_dir: &Path,
    cmd_config: &CommandConfig,
    vars: &HashMap<String, String>,
    extra_secret_envs: &[String],
    ready_marker: &str,
    ready_timeout: Duration,
    on_ready: F,
) -> Result<LauncherVerdict>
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

    let mut child = command
        .spawn()
        .with_context(|| format!("spawning jit launcher '{}'", cmd.cmd))?;
    let mut stdin = child.stdin.take().context("missing piped stdin")?;
    let stdout = child.stdout.take().context("missing piped stdout")?;
    let mut lines = BufReader::new(stdout).lines();

    let mut verdict_not_clean = false;
    let mut reached_ready = false;
    let mut aborted = false;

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
                    stdin
                        .write_all(format!("{jit_config}\n").as_bytes())
                        .await
                        .context("writing JIT config to launcher stdin")?;
                    stdin.flush().await?;
                }
                Ok(None) => {
                    aborted = true;
                    let _ = stdin.write_all(b"ABORT\n").await;
                    let _ = stdin.flush().await;
                }
                Err(e) => {
                    aborted = true;
                    warn!("failed to mint JIT config after READY; aborting sandbox: {e}");
                    let _ = stdin.write_all(b"ABORT\n").await;
                    let _ = stdin.flush().await;
                }
            }
        }
        Ok(Ok(())) => {
            warn!("jit launcher exited before printing {ready_marker}");
        }
        Ok(Err(e)) => {
            warn!("error reading jit launcher stdout: {e}");
        }
        Err(_) => {
            warn!("jit launcher timed out waiting for {ready_marker}");
            aborted = true;
            let _ = stdin.write_all(b"ABORT\n").await;
            let _ = stdin.flush().await;
            if let Some(pid) = child.id() {
                kill_process_tree(pid as i32);
            }
        }
    }

    // Phase 3: drain remaining stdout while keeping `stdin` open until the launcher exits.
    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if is_verdict_not_clean(trimmed) {
            verdict_not_clean = true;
        }
        info!(launcher = %cmd.cmd, "{trimmed}");
    }

    let status = child.wait().await?;
    drop(stdin);

    let exit_code = status.code();
    let runner_outdated = exit_code == Some(RC_RUNNER_OUTDATED);
    let rc_not_clean = matches!(exit_code, Some(RC_NOT_CLEAN) | Some(RC_NO_FIREWALL));
    let clean = !verdict_not_clean && !rc_not_clean;

    Ok(LauncherVerdict {
        exit_code,
        clean,
        runner_outdated,
        reached_ready,
        aborted,
    })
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
        let cancel = Arc::new(Mutex::new(false));
        assert!(execute_deployment(
            config,
            HashMap::new(),
            cancel,
            Arc::new(AtomicI32::new(0)),
            &[],
        )
        .await
        .is_ok());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pre_cancelled_is_ok_and_skips() {
        let config = DeploymentConfig {
            working_dir: PathBuf::from("/tmp"),
            commands: vec![CommandConfig {
                cmd: "false".to_string(),
                args: vec![],
            }],
        };
        let cancel = Arc::new(Mutex::new(true));
        assert!(execute_deployment(
            config,
            HashMap::new(),
            cancel,
            Arc::new(AtomicI32::new(0)),
            &[],
        )
        .await
        .is_ok());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn failing_command_errors() {
        let config = DeploymentConfig {
            working_dir: PathBuf::from("/tmp"),
            commands: vec![CommandConfig {
                cmd: "false".to_string(),
                args: vec![],
            }],
        };
        let cancel = Arc::new(Mutex::new(false));
        assert!(execute_deployment(
            config,
            HashMap::new(),
            cancel,
            Arc::new(AtomicI32::new(0)),
            &[],
        )
        .await
        .is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn jit_launcher_protocol_clean_and_not_clean() {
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
            || async { Ok(Some("JIT_SECRET".to_string())) },
        )
        .await
        .unwrap();
        assert!(v.reached_ready);
        assert!(v.clean);
        assert!(!v.aborted);
        assert_eq!(v.exit_code, Some(0));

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
            || async { Ok(Some("JIT_SECRET".to_string())) },
        )
        .await
        .unwrap();
        assert!(v2.reached_ready);
        assert!(!v2.clean);
        assert_eq!(v2.exit_code, Some(6));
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
        execute_deployment(
            dep_cfg,
            HashMap::new(),
            Arc::new(Mutex::new(false)),
            Arc::new(AtomicI32::new(0)),
            &extra,
        )
        .await
        .expect("deployment child should not inherit hookd secret env vars");

        let pool_cmd = CommandConfig {
            cmd: "sh".to_string(),
            args: vec!["-c".to_string(), check_script.to_string()],
        };
        execute_pool_command(Path::new("/tmp"), &pool_cmd, &HashMap::new(), &extra)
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
            || async { Ok(Some("JIT".to_string())) },
        )
        .await
        .expect("jit launcher should succeed");
        assert!(v.clean);
        assert_eq!(v.exit_code, Some(0));

        std::env::remove_var("FLEET_HOOKD_SECRET");
        std::env::remove_var("FLEET_HOOKD_ADMIN_TOKEN");
        std::env::remove_var("FLEET_HOOKD_GITHUB_APP_KEY");
        std::env::remove_var("CUSTOM_GH_APP_KEY");
    }
}
