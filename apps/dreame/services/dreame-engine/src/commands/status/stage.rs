//! What the robot is doing now, as it reports it. The model decides only which fault codes are shown.

use super::*;

pub(in crate::commands) const STATE: PropId = PropId::new(2, 1);
pub(crate) const SUCTION: PropId = PropId::new(4, 4);
pub(in crate::commands) const WATER: PropId = PropId::new(4, 5);
pub(crate) const MODE: PropId = PropId::new(4, 23);
pub(crate) const ROUTE: PropId = PropId::new(4, 50);
pub(crate) const GENIUS_MODE: PropId = PropId::new(28, 5);
pub(in crate::commands) const STATION: PropId = PropId::new(4, 25);
// Drainage status is independent of pad-washing status (Tasshack 4:60).
pub(crate) const DRAINAGE_STATUS: PropId = PropId::new(4, 60);
pub(crate) const DRYING_PROGRESS: PropId = PropId::new(4, 64);
pub(crate) const WATER_TANK: PropId = PropId::new(4, 6);
pub(super) const MOP_IN_STATION: PropId = PropId::new(4, 52);
pub(super) const MOP_PAD_INSTALLED: PropId = PropId::new(4, 53);
pub(crate) const DUST_COLLECTION: PropId = PropId::new(15, 3);
pub(crate) const AUTO_EMPTY_STATUS: PropId = PropId::new(15, 5);
pub(in crate::commands) const STATION_READINESS: &[PropId] = &[
    WATER_TANK,
    MOP_IN_STATION,
    MOP_PAD_INSTALLED,
    DUST_COLLECTION,
    AUTO_EMPTY_STATUS,
];
pub(in crate::commands) const TASK: PropId = PropId::new(4, 7);
pub(in crate::commands) const CLEANING_PAUSED: PropId = PropId::new(4, 17);
pub(in crate::commands) const CHARGING: PropId = PropId::new(3, 2);
pub(in crate::commands) const ACTIVITY: &[PropId] =
    &[STATE, TASK, CLEANING_PAUSED, CHARGING, STATION];
pub(crate) const WETNESS: PropId = PropId::new(28, 1);

// These maintenance cycles are not cleaning jobs or mop washing. A robot
// may keep reporting charging or an idle wash base during drainage; the
// task/state and, where reported, drainage status take precedence.
pub(in crate::commands) fn maintenance_activity(s: &Status) -> Option<&'static str> {
    if matches!(
        s.state.and_then(|v| v.known()),
        Some(State::Draining | State::AutoWaterDraining | State::ReturningToDrain)
    ) || s.raw.get(&DRAINAGE_STATUS).and_then(RawValue::as_i64) == Some(1)
        || s.station.self_wash_base.and_then(|v| v.known())
            == Some(SelfWashBaseStatus::ReturningToDrain)
    {
        Some("stationDrainingWater")
    } else if s.state.and_then(|v| v.known()) == Some(State::StationCleaning)
        || s.task_status.and_then(|v| v.known()) == Some(TaskStatus::StationCleaning)
    {
        Some("stationCleaningWashboard")
    } else {
        None
    }
}

pub fn phase(s: &Status) -> &'static str {
    use dreame::phase::Phase;
    let state = s.state.and_then(|value| value.known());
    if maintenance_activity(s).is_some()
        || washing_paused(s)
        || matches!(
            station_state(s),
            Some(
                SelfWashBaseStatus::Washing
                    | SelfWashBaseStatus::Drying
                    | SelfWashBaseStatus::CleanAddWater
            )
        )
    {
        return "stationBusy";
    }
    match dreame::phase::phase(s) {
        Phase::Idle if state == Some(State::Idle) => "idle",
        // The library counts a running shortcut as idle. The robot reports this one state for all of
        // its cleaning, so only the task can say that it is paused.
        Phase::Idle if state == Some(State::Shortcut) => {
            if task_paused(s) {
                "paused"
            } else {
                "cleaning"
            }
        }
        Phase::Docked => "docked",
        Phase::Paused if state == Some(State::WashingPaused) => "stationBusy",
        Phase::Paused => "paused",
        Phase::Returning => "returning",
        Phase::Cleaning => "cleaning",
        Phase::Error => "error",
        Phase::AtStation => "stationBusy",
        _ => "unknown",
    }
}

