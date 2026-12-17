//! Ends a temporary hold that was made for one native shortcut run.
//!
//! The cloud shortcut cleans on the map that the hold changed. When that
//! cleaning is over, the original restriction group must come back without a
//! person remembering to ask. This module only decides *when to ask*: the
//! request is the ordinary `removeMapHold`, which the coordinator turns into a
//! durable intent, and the executor carries out through the same verified
//! restore as a manual removal. That restore still demands a fresh idle robot
//! and an unchanged map, so a wrong guess here cannot move a robot or overwrite
//! an outside edit; at worst it asks late or the restore waits for the robot.
//!
//! A robot that is idle between the stages of a native sequence is not proof
//! that the sequence ended (docs/native-shortcuts.md), and the stage boundaries of
//! a cloud shortcut have not been timed on hardware. The decision is therefore
//! conservative on three independent grounds, all of which must hold:
//! - the robot was seen working after the hold was in place;
//! - it has been quiet (docked or idle with no task, no pause flag, no station
//!   cycle, which also covers a recharge in the middle of a job) for several
//!   minutes without interruption, far longer than any hand-over between stages;
//! - the robot's own cleaning history holds a job that started after the hold.
//!
//! A hold that never saw any cleaning is released after a long wait instead,
//! when the history has nothing to show by definition. An unknown or stale
//! reading never counts as quiet, and a restart of the engine forgets what it
//! saw, which can only delay the release.
use super::*;

const QUIET: Duration = Duration::from_secs(5 * 60);
const NEVER_STARTED: Duration = Duration::from_secs(20 * 60);
const RETRY: Duration = Duration::from_secs(10 * 60);
// A cloud job's start time is the robot's clock, the hold's the computer's.
const CLOCK_SLACK_SECONDS: i64 = 120;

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

