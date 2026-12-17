//! Ends a temporary hold that was made for one native shortcut run.
//!
//! The cloud shortcut cleans on the map that the hold changed. When that
//! cleaning is over, the original restriction group must come back without a
//! person remembering to ask. This module only decides *when to ask*: the
//! request is the ordinary `removeMapHold`, which the coordinator turns into a
//! durable intent, and the executor carries out through the same verified
//! restore as a manual removal. That restore still demands a fresh idle robot
//! and an unchanged map, so a wrong guess here cannot move a robot or overwrite
//! an outside edit; at worst it asks late.
//!
//! The decision is deliberately conservative:
//! - the robot must have been seen working after the hold was in place, or the
//!   hold must have outlived any plausible start (nothing was ever cleaned);
//! - it must then be quiet (docked or idle with no task, no pause flag, no
//!   station cycle) for a continuous period, which also covers a recharge in
//!   the middle of a job, because that keeps a task open;
//! - an unknown or stale reading never counts as quiet.
//!
//! A restart of the engine forgets what it saw. That can only delay the
//! release (the fallback below), never advance it.
use super::*;

const QUIET: Duration = Duration::from_secs(30);
const NEVER_STARTED: Duration = Duration::from_secs(15 * 60);
const RETRY: Duration = Duration::from_secs(10 * 60);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Activity {
    Working,
    Quiet,
    Unclear,
}

impl Activity {
    pub(crate) fn of(snapshot: &Value) -> Self {
        if snapshot["connection"] != "online" || snapshot["freshness"]["robot"] != "fresh" {
            return Self::Unclear;
        }
        let phase = snapshot["phase"].as_str();
        let work = snapshot["workActive"].as_bool();
        match (phase, work) {
            (Some("cleaning" | "paused" | "returning" | "stationBusy"), _) | (_, Some(true)) => {
                Self::Working
            }
            (Some("idle" | "docked"), Some(false)) => Self::Quiet,
            _ => Self::Unclear,
        }
    }
}

#[derive(Default)]
pub(crate) struct ReleaseWatch {
    run: Option<Uuid>,
    since: Option<Instant>,
    worked: bool,
    quiet_since: Option<Instant>,
    asked: Option<Instant>,
}

impl ReleaseWatch {
    /// `run` is the hold to watch, or `None` when there is nothing to release.
    /// Returns the run once the removal should be requested.
    pub(crate) fn due(
        &mut self,
        run: Option<Uuid>,
        activity: Activity,
        now: Instant,
    ) -> Option<Uuid> {
        let Some(run) = run else {
            *self = Self::default();
            return None;
        };
        if self.run != Some(run) {
            *self = Self {
                run: Some(run),
                since: Some(now),
                ..Self::default()
            };
        }
        match activity {
            Activity::Working => {
                self.worked = true;
                self.quiet_since = None;
                return None;
            }
            Activity::Unclear => {
                self.quiet_since = None;
                return None;
            }
            Activity::Quiet => {}
        }
        let quiet = *self.quiet_since.get_or_insert(now);
        if now.duration_since(quiet) < QUIET {
            return None;
        }
        let waited = self
            .since
            .is_some_and(|since| now.duration_since(since) >= NEVER_STARTED);
        if !(self.worked || waited)
            || self
                .asked
                .is_some_and(|asked| now.duration_since(asked) < RETRY)
        {
            return None;
        }
        self.asked = Some(now);
        Some(run)
    }

    /// Nothing is being watched, so a tick has nothing to look at.
    pub(crate) fn idle(&self) -> bool {
        self.run.is_none()
    }

    /// The fresh reading did not confirm what the cached one suggested.
    pub(crate) fn declined(&mut self) {
        self.asked = None;
        self.quiet_since = None;
    }
}

/// The run of a local hold that wants to be released, if there is one.
pub(super) fn releasable(data: &FsPath, device: Uuid) -> Option<Uuid> {
    let record = load(data, device).ok().flatten()?;
    (record.phase == "held" && record.map_only && record.release_after_cleaning)
        .then(|| record.coordinated.map(|link| link.run))
        .flatten()
}

