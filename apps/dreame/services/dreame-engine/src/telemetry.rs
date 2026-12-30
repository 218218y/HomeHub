use crate::commands::MODE;
use crate::device_settings;
use dreame::Robot;
use dreame::robot::MAP_FRAMES;
use dreame_cloud::{CachedProp, PropId, RawValue};
use dreame_model::enums::{CodeEnum, TaskStatus};
use dreame_model::{Feature, Status};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::time::{Duration, Instant};

mod drying;
mod shortcut_stages;
pub(crate) use shortcut_stages::ShortcutPlan;
use shortcut_stages::ShortcutStages;

const STATE: PropId = PropId::new(2, 1);
const STATION: PropId = PropId::new(4, 25);
pub(crate) const TASK: PropId = PropId::new(4, 7);
pub(crate) const CLEANING_PROGRESS: PropId = PropId::new(4, 63);
const MINUTES: PropId = PropId::new(4, 2);
pub const ROBOT_MAX_AGE: Duration = Duration::from_secs(90);
/// The robot ends the vacuum task of "mop after vacuuming" at the station and
/// starts the mop task by itself, usually within seconds. Past this time the
/// second task is no longer announced.
const NEXT_STAGE_WAIT: Duration = Duration::from_secs(300);

#[derive(Default)]
pub struct Telemetry {
    pub status: Status,
    observed: HashMap<PropId, Instant>,
    pub robot_at: Option<Instant>,
    /// What the robot last said it was doing on the floor in the current task.
    activity: Option<&'static str>,
    /// The vacuum task of a two-stage program reported 100% and ended here.
    vacuum_finished: Option<Instant>,
    /// The current task followed a finished vacuum task of the same program.
    second_stage: bool,
    /// The present task began here, and nothing that was cleaned in it was reported yet.
    task_begun: bool,
    /// How many tasks began here.
    tasks: u64,
    drying: drying::DryingCycle,
    /// The stages of the shortcut that is running.
    shortcut: ShortcutStages,
    /// Notifications stopped arriving here.
    notifications_lost: Option<Instant>,
    /// The robot began another activity here within one task, so an older percentage is not its own.
    activity_changed: Option<Instant>,
    /// The cloud was asked here, and its percentage is the one that is held.
    progress_confirmed: Option<Instant>,
}

impl Telemetry {
    pub fn accepted_report(
        &self,
        report: &Status,
        at: Instant,
        changed: Option<&[PropId]>,
        id: PropId,
    ) -> bool {
        at.elapsed() < ROBOT_MAX_AGE
            && self.observed.get(&id) == Some(&at)
            && changed.is_none_or(|ids| ids.contains(&id))
            && report.raw.contains_key(&id)
    }

    pub fn is_stale(&self, id: PropId) -> bool {
        self.observed
            .get(&id)
            .is_none_or(|at| at.elapsed() >= ROBOT_MAX_AGE)
    }

    pub fn merge(&mut self, report: &Status, observed: Instant, changed: Option<&[PropId]>) {
        if self.status.ctx != report.ctx {
            self.status = Status::from_values(self.status.raw.iter(), report.ctx);
        }
        // Progress is a notification belonging to the current physical task,
        // not a persistent counter. End it with that task, before any newer
        // progress carried by this same report is applied.
        let task_fields = [STATE, TASK, MODE];
        for id in [TASK, MINUTES, MODE, STATE] {
            if changed.is_none_or(|ids| ids.contains(&id))
                && self.observed.get(&id).is_none_or(|last| *last <= observed)
                && let Some(value) = report.raw.get(&id)
            {
                self.follow_task(id, value, observed);
            }
        }
        // A new station cycle must not inherit progress from its predecessor.
        // Reject late station observations just as we do below for each field.
        if changed.is_none_or(|ids| ids.contains(&STATION))
            && self
                .observed
                .get(&STATION)
                .is_none_or(|last| *last <= observed)
            && let Some(value) = report.raw.get(&STATION)
            && self.status.raw.get(&STATION) != Some(value)
        {
            self.forget_drying_progress();
        }
        for (id, value) in &report.raw {
            if *id == CLEANING_PROGRESS
                && (changed.is_none()
                    || task_fields.iter().any(|field| {
                        self.observed
                            .get(field)
                            .is_some_and(|last| *last > observed)
                    }))
            {
                continue;
            }
            if *id == crate::commands::DRYING_PROGRESS
                && (changed.is_none()
                    || self
                        .observed
                        .get(&STATION)
                        .is_some_and(|last| *last > observed))
            {
                continue;
            }
            if *id != MAP_FRAMES
                && changed.is_none_or(|ids| ids.contains(id))
                && self.observed.get(id).is_none_or(|last| *last <= observed)
            {
                self.status.update(*id, value);
                self.observed.insert(*id, observed);
            }
        }
        self.follow_drying(observed);
    }

    pub fn merge_cache(&mut self, properties: &[CachedProp], started: Instant) {
        let now = Instant::now();
        let wall_now = crate::timestamp();
        self.merge_cached_progress(properties, started, now, wall_now);
        self.drying.read_cloud(properties, started);
        for property in properties {
            // The robot itself is asked for these, or their age in the cloud decides to what they belong.
            if [
                STATE,
                STATION,
                crate::commands::DRYING_PROGRESS,
                crate::commands::DRAINAGE_STATUS,
                CLEANING_PROGRESS,
                TASK,
            ]
            .contains(&property.id)
                || device_settings::requires_direct_observation(property.id)
            {
                continue;
            }
            let at = property
                .updated_ms
                .and_then(|time| u64::try_from(time).ok())
                .and_then(|time| {
                    now.checked_sub(Duration::from_millis(wall_now.saturating_sub(time)))
                })
                .map(|at| at.min(started));
            if self
                .observed
                .get(&property.id)
                .is_some_and(|last| at.is_none_or(|at| at <= *last))
            {
                continue;
            }
            self.follow_task(property.id, &property.value, at.unwrap_or(started));
            self.status.update(property.id, &property.value);
            if let Some(at) = at {
                self.observed.insert(property.id, at);
            }
        }
    }

