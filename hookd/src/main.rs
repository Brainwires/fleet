// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! `fleet-hookd` — unified per-host GitHub webhook receiver and runner launcher.
//!
//! Runs one lightweight HTTP server per build machine (fronted by a tunnel or
//! reverse proxy) handling both direct push/tag pipelines (drop-in compatible
//! with `webhook.toml`) and instant `workflow_job` runner dispatch with
//! host-level RAM/VM budgets and warm-slot run affinity.
//!
//! Config precedence: `argv[1]` -> `$FLEET_HOOKD_CONFIG` -> `$RMD_CI_CONFIG` ->
//! `./hookd.toml` (falling back to `./webhook.toml`).
//! Secret precedence: `$FLEET_HOOKD_SECRET` -> `$RMD_CI_SECRET` ->
//! `$FLEET_HOOKD_SECRET_FILE` -> `$RMD_CI_SECRET_FILE` ->
//! `~/.config/fleet-hookd/webhook.secret` -> `~/.rmd/webhook.secret`.

mod config;
mod executor;
mod github;
mod handlers;
mod pool;
mod routes;
mod server;
mod signature;
mod spool;
mod state;

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();

    let config_path = resolve_config_path();
    let secret = load_secret().context("loading webhook secret")?;
    let admin_token = load_admin_token().context("loading admin token")?;

    let server =
        server::DaemonServer::new(Path::new(&config_path), secret, admin_token, None, None)
            .with_context(|| format!("loading config {config_path}"))?;
    server.run().await
}

fn resolve_config_path() -> String {
    if let Some(arg) = std::env::args().nth(1) {
        return arg;
    }
    for key in ["FLEET_HOOKD_CONFIG", "RMD_CI_CONFIG"] {
        if let Ok(val) = std::env::var(key) {
            if !val.trim().is_empty() {
                return val;
            }
        }
    }
    if Path::new("hookd.toml").exists() {
        "hookd.toml".to_string()
    } else {
        "webhook.toml".to_string()
    }
}

fn load_secret() -> Result<String> {
    for key in ["FLEET_HOOKD_SECRET", "RMD_CI_SECRET"] {
        if let Ok(s) = std::env::var(key) {
            if !s.trim().is_empty() {
                return Ok(s.trim().to_string());
            }
        }
    }
    for key in ["FLEET_HOOKD_SECRET_FILE", "RMD_CI_SECRET_FILE"] {
        if let Ok(p) = std::env::var(key) {
            if !p.trim().is_empty() {
                return read_secret_file(Path::new(&p));
            }
        }
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".into());
    let primary = PathBuf::from(&home)
        .join(".config")
        .join("fleet-hookd")
        .join("webhook.secret");
    if primary.exists() {
        return read_secret_file(&primary);
    }
    let legacy = PathBuf::from(&home).join(".rmd").join("webhook.secret");
    read_secret_file(&legacy)
}

fn load_admin_token() -> Result<Option<String>> {
    if let Ok(s) = std::env::var("FLEET_HOOKD_ADMIN_TOKEN") {
        let s = s.trim().to_string();
        if !s.is_empty() {
            return Ok(Some(s));
        }
    }
    if let Ok(p) = std::env::var("FLEET_HOOKD_ADMIN_TOKEN_FILE") {
        let p = p.trim();
        if !p.is_empty() {
            let s = std::fs::read_to_string(p)
                .with_context(|| format!("reading FLEET_HOOKD_ADMIN_TOKEN_FILE {p}"))?;
            let s = s.trim().to_string();
            anyhow::ensure!(!s.is_empty(), "admin token file {p} is empty");
            return Ok(Some(s));
        }
    }
    Ok(None)
}

fn read_secret_file(path: &Path) -> Result<String> {
    let s = std::fs::read_to_string(path).with_context(|| {
        format!(
            "no $FLEET_HOOKD_SECRET and cannot read secret file {}",
            path.display()
        )
    })?;
    let s = s.trim().to_string();
    anyhow::ensure!(!s.is_empty(), "secret file {} is empty", path.display());
    Ok(s)
}
