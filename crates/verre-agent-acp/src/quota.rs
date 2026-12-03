//! Account quota for ACP agents. ACP has no quota message, so a preset whose agent offers its
//! own read-only quota command declares it, and Verre runs that official command.

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use tokio::sync::Mutex as AsyncMutex;
use verre_agent_api::{
    process::{Process, SpawnSpec},
    WireLog,
};
use verre_proto::RateLimit;

/// A native command that prints account quota, and how to read its output.
#[derive(Clone, Copy)]
pub struct QuotaCommand {
    args: &'static [&'static str],
    legacy_args: &'static [&'static str],
    minimum_version: (u32, u32, u32),
    parse: fn(&str) -> Option<Vec<RateLimit>>,
}

impl QuotaCommand {
    /// `agy usage --json`, available since Antigravity CLI 1.5.22.
    pub const ANTIGRAVITY: Self = Self {
        args: &["usage", "--json"],
        legacy_args: &["--print", "/usage", "--output-format", "json"],
        minimum_version: (1, 5, 22),
        parse: super::parse_antigravity_usage,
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
        let args = if version
            .and_then(version_triplet)
            .is_some_and(|v| v < self.command.minimum_version)
        {
            self.command.legacy_args
        } else {
            self.command.args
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
            let limits = (self.command.parse)(&output)?;
            let observed = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |elapsed| elapsed.as_millis() as i64);
            (!limits.is_empty()).then_some((limits, observed))
        });
        *self.last.lock().unwrap() = Some((Instant::now(), reading.clone()));
        reading
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_the_query_supported_by_the_installed_cli() {
        let reader = QuotaReader::new(QuotaCommand::ANTIGRAVITY);
        let args = |version| {
            reader
                .command_spec(crate::standard_spec("agy"), version)
                .args
                .into_iter()
                .map(|value| value.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            args(Some("1.5.19")),
            ["--print", "/usage", "--output-format", "json"]
        );
        assert_eq!(args(Some("agy v1.5.22")), ["usage", "--json"]);
        assert_eq!(args(Some("2.0.0")), ["usage", "--json"]);
        assert_eq!(args(None), ["usage", "--json"]);
    }
}
