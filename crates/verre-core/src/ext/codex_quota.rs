use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use tokio::task::JoinHandle;
use verre_proto::RateLimit;

use crate::{now, Core};

const FIRST_RETRY: Duration = Duration::from_secs(30);
const MAX_RETRY: Duration = Duration::from_secs(15 * 60);

pub(crate) fn expired_windows(limits: &[RateLimit], at: i64) -> Vec<(String, i64)> {
    let mut expired: Vec<_> = limits
        .iter()
        .filter_map(|limit| {
            limit
                .resets_at
                .filter(|reset| *reset <= at)
                .map(|reset| (limit.label.clone(), reset))
        })
        .collect();
    expired.sort_unstable();
    expired
}

#[derive(Default)]
struct Retry {
    windows: Vec<(String, i64)>,
    epoch: u64,
    retry_at: Option<Instant>,
    last_settled: Option<Instant>,
    attempts: u8,
}

impl Retry {
    fn due(&mut self, windows: Vec<(String, i64)>, epoch: u64, instant: Instant) -> bool {
        if epoch != self.epoch {
            *self = Self {
                epoch,
                ..Self::default()
            };
        }
        if windows.is_empty() {
            self.windows.clear();
            self.attempts = 0;
            self.retry_at = self.last_settled.map(|at| at + FIRST_RETRY);
            return false;
        }
        if windows.iter().any(|window| !self.windows.contains(window)) {
            // A second window can expire during a failure backoff, but changing or partial
            // payloads must never turn the maintenance loop into a request storm.
            self.attempts = 0;
            self.retry_at = self.last_settled.map(|at| at + FIRST_RETRY);
        }
        self.windows = windows;
        self.retry_at.is_none_or(|at| instant >= at)
    }

    fn settled(&mut self, instant: Instant) {
        self.last_settled = Some(instant);
        let multiplier = 1u32 << self.attempts.min(5);
        self.retry_at = Some(instant + (FIRST_RETRY * multiplier).min(MAX_RETRY));
        self.attempts = self.attempts.saturating_add(1);
    }
}

/// One host-side read task, independent of the number of visible clients. A still-expired
/// response is treated like a failed attempt for scheduling; only another native observation
/// can supply a new window. No running task holds up the session maintenance loop.
#[derive(Default)]
pub(crate) struct ResetRefresh {
    retry: Retry,
    task: Option<JoinHandle<()>>,
}

impl ResetRefresh {
    pub(crate) async fn tick(&mut self, core: &Arc<Core>) {
        if let Some(task) = &self.task {
            if !task.is_finished() {
                return;
            }
            let _ = self.task.take().unwrap().await;
            self.retry.settled(Instant::now());
        }
        if core.is_shutting_down() || !core.presence.any_visible() {
            return;
        }
        if !self.retry.due(
            core.codex_expired_windows(now()),
            core.agent_config_epoch("codex"),
            Instant::now(),
        ) {
            return;
        }
        let core = Arc::clone(core);
        self.task = Some(tokio::spawn(async move {
            let _ = core.refresh_codex_usage_limits(false).await;
        }));
    }
}

impl Drop for ResetRefresh {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limit(label: &str, reset: Option<i64>) -> RateLimit {
        RateLimit {
            label: label.into(),
            used_percent: 75.,
            resets_at: reset,
            detail: None,
        }
    }

    #[test]
    fn window_expiry_is_inclusive_and_independent() {
        let limits = [
            limit("5h", Some(100)),
            limit("7d", Some(200)),
            limit("unknown", None),
        ];
        assert!(expired_windows(&limits, 99).is_empty());
        assert_eq!(expired_windows(&limits, 100), [("5h".into(), 100)]);
        assert_eq!(
            expired_windows(&limits, 200),
            [("5h".into(), 100), ("7d".into(), 200)]
        );
        assert_eq!(limits[0].used_percent, 75.);
    }

    #[test]
    fn unchanged_or_failed_native_reads_back_off_new_window_does_not() {
        let start = Instant::now();
        let mut retry = Retry::default();
        let short = vec![("5h".into(), 100)];
        assert!(retry.due(short.clone(), 0, start));
        retry.settled(start);
        assert!(!retry.due(short.clone(), 0, start + Duration::from_secs(29)));
        assert!(retry.due(short.clone(), 0, start + FIRST_RETRY));
        retry.settled(start + FIRST_RETRY);
        assert!(!retry.due(short.clone(), 0, start + Duration::from_secs(89)));
        let both = vec![("5h".into(), 100), ("7d".into(), 200)];
        assert!(!retry.due(both.clone(), 0, start + Duration::from_secs(31)));
        assert!(retry.due(both, 0, start + Duration::from_secs(60)));
        retry.settled(start + Duration::from_secs(60));
        assert!(!retry.due(short.clone(), 0, start + Duration::from_secs(61)));
        assert!(!retry.due(vec![], 0, start + Duration::from_secs(62)));
        assert!(!retry.due(short.clone(), 0, start + Duration::from_secs(63)));
        assert!(retry.due(short.clone(), 0, start + Duration::from_secs(90)));
        assert!(retry.due(short.clone(), 1, start));
        for i in 0..10 {
            retry.settled(start + Duration::from_secs(i));
        }
        let settled = start + Duration::from_secs(9);
        assert!(!retry.due(
            short.clone(),
            1,
            settled + MAX_RETRY - Duration::from_secs(1)
        ));
        assert!(retry.due(short, 1, settled + MAX_RETRY));
    }
}
