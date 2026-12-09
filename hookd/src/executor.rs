// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! Cross-platform command execution for push/tag deployments and pool launchers.
//!
//! Commands are exec'd directly (no shell) so interpolated values cannot inject.
//! Child stdio is inherited so build and sandbox logs stream in real time.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::Arc;

use anyhow::Result;
use tokio::process::Command;
use tokio::sync::Mutex;
use tracing::{error, info};

use crate::config::{CommandConfig, DeploymentConfig};

pub async fn execute_deployment(
    config: DeploymentConfig,
    vars: HashMap<String, String>,
    cancel: Arc<Mutex<bool>>,
    pgid: Arc<AtomicI32>,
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
            anyhow::bail!("command '{}' failed with exit {:?}", cmd.cmd, status.code());
        }
    }

    info!("deployment completed successfully");
    Ok(())
}

/// Execute a single pool launcher command for a claimed GitHub Actions job.
/// Passes job metadata both via `${VAR}` interpolation and `FLEET_HOOKD_*` env vars.
pub async fn execute_pool_command(
    working_dir: &Path,
    cmd_config: &CommandConfig,
    vars: &HashMap<String, String>,
) -> Result<()> {
    let cmd = cmd_config.interpolate(vars);
    info!("pool launcher starting: {} {:?}", cmd.cmd, cmd.args);

    let mut command = Command::new(&cmd.cmd);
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
        anyhow::bail!(
            "pool launcher '{}' exited with {:?}",
            cmd.cmd,
            status.code()
        );
    }
    Ok(())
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
            Arc::new(AtomicI32::new(0))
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
            Arc::new(AtomicI32::new(0))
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
            Arc::new(AtomicI32::new(0))
        )
        .await
        .is_err());
    }
}