    /// The robot sends its percentage in notifications only, and they do not reach every network. The cloud
    /// keeps the last one. It belongs to the running task when the cloud received it after that task's own
    /// status; both times are the cloud's, so the clock of this computer does not decide it.
    fn merge_cached_progress(
        &mut self,
        properties: &[CachedProp],
        started: Instant,
        now: Instant,
        wall_now: u64,
    ) {
        let cached = |id| properties.iter().find(|property| property.id == id);
        let (Some(progress), Some(task)) = (cached(CLEANING_PROGRESS), cached(TASK)) else {
            return;
        };
        let (Some(reported), Some(begun), Some(percent)) = (
            progress.updated_ms,
            task.updated_ms,
            progress
                .value
                .as_i64()
                .filter(|value| (0..=100).contains(value)),
        ) else {
            return;
        };
        let running = task.value.as_i64();
        if running == Some(TaskStatus::Completed.code())
            || running != self.status.raw.get(&TASK).and_then(RawValue::as_i64)
        {
            return;
        }
        let held = self.reported_progress();
        // A pause and a return to work are new statuses of the same task.
        if reported < begun && held != Some(percent) {
            return;
        }
        let Some(at) = u64::try_from(reported)
            .ok()
            .and_then(|time| now.checked_sub(Duration::from_millis(wall_now.saturating_sub(time))))
        else {
            return;
        };
        if self.activity_changed.is_some_and(|changed| at <= changed) {
            return;
        }
        let newer = self
            .observed
            .get(&CLEANING_PROGRESS)
            .is_none_or(|last| *last < at);
        if held.is_none() || newer {
            self.status.update(CLEANING_PROGRESS, &progress.value);
            self.observed.insert(CLEANING_PROGRESS, at);
        }
        self.progress_confirmed = Some(started);
    }

    /// Percent of the robot's current task, which is one stage of a program.
    /// The robot sends it only when the number changes, and one percent can
    /// take minutes. Its age therefore says nothing: it holds until the task
    /// ends, or until notifications were missed long enough to have hidden a
    /// change that the cloud does not show either.
    pub fn cleaning_progress(&self) -> Option<i64> {
        if self.is_stale(TASK) || self.notifications_missed() && !self.progress_confirmed() {
            return None;
        }
        self.reported_progress()
    }

    /// Another number is another task, also when its beginning fell between two readings.
    pub fn task_number(&self) -> u64 {
        self.tasks
    }

    /// The next stage of a program begins in the station, long before the robot has something to report of it.
    pub fn nothing_cleaned_yet(&self) -> bool {
        self.task_begun
            && self.activity.is_none()
            && self
                .status
                .raw
                .get(&MINUTES)
                .and_then(RawValue::as_i64)
                .is_none_or(|minutes| minutes == 0)
    }

    fn notifications_missed(&self) -> bool {
        self.notifications_lost
            .is_some_and(|at| at.elapsed() >= ROBOT_MAX_AGE)
    }

    fn progress_confirmed(&self) -> bool {
        self.progress_confirmed
            .is_some_and(|at| at.elapsed() < ROBOT_MAX_AGE)
    }

    fn reported_progress(&self) -> Option<i64> {
        if !self.observed.contains_key(&CLEANING_PROGRESS) {
            return None;
        }
        self.status
            .cleaning_progress
            .filter(|value| (0..=100).contains(value))
    }

    pub fn notifications(&mut self, arriving: bool) {
        if !arriving {
            self.notifications_lost.get_or_insert_with(Instant::now);
            return;
        }
        if self.notifications_missed() {
            if !self.progress_confirmed() {
                self.forget_progress();
            }
            self.forget_drying_progress();
        }
        self.notifications_lost = None;
    }

    fn forget_progress(&mut self) {
        self.observed.remove(&CLEANING_PROGRESS);
        self.status.raw.remove(&CLEANING_PROGRESS);
        self.progress_confirmed = None;
    }

    /// The task goes on with another activity, whose percentage starts over.
    fn change_activity(&mut self, at: Instant) {
        self.forget_progress();
        self.activity_changed = Some(at);
    }

    fn two_stage(&self) -> bool {
        crate::commands::cleaning_program(&self.status) == Some("sweepThenMop")
    }

    /// Compares one accepted value with the last known one and closes whatever
    /// belonged to a task, or to a stage of it, that is over.
    fn follow_task(&mut self, id: PropId, value: &RawValue, at: Instant) {
        let Some(new) = value.as_i64() else { return };
        let old = self.status.raw.get(&id).and_then(RawValue::as_i64);
        match id {
            TASK => {
                let ended = new == TaskStatus::Completed.code();
                let replaced = old.is_some_and(|old| {
                    old == TaskStatus::Completed.code()
                        || crate::commands::task_scope(old)
                            .zip(crate::commands::task_scope(new))
                            .is_some_and(|(old, new)| old != new)
                });
                if ended && old.is_some_and(|old| old != new) || !ended && replaced {
                    self.end_task(ended, at);
                }
            }
            // Cleaning time only grows within a task. A lower value is a new
            // task whose boundary fell between two readings.
            MINUTES if old.is_some_and(|old| new < old) => {
                if self
                    .status
                    .raw
                    .get(&TASK)
                    .and_then(RawValue::as_i64)
                    .is_some_and(|task| task != TaskStatus::Completed.code())
                    && self.reported_progress().is_some()
                {
                    self.end_task(false, at);
                }
            }
            // Wash frequency and water share this property with the mode.
            MODE if old.is_some_and(|old| old & 3 != new & 3) => {
                self.change_activity(at);
                let before = self.reported_mode();
                let mut next = Status::new(self.status.ctx);
                next.update(MODE, value);
                self.shortcut
                    .mode_changed(before, crate::commands::reported_mode(&next));
                self.second_stage = false;
                self.vacuum_finished = None;
            }
            STATE => {
                if let Some(activity) = crate::commands::floor_activity(new) {
                    if self.activity.is_some_and(|last| last != activity) && self.two_stage() {
                        self.change_activity(at);
                    }
                    self.activity = Some(activity);
                }
            }
            _ => {}
        }
    }

