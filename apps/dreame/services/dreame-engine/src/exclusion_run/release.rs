//! Reconcile a native shortcut hold from the shared admission and local observations.
//! A removal intent (including one from a legacy page) cannot authorize a write.
//! Every executing generation has to acquire its own fresh evidence, including
//! after takeover, a telemetry gap, or an admission during the initial idle period.
use super::*;
use crate::fault::Intact;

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

    /// The same for a shared hold. Its map may be restored while the dock dries the mops, which
    /// takes hours and follows the last stage; the history still has to hold every stage.
    pub(super) fn under_hold(snapshot: &Value) -> Self {
        match Self::of(snapshot) {
            Self::Working if parked_drying(snapshot) => Self::Quiet,
            activity => activity,
        }
    }
}

/// The robot stands on its dock, which dries the mops, and has no cleaning left to do.
pub(super) fn parked_drying(snapshot: &Value) -> bool {
    snapshot["stationStatus"] == "stationDrying"
        && snapshot["charging"] == true
        && snapshot["cleaningJob"] == false
}

/// A removal that may be requested once fresh evidence confirms it. `expected` says a
/// cleaning is known to have been started or seen, so the history must hold that job.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Due {
    run: Uuid,
    expected: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct ShortcutHold {
    pub(super) request: Uuid,
    pub(super) held: Option<u64>,
    pub(super) admitted: Option<u64>,
    #[serde(default)]
    pub(super) stopped: Option<u64>,
    pub(super) stages: usize,
}

#[derive(Default)]
pub(crate) struct ReleaseWatch {
    guard: Option<ShortcutHold>,
    sampled: Option<Instant>,
    evidence: Option<Instant>,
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

    fn observe(
        &mut self,
        run: Uuid,
        guard: ShortcutHold,
        activity: Activity,
        now: Instant,
    ) -> Option<Due> {
        if self.run != Some(run) || self.guard != Some(guard) {
            *self = Self {
                run: Some(run),
                guard: Some(guard),
                since: Some(now),
                dispatched: guard.admitted.is_some(),
                ..Default::default()
            };
        }
        if self
            .sampled
            .is_some_and(|at| now.duration_since(at) > Duration::from_secs(15))
            || activity != Activity::Quiet
        {
            self.declined();
        }
        self.sampled = Some(now);
        if self
            .evidence
            .is_some_and(|at| now.duration_since(at) > Duration::from_secs(45))
        {
            self.evidence = None;
            self.asked = None;
        }
        self.due(Some(run), activity, now)
    }

    pub(super) fn allows(&self, run: Uuid, guard: ShortcutHold, now: Instant) -> bool {
        self.run == Some(run)
            && self.guard == Some(guard)
            && self
                .sampled
                .is_some_and(|at| now.duration_since(at) <= Duration::from_secs(15))
            && self
                .evidence
                .is_some_and(|at| now.duration_since(at) <= Duration::from_secs(45))
    }

