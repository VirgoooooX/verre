//! Account quota for ACP agents. ACP has no quota message, so a preset whose agent offers its
//! own read-only quota command declares it, and Verre runs that official command.

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;
use verre_agent_api::{
    process::{Process, SpawnSpec},
    WireLog,
};
use verre_proto::RateLimit;

use crate::mapping::{array, timestamp};

/// A native command that prints account quota, and how to read its output.
#[derive(Clone, Copy)]
pub struct QuotaCommand {
    args: &'static [&'static str],
    legacy: Option<LegacyQuotaCommand>,
    parse: fn(&Value) -> Vec<RateLimit>,
}

#[derive(Clone, Copy)]
struct LegacyQuotaCommand {
    minimum_version: (u32, u32, u32),
    args: &'static [&'static str],
}

impl QuotaCommand {
    /// `agy usage --json`, available since Antigravity CLI 1.5.22.
    pub const ANTIGRAVITY: Self = Self {
        args: &["usage", "--json"],
        legacy: Some(LegacyQuotaCommand {
            minimum_version: (1, 5, 22),
            args: &["--print", "/usage", "--output-format", "json"],
        }),
        parse: antigravity_usage,
    };
}

const TIMEOUT: Duration = Duration::from_secs(15);
const MAX_OUTPUT_BYTES: usize = 256 * 1024;

/// Limits and the Unix milliseconds when they were read.
type Reading = (Vec<RateLimit>, i64);

/// Runs one quota command at a time and reuses a recent answer.
pub(crate) struct QuotaReader {
    command: QuotaCommand,
    last: Mutex<Option<(Instant, Option<Reading>)>>,
    running: AsyncMutex<()>,
}

impl QuotaReader {
    pub(crate) fn new(command: QuotaCommand) -> Arc<Self> {
        Arc::new(Self {
            command,
            last: Mutex::new(None),
            running: AsyncMutex::new(()),
        })
    }

    pub(crate) fn command_spec(&self, mut spec: SpawnSpec, version: Option<&str>) -> SpawnSpec {
        let args = match (self.command.legacy, version.and_then(version_triplet)) {
            (Some(legacy), Some(version)) if version < legacy.minimum_version => legacy.args,
            _ => self.command.args,
        };
        spec.args = args.iter().map(Into::into).collect();
        spec
    }

    /// The limits and when they were observed, read again when the last attempt is older than
    /// `max_age`. `None` when the command fails or reports nothing; a failure is also kept for
    /// `max_age`, so an agent without the command is not started again by every caller.
    pub(crate) async fn read(&self, spec: &SpawnSpec, max_age: Duration) -> Option<Reading> {
        let _running = self.running.lock().await;
        if let Some((at, last)) = self.last.lock().unwrap().as_ref() {
            if at.elapsed() < max_age {
                return last.clone();
            }
        }
        let reading = run(spec.clone()).await.and_then(|output| {
            let value = serde_json::from_str(output.trim()).ok().or_else(|| {
                output
                    .lines()
                    .rev()
                    .find_map(|line| serde_json::from_str(line.trim()).ok())
            })?;
            let limits = (self.command.parse)(&value);
            let observed = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |elapsed| elapsed.as_millis() as i64);
            (!limits.is_empty()).then_some((limits, observed))
        });
        *self.last.lock().unwrap() = Some((Instant::now(), reading.clone()));
        reading
    }
}

fn version_triplet(version: &str) -> Option<(u32, u32, u32)> {
    version.split_whitespace().find_map(|word| {
        let version = word.trim_start_matches('v').split(['-', '+']).next()?;
        let mut parts = version.split('.');
        let triple = (
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
        );
        parts.next().is_none().then_some(triple)
    })
}