/// What a person can do next with the job that the robot has now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum JobControl {
    Pause,
    Resume,
}

impl JobControl {
    pub(crate) fn key(self) -> &'static str {
        match self {
            Self::Pause => "pause",
            Self::Resume => "resume",
        }
    }
}

/// A job can be paused and continued for as long as it lasts: on the floor, on the way to the station, and
/// while the station empties the dust. A wash of the pads can be paused also when the robot reports no task,
/// which is what it does between the two stages of a program. `None`: there is nothing to pause, or the robot
/// reports a fault that has to be cleared first.
pub(crate) fn job_control(s: &Status) -> Option<JobControl> {
    use JobControl::{Pause, Resume};
    match phase(s) {
        "cleaning" => return Some(Pause),
        "paused" => return Some(Resume),
        "error" => return None,
        // A wash that was asked for during a pause is what runs now, although the task is still paused.
        _ if washing(s) => return Some(Pause),
        _ if washing_paused(s) => return Some(Resume),
        _ if !cleaning_job(s) => return None,
        _ => {}
    }
    // A robot that sleeps in the middle of a job, or that charges to go on with it later, waits.
    let waits = match phase(s) {
        "idle" => true,
        "docked" => cleaning_paused(s),
        _ => false,
    };
    Some(if waits || task_paused(s) {
        Resume
    } else {
        Pause
    })
}

pub(super) fn cleaning_paused(s: &Status) -> bool {
    s.raw
        .get(&CLEANING_PAUSED)
        .is_some_and(|value| matches!(value, RawValue::Bool(true)) || value.as_i64() == Some(1))
}

/// The station washes the pads now, or takes in water for it.
pub(in crate::commands) fn washing(s: &Status) -> bool {
    matches!(
        station_state(s),
        Some(SelfWashBaseStatus::Washing | SelfWashBaseStatus::CleanAddWater)
    )
}

fn task_paused(s: &Status) -> bool {
    s.task_status
        .and_then(|value| value.known())
        .is_some_and(|task| {
            matches!(
                task,
                TaskStatus::AutoCleaningPaused
                    | TaskStatus::ZoneCleaningPaused
                    | TaskStatus::SegmentCleaningPaused
                    | TaskStatus::SpotCleaningPaused
                    | TaskStatus::MoppingPaused
                    | TaskStatus::SegmentMoppingPaused
                    | TaskStatus::ZoneMoppingPaused
                    | TaskStatus::AutoMoppingPaused
            )
        })
}

pub(in crate::commands) fn station_state(s: &Status) -> Option<SelfWashBaseStatus> {
    let station = s.station.self_wash_base.and_then(|value| value.known());
    if station.is_some_and(|value| value != SelfWashBaseStatus::Idle) {
        return station;
    }
    match s.state.and_then(|value| value.known()) {
        Some(State::Washing) => Some(SelfWashBaseStatus::Washing),
        Some(State::Drying) => Some(SelfWashBaseStatus::Drying),
        Some(State::WashingPaused) => Some(SelfWashBaseStatus::Paused),
        Some(State::CleanAddWater) => Some(SelfWashBaseStatus::CleanAddWater),
        _ => station,
    }
}

pub(crate) fn drying_progress(s: &Status) -> Option<i64> {
    // Only an explicit station drying observation qualifies. No synthetic
    // progress or inferred duration for the intelligent/quiet drying modes.
    if s.station.self_wash_base.and_then(|value| value.known()) != Some(SelfWashBaseStatus::Drying)
    {
        return None;
    }
    match s.raw.get(&DRYING_PROGRESS)? {
        RawValue::Int(value @ 0..=100) => Some(*value),
        _ => None,
    }
}

pub(in crate::commands) fn washing_paused(s: &Status) -> bool {
    match station_state(s) {
        Some(SelfWashBaseStatus::Paused) => true,
        Some(
            SelfWashBaseStatus::Washing
            | SelfWashBaseStatus::Drying
            | SelfWashBaseStatus::CleanAddWater,
        ) => false,
        _ => washing_paused_in_task(s),
    }
}