/// A removal that should be requested. `cleaned` says the robot was seen
/// working, so the history must also show that job before anyone asks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Due {
    run: Uuid,
    cleaned: bool,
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
    /// Returns what to confirm and ask for once the removal should be requested.
    pub(crate) fn due(
        &mut self,
        run: Option<Uuid>,
        activity: Activity,
        now: Instant,
    ) -> Option<Due> {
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
        Some(Due {
            run,
            cleaned: self.worked,
        })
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

/// The run of a local hold that wants to be released, and when the hold took effect.
pub(super) fn releasable(data: &FsPath, device: Uuid) -> Option<(Uuid, u64)> {
    let record = load(data, device).ok().flatten()?;
    (record.phase == "held" && record.map_only && record.release_after_cleaning)
        .then(|| record.coordinated.map(|link| (link.run, record.updated)))
        .flatten()
}

/// A job that started once the hold was in place (not before it, nor long ago).
fn started_after_hold(start_time: Option<i64>, held_at_ms: u64) -> bool {
    start_time.is_some_and(|start| {
        start > 0 && start.saturating_add(CLOCK_SLACK_SECONDS) >= (held_at_ms / 1000) as i64
    })
}

pub(crate) fn release_if_finished(app: &App, device: Uuid, epoch: u64, robot: &Arc<Robot>) {
    if !blocked(&app.data_dir, device) && app.release_watch.lock().unwrap().idle() {
        return;
    }
    let held = releasable(&app.data_dir, device);
    let activity = {
        let live = app.live.read().unwrap();
        if live.epoch != epoch || live.selected_device() != Some(device) {
            return;
        }
        Activity::of(&live.snapshot)
    };
    let Some(Due { run, cleaned }) =
        app.release_watch
            .lock()
            .unwrap()
            .due(held.map(|(run, _)| run), activity, Instant::now())
    else {
        return;
    };
    let held_at = held.map_or(0, |(_, at)| at);
    let app = app.clone();
    let robot = robot.clone();
    tokio::spawn(async move {
        // The cached reading can lag. Only a fresh one may ask.
        let quiet = tokio::time::timeout(
            Duration::from_secs(15),
            commands::sequence_observation(&robot, false),
        )
        .await;
        let mut confirmed = matches!(&quiet, Ok(Ok(observation)) if observation.idle && observation.scope.is_none());
        if confirmed && cleaned {
            // Idle alone does not prove the shortcut ended. The robot's own
            // history must hold a job from after the hold; an unreadable
            // history is no evidence.
            confirmed = crate::history_api::recovery_completion_proof(&robot, run, |jobs| {
                jobs.iter()
                    .position(|job| started_after_hold(job.record.start_time, held_at))
            })
            .await
            .is_ok_and(|proof| proof.is_some());
        }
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

    fn watched(run: Uuid) -> (ReleaseWatch, Instant) {
        (ReleaseWatch::default(), {
            let _ = run;
            Instant::now()
        })
    }

    fn ask(run: Uuid, cleaned: bool) -> Option<Due> {
        Some(Due { run, cleaned })
    }

    #[test]
    fn the_robot_must_be_seen_working_and_then_stay_quiet_for_minutes_before_the_hold_is_released()
    {
        let run = Uuid::new_v4();
        let (mut watch, start) = watched(run);
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(0, start)), None);
        // The robot is still idle just after the start was accepted.
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(400, start)), None);
        assert_eq!(
            watch.due(Some(run), Activity::Working, at(450, start)),
            None
        );
        // A pause between stages of the sequence restarts the quiet period.
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(3_000, start)),
            None
        );
        assert_eq!(
            watch.due(Some(run), Activity::Working, at(3_200, start)),
            None
        );
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(3_210, start)),
            None
        );
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(3_509, start)),
            None
        );
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(3_510, start)),
            ask(run, true)
        );
    }

    #[test]
    fn an_unclear_reading_never_counts_as_quiet_and_restarts_the_quiet_period() {
        let run = Uuid::new_v4();
        let (mut watch, start) = watched(run);
        watch.due(Some(run), Activity::Working, at(0, start));
        watch.due(Some(run), Activity::Quiet, at(10, start));
        assert_eq!(
            watch.due(Some(run), Activity::Unclear, at(200, start)),
            None
        );
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(210, start)), None);
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(509, start)), None);
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(510, start)),
            ask(run, true)
        );
    }

    #[test]
    fn it_asks_once_and_asks_again_only_after_the_retry_time() {
        let run = Uuid::new_v4();
        let (mut watch, start) = watched(run);
        watch.due(Some(run), Activity::Working, at(0, start));
        watch.due(Some(run), Activity::Quiet, at(10, start));
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(310, start)),
            ask(run, true)
        );
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(315, start)), None);
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(909, start)), None);
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(910, start)),
            ask(run, true)
        );
    }

    #[test]
    fn a_fresh_reading_that_disagrees_withdraws_the_request() {
        let run = Uuid::new_v4();
        let (mut watch, start) = watched(run);
        watch.due(Some(run), Activity::Working, at(0, start));
        watch.due(Some(run), Activity::Quiet, at(10, start));
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(310, start)),
            ask(run, true)
        );
        watch.declined();
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(311, start)), None);
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(610, start)), None);
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(611, start)),
            ask(run, true)
        );
    }

    #[test]
    fn a_hold_that_never_saw_cleaning_is_released_only_after_a_long_wait_and_needs_no_history() {
        let run = Uuid::new_v4();
        let (mut watch, start) = watched(run);
        for seconds in [0, 300, 600, 1_199] {
            assert_eq!(
                watch.due(Some(run), Activity::Quiet, at(seconds, start)),
                None
            );
        }
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(1_200, start)),
            ask(run, false)
        );
    }

    #[test]
    fn a_different_run_or_no_hold_forgets_what_was_seen() {
        let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
        let (mut watch, start) = watched(first);
        watch.due(Some(first), Activity::Working, at(0, start));
        assert_eq!(
            watch.due(Some(second), Activity::Quiet, at(10, start)),
            None
        );
        assert_eq!(
            watch.due(Some(second), Activity::Quiet, at(400, start)),
            None
        );
        assert_eq!(watch.due(None, Activity::Working, at(410, start)), None);
        assert!(watch.idle());
    }

    #[test]
    fn only_a_job_from_after_the_hold_counts_as_the_end_of_this_cleaning() {
        let held_at_ms = 1_800_000_000_000u64;
        let held = (held_at_ms / 1000) as i64;
        assert!(started_after_hold(Some(held + 30), held_at_ms));
        assert!(started_after_hold(Some(held), held_at_ms));
        // The robot's clock may trail the computer's by a little.
        assert!(started_after_hold(
            Some(held - CLOCK_SLACK_SECONDS),
            held_at_ms
        ));
        // A cleaning from before the hold, however recent, is not this one.
        assert!(!started_after_hold(
            Some(held - CLOCK_SLACK_SECONDS - 1),
            held_at_ms
        ));
        assert!(!started_after_hold(Some(held - 6 * 3600), held_at_ms));
        assert!(!started_after_hold(None, held_at_ms));
        assert!(!started_after_hold(Some(0), held_at_ms));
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