    fn reported_mode(&self) -> Option<&'static str> {
        crate::commands::reported_mode(&self.status)
    }

    pub(crate) fn runs_shortcut(&self) -> bool {
        crate::commands::cleaning_program(&self.status) == Some("shortcut")
    }

    pub(crate) fn learn_shortcut(&mut self, plan: ShortcutPlan) {
        self.shortcut.learn(plan);
    }

    fn follow_shortcut(&mut self, ended: bool, at: Instant) {
        let finished = self.reported_progress() == Some(100);
        let mode = self.reported_mode();
        if ended {
            self.shortcut.task_ended(finished, mode, at);
        } else {
            let task = self.status.raw.get(&TASK).and_then(RawValue::as_i64);
            let resting = task == Some(TaskStatus::Completed.code());
            self.shortcut
                .task_started(resting, finished, mode, at, NEXT_STAGE_WAIT);
        }
    }

    fn end_task(&mut self, ended: bool, at: Instant) {
        self.follow_shortcut(ended, at);
        let vacuumed = self.two_stage()
            && !self.second_stage
            && self.activity != Some("mop")
            && self.reported_progress() == Some(100);
        if ended {
            self.vacuum_finished = vacuumed.then_some(at);
            self.second_stage = false;
        } else {
            self.second_stage = vacuumed
                || self.two_stage()
                    && self
                        .vacuum_finished
                        .is_some_and(|done| at.saturating_duration_since(done) < NEXT_STAGE_WAIT);
            self.vacuum_finished = None;
        }
        self.task_begun = !ended;
        self.tasks += u64::from(!ended);
        self.activity = None;
        self.activity_changed = None;
        self.forget_progress();
        // The counter restarts with the task; only a later drop is news.
        self.status.raw.remove(&MINUTES);
    }

    /// The running program, the stage the robot is in, and how many there are.
    /// `path` is the type of the newest stroke on the live map. A stage is
    /// named only when the evidence agrees; otherwise it stays unknown.
    pub fn cleaning_task(&self, path: Option<&str>) -> Value {
        if self.is_stale(TASK) {
            return Value::Null;
        }
        let program =
            crate::commands::cleaning_program(&self.status).filter(|_| !self.is_stale(MODE));
        if !crate::commands::cleaning_job(&self.status) {
            // Between two tasks the robot reports no cleaning job at all.
            if let Some(task) = self.shortcut.waiting(NEXT_STAGE_WAIT) {
                return task;
            }
            let waiting = program == Some("sweepThenMop")
                && self
                    .vacuum_finished
                    .is_some_and(|at| at.elapsed() < NEXT_STAGE_WAIT);
            return if waiting {
                json!({"program": program, "activity": null, "stage": 1, "stages": 2, "stageDone": true})
            } else {
                Value::Null
            };
        }
        if program == Some("shortcut")
            && let Some(task) = self.shortcut.running(self.reported_mode())
        {
            return task;
        }
        let activity = match program {
            Some("sweepThenMop") => match (self.activity, path) {
                (Some("mop"), _) => Some("mop"),
                (Some("sweep"), Some("sweep")) => Some("sweep"),
                _ if self.second_stage => Some("mop"),
                (Some("sweep"), None) => Some("sweep"),
                (None | Some("both"), Some(stroke @ ("sweep" | "mop"))) => {
                    Some(if stroke == "mop" { "mop" } else { "sweep" })
                }
                _ => None,
            },
            _ => self.activity,
        };
        let (program, stage, stages) = match (program, activity) {
            (Some("sweepThenMop"), activity) => (
                program,
                match activity {
                    Some("sweep") => Some(1),
                    Some("mop") => Some(2),
                    _ => None,
                },
                Some(2),
            ),
            // The robot is doing something its reported mode excludes, so the
            // mode is not the program that is running.
            (Some("sweep"), Some("mop" | "both")) | (Some("mop"), Some("sweep" | "both")) => {
                (None, None, None)
            }
            (Some("sweep" | "mop" | "both"), _) => (program, Some(1), Some(1)),
            _ => (program, None, None),
        };
        json!({"program": program, "activity": activity, "stage": stage, "stages": stages, "stageDone": false})
    }

    pub fn observe_robot(&mut self, at: Instant) -> bool {
        if self.robot_at.is_some_and(|last| last > at) || at.elapsed() >= ROBOT_MAX_AGE {
            return false;
        }
        self.robot_at = Some(at);
        true
    }
}

pub fn mqtt_reports_state(status: &Status, changed: &[PropId]) -> bool {
    (changed.contains(&STATE) && status.state.is_some())
        || (changed.contains(&TASK) && status.task_status.is_some())
}

/// The given settings that this robot documents as readable and did not report as absent.
fn readable(robot: &Robot, ids: &[PropId], settings: &[PropId]) -> Vec<PropId> {
    settings
        .iter()
        .copied()
        .filter(|id| {
            ids.contains(id)
                && robot
                    .profile()
                    .prop(*id)
                    .is_none_or(|prop| !prop.access.documented_unreadable())
                && robot.capabilities().is_none_or(|caps| caps.present(*id))
        })
        .collect()
}

/// A read that may fail or be late without taking the core telemetry with it.
async fn optional(robot: &Robot, settings: &[PropId], seconds: u64) -> Option<Status> {
    if settings.is_empty() {
        return None;
    }
    tokio::time::timeout(
        Duration::from_secs(seconds),
        crate::commands::fresh(robot, settings),
    )
    .await
    .ok()
    .and_then(Result::ok)
}

async fn optional_station(robot: &Robot, ids: &[PropId]) -> Option<Status> {
    use dreame_model::{PropertyReader, discovery::CloudReader};
    if ids.is_empty() {
        return None;
    }
    let link = robot.cloud_link();
    let reader = CloudReader::new(&link.client, &link.device);
    let replies = tokio::time::timeout(Duration::from_secs(3), reader.read(ids))
        .await
        .ok()?
        .ok()?;
    if reader.issues().iter().any(|issue| issue.code == Some(0)) {
        return None;
    }
    let mut status = Status::new(robot.status().ctx);
    for reply in replies {
        if let (0, Some(value)) = (reply.code, reply.value) {
            status.update(reply.id, &value);
        }
    }
    Some(status)
}