pub(crate) fn release_if_finished(app: &App, device: Uuid, epoch: u64, robot: &Arc<Robot>) {
    if !blocked(&app.data_dir, device) && app.release_watch.lock().unwrap().idle() {
        return;
    }
    let run = releasable(&app.data_dir, device);
    let activity = {
        let live = app.live.read().unwrap();
        if live.epoch != epoch || live.selected_device() != Some(device) {
            return;
        }
        Activity::of(&live.snapshot)
    };
    let Some(run) = app
        .release_watch
        .lock()
        .unwrap()
        .due(run, activity, Instant::now())
    else {
        return;
    };
    let app = app.clone();
    let robot = robot.clone();
    tokio::spawn(async move {
        // The cached reading can lag. Only a fresh one may ask.
        let quiet = tokio::time::timeout(
            Duration::from_secs(15),
            commands::sequence_observation(&robot, false),
        )
        .await;
        let confirmed = matches!(&quiet, Ok(Ok(observation)) if observation.idle && observation.scope.is_none());
        if !confirmed
            || app.live.read().unwrap().epoch != epoch
            || !coordination_bound(&app.data_dir, device)
        {
            app.release_watch.lock().unwrap().declined();
            return;
        }
        let _ = crate::manual_control::submit_run_control(
            &app,
            device,
            Uuid::new_v4(),
            run,
            "removeMapHold",
            timestamp(),
        )
        .await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(seconds: u64, start: Instant) -> Instant {
        start + Duration::from_secs(seconds)
    }

    #[test]
    fn the_robot_must_be_seen_working_and_then_stay_quiet_before_the_hold_is_released() {
        let (run, start) = (Uuid::new_v4(), Instant::now());
        let mut watch = ReleaseWatch::default();
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(0, start)), None);
        // The robot is still idle just after the start was accepted.
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(40, start)), None);
        assert_eq!(watch.due(Some(run), Activity::Working, at(50, start)), None);
        // Quiet for less than the settle time, including a brief dip while docked mid-job.
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(3_000, start)),
            None
        );
        assert_eq!(
            watch.due(Some(run), Activity::Working, at(3_010, start)),
            None
        );
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(3_020, start)),
            None
        );
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(3_049, start)),
            None
        );
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(3_050, start)),
            Some(run)
        );
    }

    #[test]
    fn an_unclear_reading_never_counts_as_quiet_and_restarts_the_settle_time() {
        let (run, start) = (Uuid::new_v4(), Instant::now());
        let mut watch = ReleaseWatch::default();
        watch.due(Some(run), Activity::Working, at(0, start));
        watch.due(Some(run), Activity::Quiet, at(10, start));
        assert_eq!(watch.due(Some(run), Activity::Unclear, at(30, start)), None);
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(45, start)), None);
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(75, start)),
            Some(run)
        );
    }

    #[test]
    fn it_asks_once_and_asks_again_only_after_the_retry_time() {
        let (run, start) = (Uuid::new_v4(), Instant::now());
        let mut watch = ReleaseWatch::default();
        watch.due(Some(run), Activity::Working, at(0, start));
        watch.due(Some(run), Activity::Quiet, at(10, start));
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(40, start)),
            Some(run)
        );
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(45, start)), None);
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(639, start)), None);
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(640, start)),
            Some(run)
        );
    }

    #[test]
    fn a_fresh_reading_that_disagrees_withdraws_the_request() {
        let (run, start) = (Uuid::new_v4(), Instant::now());
        let mut watch = ReleaseWatch::default();
        watch.due(Some(run), Activity::Working, at(0, start));
        watch.due(Some(run), Activity::Quiet, at(10, start));
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(40, start)),
            Some(run)
        );
        watch.declined();
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(41, start)), None);
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(71, start)),
            Some(run)
        );
    }

    #[test]
    fn a_hold_that_never_saw_cleaning_is_released_only_after_a_long_wait() {
        let (run, start) = (Uuid::new_v4(), Instant::now());
        let mut watch = ReleaseWatch::default();
        for seconds in [0, 300, 600, 899] {
            assert_eq!(
                watch.due(Some(run), Activity::Quiet, at(seconds, start)),
                None
            );
        }
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(900, start)),
            Some(run)
        );
    }

    #[test]
    fn a_different_run_or_no_hold_forgets_what_was_seen() {
        let (first, second, start) = (Uuid::new_v4(), Uuid::new_v4(), Instant::now());
        let mut watch = ReleaseWatch::default();
        watch.due(Some(first), Activity::Working, at(0, start));
        assert_eq!(
            watch.due(Some(second), Activity::Quiet, at(10, start)),
            None
        );
        assert_eq!(
            watch.due(Some(second), Activity::Quiet, at(100, start)),
            None
        );
        assert_eq!(watch.due(None, Activity::Working, at(110, start)), None);
        assert!(watch.idle());
    }

    #[test]
    fn only_a_fresh_online_reading_of_a_docked_or_idle_robot_without_work_is_quiet() {
        let base = |phase: &str, work: Value| json!({"connection":"online","freshness":{"robot":"fresh"},"phase":phase,"workActive":work});
        for phase in ["idle", "docked"] {
            assert_eq!(
                Activity::of(&base(phase, json!(false))),
                Activity::Quiet,
                "{phase}"
            );
        }
        for phase in ["cleaning", "paused", "returning", "stationBusy"] {
            assert_eq!(
                Activity::of(&base(phase, json!(false))),
                Activity::Working,
                "{phase}"
            );
        }
        // A pending task keeps the job open even while the robot sits on its dock to recharge.
        assert_eq!(
            Activity::of(&base("docked", json!(true))),
            Activity::Working
        );
        for phase in ["error", "unknown"] {
            assert_eq!(
                Activity::of(&base(phase, json!(false))),
                Activity::Unclear,
                "{phase}"
            );
        }
        assert_eq!(
            Activity::of(&base("docked", Value::Null)),
            Activity::Unclear
        );
        let mut stale = base("docked", json!(false));
        stale["freshness"]["robot"] = json!("stale");
        assert_eq!(Activity::of(&stale), Activity::Unclear);
        let mut offline = base("docked", json!(false));
        offline["connection"] = json!("stale");
        assert_eq!(Activity::of(&offline), Activity::Unclear);
    }
}
