// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! Optional append-only JSONL webhook spool (with size-based rotation).
//!
//! Writes one compact JSON line per verified GitHub webhook delivery so the
//! Fleet desktop app and MCP servers can tail webhook events directly from the
//! same daemon without running a second receiver.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use serde::Serialize;
use tokio::sync::Mutex;

pub struct WebhookSpool {
    path: PathBuf,
    max_bytes: u64,
    lock: Mutex<()>,
}

#[derive(Serialize)]
struct SpoolEntry<'a> {
    received_at: u64,
    event: &'a str,
    delivery_id: Option<&'a str>,
    payload: serde_json::Value,
}

impl WebhookSpool {
    pub fn new(path: PathBuf, max_bytes: u64) -> Self {
        Self {
            path,
            max_bytes,
            lock: Mutex::new(()),
        }
    }

    pub async fn append(
        &self,
        event: &str,
        delivery_id: Option<&str>,
        payload: serde_json::Value,
    ) -> Result<()> {
        let _guard = self.lock.lock().await;
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        if let Ok(meta) = fs::metadata(&self.path) {
            if self.max_bytes > 0 && meta.len() >= self.max_bytes {
                let mut rotated = self.path.as_os_str().to_os_string();
                rotated.push(".1");
                let _ = fs::rename(&self.path, PathBuf::from(rotated));
            }
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let line = serde_json::to_string(&SpoolEntry {
            received_at: now,
            event,
            delivery_id,
            payload,
        })?;
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        writeln!(f, "{line}")?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn appends_and_rotates() {
        let dir = std::env::temp_dir().join(format!("fleet-hookd-spool-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("events.jsonl");
        let spool = WebhookSpool::new(path.clone(), 80);

        spool
            .append("workflow_job", Some("d-1"), serde_json::json!({"a": 1}))
            .await
            .unwrap();
        spool
            .append("workflow_job", Some("d-2"), serde_json::json!({"a": 2}))
            .await
            .unwrap();

        let cur = fs::read_to_string(&path).unwrap();
        assert!(cur.contains("d-2"));
        let rot = PathBuf::from(format!("{}.1", path.display()));
        assert!(rot.exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