pub async fn read(robot: &Robot) -> anyhow::Result<(Status, Vec<CachedProp>)> {
    let ids = robot.profile().prop_ids();
    let core: Vec<_> = ids
        .iter()
        .copied()
        .filter(|id| {
            matches!(id.siid, 2..=4)
                || (robot.has(Feature::AutoEmptyBase) == Some(true)
                    && [
                        crate::commands::DUST_COLLECTION,
                        crate::commands::AUTO_EMPTY_STATUS,
                    ]
                    .contains(id))
        })
        .filter(|id| {
            robot
                .profile()
                .prop(*id)
                .is_none_or(|prop| !prop.access.documented_unreadable())
        })
        .filter(|id| robot.capabilities().is_none_or(|caps| caps.present(*id)))
        .collect();
    // These settings are outside services 2–4. Read them from the robot, not
    // solely the cloud cache. Isolate the optional read from core telemetry.
    let mut cleaning_settings = Vec::new();
    if crate::commands::robot_supports_wetness(robot) {
        cleaning_settings.push(crate::commands::WETNESS);
    }
    let genius = crate::commands::GENIUS_MODE;
    if ids.contains(&genius)
        && robot
            .profile()
            .prop(genius)
            .is_none_or(|prop| !prop.access.documented_unreadable())
        && robot.capabilities().is_none_or(|caps| caps.present(genius))
    {
        cleaning_settings.push(genius);
    }
    // A dedicated optional group keeps unsupported extended levels isolated
    // from core telemetry and never promotes a cloud-cache value to a control.
    let advanced_levels = readable(robot, &ids, device_settings::ADVANCED_CLEANING_SETTINGS);
    // Keep new optional station reads separate so an unsupported property or
    // slow station reply cannot take down core telemetry or other settings.
    let mut station_settings = readable(robot, &ids, device_settings::ADVANCED_STATION_SETTINGS);
    if device_settings::reads_manual_drying(robot) {
        station_settings.push(device_settings::DRYING_TIME);
    }
    if device_settings::l20_station(robot) {
        station_settings.extend([
            device_settings::SELF_CLEAN,
            device_settings::MOP_WASH_LEVEL,
            device_settings::AUTO_EMPTY_MODE,
        ]);
    }
    if robot.has(Feature::AutoEmptyBase) == Some(true) {
        station_settings.push(device_settings::AUTO_EMPTY_FREQUENCY);
    }
    station_settings.retain(|id| !core.contains(id));
    let carpet_settings = readable(robot, &ids, device_settings::ADVANCED_CARPET_SETTINGS);
    // DND is readable on both the legacy and task-list protocols. Discovery
    // presence is not a negative capability: a missing/failed initial probe
    // must not permanently exclude a documented setting. The fresh reader
    // accepts only successful, explicitly addressed values; cache is excluded.
    let dnd_settings = device_settings::DND_SETTINGS;
    let link = robot.cloud_link();
    let (cache, direct, settings, advanced_station, advanced_carpet, dnd, levels) = tokio::join!(
        link.client.cached_properties(&link.device.did, &ids),
        crate::commands::fresh(robot, &core),
        optional(robot, &cleaning_settings, 3),
        optional_station(robot, &station_settings),
        optional(robot, &carpet_settings, 3),
        optional(robot, dnd_settings, 5),
        optional(robot, &advanced_levels, 3),
    );
    let mut status = direct?;
    for report in [settings, advanced_station, advanced_carpet, dnd, levels]
        .into_iter()
        .flatten()
    {
        for (id, value) in report.raw {
            status.update(id, &value);
        }
    }
    let mut cache = cache.unwrap_or_default();
    cache.retain(|property| {
        property.id != MAP_FRAMES
            // The times of these date the cached percentages of the cleaning and of the drying.
            && ([TASK, STATE, STATION].contains(&property.id) || !core.contains(&property.id))
            && ![
                device_settings::DRYING_TIME,
                device_settings::MOP_WASH_LEVEL,
                device_settings::AUTO_EMPTY_MODE,
                device_settings::AUTO_EMPTY_FREQUENCY,
                crate::commands::DRAINAGE_STATUS,
                crate::commands::MODE,
                crate::commands::ROUTE,
                PropId::new(4, 34),
                PropId::new(4, 37),
            ]
            .contains(&property.id)
            && !device_settings::requires_direct_observation(property.id)
            && !device_settings::ADVANCED_STATION_SETTINGS.contains(&property.id)
            && !device_settings::ADVANCED_CARPET_SETTINGS.contains(&property.id)
            && !device_settings::DND_SETTINGS.contains(&property.id)
            && !(cleaning_settings.contains(&property.id) && status.raw.contains_key(&property.id))
    });
    Ok((status, cache))
}

#[cfg(test)]
mod tests {
    use super::*;
    use dreame_cloud::RawValue;

    #[test]
    fn a_late_http_read_cannot_overwrite_a_newer_push() {
        let mut telemetry = Telemetry::default();
        let started = Instant::now() - Duration::from_secs(2);
        let mut report = Status::default();
        report.update(STATE, &RawValue::Int(5));
        telemetry.merge(&report, Instant::now(), Some(&[STATE]));
        report.update(STATE, &RawValue::Int(1));
        let battery = PropId::new(3, 1);
        report.update(battery, &RawValue::Int(84));
        telemetry.merge(&report, started, None);
        assert_eq!(telemetry.status.raw[&STATE], RawValue::Int(5));
        assert_eq!(telemetry.status.battery, Some(84));
    }