async fn run(spec: SpawnSpec) -> Option<String> {
    let (process, mut stdout) = Process::spawn(spec, Arc::new(WireLog::new(0))).ok()?;
    let output = tokio::time::timeout(TIMEOUT, async {
        let mut output = String::new();
        while let Some(line) = stdout.recv().await {
            output.push_str(&line.ok()?);
            output.push('\n');
            if output.len() > MAX_OUTPUT_BYTES {
                return None;
            }
        }
        process
            .wait()
            .await
            .ok()
            .filter(|status| status.success())?;
        Some(output)
    })
    .await
    .ok()
    .flatten();
    if output.is_none() {
        let _ = process.kill().await;
    }
    output
}

/// Reads `agy usage --json`: model groups, each with a 5-hour and a weekly bucket reporting the
/// remaining fraction. A reset time at the Unix epoch means the bucket has not been used.
fn antigravity_usage(value: &Value) -> Vec<RateLimit> {
    if value["status"]
        .as_str()
        .is_some_and(|status| !status.eq_ignore_ascii_case("success"))
    {
        return Vec::new();
    }
    array(&value["command"]["data"]["groups"])
        .flat_map(|group| {
            let name = group["name"].as_str().unwrap_or("Antigravity");
            array(&group["buckets"]).filter_map(move |bucket| {
                let remaining = bucket["remaining_fraction"].as_f64()?;
                let raw = bucket["window"]
                    .as_str()
                    .or_else(|| bucket["name"].as_str())
                    .or_else(|| bucket["id"].as_str())?
                    .trim();
                let window = match raw.to_ascii_lowercase().as_str() {
                    "weekly" | "1w" | "7d" => "7d",
                    "daily" | "24h" => "1d",
                    "five hour" | "5-hour" | "5h" => "5h",
                    _ => raw,
                };
                if window.is_empty() {
                    return None;
                }
                Some(RateLimit {
                    label: format!("{name} ({window})"),
                    used_percent: ((1.0 - remaining) * 100.0).clamp(0.0, 100.0),
                    resets_at: timestamp(&bucket["reset_time"]).filter(|at| *at > 0),
                    detail: None,
                })
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn selects_the_quota_command_supported_by_the_installed_cli() {
        let reader = QuotaReader::new(QuotaCommand::ANTIGRAVITY);
        let args = |version| {
            reader
                .command_spec(crate::standard_spec("agy"), version)
                .args
        };
        assert_eq!(
            args(Some("agy v1.5.21")),
            ["--print", "/usage", "--output-format", "json"]
        );
        assert_eq!(args(Some("agy 1.5.22")), ["usage", "--json"]);
        assert_eq!(args(None), ["usage", "--json"]);
    }

    #[test]
    fn reads_antigravity_usage_groups_and_windows() {
        let output = json!({
            "status": "SUCCESS",
            "command": {"name": "usage", "data": {"groups": [
                {"name": "Gemini Models", "buckets": [
                    {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.75,
                     "reset_time": "2026-12-08T18:35:50Z"},
                    {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.4,
                     "reset_time": "2026-12-02T22:42:10Z"}
                ]},
                {"name": "Claude and GPT models", "buckets": [
                    {"id": "3p-5h", "window": "5h", "remaining_fraction": 1,
                     "reset_time": "1970-01-01T00:00:00Z"},
                    {"id": "broken", "window": "5h"}
                ]}
            ]}}
        });
        let limits = antigravity_usage(&output);
        let labels: Vec<_> = limits.iter().map(|limit| limit.label.as_str()).collect();
        assert_eq!(
            labels,
            [
                "Gemini Models (7d)",
                "Gemini Models (5h)",
                "Claude and GPT models (5h)"
            ]
        );
        assert!((limits[0].used_percent - 25.0).abs() < 1e-9);
        assert!((limits[1].used_percent - 60.0).abs() < 1e-9);
        assert_eq!(limits[1].resets_at, Some(1_796_251_330_000));
        assert_eq!(limits[2].used_percent, 0.0);
        assert_eq!(limits[2].resets_at, None);
        assert!(antigravity_usage(&json!({"status": "ERROR"})).is_empty());
        assert!(antigravity_usage(&json!({})).is_empty());
    }
}
