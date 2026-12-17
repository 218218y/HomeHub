//! Ends a temporary hold that was made for one native shortcut run.
//!
//! The cloud shortcut cleans on the map that the hold changed. When that
//! cleaning is over, the original restriction group must come back without a
//! person remembering to ask. This module only decides *when to ask*: the
//! request is the ordinary `removeMapHold`, which the coordinator turns into a
//! durable intent, and the executor carries out through the same verified
//! restore as a manual removal. That restore still demands a fresh idle robot
//! and an unchanged map, so a wrong guess here cannot move a robot or overwrite
//! an outside edit; at worst it asks late and the restore waits for the robot.
//!
//! The vendor reports no end-of-shortcut signal, and an idle robot between the
//! stages of a native sequence is not proof that the sequence ended
//! (docs/native-shortcuts.md). The stage boundaries of a cloud shortcut have not
//! been timed on hardware. So nothing here is a promise of completion, and when
//! the evidence is missing the hold simply stays, with the manual removal that is
//! always offered. The evidence comes from durable sources, not from what this
//! process happened to watch, so a restart cannot weaken it:
//! - the command journal says whether this computer ever sent the start (a record
//!   written before the vendor call), and the robot's cleaning history says whether
//!   a job began after the hold;
//! - a start that was sent, or a robot seen working, is released only when the
//!   history holds a job from after the hold, the robot has been quiet for minutes
//!   without a break (which also covers a recharge in the middle of a job), and the
//!   vendor catalogue reports no shortcut as running;
//! - a hold under which nothing was ever sent or seen is released only after a long
//!   wait, and only when the history was readable and shows no job from after it. A
//!   hold whose history is unreadable is not released by time alone.
//!
//! An unknown or stale reading never counts as quiet, and every step is checked
//! again after each wait before anything is requested.
use super::*;

const QUIET: Duration = Duration::from_secs(5 * 60);
const NEVER_STARTED: Duration = Duration::from_secs(20 * 60);
const RETRY: Duration = Duration::from_secs(10 * 60);
const DISPATCH_READ: Duration = Duration::from_secs(30);
// A cloud job's start time is the robot's clock and a command's stamp the browser's;
// the hold's is this computer's.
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

/// A removal that may be requested once fresh evidence confirms it. `expected` says a
/// cleaning is known to have been started or seen, so the history must hold that job.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Due {
    run: Uuid,
    expected: bool,
}