    #[test]
    fn drying_progress_does_not_survive_a_station_transition_or_come_from_cache() {
        use dreame_model::enums::{CodeEnum, SelfWashBaseStatus};
        let progress = crate::commands::DRYING_PROGRESS;
        let mut telemetry = Telemetry::default();
        let mut report = Status::default();
        report.update(STATION, &RawValue::Int(SelfWashBaseStatus::Drying.code()));
        report.update(progress, &RawValue::Int(60));
        telemetry.merge(&report, Instant::now(), Some(&[STATION, progress]));
        assert_eq!(
            crate::commands::drying_progress(&telemetry.status),
            Some(60)
        );
        report.update(STATION, &RawValue::Int(SelfWashBaseStatus::Idle.code()));
        telemetry.merge(&report, Instant::now(), Some(&[STATION]));
        report.update(STATION, &RawValue::Int(SelfWashBaseStatus::Drying.code()));
        telemetry.merge(&report, Instant::now(), Some(&[STATION]));
        assert!(telemetry.is_stale(progress));
        telemetry.merge_cache(
            &[CachedProp {
                id: progress,
                value: RawValue::Int(60),
                updated_ms: Some(crate::timestamp() as i64),
            }],
            Instant::now(),
        );
        assert!(crate::commands::drying_progress(&telemetry.status).is_none());
        report.update(progress, &RawValue::Int(0));
        telemetry.merge(&report, Instant::now(), Some(&[progress]));
        assert_eq!(crate::commands::drying_progress(&telemetry.status), Some(0));
    }

    #[test]
    fn cleaning_progress_requires_a_current_notification_for_the_current_task() {
        let mut telemetry = Telemetry::default();
        let mut report = Status::default();
        let progress = CLEANING_PROGRESS;
        report.update(TASK, &RawValue::Int(1));
        report.update(progress, &RawValue::Int(48));
        let before_transition = Instant::now() - Duration::from_secs(1);
        telemetry.merge(&report, before_transition, Some(&[TASK, progress]));
        assert_eq!(telemetry.cleaning_progress(), Some(48));
        report.update(TASK, &RawValue::Int(2));
        telemetry.merge(&report, Instant::now(), Some(&[TASK]));
        assert_eq!(telemetry.cleaning_progress(), None);
        telemetry.merge(&report, before_transition, Some(&[progress]));
        assert_eq!(telemetry.cleaning_progress(), None);
        telemetry.merge_cache(
            &[CachedProp {
                id: progress,
                value: RawValue::Int(99),
                updated_ms: Some(crate::timestamp() as i64),
            }],
            Instant::now(),
        );
        assert_eq!(telemetry.cleaning_progress(), None);
        report.update(progress, &RawValue::Int(0));
        telemetry.merge(&report, Instant::now(), Some(&[progress]));
        assert_eq!(telemetry.cleaning_progress(), Some(0));
    }

    /// What the cloud keeps, with the seconds since it received each value.
    fn cloud_cache(telemetry: &mut Telemetry, values: &[(PropId, i64, u64)]) {
        let now = crate::timestamp();
        let cached: Vec<_> = values
            .iter()
            .map(|(id, value, age)| CachedProp {
                id: *id,
                value: RawValue::Int(*value),
                updated_ms: Some((now - age * 1000) as i64),
            })
            .collect();
        telemetry.merge_cache(&cached, Instant::now());
    }

    const ROOMS: i64 = 3;

    fn cleaning_rooms() -> Telemetry {
        assert_eq!(TaskStatus::SegmentCleaning.code(), ROOMS);
        let mut telemetry = Telemetry::default();
        report(&mut telemetry, Instant::now(), &[(TASK, ROOMS)]);
        telemetry
    }

    #[test]
    fn a_percentage_that_reached_only_the_cloud_is_shown() {
        let mut telemetry = cleaning_rooms();
        cloud_cache(
            &mut telemetry,
            &[(TASK, ROOMS, 300), (CLEANING_PROGRESS, 12, 20)],
        );
        assert_eq!(telemetry.cleaning_progress(), Some(12));
        cloud_cache(
            &mut telemetry,
            &[(TASK, ROOMS, 300), (CLEANING_PROGRESS, 13, 1)],
        );
        assert_eq!(telemetry.cleaning_progress(), Some(13));
        // No notification arrives at all, and the cloud goes on answering.
        telemetry.notifications_lost = Some(Instant::now() - ROBOT_MAX_AGE);
        assert_eq!(telemetry.cleaning_progress(), Some(13));
        telemetry.progress_confirmed = Some(Instant::now() - ROBOT_MAX_AGE);
        assert_eq!(telemetry.cleaning_progress(), None);
    }

    #[test]
    fn a_percentage_of_another_task_is_not_taken_from_the_cloud() {
        const COMPLETED: i64 = 0;
        assert_eq!(TaskStatus::Completed.code(), COMPLETED);
        for cached in [
            // Older than the task that runs now.
            &[(TASK, ROOMS, 20), (CLEANING_PROGRESS, 100, 300)][..],
            // Nothing tells to which task it belongs.
            &[(CLEANING_PROGRESS, 40, 1)],
            &[(TASK, 1, 300), (CLEANING_PROGRESS, 40, 1)],
            &[(TASK, COMPLETED, 300), (CLEANING_PROGRESS, 40, 1)],
            &[(TASK, ROOMS, 300), (CLEANING_PROGRESS, 140, 1)],
        ] {
            let mut telemetry = cleaning_rooms();
            cloud_cache(&mut telemetry, cached);
            assert_eq!(telemetry.cleaning_progress(), None, "{cached:?}");
        }
    }

    #[test]
    fn the_cloud_does_not_replace_a_newer_percentage_or_that_of_the_next_activity() {
        let mut telemetry = cleaning_rooms();
        report(&mut telemetry, Instant::now(), &[(CLEANING_PROGRESS, 50)]);
        cloud_cache(
            &mut telemetry,
            &[(TASK, ROOMS, 300), (CLEANING_PROGRESS, 49, 5)],
        );
        assert_eq!(telemetry.cleaning_progress(), Some(50));
        telemetry.change_activity(Instant::now());
        cloud_cache(
            &mut telemetry,
            &[(TASK, ROOMS, 300), (CLEANING_PROGRESS, 100, 5)],
        );
        assert_eq!(telemetry.cleaning_progress(), None);
    }

