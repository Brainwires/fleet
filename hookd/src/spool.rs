// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! Optional append-only JSONL webhook spool (with size-based rotation).
//!
//! Writes one compact JSON line per verified GitHub `workflow_job` or
//! `workflow_run` delivery conforming to `schemas/webhook-spool-line.v1.schema.json`
//! so the Fleet desktop app and MCP servers can tail webhook events directly
//! from the same daemon without running a second receiver.

use std::fs::{self, DirBuilder, OpenOptions};
use std::io::Write;
use std::num::NonZeroU64;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use serde::Serialize;
use tokio::sync::Mutex;

/// Explicit size-based spool rotation policy (replaces raw `0` sentinel).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpoolRotation {
    Disabled,
    MaxBytes(NonZeroU64),
}

impl SpoolRotation {
    pub fn from_raw(max_bytes: u64) -> Self {
        match NonZeroU64::new(max_bytes) {
            Some(n) => Self::MaxBytes(n),
            None => Self::Disabled,
        }
    }
}

/// Explicit outcome of attempting to append a webhook delivery to the spool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpoolWriteResult {
    Written,
    Skipped(&'static str),
}

pub struct WebhookSpool {
    path: PathBuf,
    rotation: SpoolRotation,
    lock: Mutex<()>,
}

/// Normative v1 spool line (`schemas/webhook-spool-line.v1.schema.json`).
/// Field order is intentional: `received_at` first, `delivery` second.
#[derive(Serialize)]
struct SpoolEntry<'a> {
    received_at: String,
    delivery: &'a str,
    event: &'a str,
    payload: serde_json::Value,
}

/// Format a `SystemTime` as ISO-8601 UTC with milliseconds and `Z`
/// (`YYYY-MM-DDTHH:MM:SS.sssZ`), matching `Date.prototype.toISOString()`.
fn format_iso8601_utc(now: SystemTime) -> String {
    let dur = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_secs = dur.as_secs();
    let millis = dur.subsec_millis();

    let days = (total_secs / 86_400) as i64;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil_from_days algorithm (days since 1970-01-01).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let day = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let month = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = y + if month <= 2 { 1 } else { 0 };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

impl WebhookSpool {
    pub fn new(path: PathBuf, rotation: SpoolRotation) -> Self {
        Self {
            path,
            rotation,
            lock: Mutex::new(()),
        }
    }

    pub async fn append(
        &self,
        event: &str,
        delivery_id: Option<&str>,
        payload: serde_json::Value,
    ) -> Result<SpoolWriteResult> {
        // Normative v1 contract: only spool workflow_job / workflow_run object payloads
        // with a non-empty delivery ID (1..=100 chars).
        if event != "workflow_job" && event != "workflow_run" {
            return Ok(SpoolWriteResult::Skipped("non-workflow event"));
        }
        let Some(delivery) = delivery_id.map(str::trim) else {
            return Ok(SpoolWriteResult::Skipped("missing delivery id"));
        };
        if delivery.is_empty() || delivery.len() > 100 {
            return Ok(SpoolWriteResult::Skipped("invalid delivery id length"));
        }
        if !payload.is_object() {
            return Ok(SpoolWriteResult::Skipped("non-object payload"));
        }

        let _guard = self.lock.lock().await;
        let line = serde_json::to_string(&SpoolEntry {
            received_at: format_iso8601_utc(SystemTime::now()),
            delivery,
            event,
            payload,
        })?;
        let bytes = format!("{line}\n").into_bytes();
        let path = self.path.clone();
        let rotation = self.rotation;

        tokio::task::spawn_blocking(move || write_spool_line(&path, rotation, &bytes)).await??;
        Ok(SpoolWriteResult::Written)
    }
}

fn write_spool_line(path: &PathBuf, rotation: SpoolRotation, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        let mut builder = DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(parent)?;
    }

    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            anyhow::bail!(
                "refusing to write webhook spool through symlink: {}",
                path.display()
            );
        }
        if let SpoolRotation::MaxBytes(max_bytes) = rotation {
            if meta.len() >= max_bytes.get() {
                let mut rotated = path.as_os_str().to_os_string();
                rotated.push(".1");
                let rotated_path = PathBuf::from(rotated);
                #[cfg(windows)]
                let _ = fs::remove_file(&rotated_path);
                fs::rename(path, &rotated_path)?;
            }
        }
    }

    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut f = opts.open(path)?;
    f.write_all(bytes)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn formats_iso8601_utc_correctly() {
        assert_eq!(format_iso8601_utc(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        // 2026-11-18T10:00:00.123Z = 1794996000s + 123ms
        let ts = UNIX_EPOCH + Duration::from_secs(1_794_996_000) + Duration::from_millis(123);
        assert_eq!(format_iso8601_utc(ts), "2026-11-18T10:00:00.123Z");
    }

    #[tokio::test]
    async fn appends_v1_contract_lines_filters_events_and_rotates() {
        let dir = std::env::temp_dir().join(format!(
            "fleet-hookd-spool-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = dir.join("events.jsonl");
        let spool = WebhookSpool::new(path.clone(), SpoolRotation::from_raw(200));

        // Non-workflow events and missing delivery IDs are skipped per v1 contract.
        assert_eq!(
            spool
                .append("ping", Some("d-ping"), serde_json::json!({"zen": "hi"}))
                .await
                .unwrap(),
            SpoolWriteResult::Skipped("non-workflow event")
        );
        assert_eq!(
            spool
                .append("workflow_job", None, serde_json::json!({"a": 1}))
                .await
                .unwrap(),
            SpoolWriteResult::Skipped("missing delivery id")
        );
        assert_eq!(
            spool
                .append("workflow_job", Some("d-1"), serde_json::json!([1, 2, 3]))
                .await
                .unwrap(),
            SpoolWriteResult::Skipped("non-object payload")
        );
        assert!(!path.exists());

        assert_eq!(
            spool
                .append(
                    "workflow_job",
                    Some("11111111-2222-3333-4444-555555555555"),
                    serde_json::json!({"action": "queued", "pad": "x".repeat(160)}),
                )
                .await
                .unwrap(),
            SpoolWriteResult::Written
        );

        let first = fs::read_to_string(&path).unwrap();
        assert!(first.starts_with("{\"received_at\":\""));
        let parsed: serde_json::Value = serde_json::from_str(first.trim()).unwrap();
        let recv = parsed["received_at"].as_str().unwrap();
        assert!(recv.ends_with('Z') && recv.len() == 24);
        assert_eq!(parsed["delivery"], "11111111-2222-3333-4444-555555555555");
        assert_eq!(parsed["event"], "workflow_job");
        assert!(parsed["payload"].is_object());
        assert!(parsed.get("delivery_id").is_none());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        // Next write exceeds 200 bytes and rotates to .1
        assert_eq!(
            spool
                .append(
                    "workflow_run",
                    Some("22222222-3333-4444-5555-666666666666"),
                    serde_json::json!({"action": "completed"}),
                )
                .await
                .unwrap(),
            SpoolWriteResult::Written
        );

        let rotated = dir.join("events.jsonl.1");
        assert!(rotated.exists());
        assert!(path.exists());
        let content = fs::read_to_string(&path).unwrap();
        assert!(content.contains("\"delivery\":\"22222222-3333-4444-5555-666666666666\""));
        let _ = fs::remove_dir_all(&dir);
    }
}