/// The task itself says that its wash is paused.
pub(in crate::commands) fn washing_paused_in_task(s: &Status) -> bool {
    s.task_status
        .and_then(|value| value.known())
        .is_some_and(|value| {
            matches!(
                value,
                TaskStatus::AutoCleaningWashingPaused
                    | TaskStatus::AreaCleaningWashingPaused
                    | TaskStatus::CustomCleaningWashingPaused
            )
        })
}

pub(in crate::commands) fn active_work(s: &Status) -> bool {
    matches!(
        phase(s),
        "cleaning" | "paused" | "returning" | "stationBusy"
    ) || s.task_status.is_some_and(|task| task.code() > 0)
        || cleaning_paused(s)
}

pub(crate) fn cleaning_job(s: &Status) -> bool {
    if maintenance_activity(s).is_some() {
        return false;
    }
    matches!(phase(s), "cleaning" | "paused")
        || s.task_status
            .and_then(|value| value.known())
            .is_some_and(|task| {
                matches!(
                    task,
                    TaskStatus::AutoCleaning
                        | TaskStatus::ZoneCleaning
                        | TaskStatus::SegmentCleaning
                        | TaskStatus::SpotCleaning
                        | TaskStatus::AutoCleaningPaused
                        | TaskStatus::ZoneCleaningPaused
                        | TaskStatus::SegmentCleaningPaused
                        | TaskStatus::SpotCleaningPaused
                        | TaskStatus::MoppingPaused
                        | TaskStatus::SegmentMoppingPaused
                        | TaskStatus::ZoneMoppingPaused
                        | TaskStatus::AutoMoppingPaused
                        | TaskStatus::AutoDockingPaused
                        | TaskStatus::SegmentDockingPaused
                        | TaskStatus::ZoneDockingPaused
                        | TaskStatus::AutoCleaningWashingPaused
                        | TaskStatus::AreaCleaningWashingPaused
                        | TaskStatus::CustomCleaningWashingPaused
                        | TaskStatus::ReturningInstallMop
                        | TaskStatus::ReturningRemoveMop
                )
            })
}

/// Only the robot's task status identifies the cleaning scope. A generic
/// cleaning/paused state (or an empty room list) does not mean whole-home.
pub(crate) fn cleaning_scope(s: &Status) -> Option<&'static str> {
    if !cleaning_job(s) {
        return None;
    }
    task_scope(s.task_status?.code())
}

pub(crate) fn task_scope(code: i64) -> Option<&'static str> {
    match TaskStatus::from_code(code)? {
        TaskStatus::AutoCleaning
        | TaskStatus::AutoCleaningPaused
        | TaskStatus::AutoMoppingPaused
        | TaskStatus::AutoDockingPaused
        | TaskStatus::AutoCleaningWashingPaused => Some("all"),
        TaskStatus::SegmentCleaning
        | TaskStatus::SegmentCleaningPaused
        | TaskStatus::SegmentMoppingPaused
        | TaskStatus::SegmentDockingPaused
        | TaskStatus::CustomCleaningWashingPaused => Some("rooms"),
        TaskStatus::ZoneCleaning
        | TaskStatus::ZoneCleaningPaused
        | TaskStatus::ZoneMoppingPaused
        | TaskStatus::ZoneDockingPaused
        | TaskStatus::AreaCleaningWashingPaused => Some("zone"),
        _ => None,
    }
}

/// What the robot says it is doing on the floor. Trips to the station, pauses
/// and faults are not an answer.
pub(crate) fn floor_activity(state: i64) -> Option<&'static str> {
    match State::from_code(state)? {
        State::Sweeping => Some("sweep"),
        State::Mopping => Some("mop"),
        State::SweepingAndMopping => Some("both"),
        _ => None,
    }
}

/// The program that is running. The general cleaning mode describes it only
/// when no shortcut, schedule, CleanGenius or per-room settings replace it.
pub(crate) fn cleaning_program(s: &Status) -> Option<&'static str> {
    match s.task_type.and_then(|value| value.known()) {
        Some(TaskType::Shortcut | TaskType::ShortcutPaused) => return Some("shortcut"),
        Some(TaskType::Scheduled | TaskType::ScheduledPaused) => return Some("schedule"),
        _ => {}
    }
    if genius(s).is_some_and(|level| level > 0) {
        return Some("cleanGenius");
    }
    let customized = s.raw.get(&CUSTOMIZED_CLEANING).and_then(RawValue::as_i64) == Some(1);
    if customized && cleaning_scope(s) != Some("zone") {
        return Some("customized");
    }
    mode(s).map(mode_key)
}