#[derive(Default)]
pub(crate) struct ReleaseWatch {
    run: Option<Uuid>,
    since: Option<Instant>,
    worked: bool,
    // Read from the durable command journal, and re-read only now and then.
    dispatched: bool,
    dispatch_read: Option<Instant>,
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
        let expected = self.worked || self.dispatched;
        if !(expected || waited)
            || self
                .asked
                .is_some_and(|asked| now.duration_since(asked) < RETRY)
        {
            return None;
        }
        self.asked = Some(now);
        Some(Due { run, expected })
    }

    /// The journal is read again only while no start is known and at most this often.
    pub(crate) fn wants_dispatch_read(&self, now: Instant) -> bool {
        self.run.is_some()
            && !self.dispatched
            && self
                .dispatch_read
                .is_none_or(|read| now.duration_since(read) >= DISPATCH_READ)
    }

    pub(crate) fn note_dispatch(&mut self, dispatched: bool, now: Instant) {
        self.dispatched |= dispatched;
        self.dispatch_read = Some(now);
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

/// The command journal is written before the vendor call, so it knows a start that this
/// computer sent even if the answer was lost or the engine restarted. An unreadable journal
/// counts as a start: the stricter rule applies.
fn start_was_sent(journal: &crate::journal::Journal, device: Uuid, held_at_ms: u64) -> bool {
    journal.for_device(device).map_or(true, |entries| {
        entries.iter().any(|(_, entry)| {
            entry.kind.as_deref() == Some("startNativeShortcut")
                && entry.dispatched != Some(false)
                && entry
                    .issued_at
                    .saturating_add(CLOCK_SLACK_SECONDS as u64 * 1000)
                    >= held_at_ms
        })
    })
}

/// What the robot's cleaning history says about the time since the hold.
#[derive(Debug, PartialEq, Eq)]
enum HistoryAfterHold {
    /// Readable, and no job started after the hold.
    NoJob,
    /// A job started after the hold and it is a single, identifiable record.
    Job,
    /// Unreadable, ambiguous or incomplete: no evidence either way.
    Unknown,
}

async fn history_after_hold(robot: &Robot, run: Uuid, held_at_ms: u64) -> HistoryAfterHold {
    let found = std::sync::atomic::AtomicBool::new(false);
    let proof = crate::history_api::recovery_completion_proof(robot, run, |jobs| {
        let index = jobs
            .iter()
            .position(|job| started_after_hold(job.record.start_time, held_at_ms));
        found.store(index.is_some(), std::sync::atomic::Ordering::Relaxed);
        index
    })
    .await;
    classify(
        proof.map(|proof| proof.is_some()),
        found.load(std::sync::atomic::Ordering::Relaxed),
    )
}

fn classify(read: anyhow::Result<bool>, any_job: bool) -> HistoryAfterHold {
    match read {
        Err(_) => HistoryAfterHold::Unknown,
        Ok(true) => HistoryAfterHold::Job,
        Ok(false) if any_job => HistoryAfterHold::Unknown,
        Ok(false) => HistoryAfterHold::NoJob,
    }
}

/// The fresh evidence decides; the cached watch only said it was time to look.
fn confirmed(expected: bool, history: &HistoryAfterHold) -> bool {
    match history {
        HistoryAfterHold::Job => true,
        HistoryAfterHold::NoJob => !expected,
        HistoryAfterHold::Unknown => false,
    }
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
    let now = Instant::now();
    if let Some((_, held_at)) = held {
        let wanted = app.release_watch.lock().unwrap().wants_dispatch_read(now);
        if wanted {
            let sent = start_was_sent(&app.journal, device, held_at);
            app.release_watch.lock().unwrap().note_dispatch(sent, now);
        }
    }
    let Some(Due { run, expected }) =
        app.release_watch
            .lock()
            .unwrap()
            .due(held.map(|(run, _)| run), activity, now)
    else {
        return;
    };
    let held_at = held.map_or(0, |(_, at)| at);
    let app = app.clone();
    let robot = robot.clone();
    tokio::spawn(async move {
        // The cached reading can lag. Only fresh readings may ask.
        let quiet = tokio::time::timeout(
            Duration::from_secs(15),
            commands::sequence_observation(&robot, false),
        )
        .await;
        let mut ok = matches!(&quiet, Ok(Ok(observation)) if observation.idle && observation.scope.is_none());
        // The vendor's own list of shortcuts must show none running. It proves nothing by
        // itself about the end of a multi-stage run, but it can only withhold the request.
        ok = ok
            && tokio::time::timeout(
                Duration::from_secs(15),
                crate::native_shortcuts::all_idle(&robot),
            )
            .await
            .is_ok_and(|idle| idle.unwrap_or(false));
        if ok {
            ok = confirmed(expected, &history_after_hold(&robot, run, held_at).await);
        }
        // Everything above waited. The hold may have ended, been replaced or moved to another
        // robot meanwhile, so it is looked up again before anything is requested.
        let unchanged = {
            let live = app.live.read().unwrap();
            live.epoch == epoch && live.selected_device() == Some(device)
        } && coordination_bound(&app.data_dir, device)
            && releasable(&app.data_dir, device).map(|(current, _)| current) == Some(run);
        if !(ok && unchanged) {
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

    fn ask(run: Uuid, expected: bool) -> Option<Due> {
        Some(Due { run, expected })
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
    fn a_hold_under_which_nothing_was_sent_or_seen_waits_long_and_then_needs_a_readable_history() {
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

    #[test]
    fn a_start_this_computer_sent_makes_the_robot_expected_to_work_even_if_it_was_never_seen_working()
     {
        let run = Uuid::new_v4();
        let (mut watch, start) = watched(run);
        assert!(
            !watch.wants_dispatch_read(at(0, start)),
            "nothing is watched yet"
        );
        watch.due(Some(run), Activity::Quiet, at(0, start));
        assert!(watch.wants_dispatch_read(at(1, start)));
        watch.note_dispatch(false, at(1, start));
        // The journal is not read again at once, and not at all after a start is known.
        assert!(!watch.wants_dispatch_read(at(20, start)));
        assert!(watch.wants_dispatch_read(at(31, start)));
        watch.note_dispatch(true, at(31, start));
        assert!(!watch.wants_dispatch_read(at(600, start)));
        // After a restart the robot is not seen working, but the journal knows a start was sent:
        // the short quiet period applies and the history must hold the job.
        assert_eq!(watch.due(Some(run), Activity::Quiet, at(40, start)), None);
        assert_eq!(
            watch.due(Some(run), Activity::Quiet, at(340, start)),
            ask(run, true)
        );
    }

    #[test]
    fn a_new_hold_forgets_that_a_start_was_sent() {
        let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
        let (mut watch, start) = watched(first);
        watch.due(Some(first), Activity::Quiet, at(0, start));
        watch.note_dispatch(true, at(1, start));
        watch.due(Some(second), Activity::Quiet, at(2, start));
        assert!(watch.wants_dispatch_read(at(3, start)));
        assert_eq!(
            watch.due(Some(second), Activity::Quiet, at(400, start)),
            None
        );
    }

    #[test]
    fn the_history_decides_after_the_robot_is_quiet() {
        use HistoryAfterHold::*;
        // A job after the hold is the evidence when a cleaning was expected.
        assert!(confirmed(true, &Job));
        assert!(!confirmed(true, &NoJob));
        assert!(!confirmed(true, &Unknown));
        // Nothing sent or seen: a readable history without a job lets the long wait end;
        // an unreadable one never does.
        assert!(confirmed(false, &NoJob));
        assert!(!confirmed(false, &Unknown));
        // A job somebody else started after the hold is a finished cleaning too.
        assert!(confirmed(false, &Job));
    }

    #[test]
    fn an_unreadable_or_ambiguous_history_is_never_read_as_no_job() {
        use HistoryAfterHold::*;
        assert_eq!(classify(Err(anyhow::anyhow!("offline")), false), Unknown);
        assert_eq!(classify(Ok(true), true), Job);
        assert_eq!(classify(Ok(false), false), NoJob);
        // A job exists but could not be identified as a single record.
        assert_eq!(classify(Ok(false), true), Unknown);
    }

    #[test]
    fn the_journal_tells_a_start_that_was_sent_after_the_hold_from_one_that_was_not() {
        let dir = std::env::temp_dir().join(format!("release-journal-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let journal = crate::journal::Journal::new(&dir);
        let (device, held_at) = (Uuid::new_v4(), 1_800_000_000_000u64);
        let write = |kind: &str, dispatched: Option<bool>, issued_at: u64, device: Uuid| {
            journal
                .reserve(
                    Uuid::new_v4(),
                    &crate::journal::Entry {
                        device_id: device,
                        kind: Some(kind.into()),
                        dispatched,
                        issued_at,
                        ..Default::default()
                    },
                )
                .unwrap();
        };
        assert!(!start_was_sent(&journal, device, held_at));
        // Not a start, another robot's start, and a start that was refused before dispatch.
        write("clean", Some(true), held_at + 5_000, device);
        write(
            "startNativeShortcut",
            Some(true),
            held_at + 5_000,
            Uuid::new_v4(),
        );
        write("startNativeShortcut", Some(false), held_at + 5_000, device);
        // A start from long before the hold belongs to an earlier run.
        write(
            "startNativeShortcut",
            Some(true),
            held_at - 10 * 60_000,
            device,
        );
        assert!(!start_was_sent(&journal, device, held_at));
        // A legacy record whose dispatch stage is unknown counts as sent.
        write("startNativeShortcut", None, held_at + 20_000, device);
        assert!(start_was_sent(&journal, device, held_at));
        let _ = std::fs::remove_dir_all(dir);
    }
}