    const DRYING: i64 = 2;
    const DRYING_PROGRESS: PropId = crate::commands::DRYING_PROGRESS;

    fn drying(at: Instant) -> Telemetry {
        use dreame_model::enums::SelfWashBaseStatus;
        assert_eq!(SelfWashBaseStatus::Drying.code(), DRYING);
        let mut telemetry = Telemetry::default();
        report(
            &mut telemetry,
            at,
            &[(STATION, DRYING), (DRYING_PROGRESS, 60)],
        );
        telemetry
    }

    #[test]
    fn a_drying_percentage_holds_while_the_station_reports_the_same_cycle() {
        let mut telemetry = drying(Instant::now() - Duration::from_secs(400));
        assert!(telemetry.is_stale(DRYING_PROGRESS));
        assert_eq!(
            telemetry.drying_progress(),
            None,
            "the station status itself is stale"
        );
        // An ordinary read confirms the cycle. The push-only percent is not
        // repeated by it, and a value the read does carry is not trusted.
        let mut read = Status::default();
        read.update(STATION, &RawValue::Int(DRYING));
        read.update(DRYING_PROGRESS, &RawValue::Int(7));
        telemetry.merge(&read, Instant::now(), None);
        assert!(telemetry.is_stale(DRYING_PROGRESS));
        assert_eq!(telemetry.drying_progress(), Some(60));
        report(&mut telemetry, Instant::now(), &[(DRYING_PROGRESS, 61)]);
        assert_eq!(telemetry.drying_progress(), Some(61));
    }

    #[test]
    fn a_drying_percentage_ends_with_its_station_cycle() {
        use dreame_model::enums::SelfWashBaseStatus;
        for next in [SelfWashBaseStatus::Idle, SelfWashBaseStatus::Washing] {
            let old = Instant::now() - Duration::from_secs(100);
            let mut telemetry = drying(old);
            report(&mut telemetry, Instant::now(), &[(STATION, next.code())]);
            assert_eq!(telemetry.drying_progress(), None);
            // The next cycle has no percentage until the robot sends one, and
            // a late message of the previous cycle does not supply it.
            report(&mut telemetry, Instant::now(), &[(STATION, DRYING)]);
            assert_eq!(telemetry.drying_progress(), None);
            report(&mut telemetry, old, &[(DRYING_PROGRESS, 60)]);
            assert_eq!(telemetry.drying_progress(), None);
            report(&mut telemetry, Instant::now(), &[(DRYING_PROGRESS, 0)]);
            assert_eq!(telemetry.drying_progress(), Some(0));
        }
    }

    #[test]
    fn a_drying_percentage_is_dropped_when_notifications_were_lost() {
        let mut telemetry = drying(Instant::now());
        // A short reconnection hides nothing worth dropping the value for.
        telemetry.notifications(false);
        assert_eq!(telemetry.drying_progress(), Some(60));
        telemetry.notifications(true);
        assert_eq!(telemetry.drying_progress(), Some(60));
        telemetry.notifications(false);
        telemetry.notifications_lost = Some(Instant::now() - ROBOT_MAX_AGE);
        assert_eq!(telemetry.drying_progress(), None);
        // Reconnecting does not bring the old value back; a new one does.
        telemetry.notifications(true);
        assert_eq!(telemetry.drying_progress(), None);
        report(&mut telemetry, Instant::now(), &[(DRYING_PROGRESS, 63)]);
        assert_eq!(telemetry.drying_progress(), Some(63));
    }

    // Mode 3 with the wash settings the robot packs into the same property.
    const SWEEP_THEN_MOP: i64 = 2563;

    fn report(telemetry: &mut Telemetry, at: Instant, values: &[(PropId, i64)]) {
        let mut status = Status::new(dreame_model::DecodeContext {
            mop_pad_lifting: true,
            ..Default::default()
        });
        for (id, value) in values {
            status.update(*id, &RawValue::Int(*value));
        }
        let changed: Vec<_> = values.iter().map(|(id, _)| *id).collect();
        telemetry.merge(&status, at, Some(&changed));
    }

    fn vacuuming(at: Instant) -> Telemetry {
        let mut telemetry = Telemetry::default();
        report(
            &mut telemetry,
            at,
            &[(STATE, 1), (MINUTES, 70), (TASK, 1), (MODE, SWEEP_THEN_MOP)],
        );
        report(&mut telemetry, at, &[(CLEANING_PROGRESS, 94)]);
        telemetry
    }

    #[test]
    fn vacuuming_at_94_percent_is_the_first_of_two_stages() {
        let telemetry = vacuuming(Instant::now());
        assert_eq!(telemetry.cleaning_progress(), Some(94));
        for path in [None, Some("sweep")] {
            assert_eq!(
                telemetry.cleaning_task(path),
                json!({"program":"sweepThenMop","activity":"sweep","stage":1,"stages":2,"stageDone":false})
            );
        }
        // The two sources disagree, so neither stage is claimed.
        assert!(telemetry.cleaning_task(Some("mop"))["stage"].is_null());
    }

    #[test]
    fn a_percentage_that_has_not_changed_for_minutes_is_still_the_percentage() {
        let start = Instant::now() - Duration::from_secs(400);
        let mut telemetry = vacuuming(start);
        assert_eq!(
            telemetry.cleaning_progress(),
            None,
            "the task itself is stale"
        );
        // Ordinary reads keep confirming the task. The push-only percent is not repeated.
        report(
            &mut telemetry,
            Instant::now(),
            &[
                (STATE, 1),
                (MINUTES, 71),
                (TASK, 1),
                (MODE, SWEEP_THEN_MOP | 0x10000),
            ],
        );
        assert_eq!(telemetry.cleaning_progress(), Some(94));
        // A pause, a trip to the station and a fault belong to the same task.
        for (state, task) in [(3, 6), (10, 1), (9, 1), (4, 6), (1, 1)] {
            report(
                &mut telemetry,
                Instant::now(),
                &[(STATE, state), (TASK, task)],
            );
            assert_eq!(telemetry.cleaning_progress(), Some(94), "state {state}");
            assert_eq!(telemetry.cleaning_task(None)["stage"], 1);
        }
        // Percentages may have been missed while notifications were not arriving.
        telemetry.notifications(false);
        assert_eq!(telemetry.cleaning_progress(), Some(94));
        telemetry.notifications_lost = Some(Instant::now() - ROBOT_MAX_AGE);
        assert_eq!(telemetry.cleaning_progress(), None);
        telemetry.notifications(true);
        assert_eq!(telemetry.cleaning_progress(), None);
    }