pub(in crate::commands) fn free_for_work(s: &Status) -> bool {
    matches!(phase(s), "idle" | "docked") && !active_work(s)
}

pub(in crate::commands) fn docked_only_drying(s: &Status) -> bool {
    maintenance_activity(s).is_none()
        && station_state(s) == Some(SelfWashBaseStatus::Drying)
        && s.charging.and_then(|v| v.known()).is_some_and(|value| {
            matches!(
                value,
                ChargingStatus::Charging | ChargingStatus::ChargingCompleted
            )
        })
        && s.task_status.and_then(|v| v.known()) == Some(TaskStatus::Completed)
        && !cleaning_job(s)
        && s.raw.get(&CLEANING_PAUSED).is_some_and(|value| {
            matches!(value, RawValue::Bool(false)) || value.as_i64() == Some(0)
        })
}

pub(in crate::commands) fn can_cancel(s: &Status) -> bool {
    active_work(s)
        && maintenance_activity(s).is_none()
        && !s
            .state
            .and_then(|value| value.known())
            .is_some_and(|state| {
                matches!(
                    state,
                    State::Draining
                        | State::AutoWaterDraining
                        | State::StationReset
                        | State::WaterCheck
                )
            })
}

pub(super) fn at_dock(s: &Status) -> bool {
    s.charging
        .and_then(|value| value.known())
        .is_some_and(|value| {
            matches!(
                value,
                ChargingStatus::Charging | ChargingStatus::ChargingCompleted
            )
        })
        || s.state
            .and_then(|value| value.known())
            .is_some_and(|value| {
                matches!(
                    value,
                    State::Charging
                        | State::ChargingCompleted
                        | State::SmartCharging
                        | State::Washing
                        | State::Drying
                )
            })
        || matches!(
            station_state(s),
            Some(
                SelfWashBaseStatus::Washing
                    | SelfWashBaseStatus::Drying
                    | SelfWashBaseStatus::CleanAddWater
            )
        )
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub(super) struct FaultAlert {
    pub(super) code: i64,
    pub(super) meaning: i64,
}

pub(super) fn visible_faults(
    status: &Status,
    model: &str,
    self_wash_base: bool,
) -> Vec<FaultAlert> {
    // Upstream 1.8.0 distinguishes a normal post-job 68 from State::Error.
    // HomeHub also has station-capability evidence outside Status.ctx, and applies
    // the same rule to both 2.2 and 4.18 while preserving legacy fault filtering.
    let in_error = status.state.is_some_and(|state| state.is(State::Error));
    let filter = FaultFilter {
        legacy_warnings: status.ctx.legacy_warnings
            || matches!(l20_variant(model), Some(variant) if variant != "r2253"),
        charging: status
            .charging
            .is_some_and(|value| value.is(ChargingStatus::Charging)),
        self_wash_base: self_wash_base && !in_error,
        ..FaultFilter::default()
    };
    let visible = |code| {
        let meaning = Faults { codes: vec![code] }.active(&filter).first()?.code();
        Some(FaultAlert { code, meaning })
    };
    let mut seen = HashSet::new();
    let mut faults: Vec<_> = status
        .faults
        .iter()
        .flat_map(|faults| faults.codes.iter().copied())
        .filter(|code| *code > 0 && seen.insert(*code))
        .filter_map(visible)
        .collect();
    let primary = status
        .error
        .map(|error| error.code())
        .filter(|code| *code > 0);
    if let Some(code) = primary {
        // An explicit primary failure can be unrelated to the warning list.
        // Keep routine post-cleaning notices secondary.
        if (faults.is_empty() || in_error || !matches!(code, 68 | 114))
            && !faults.iter().any(|fault| fault.code == code)
        {
            faults.extend(visible(code));
        }
    }
    faults
}
