//! What happens when the engine's own state is damaged.
//!
//! A panic while a lock is held leaves a value that may be half changed. Every later
//! `lock().intact()` then refuses, so no permission, receipt or run state is used in
//! part. That alone would leave an engine that looks healthy and refuses commands for
//! good, so a damaged lock, or a device worker that died, stops the whole engine in an
//! orderly way and the supervisor starts a clean one from the durable records.
//!
//! Two places read values that are only ever replaced whole, and carry on past a damaged
//! lock: the path that stops a moving robot (`drive.rs`) and the session vault (`vault.rs`).

use crate::{App, Bridge};
use std::sync::{LockResult, atomic::Ordering, mpsc};
use std::time::Duration;

/// Longer than two drains of a held drive, shorter than the supervisor's own 18 seconds.
const STOP_LIMIT: Duration = Duration::from_secs(15);
const INTERVAL: Duration = Duration::from_millis(500);

/// The one way to take a standard lock whose damage must not be passed over.
pub(super) trait Intact<T> {
    fn intact(self) -> T;
}

impl<T> Intact<T> for LockResult<T> {
    #[track_caller]
    fn intact(self) -> T {
        #[expect(
            clippy::expect_used,
            reason = "a damaged lock refuses every use until the engine restarts"
        )]
        self.expect("an earlier panic damaged this state")
    }
}

/// Marks the engine as damaged when the device worker that owns it panics. A worker that
/// ends by itself or is cancelled is part of the ordinary account lifecycle.
pub(super) struct WorkerWatch(pub(super) App);

impl Drop for WorkerWatch {
    fn drop(&mut self) {
        if std::thread::panicking() {
            self.0.worker_failed.store(true, Ordering::Release);
        }
    }
}

pub(super) fn find(app: &Bridge) -> Option<&'static str> {
    if let Some(reason) = own(app) {
        return Some(reason);
    }
    let Ok(runtimes) = app.runtimes.read() else {
        return Some("lockPoisoned");
    };
    runtimes.values().find_map(|entry| own(&entry.bridge))
}

/// Resolves when the engine must stop because of its own state.
pub(super) async fn wait(app: &Bridge) -> &'static str {
    loop {
        if let Some(reason) = find(app) {
            return reason;
        }
        tokio::time::sleep(INTERVAL).await;
    }
}

/// An orderly stop can itself wait on what was damaged. Unless it is dropped in time, this
/// ends the process.
pub(super) struct Deadline {
    _finished: mpsc::Sender<()>,
}

impl Deadline {
    pub(super) fn start() -> Self {
        let (_finished, stopped) = mpsc::channel::<()>();
        std::thread::spawn(move || {
            if stopped.recv_timeout(STOP_LIMIT) == Err(mpsc::RecvTimeoutError::Timeout) {
                std::process::exit(1);
            }
        });
        Self { _finished }
    }
}

fn own(app: &Bridge) -> Option<&'static str> {
    // Without `..`, a new field does not compile until its lock is considered here.
    let Bridge {
        addr: _,
        data_dir: _,
        web_dir: _,
        cookie: _,
        csrf: _,
        replica_token: _,
        account: _, // Asynchronous locks do not record a panic; the vault replaces its state whole.
        runtimes,
        selected: _,
        view_active: _,
        device_gates,
        live,
        publish: _,
        commands: _,
        dreame_run_lease,
        stage_refusal,
        shortcut_control,
        manual_control,
        release_watch,
        dreame_boot: _,
        shortcut_reads: _,
        drive,
        receipts,
        journal,
        stop: _,
        map_updates: _,
        map_refresh_result: _,
        live_map_viewers: _,
        map_views,
        coordination_binding,
        shutdown: _,
        startup: _,
        worker_failed,
    } = app;
    if worker_failed.load(Ordering::Acquire) {
        return Some("workerFailed");
    }
    (runtimes.is_poisoned()
        || device_gates.is_poisoned()
        || live.is_poisoned()
        || dreame_run_lease.is_poisoned()
        || stage_refusal.is_poisoned()
        || shortcut_control.is_poisoned()
        || manual_control.poisoned()
        || release_watch.is_poisoned()
        || drive.poisoned()
        || receipts.is_poisoned()
        || journal.poisoned()
        || map_views.is_poisoned()
        || coordination_binding.is_poisoned())
    .then_some("lockPoisoned")
}

#[cfg(test)]
mod tests;