    // Recorded from an L20 on 2026-12-23: 100%, return, task 0 for 14 seconds
    // at the station, then a new task 1 whose time and area start from zero.
    #[test]
    fn the_robot_starts_the_mop_stage_as_a_second_task() {
        let now = Instant::now();
        let mut telemetry = vacuuming(now);
        report(&mut telemetry, now, &[(CLEANING_PROGRESS, 100)]);
        report(&mut telemetry, now, &[(STATE, 5)]);
        assert_eq!(telemetry.cleaning_progress(), Some(100));
        assert_eq!(telemetry.cleaning_task(Some("sweep"))["stage"], 1);
        report(&mut telemetry, now, &[(STATE, 6), (TASK, 0)]);
        assert_eq!(
            telemetry.cleaning_task(Some("sweep")),
            json!({"program":"sweepThenMop","activity":null,"stage":1,"stages":2,"stageDone":true})
        );
        let vacuum = telemetry.task_number();
        report(&mut telemetry, now, &[(MINUTES, 0), (TASK, 1)]);
        assert_ne!(telemetry.task_number(), vacuum);
        assert!(telemetry.nothing_cleaned_yet());
        report(&mut telemetry, now, &[(STATE, 9)]);
        assert!(telemetry.nothing_cleaned_yet(), "the pads are washed first");
        let mopping = json!({"program":"sweepThenMop","activity":"mop","stage":2,"stages":2,"stageDone":false});
        assert_eq!(telemetry.cleaning_progress(), None);
        assert_eq!(telemetry.cleaning_task(None), mopping);
        report(&mut telemetry, now, &[(STATE, 7)]);
        assert!(!telemetry.nothing_cleaned_yet());
        report(&mut telemetry, now, &[(CLEANING_PROGRESS, 3)]);
        assert_eq!(telemetry.cleaning_progress(), Some(3));
        assert_eq!(telemetry.cleaning_task(Some("mop")), mopping);
        // The program is over with its second task; nothing more is announced.
        report(&mut telemetry, now, &[(CLEANING_PROGRESS, 100)]);
        report(&mut telemetry, now, &[(STATE, 6), (TASK, 0)]);
        assert!(telemetry.cleaning_task(Some("mop")).is_null());
        assert!(!telemetry.nothing_cleaned_yet());
    }

    const SHORTCUT: (PropId, i64) = (PropId::new(4, 58), 5);