    /// The fresh reading did not confirm what the cached one suggested.
    pub(crate) fn declined(&mut self) {
        self.evidence = None;
        self.asked = None;
        self.quiet_since = None;
    }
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

fn completed_sequence(
    jobs: &[history::Job],
    held_at_ms: u64,
    guard: ShortcutHold,
    found: &std::sync::atomic::AtomicBool,
) -> Option<usize> {
    let mut candidates = Vec::new();
    for (index, job) in jobs.iter().enumerate() {
        if !started_after_hold(job.record.start_time, held_at_ms) && job.record.start_time.is_some()
        {
            continue;
        }
        found.store(true, std::sync::atomic::Ordering::Relaxed);
        let admitted = (guard.admitted? / 1000) as i64;
        let start = job.record.start_time?;
        if start < admitted {
            continue;
        }
        if history::outcome(&job.record) != "completed"
            || job
                .stored_at
                .is_none_or(|end| end < start || end > (timestamp() / 1000) as i64 + 5)
        {
            return None;
        }
        candidates.push((start, index));
    }
    // A first completed stage cannot end a multi-stage shortcut. If firmware
    // aggregates the stages into fewer records we keep the hold for review.
    // How long after the admission the first stage began says nothing: the robot
    // washes its mops, empties or charges before it leaves the station.
    candidates.sort_unstable();
    if candidates.len() != guard.stages || candidates.windows(2).any(|w| w[0].0 == w[1].0) {
        return None;
    }
    Some(candidates.last()?.1)
}

async fn history_after_hold(
    robot: &Robot,
    run: Uuid,
    held_at_ms: u64,
    guard: ShortcutHold,
) -> HistoryAfterHold {
    let found = std::sync::atomic::AtomicBool::new(false);
    let proof = crate::history_api::recovery_completion_proof(robot, run, |jobs| {
        completed_sequence(jobs, held_at_ms, guard, &found)
    })
    .await;
    classify(
        proof.map(|proof| proof.is_some()),
        found.load(std::sync::atomic::Ordering::Relaxed),
    )
}

pub(super) async fn confirm_local_shortcut_finished(
    app: &Bridge,
    device: Uuid,
    robot: &Robot,
    guard: ShortcutHold,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        crate::native_shortcuts::all_idle(robot).await?,
        "native shortcut is still active"
    );
    if guard.stopped.is_some()
        || guard.admitted.is_none()
        || app.journal.get(guard.request)?.is_some_and(|entry| {
            entry.device_id == device
                && entry.kind.as_deref() == Some("startNativeShortcut")
                && entry.dispatched == Some(false)
        })
    {
        return Ok(());
    }
    let held_at = guard
        .held
        .ok_or_else(|| anyhow::anyhow!("missing local shortcut hold"))?;
    anyhow::ensure!(
        history_after_hold(robot, guard.request, held_at, guard).await == HistoryAfterHold::Job,
        "local native shortcut completion still unverified"
    );
    Ok(())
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
    let (held, activity) = {
        let live = app.live.read().intact();
        if live.epoch != epoch || live.selected_device() != Some(device) {
            return;
        }
        let fresh = live.snapshot["coordinationUnknown"] != true
            && live.snapshot["coordinationUpdatedAt"]
                .as_u64()
                .is_some_and(|at| timestamp().abs_diff(at) < 15_000);
        (
            live.shortcut_hold,
            if fresh {
                Activity::under_hold(&live.snapshot)
            } else {
                Activity::Unclear
            },
        )
    };
    let Some((run, guard)) = held else {
        *app.run.release_watch.lock().intact() = ReleaseWatch::default();
        return;
    };
    let Some(held_at) = guard.held else {
        return;
    };
    let now = Instant::now();
    let wanted = app
        .run
        .release_watch
        .lock()
        .intact()
        .wants_dispatch_read(now);
    let sent = wanted.then(|| start_was_sent(&app.journal, device, held_at));
    let Some(Due { expected, .. }) = ({
        let mut watch = app.run.release_watch.lock().intact();
        if let Some(sent) = sent {
            watch.note_dispatch(sent, now);
        }
        watch.observe(run, guard, activity, now)
    }) else {
        return;
    };
    let app = app.clone();
    let robot = robot.clone();
    tokio::spawn(async move {
        // The cached reading can lag. Only a fresh reading may ask, the one that the
        // restoration of the map itself requires.
        let mut ok = matches!(
            tokio::time::timeout(
                Duration::from_secs(15),
                commands::recovered_map_observation(&robot),
            )
            .await,
            Ok(Ok(_))
        );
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
            ok = confirmed(
                expected,
                &history_after_hold(&robot, run, held_at, guard).await,
            );
        }
        // Everything above waited. The hold may have ended, been replaced or moved to another
        // robot meanwhile, so it is looked up again before anything is requested.
        let removing = {
            let live = app.live.read().intact();
            let mut watch = app.run.release_watch.lock().intact();
            if live.epoch != epoch
                || live.selected_device() != Some(device)
                || live.shortcut_hold != Some((run, guard))
                || watch.guard != Some(guard)
                || watch.run != Some(run)
                || watch.asked != Some(now)
            {
                return;
            }
            if !ok
                || !coordination_bound(&app.data_dir, device)
                || live.snapshot["coordinationUnknown"] == true
                || Activity::under_hold(&live.snapshot) != Activity::Quiet
            {
                watch.declined();
                return;
            }
            watch.evidence = Some(Instant::now());
            live.snapshot["sharedRun"]["state"] == "cancel_review"
        };
        if removing {
            return;
        }
        let _ = crate::manual_control::submit_run_control(
            &app,
            device,
            Uuid::new_v4(),
            run,
            "finishMapHold",
            timestamp(),
        )
        .await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn final_consent_cannot_follow_a_restarted_engine_or_a_changed_shortcut() {
        let (run, request, engine) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let revision = "a".repeat(64);
        let mut hold: HoldAuthority = serde_json::from_value(json!({
            "snapshot": {
                "schema":1,"link":{"run":run,"epoch":2,"stage":0,"permit":Uuid::new_v4()},
                "floor":"5","plan":Uuid::new_v4(),"planProof":"p","topology":"t",
                "originalProof":"o","added":[1,2,3,4],"restoreCustomized":false,"mapOnly":true
            },
            "deviceProof":"d","release":true,
            "native":{"engine":engine,"request":request,"shortcutId":32,"stages":2,
                "baseRevision":"before","revision":revision,"expires":timestamp()+60_000}
        }))
        .unwrap();
        let permits = |target, id, generation, digest: &str, map: &str| {
            hold.consent(target, id, generation, (32, Some(2)), digest, map)
                .is_some()
        };
        assert!(permits(Some(run), request, engine, &revision, "after"));
        assert!(!permits(None, request, engine, &revision, "after"));
        assert!(!permits(
            Some(Uuid::new_v4()),
            request,
            engine,
            &revision,
            "after"
        ));
        assert!(!permits(
            Some(run),
            Uuid::new_v4(),
            engine,
            &revision,
            "after"
        ));
        assert!(!permits(
            Some(run),
            request,
            Uuid::new_v4(),
            &revision,
            "after"
        ));
        assert!(!permits(Some(run), request, engine, "other", "after"));
        assert!(!permits(Some(run), request, engine, &revision, "before"));
        hold.native.as_mut().unwrap().expires = timestamp();
        assert!(
            hold.consent(
                Some(run),
                request,
                engine,
                (32, Some(2)),
                &revision,
                "after"
            )
            .is_none()
        );
    }

    fn admitted() -> ShortcutHold {
        ShortcutHold {
            request: Uuid::new_v4(),
            held: Some(1_700_000_000_000),
            admitted: Some(1_700_000_100_000),
            stopped: None,
            stages: 2,
        }
    }

    #[test]
    fn a_successor_needs_completed_stages_even_after_twenty_minutes_idle() {
        let guard = admitted();
        let run = Uuid::new_v4();
        let mut watch = ReleaseWatch::default();
        let now = Instant::now();
        for elapsed in (0..=1200).step_by(5) {
            if let Some(due) = watch.observe(run, guard, Activity::Quiet, at(elapsed, now)) {
                assert!(due.expected);
                assert!(!confirmed(due.expected, &HistoryAfterHold::NoJob));
                watch.declined();
            }
            assert!(!watch.allows(run, guard, at(elapsed, now)));
        }
        let job = |start: i64, outcome: i64| {
            history::job_from_entry(&json!({
                "time": start+60, "arguments": [
                    {"piid":1,"value":18},{"piid":8,"value":start},{"piid":13,"value":outcome}
                ]
            }))
            .unwrap()
        };
        let first = job(1_700_000_102, 1);
        let last = job(1_700_002_000, 1);
        let accepted = |jobs: &[history::Job]| {
            completed_sequence(
                jobs,
                guard.held.unwrap(),
                guard,
                &std::sync::atomic::AtomicBool::new(false),
            )
        };
        assert_eq!(accepted(std::slice::from_ref(&first)), None);
        assert_eq!(accepted(&[first.clone(), first.clone()]), None);
        assert_eq!(accepted(&[job(1_700_000_099, 1), last.clone()]), None);
        assert_eq!(accepted(&[first.clone(), job(1_700_002_000, 2)]), None);
        assert_eq!(accepted(&[last, first]), Some(0));
    }

    /// The times of a real two-stage shortcut on an L20 Ultra (2026-12-27): the robot prepared
    /// in its station for almost four minutes before it began to clean.
    #[test]
    fn preparation_in_the_station_before_the_first_stage_does_not_hide_the_end() {
        let guard = ShortcutHold {
            held: Some(1_798_402_290_000),
            admitted: Some(1_798_402_304_824),
            ..admitted()
        };
        let job = |start: i64, minutes: i64, outcome: i64| {
            history::job_from_entry(&json!({
                "time": start + minutes * 60, "arguments": [
                    {"piid":1,"value":18},{"piid":8,"value":start},{"piid":13,"value":outcome}
                ]
            }))
            .unwrap()
        };
        let (vacuum, mop) = (job(1_798_402_529, 34, 1), job(1_798_404_923, 117, 1));
        let accepted = |jobs: &[history::Job]| {
            completed_sequence(
                jobs,
                guard.held.unwrap(),
                guard,
                &std::sync::atomic::AtomicBool::new(false),
            )
        };
        assert_eq!(accepted(&[mop.clone(), vacuum.clone()]), Some(0));
        // The second stage is still missing, or it was cut short.
        assert_eq!(accepted(std::slice::from_ref(&vacuum)), None);
        assert_eq!(accepted(&[job(1_798_404_923, 20, 2), vacuum]), None);
    }

    #[test]
    fn removal_evidence_is_scoped_and_expires_on_sleep_pause_or_new_admission() {
        let run = Uuid::new_v4();
        let guard = admitted();
        let now = Instant::now();
        for activity in [Activity::Unclear, Activity::Working, Activity::Quiet] {
            let mut watch = ReleaseWatch::default();
            for elapsed in (0..300).step_by(5) {
                assert_eq!(
                    watch.observe(run, guard, Activity::Quiet, at(elapsed, now)),
                    None
                );
            }
            assert_eq!(
                watch.observe(run, guard, Activity::Quiet, at(300, now)),
                ask(run, true)
            );
            watch.evidence = Some(at(300, now));
            assert!(watch.allows(run, guard, at(301, now)));
            assert!(!watch.allows(Uuid::new_v4(), guard, at(301, now)));
            assert!(!watch.allows(run, admitted(), at(301, now)));
            let next = at(
                if activity == Activity::Quiet {
                    330
                } else {
                    305
                },
                now,
            );
            watch.observe(run, guard, activity, next);
            assert!(!watch.allows(run, guard, next));
        }
    }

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
        assert_eq!(watch.run, None);
        assert!(watch.evidence.is_none());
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
    fn only_drying_on_the_dock_after_the_cleaning_is_quiet_under_a_shared_hold() {
        // As the robot reports the hours after its last stage.
        let drying = json!({"connection":"online","freshness":{"robot":"fresh"},"phase":"stationBusy",
            "workActive":true,"stationStatus":"stationDrying","charging":true,"cleaningJob":false});
        assert_eq!(Activity::of(&drying), Activity::Working);
        assert_eq!(Activity::under_hold(&drying), Activity::Quiet);
        for (field, value) in [
            ("stationStatus", json!("stationWashing")),
            ("charging", json!(false)),
            ("cleaningJob", json!(true)),
            ("cleaningJob", Value::Null),
        ] {
            let mut other = drying.clone();
            other[field] = value;
            assert_eq!(Activity::under_hold(&other), Activity::Working, "{field}");
        }
        let mut stale = drying.clone();
        stale["freshness"]["robot"] = json!("stale");
        assert_eq!(Activity::under_hold(&stale), Activity::Unclear);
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