    fn shortcut(at: Instant, modes: &[&'static str], mode: i64) -> Telemetry {
        let mut telemetry = Telemetry::default();
        report(&mut telemetry, at, &[(STATE, 6), (TASK, 0)]);
        report(
            &mut telemetry,
            at,
            &[(STATE, 97), (TASK, 3), (MODE, mode), (MINUTES, 0), SHORTCUT],
        );
        let modes = modes.iter().copied().map(Some).collect();
        telemetry.learn_shortcut(ShortcutPlan { id: 32, modes });
        telemetry
    }

    fn next_task(telemetry: &mut Telemetry, at: Instant, mode: i64) {
        report(telemetry, at, &[(CLEANING_PROGRESS, 100)]);
        report(telemetry, at, &[(STATE, 6), (TASK, 0)]);
        report(
            telemetry,
            at,
            &[(STATE, 97), (MINUTES, 0), (TASK, 3), (MODE, mode)],
        );
    }

    // An L20 on 2026-12-27: state 97 and the mode of the stage in both tasks, and 100% while the mop
    // stage was still ahead. The rest between the tasks is the one recorded above.
    #[test]
    fn a_shortcut_names_its_stage_and_waits_for_the_next_one() {
        let now = Instant::now();
        let mut telemetry = shortcut(now, &["sweep", "mop"], 2562);
        let view = |stage: i64, activity: Option<&str>, done: bool| json!({"program":"shortcut","activity":activity,"stage":stage,"stages":2,"stageDone":done,"stageActivities":["sweep","mop"]});
        assert_eq!(telemetry.cleaning_task(None), view(1, Some("sweep"), false));
        report(&mut telemetry, now, &[(CLEANING_PROGRESS, 100)]);
        report(&mut telemetry, now, &[(STATE, 5)]);
        assert_eq!(telemetry.cleaning_task(None), view(1, Some("sweep"), false));
        report(&mut telemetry, now, &[(STATE, 6), (TASK, 0)]);
        assert_eq!(telemetry.cleaning_task(None), view(1, None, true));
        report(
            &mut telemetry,
            now,
            &[(STATE, 97), (MINUTES, 0), (TASK, 3), (MODE, 2561)],
        );
        assert_eq!(telemetry.cleaning_progress(), None);
        assert_eq!(telemetry.cleaning_task(None), view(2, Some("mop"), false));
        report(&mut telemetry, now, &[(CLEANING_PROGRESS, 100)]);
        report(&mut telemetry, now, &[(STATE, 6), (TASK, 0)]);
        assert!(telemetry.cleaning_task(None).is_null());
    }

    #[test]
    fn stages_with_the_same_mode_are_counted_and_otherwise_not_guessed() {
        let now = Instant::now();
        let stage = |telemetry: &Telemetry| telemetry.cleaning_task(None)["stage"].clone();
        let mut telemetry = shortcut(now, &["sweep", "mop", "mop"], 2562);
        assert_eq!(stage(&telemetry), 1);
        next_task(&mut telemetry, now, 2561);
        assert_eq!(stage(&telemetry), 2);
        next_task(&mut telemetry, now, 2561);
        assert_eq!(stage(&telemetry), 3);
        // The end of a task that fell between two readings is still a new stage.
        let mut quick = shortcut(now, &["mop", "mop"], 2561);
        report(&mut quick, now, &[(MINUTES, 9), (CLEANING_PROGRESS, 100)]);
        report(&mut quick, now, &[(MINUTES, 0)]);
        assert_eq!(stage(&quick), 2);
        // The engine started in the middle: the number of stages is known, the present one is not.
        let mut joined = Telemetry::default();
        report(
            &mut joined,
            now,
            &[(STATE, 97), (TASK, 3), (MODE, 2561), SHORTCUT],
        );
        assert!(joined.cleaning_task(None)["stages"].is_null());
        let modes = vec![Some("mop"), Some("mop")];
        joined.learn_shortcut(ShortcutPlan { id: 32, modes });
        let task = joined.cleaning_task(None);
        assert!(task["stage"].is_null() && task["stages"] == 2);
    }

    #[test]
    fn a_stopped_shortcut_announces_no_next_stage() {
        let now = Instant::now();
        let mut telemetry = shortcut(now, &["mop", "mop"], 2561);
        report(&mut telemetry, now, &[(CLEANING_PROGRESS, 40)]);
        report(&mut telemetry, now, &[(STATE, 6), (TASK, 0)]);
        assert!(telemetry.cleaning_task(None).is_null());
        report(&mut telemetry, now, &[(STATE, 97), (MINUTES, 0), (TASK, 3)]);
        assert!(telemetry.cleaning_task(None)["stages"].is_null());
    }

    #[test]
    fn a_boundary_between_two_reads_still_starts_the_second_stage() {
        let now = Instant::now();
        let mut telemetry = vacuuming(now);
        report(&mut telemetry, now, &[(CLEANING_PROGRESS, 100)]);
        report(&mut telemetry, now, &[(MINUTES, 0), (TASK, 1)]);
        assert_eq!(telemetry.cleaning_progress(), None);
        assert_eq!(telemetry.cleaning_task(None)["stage"], 2);
    }

    #[test]
    fn a_cancelled_vacuum_stage_announces_nothing_and_a_new_run_starts_at_the_first_stage() {
        let now = Instant::now();
        let mut telemetry = vacuuming(now);
        report(&mut telemetry, now, &[(STATE, 6), (TASK, 0)]);
        assert!(telemetry.cleaning_task(None).is_null());
        report(&mut telemetry, now, &[(STATE, 1), (MINUTES, 0), (TASK, 1)]);
        assert_eq!(telemetry.cleaning_task(None)["stage"], 1);
        // Without a floor activity or a path the stage stays unknown.
        let mut joined = Telemetry::default();
        report(
            &mut joined,
            now,
            &[(STATE, 9), (TASK, 1), (MODE, SWEEP_THEN_MOP)],
        );
        let task = joined.cleaning_task(None);
        assert_eq!(
            (&task["program"], &task["stages"]),
            (&json!("sweepThenMop"), &json!(2))
        );
        assert!(task["stage"].is_null() && task["activity"].is_null());
        assert_eq!(joined.cleaning_task(Some("mop"))["stage"], 2);
    }

    #[test]
    fn the_general_mode_names_the_program_only_when_it_is_the_one_running() {
        let now = Instant::now();
        let task = |values: &[(PropId, i64)]| {
            let mut telemetry = Telemetry::default();
            report(&mut telemetry, now, values);
            telemetry.cleaning_task(None)
        };
        let single = task(&[(STATE, 7), (TASK, 1), (MODE, 1)]);
        assert_eq!(
            (&single["program"], &single["stage"], &single["stages"]),
            (&json!("mop"), &json!(1), &json!(1))
        );
        let contradicted = task(&[(STATE, 7), (TASK, 1), (MODE, 2)]);
        assert!(contradicted["program"].is_null() && contradicted["stages"].is_null());
        assert_eq!(contradicted["activity"], "mop");
        let (task_type, customized) = (PropId::new(4, 58), crate::commands::CUSTOMIZED_CLEANING);
        for (program, extra) in [
            ("shortcut", (task_type, 5)),
            ("schedule", (task_type, 7)),
            ("customized", (customized, 1)),
        ] {
            let special = task(&[(STATE, 1), (TASK, 1), (MODE, SWEEP_THEN_MOP), extra]);
            assert_eq!(special["program"], program);
            assert!(special["stage"].is_null() && special["stages"].is_null());
        }
    }

    #[test]
    fn extended_settings_and_ai_dependencies_never_use_cloud_cache() {
        let mut telemetry = Telemetry::default();
        let ids = [
            device_settings::ADVANCED_CLEANING_SETTINGS,
            &[
                device_settings::AI_OBSTACLE,
                crate::commands::WATER_TANK,
                crate::commands::DRAINAGE_STATUS,
                crate::commands::CUSTOMIZED_CLEANING,
                crate::commands::MODE,
                crate::commands::ROUTE,
            ],
        ]
        .concat();
        let now = Instant::now();
        let cache: Vec<_> = ids
            .iter()
            .copied()
            .map(|id| CachedProp {
                id,
                value: RawValue::Int(0),
                updated_ms: Some(crate::timestamp() as i64),
            })
            .collect();
        telemetry.merge_cache(&cache, now);
        for id in ids {
            assert!(telemetry.is_stale(id));
            assert!(!telemetry.status.raw.contains_key(&id));
        }
    }

    #[test]
    fn an_old_cloud_cache_entry_cannot_overwrite_a_fresh_setting() {
        let key = crate::commands::WETNESS;
        let mut telemetry = Telemetry::default();
        let mut report = Status::default();
        report.update(key, &RawValue::Int(24));
        telemetry.merge(&report, Instant::now(), None);
        for updated_ms in [None, Some(crate::timestamp() as i64 - 60_000)] {
            telemetry.merge_cache(
                &[CachedProp {
                    id: key,
                    value: RawValue::Int(12),
                    updated_ms,
                }],
                Instant::now(),
            );
            assert_eq!(telemetry.status.wetness, Some(24));
        }
    }
}
