use super::fresh;
use crate::{device_settings, maintenance};
use dreame::Robot;
use dreame_cloud::{PropId, RawValue};
use dreame_model::codec::auto_switch::{AutoSwitchSettings, keys};
use dreame_model::codec::faults::{FaultFilter, Faults};
use dreame_model::enums::{
    ChargingStatus, CleanWaterTankStatus, CleaningMode, CodeEnum, DetergentStatus,
    DirtyWaterTankStatus, DustBagStatus, SelfWashBaseStatus, State, TaskStatus, TaskType,
    WaterVolume,
};
use dreame_model::{Command, Feature, Status, commands as wire};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) const STATE: PropId = PropId::new(2, 1);
pub(crate) const SUCTION: PropId = PropId::new(4, 4);
pub(super) const WATER: PropId = PropId::new(4, 5);
pub(crate) const MODE: PropId = PropId::new(4, 23);
pub(crate) const ROUTE: PropId = PropId::new(4, 50);
pub(crate) const GENIUS_MODE: PropId = PropId::new(28, 5);
pub(super) const STATION: PropId = PropId::new(4, 25);
// Drainage status is independent of pad-washing status (Tasshack 4:60).
pub(crate) const DRAINAGE_STATUS: PropId = PropId::new(4, 60);
pub(crate) const DRYING_PROGRESS: PropId = PropId::new(4, 64);
pub(crate) const WATER_TANK: PropId = PropId::new(4, 6);
const MOP_IN_STATION: PropId = PropId::new(4, 52);
const MOP_PAD_INSTALLED: PropId = PropId::new(4, 53);
pub(crate) const DUST_COLLECTION: PropId = PropId::new(15, 3);
pub(crate) const AUTO_EMPTY_STATUS: PropId = PropId::new(15, 5);
pub(super) const STATION_READINESS: &[PropId] = &[
    WATER_TANK,
    MOP_IN_STATION,
    MOP_PAD_INSTALLED,
    DUST_COLLECTION,
    AUTO_EMPTY_STATUS,
];
pub(super) const TASK: PropId = PropId::new(4, 7);
pub(super) const CLEANING_PAUSED: PropId = PropId::new(4, 17);
pub(super) const CHARGING: PropId = PropId::new(3, 2);
pub(super) const ACTIVITY: &[PropId] = &[STATE, TASK, CLEANING_PAUSED, CHARGING, STATION];
pub(crate) const WETNESS: PropId = PropId::new(28, 1);

// These maintenance cycles are not cleaning jobs or mop washing. A robot
// may keep reporting charging or an idle wash base during drainage; the
// task/state and, where reported, drainage status take precedence.
pub(super) fn maintenance_activity(s: &Status) -> Option<&'static str> {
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

fn cleaning_paused(s: &Status) -> bool {
    s.raw
        .get(&CLEANING_PAUSED)
        .is_some_and(|value| matches!(value, RawValue::Bool(true)) || value.as_i64() == Some(1))
}

/// The station washes the pads now, or takes in water for it.
pub(super) fn washing(s: &Status) -> bool {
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

pub(super) fn station_state(s: &Status) -> Option<SelfWashBaseStatus> {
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

pub(super) fn washing_paused(s: &Status) -> bool {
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
pub(super) fn washing_paused_in_task(s: &Status) -> bool {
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

pub(super) fn active_work(s: &Status) -> bool {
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

pub(super) fn free_for_work(s: &Status) -> bool {
    matches!(phase(s), "idle" | "docked") && !active_work(s)
}

pub(super) fn docked_only_drying(s: &Status) -> bool {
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

pub(super) fn can_cancel(s: &Status) -> bool {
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

fn at_dock(s: &Status) -> bool {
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

pub(super) fn mode(s: &Status) -> Option<CleaningMode> {
    s.cleaning_mode?.logical(s.ctx.polarity).known()
}

pub(super) fn water_level(s: &Status) -> Option<WaterVolume> {
    if s.ctx.self_wash_base {
        let group = s.cleaning_mode?;
        WaterVolume::from_code(i64::from(group.hi))
    } else {
        s.water_volume?.known()
    }
}

pub(super) fn water_write(status: &Status, value: WaterVolume) -> anyhow::Result<Command> {
    anyhow::ensure!(water_level(status).is_some(), "water unavailable");
    if !status.ctx.self_wash_base {
        return Ok(wire::set_water_volume(value));
    }
    let group = status
        .cleaning_mode
        .ok_or_else(|| anyhow::anyhow!("unreported cleaning settings"))?;
    let settings = status.settings.as_ref();
    anyhow::ensure!(
        !settings.is_some_and(
            |s| s.get(keys::MOP_EFFECT_SWITCH) == Some(0) && s.get("MopEffectState").is_some()
        ),
        "linked legacy water controls"
    );
    anyhow::ensure!(
        value != WaterVolume::High
            || group.mid <= 15
            || settings.is_some_and(|s| s.get(keys::BACK_WASH_TYPE) == Some(2)),
        "linked wash frequency"
    );
    let updated = (group.raw & !(0xff << 16)) | (value.code() << 16);
    Ok(Command::write(MODE, RawValue::Int(updated)))
}

pub fn route_probe(s: &Status) -> Value {
    let value = |key| s.settings.as_ref().and_then(|settings| settings.get(key));
    let mut probe = json!({
        "cleanRoute": value(keys::CLEAN_ROUTE), "cleanType": value(keys::CLEAN_TYPE),
        "mopEffectSwitch": value(keys::MOP_EFFECT_SWITCH), "mopEffectState": value("MopEffectState"),
        "cleaningModeGroup": s.cleaning_mode.map(|group| group.raw),
        "waterVolume": s.water_volume.map(|water| water.code()), "wetness": s.wetness,
        "suctionMax": value("SuctionMax"), "backWashType": value(keys::BACK_WASH_TYPE),
        "washInterval": s.cleaning_mode.map(|group| group.mid),
        "aiObstacleMask": device_settings::ai_obstacle_mask(s),
    });
    for (field, value) in device_settings::advanced_level_probe(s) {
        probe[field] = json!(value);
    }
    probe
}

pub async fn read_hardware_probe(robot: &Robot) -> anyhow::Result<Value> {
    // Read the optional extension independently and with a short timeout so
    // older firmware can still return the baseline diagnostic.
    let baseline = [
        STATE,
        MODE,
        ROUTE,
        WATER,
        WETNESS,
        SUCTION,
        PropId::new(3, 1),
    ];
    let ids = [
        &[device_settings::AI_OBSTACLE][..],
        device_settings::ADVANCED_CLEANING_SETTINGS,
    ]
    .concat();
    let (status, optional) = tokio::join!(
        fresh(robot, &baseline),
        tokio::time::timeout(std::time::Duration::from_secs(3), fresh(robot, &ids))
    );
    let mut status = status?;
    if let Ok(Ok(report)) = optional {
        for (id, value) in report.raw {
            status.update(id, &value);
        }
    }
    anyhow::ensure!(status.state.is_some(), "robot state unreadable");
    Ok(json!({
        "phase": phase(&status), "battery": status.battery,
        "mode": mode(&status).map(mode_key), "cleanGenius": genius(&status),
        "suction": status.raw.get(&SUCTION).and_then(RawValue::as_i64),
        "routeProbe": route_probe(&status),
    }))
}

/// The mode that the robot reports, under the name that the page uses.
pub(crate) fn reported_mode(s: &Status) -> Option<&'static str> {
    mode(s).map(mode_key)
}

pub(super) fn mode_key(mode: CleaningMode) -> &'static str {
    match mode {
        CleaningMode::Sweeping => "sweep",
        CleaningMode::Mopping => "mop",
        CleaningMode::SweepingAndMopping => "both",
        CleaningMode::MoppingAfterSweeping => "sweepThenMop",
    }
}

fn l20_variant(model: &str) -> Option<&str> {
    match model.strip_prefix("dreame.vacuum.")? {
        variant @ ("r2253" | "r2253b" | "r2253c" | "r2253d" | "r2253m" | "r2253t" | "r2253u"
        | "r2253w") => Some(variant),
        _ => None,
    }
}

fn supports_wetness(model: &str, firmware: &str, discovered: bool) -> bool {
    // Tasshack's DEVICE_INFO lists numeric wetness on these L20 variants from
    // builds 1617/1618. The pinned discovery table does not list those models.
    let listed = l20_variant(model).is_some_and(|variant| {
        let first_build = if variant == "r2253" { 1617 } else { 1618 };
        firmware
            .rsplit_once('_')
            .and_then(|(_, build)| build.parse::<u32>().ok())
            .is_some_and(|build| build >= first_build)
    });
    discovered || listed
}

fn supported_wetness(model: &str, firmware: &str, discovered: bool, status: &Status) -> Option<u8> {
    let level = u8::try_from(status.wetness?).ok()?;
    (supports_wetness(model, firmware, discovered) && (1..=32).contains(&level)).then_some(level)
}

pub(crate) fn robot_supports_wetness(robot: &Robot) -> bool {
    let device = &robot.cloud_link().device;
    supports_wetness(
        &device.model,
        &device.firmware,
        robot.has(Feature::Wetness) == Some(true),
    )
}

pub(crate) fn wetness_level(robot: &Robot, status: &Status) -> Option<u8> {
    let device = &robot.cloud_link().device;
    supported_wetness(
        &device.model,
        &device.firmware,
        robot.has(Feature::Wetness) == Some(true),
        status,
    )
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
struct FaultAlert {
    code: i64,
    meaning: i64,
}

fn visible_faults(status: &Status, model: &str, self_wash_base: bool) -> Vec<FaultAlert> {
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

pub(super) fn modes(robot: &Robot, status: &Status) -> Vec<CleaningMode> {
    supported_modes(
        &robot.cloud_link().device.model,
        robot
            .capabilities()
            .is_some_and(|c| c.has_flag("MOPPING_AFTER_SWEEPING")),
        status,
    )
}

fn supported_modes(model: &str, discovered_sequence: bool, status: &Status) -> Vec<CleaningMode> {
    if mode(status).is_none() || !status.ctx.self_wash_base {
        return vec![];
    }
    let mut modes = vec![CleaningMode::Sweeping, CleaningMode::Mopping];
    if status.ctx.mop_pad_lifting {
        modes.push(CleaningMode::SweepingAndMopping);
        // The pinned Dreame Control table omits R2253. Tasshack's public model
        // table declares MOPPING_AFTER_SWEEPING from build 1 for these variants.
        let listed_l20 = l20_variant(model).is_some();
        if discovered_sequence
            || listed_l20
            || mode(status) == Some(CleaningMode::MoppingAfterSweeping)
        {
            modes.push(CleaningMode::MoppingAfterSweeping);
        }
    }
    modes
}

pub(super) struct RouteOptions {
    pub(super) property_key: &'static str,
    pub(super) options: &'static [(&'static str, i64)],
    pub(super) current: i64,
}

const VACUUM_ROUTES: &[(&str, i64)] = &[("standard", 1), ("quick", 4)];

fn clean_route_value(settings: &AutoSwitchSettings) -> Option<i64> {
    if settings.other.contains_key(keys::CLEAN_ROUTE) {
        return None;
    }
    settings
        .get(keys::CLEAN_ROUTE)
        .filter(|v| (1..=4).contains(v))
}

pub(crate) fn vacuum_routes(s: &Status) -> Vec<&'static str> {
    if mode(s).is_some() && s.settings.as_ref().and_then(clean_route_value).is_some() {
        VACUUM_ROUTES.iter().map(|(key, _)| *key).collect()
    } else {
        Vec::new()
    }
}

pub(super) fn route_options(s: &Status) -> Option<RouteOptions> {
    let settings = s.settings.as_ref()?;
    let mode = mode(s)?;
    // CleanRoute applies to vacuuming as well as mopping. In vacuum and
    // simultaneous mode only Standard (1) and Quick (4) are offered.
    // Do not infer support from the model name or from legacy CleanType.
    if let Some(current) = clean_route_value(settings) {
        let options: &[_] = if matches!(
            mode,
            CleaningMode::Mopping | CleaningMode::MoppingAfterSweeping
        ) {
            &[("standard", 1), ("intensive", 2), ("slow", 3), ("quick", 4)]
        } else {
            VACUUM_ROUTES
        };
        return Some(RouteOptions {
            property_key: keys::CLEAN_ROUTE,
            options,
            current,
        });
    }
    // Tasshack enables this legacy mode using additional writes that include water. Limit
    // the single-key update to robots that already report the mode enabled.
    if mode != CleaningMode::Sweeping
        && settings.get(keys::MOP_EFFECT_SWITCH) == Some(1)
        && let Some(current @ 0..=2) = settings.get(keys::CLEAN_TYPE)
    {
        return Some(RouteOptions {
            property_key: keys::CLEAN_TYPE,
            options: &[("standard", 0), ("intensive", 1), ("slow", 2)],
            current,
        });
    }
    None
}

// A direct station command is not a replacement task. Require a reported cleaning
// task and an idle station; do not infer availability from a generic busy phase.
fn mid_job_station_options(s: &Status, wash_base: bool, empty_base: bool) -> Vec<&'static str> {
    let mut out = Vec::new();
    if !matches!(phase(s), "cleaning" | "paused")
        || !s
            .task_status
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
                        | TaskStatus::AutoMoppingPaused
                        | TaskStatus::ZoneMoppingPaused
                        | TaskStatus::SegmentMoppingPaused
                )
            })
        || cleaning_paused(s)
        || (wash_base && station_state(s) != Some(SelfWashBaseStatus::Idle))
    {
        return out;
    }
    let raw = |id| s.raw.get(&id).and_then(RawValue::as_i64);
    // Tasshack: 15:3 == 1 means dust collection available; 15:5 == 1/3
    // means emptying/returning. Require a known non-running state for auto-empty docks.
    if empty_base && !matches!(raw(AUTO_EMPTY_STATUS), Some(0 | 2)) {
        return out;
    }
    // Reported mop/tank presence, or pads waiting in the station (4:52).
    if wash_base
        && (matches!(raw(WATER_TANK), Some(1 | 2 | 3 | 10))
            || raw(MOP_PAD_INSTALLED) == Some(0)
            || matches!(raw(MOP_IN_STATION), Some(1 | 4)))
    {
        out.push("wash");
    }
    if empty_base && raw(DUST_COLLECTION) == Some(1) {
        out.push("empty");
    }
    out
}

pub(super) fn station_options(robot: &Robot, s: &Status, after_cancel: bool) -> Vec<&'static str> {
    if maintenance_activity(s).is_some() {
        return vec![];
    }
    let wash_base = robot.has(Feature::SelfWashBase) == Some(true);
    let empty_base = robot.has(Feature::AutoEmptyBase) == Some(true);
    // Only drying may be offered as a replacement. Washing/emptying never
    // authorize a stop, even from an older client sending interrupt=true.
    if after_cancel {
        return if wash_base && at_dock(s) {
            vec!["dry"]
        } else {
            vec![]
        };
    }
    let mut out = Vec::new();
    if wash_base {
        match station_state(s) {
            Some(SelfWashBaseStatus::Washing | SelfWashBaseStatus::CleanAddWater) => {
                return vec!["stopWash"];
            }
            Some(SelfWashBaseStatus::Drying) => return vec!["stopDry"],
            _ if washing_paused(s) => return vec!["wash"],
            _ => {}
        }
        if free_for_work(s) && station_state(s) == Some(SelfWashBaseStatus::Idle) {
            out.push("wash");
            if at_dock(s) {
                out.push("dry");
            }
        }
    }
    if at_dock(s) && free_for_work(s) && empty_base {
        out.push("empty");
    }
    out.extend(mid_job_station_options(s, wash_base, empty_base));
    out
}

fn station_supplies(s: &Status) -> Vec<Value> {
    let station = &s.station;
    let clean = station
        .clean_water_tank
        .and_then(|value| value.known())
        .map(|value| match value {
            // The dock uses 3 while checking the water level of a fitted tank.
            // Tasshack groups 0 and 3 together and retains the explicit water and missing codes.
            CleanWaterTankStatus::Installed | CleanWaterTankStatus::Checking => "installed",
            CleanWaterTankStatus::NotInstalled => "missing",
            CleanWaterTankStatus::LowWater => "lowSupply",
        });
    let dirty = station
        .dirty_water_tank
        .and_then(|value| value.known())
        .map(|value| match value {
            DirtyWaterTankStatus::Installed => "installed",
            DirtyWaterTankStatus::NotInstalledOrFull => "fullOrMissing",
        });
    let dust = station
        .dust_bag
        .and_then(|value| value.known())
        .map(|value| match value {
            DustBagStatus::Installed => "installed",
            DustBagStatus::NotInstalled => "missing",
            DustBagStatus::Check => "needsCheck",
        });
    let detergent = station
        .detergent
        .and_then(|value| value.known())
        .map(|value| match value {
            DetergentStatus::Installed => "installed",
            DetergentStatus::Disabled => "supplyDisabled",
            DetergentStatus::LowDetergent => "lowSupply",
        });
    [
        ("cleanTank", clean),
        ("dirtyTank", dirty),
        ("dustBag", dust),
        ("detergent", detergent),
    ]
    .into_iter()
    .filter_map(|(name, state)| Some(json!({ "name": name, "state": state? })))
    .collect()
}

pub(super) fn genius(status: &Status) -> Option<i64> {
    status
        .settings
        .as_ref()?
        .get(keys::SMART_HOST)
        .filter(|code| (0..=2).contains(code))
}

pub(super) const SUCTION_MAX_KEY: &str = "SuctionMax";
pub(crate) const CUSTOMIZED_CLEANING: PropId = PropId::new(4, 26);

pub(super) fn maximum_suction_active(status: &Status) -> Option<bool> {
    let settings = status.settings.as_ref()?;
    if settings.other.contains_key(SUCTION_MAX_KEY) {
        return None;
    }
    match settings.get(SUCTION_MAX_KEY)? {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    }
}

// Conservative subset of Tasshack's availability: idle, manual sweeping,
// no room customization. Extended sweep-then-mop needs further evidence.
pub(super) fn customized_cleaning_off(status: &Status) -> Option<bool> {
    match status.raw.get(&CUSTOMIZED_CLEANING)? {
        RawValue::Int(0) | RawValue::Bool(false) => Some(true),
        RawValue::Int(1) | RawValue::Bool(true) => Some(false),
        _ => None,
    }
}

pub(super) fn maximum_suction_available(status: &Status) -> bool {
    maximum_suction_active(status).is_some()
        && free_for_work(status)
        && mode(status) == Some(CleaningMode::Sweeping)
        && status.suction.and_then(|value| value.known()).is_some()
        && customized_cleaning_off(status) == Some(true)
        && status.settings.as_ref().is_some_and(|settings| {
            !settings.other.contains_key(keys::SMART_HOST)
                && settings.get(keys::SMART_HOST).is_none_or(|code| code == 0)
        })
}

pub(super) fn genius_mode(status: &Status) -> Option<i64> {
    status
        .raw
        .get(&GENIUS_MODE)?
        .as_i64()
        .filter(|code| matches!(code, 2 | 3))
}

fn genius_key(code: i64) -> &'static str {
    match code {
        1 => "routine",
        2 => "deep",
        _ => "off",
    }
}

pub fn snapshot(robot: &Robot, s: &Status) -> Value {
    let routes = route_options(s);
    let current = routes.as_ref().and_then(|r| {
        r.options
            .iter()
            .find(|(_, code)| *code == r.current)
            .map(|p| p.0)
    });
    let levels = if s.suction.is_some() {
        vec!["quiet", "standard", "strong", "turbo"]
    } else {
        vec![]
    };
    let wetness = wetness_level(robot, s);
    let water_levels: Vec<_> = [WaterVolume::Low, WaterVolume::Medium, WaterVolume::High]
        .into_iter()
        .filter(|value| wetness.is_none() && water_write(s, *value).is_ok())
        .map(|value| value.label())
        .collect();
    let faults = visible_faults(
        s,
        &robot.cloud_link().device.model,
        robot.has(Feature::SelfWashBase) == Some(true) || s.station.self_wash_base.is_some(),
    );
    // As in device_settings::values, avoid a recursive object macro for
    // the growing snapshot schema. Every key remains at the same API level.
    Value::Object(
        [
            ("phase", json!(phase(s))),
            (
                "battery",
                json!(s.battery.filter(|n| (0..=100).contains(n))),
            ),
            (
                "charging",
                json!(
                    s.charging
                        .map(|v| v.known() == Some(ChargingStatus::Charging))
                ),
            ),
            ("warning", json!(faults.first().map(|fault| fault.code))),
            ("faults", json!(faults)),
            ("area", json!(s.cleaned_area_m2)),
            ("minutes", json!(s.cleaning_time_min)),
            ("updatedAt", json!(crate::timestamp())),
            ("independentNativePassGuard", json!(true)),
            ("mode", json!(mode(s).map(mode_key))),
            (
                "modes",
                json!(
                    modes(robot, s)
                        .into_iter()
                        .map(mode_key)
                        .collect::<Vec<_>>()
                ),
            ),
            ("suction", json!(s.suction.and_then(|v| v.label()))),
            ("suctionLevels", json!(levels)),
            ("maximumSuctionActive", json!(maximum_suction_active(s))),
            (
                "maximumSuctionAvailable",
                json!(maximum_suction_available(s)),
            ),
            (
                "water",
                json!(
                    water_level(s)
                        .filter(|_| wetness.is_none())
                        .map(|value| value.label())
                ),
            ),
            ("waterLevels", json!(water_levels)),
            ("wetness", json!(wetness)),
            ("vacuumRoutes", json!(vacuum_routes(s))),
            ("route", json!(current)),
            (
                "routes",
                json!(
                    routes
                        .map(|r| r.options.iter().map(|p| p.0).collect::<Vec<_>>())
                        .unwrap_or_default()
                ),
            ),
            ("workActive", json!(active_work(s))),
            ("canCancel", json!(can_cancel(s))),
            ("cleaningJob", json!(cleaning_job(s))),
            ("jobControl", json!(job_control(s).map(JobControl::key))),
            ("cleaningScope", json!(cleaning_scope(s))),
            ("station", json!(station_options(robot, s, false))),
            (
                "stationMaintenance",
                super::station_maintenance::snapshot(robot, s),
            ),
            (
                "stationAfterCancel",
                json!(if can_cancel(s) {
                    station_options(robot, s, true)
                } else {
                    vec![]
                }),
            ),
            (
                "stationStatus",
                json!(if let Some(activity) = maintenance_activity(s) {
                    Some(activity)
                } else if washing_paused(s) {
                    Some("stationPaused")
                } else {
                    station_state(s).map(|value| match value {
                        SelfWashBaseStatus::Idle => "stationIdle",
                        SelfWashBaseStatus::Washing => "stationWashing",
                        SelfWashBaseStatus::Drying => "stationDrying",
                        SelfWashBaseStatus::Paused => "stationPaused",
                        SelfWashBaseStatus::CleanAddWater => "stationRinsing",
                        _ => "stationReturning",
                    })
                }),
            ),
            ("dryingProgress", json!(drying_progress(s))),
            ("supplies", json!(station_supplies(s))),
            (
                "deviceSettings",
                device_settings::values_for_robot(robot, s),
            ),
            (
                "cleanGenius",
                json!(genius(s).filter(|_| s.ctx.self_wash_base).map(|code| json!({
            "level": genius_key(code),
            "mode": genius_mode(s).map(|value| if value == 2 { "both" } else { "sweepThenMop" })
        }))),
            ),
            ("consumables", json!(maintenance::report(s))),
            (
                "autoEmptyFrequency",
                json!(device_settings::auto_empty_frequency(s)),
            ),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_owned(), value))
        .collect(),
    )
}

pub(crate) fn motion_readiness_properties() -> Vec<PropId> {
    let mut properties = ACTIVITY.to_vec();
    properties.extend([PropId::new(2, 2), PropId::new(3, 1)]);
    properties
}

pub(crate) fn shortcut_readiness_properties() -> Vec<PropId> {
    let mut properties = motion_readiness_properties();
    properties.push(PropId::new(4, 18));
    properties
}

// Native navigation is allowed from an explicitly idle dock or from the floor.
// Do not reuse the manual-drive phase exception for RemoteControl here.
fn idle_motion_ready(status: &Status) -> bool {
    (is_docked_for_drive_recovery(status) || (drive_phase_ready(status, false) && !at_dock(status)))
        && !active_work(status)
        && status.battery.is_some_and(|value| value >= 20)
        && status.task_status.and_then(|v| v.known()) == Some(TaskStatus::Completed)
        && status.charging.and_then(|v| v.known()).is_some()
        && status.raw.contains_key(&PropId::new(2, 2))
        && matches!(
            status.raw.get(&CLEANING_PAUSED),
            Some(RawValue::Bool(false) | RawValue::Int(0))
        )
        && station_state(status) == Some(SelfWashBaseStatus::Idle)
}

pub(super) fn navigation_status_safe(status: &Status, model: &str) -> bool {
    idle_motion_ready(status) && visible_faults(status, model, true).is_empty()
}

// The vendor's CleanMopPad (114) is the post-mopping maintenance reminder
// displayed as an informational notice in HomeHub. On a positively confirmed
// idle robot it does not prevent a new cleaning job. Other faults, including
// a simultaneous fault in 4.18, still prevent dispatch. Error state never
// qualifies as idle, even if 114 is the only reported code.
pub(super) fn shortcut_status_safe(status: &Status, model: &str) -> bool {
    idle_motion_ready(status)
        && (!status.raw.contains_key(&PropId::new(4, 18)) || status.faults.is_some())
        && visible_faults(status, model, true)
            .iter()
            .all(|fault| fault.meaning == 114)
}

pub(crate) async fn drive_qualification_status(
    robot: &Robot,
    may_resume: bool,
) -> anyhow::Result<Option<Status>> {
    let status = fresh(robot, &motion_readiness_properties()).await?;
    Ok(drive_status_safe(robot, &status, may_resume).then_some(status))
}

// Gate of the supervised dock-exit experiment only: an idle, charging robot with no work, no
// fault and enough battery to be steered back. Ordinary drive and navigation do not use it.
pub(super) fn dock_exit_ready(status: &Status, model: &str) -> bool {
    is_docked_for_drive_recovery(status)
        && !active_work(status)
        && status.battery.is_some_and(|value| value >= 30)
        && visible_faults(status, model, true).is_empty()
}

pub(crate) async fn dock_exit_status(robot: &Robot) -> anyhow::Result<Option<Status>> {
    let status = fresh(robot, &motion_readiness_properties()).await?;
    Ok(dock_exit_ready(&status, &robot.cloud_link().device.model).then_some(status))
}

pub(crate) async fn drive_recovery_ready(robot: &Robot) -> anyhow::Result<bool> {
    Ok(is_docked_for_drive_recovery(&fresh(robot, ACTIVITY).await?))
}

pub(super) fn is_docked_for_drive_recovery(status: &Status) -> bool {
    phase(status) == "docked"
        && matches!(
            status.charging.and_then(|value| value.known()),
            Some(ChargingStatus::Charging | ChargingStatus::ChargingCompleted)
        )
        && status.task_status.and_then(|value| value.known()) == Some(TaskStatus::Completed)
        && matches!(
            status.raw.get(&CLEANING_PAUSED),
            Some(RawValue::Bool(false) | RawValue::Int(0))
        )
        && status
            .station
            .self_wash_base
            .and_then(|value| value.known())
            == Some(SelfWashBaseStatus::Idle)
}

fn drive_phase_ready(status: &Status, may_resume: bool) -> bool {
    !matches!(
        status.charging.and_then(|value| value.known()),
        Some(ChargingStatus::Charging | ChargingStatus::ChargingCompleted)
    ) && match phase(status) {
        "idle" => true,
        "unknown" => {
            may_resume && status.state.and_then(|state| state.known()) == Some(State::RemoteControl)
        }
        _ => false,
    }
}

pub(crate) fn drive_status_safe(robot: &Robot, status: &Status, may_resume: bool) -> bool {
    drive_phase_ready(status, may_resume)
        && !active_work(status)
        && status.battery.is_some_and(|value| value >= 20)
        && visible_faults(status, &robot.cloud_link().device.model, true).is_empty()
}

#[cfg(test)]
mod tests {
    use super::super::Request;
    use super::*;
    use dreame_model::DecodeContext;

    #[test]
    fn maximum_suction_report_never_infers_an_unknown_switch() {
        let mut status = Status::default();
        assert_eq!(maximum_suction_active(&status), None);
        for (raw, expected) in [(0, Some(false)), (1, Some(true)), (9, None)] {
            status.update(
                ROUTE,
                &RawValue::Str(format!(r#"[{{"k":"SuctionMax","v":{raw}}}]"#)),
            );
            assert_eq!(maximum_suction_active(&status), expected);
            assert!(!maximum_suction_available(&status));
        }
        status.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"SuctionMax","v":"unknown"}]"#.into()),
        );
        assert_eq!(maximum_suction_active(&status), None);
    }

    #[test]
    fn a_job_can_be_paused_or_continued_for_as_long_as_it_lasts() {
        use JobControl::{Pause, Resume};
        use SelfWashBaseStatus as Base;
        use TaskStatus::*;
        for (state, task, base, waits, expected) in [
            (State::Sweeping, SegmentCleaning, Base::Idle, 0, Some(Pause)),
            (
                State::Paused,
                SegmentCleaningPaused,
                Base::Idle,
                0,
                Some(Resume),
            ),
            // On the way to the station and at it, in the middle of a job.
            (
                State::ReturningToWash,
                SegmentCleaning,
                Base::Returning,
                0,
                Some(Pause),
            ),
            (
                State::Washing,
                SegmentCleaning,
                Base::Washing,
                0,
                Some(Pause),
            ),
            (
                State::CleanAddWater,
                AutoCleaning,
                Base::CleanAddWater,
                0,
                Some(Pause),
            ),
            (
                State::WashingPaused,
                SegmentCleaning,
                Base::Paused,
                0,
                Some(Resume),
            ),
            (
                State::Washing,
                CustomCleaningWashingPaused,
                Base::Idle,
                0,
                Some(Pause),
            ),
            (
                State::WashingPaused,
                CustomCleaningWashingPaused,
                Base::Paused,
                0,
                Some(Resume),
            ),
            (
                State::ReturningAutoEmpty,
                ZoneCleaning,
                Base::Idle,
                0,
                Some(Pause),
            ),
            (
                State::AutoEmptying,
                ZoneCleaning,
                Base::Idle,
                0,
                Some(Pause),
            ),
            (
                State::AutoEmptying,
                ZoneCleaningPaused,
                Base::Idle,
                0,
                Some(Resume),
            ),
            (
                State::InstallingMop,
                ReturningInstallMop,
                Base::Idle,
                0,
                Some(Pause),
            ),
            // Asleep in the middle of a job, and charging to go on with it.
            (
                State::Idle,
                SegmentCleaningPaused,
                Base::Idle,
                0,
                Some(Resume),
            ),
            (State::Charging, AutoCleaning, Base::Idle, 1, Some(Resume)),
            // Between two stages the robot reports no task while it washes the pads.
            (State::Washing, Completed, Base::Washing, 0, Some(Pause)),
            (
                State::WashingPaused,
                Completed,
                Base::Paused,
                0,
                Some(Resume),
            ),
            // Nothing of a cleaning, or a fault that comes first.
            (State::Charging, Completed, Base::Idle, 0, None),
            (State::Returning, Completed, Base::Idle, 0, None),
            (
                State::Drying,
                ReturningInstallMop,
                Base::Drying,
                0,
                Some(Pause),
            ),
            (State::Drying, Completed, Base::Drying, 0, None),
            (State::Error, SegmentCleaning, Base::Idle, 0, None),
        ] {
            let mut status = Status::default();
            status.update(STATE, &RawValue::Int(state.code()));
            status.update(TASK, &RawValue::Int(task.code()));
            status.update(STATION, &RawValue::Int(base.code()));
            status.update(CLEANING_PAUSED, &RawValue::Int(waits));
            assert_eq!(job_control(&status), expected, "{state:?} {task:?}");
        }
    }

    #[test]
    fn maximum_suction_requires_manual_sweeping_and_explicitly_disabled_customization() {
        use dreame_model::codec::cleaning_mode::ModePolarity;
        let mut status = Status::new(DecodeContext {
            polarity: ModePolarity::Tasshack,
            mop_pad_lifting: true,
            ..DecodeContext::default()
        });
        status.update(STATE, &RawValue::Int(State::Idle.code()));
        status.update(TASK, &RawValue::Int(TaskStatus::Completed.code()));
        status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Idle.code()));
        status.update(CLEANING_PAUSED, &RawValue::Int(0));
        status.update(MODE, &RawValue::Int(0x02_0a_02));
        status.update(SUCTION, &RawValue::Int(1));
        status.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"SuctionMax","v":0},{"k":"SmartHost","v":0}]"#.into()),
        );
        assert!(!maximum_suction_available(&status));
        status.update(CUSTOMIZED_CLEANING, &RawValue::Int(0));
        assert!(maximum_suction_available(&status));
        status.update(CUSTOMIZED_CLEANING, &RawValue::Int(1));
        assert!(!maximum_suction_available(&status));
        status.update(CUSTOMIZED_CLEANING, &RawValue::Int(0));
        status.update(MODE, &RawValue::Int(0x02_0a_00));
        assert!(!maximum_suction_available(&status));
        status.update(MODE, &RawValue::Int(0x02_0a_02));
        status.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"SuctionMax","v":0},{"k":"SmartHost","v":2}]"#.into()),
        );
        assert!(!maximum_suction_available(&status));
    }

    #[test]
    fn reported_cleaning_scope_does_not_invent_whole_home() {
        let mut status = Status::default();
        status.update(STATE, &RawValue::Int(State::Sweeping.code()));
        assert_eq!(cleaning_scope(&status), None);
        for (task, expected) in [
            (TaskStatus::AutoCleaning, Some("all")),
            (TaskStatus::AutoMoppingPaused, Some("all")),
            (TaskStatus::SegmentCleaning, Some("rooms")),
            (TaskStatus::SegmentDockingPaused, Some("rooms")),
            (TaskStatus::CustomCleaningWashingPaused, Some("rooms")),
            (TaskStatus::ZoneCleaning, Some("zone")),
            (TaskStatus::ZoneCleaningPaused, Some("zone")),
            (TaskStatus::AreaCleaningWashingPaused, Some("zone")),
            (TaskStatus::SpotCleaning, None),
            (TaskStatus::Completed, None),
        ] {
            status.update(TASK, &RawValue::Int(task.code()));
            assert_eq!(cleaning_scope(&status), expected);
        }
    }

    #[test]
    fn a_running_shortcut_is_a_cleaning_that_can_be_followed_and_paused() {
        let mut status = Status::default();
        status.update(STATE, &RawValue::Int(State::Shortcut.code()));
        assert_eq!(phase(&status), "cleaning");
        for (task, expected) in [
            (TaskStatus::SegmentCleaning, "cleaning"),
            (TaskStatus::SegmentCleaningPaused, "paused"),
            (TaskStatus::ZoneMoppingPaused, "paused"),
            (TaskStatus::AutoCleaning, "cleaning"),
        ] {
            status.update(TASK, &RawValue::Int(task.code()));
            assert_eq!(phase(&status), expected);
            assert!(cleaning_job(&status) && active_work(&status) && !free_for_work(&status));
        }
        // The station still explains what it does in the middle of the shortcut.
        status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Washing.code()));
        assert_eq!(phase(&status), "stationBusy");
        // A state that nobody classified is not called cleaning.
        let mut other = Status::default();
        other.update(STATE, &RawValue::Int(State::RemoteControl.code()));
        assert_eq!(phase(&other), "unknown");
    }

    #[test]
    fn station_service_during_cleaning_never_requires_cancel() {
        assert!(!Request::Wash.can_replace_work());
        assert!(!Request::Empty.can_replace_work());
        let mut status = Status::default();
        status.update(STATE, &RawValue::Int(State::Sweeping.code()));
        status.update(TASK, &RawValue::Int(TaskStatus::AutoCleaning.code()));
        status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Idle.code()));
        status.update(WATER_TANK, &RawValue::Int(1));
        status.update(DUST_COLLECTION, &RawValue::Int(1));
        status.update(AUTO_EMPTY_STATUS, &RawValue::Int(0));
        assert_eq!(
            mid_job_station_options(&status, true, true),
            vec!["wash", "empty"]
        );
        status.update(DUST_COLLECTION, &RawValue::Int(0));
        assert_eq!(mid_job_station_options(&status, true, true), vec!["wash"]);
        status.update(AUTO_EMPTY_STATUS, &RawValue::Int(3));
        assert!(mid_job_station_options(&status, true, true).is_empty());
        status.update(AUTO_EMPTY_STATUS, &RawValue::Int(0));
        status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Washing.code()));
        assert!(mid_job_station_options(&status, true, true).is_empty());
    }

    #[test]
    fn map_recovery_during_drying_requires_a_parked_robot_and_finished_task() {
        let mut status = Status::default();
        status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Drying.code()));
        status.update(CHARGING, &RawValue::Int(ChargingStatus::Charging.code()));
        status.update(TASK, &RawValue::Int(TaskStatus::Completed.code()));
        status.update(CLEANING_PAUSED, &RawValue::Int(0));
        assert!(docked_only_drying(&status));
        status.update(
            TASK,
            &RawValue::Int(TaskStatus::SegmentMoppingPaused.code()),
        );
        assert!(!docked_only_drying(&status));
        status.update(TASK, &RawValue::Int(TaskStatus::Completed.code()));
        status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Washing.code()));
        assert!(!docked_only_drying(&status));
    }

    #[test]
    fn clean_tank_checking_counts_as_fitted_but_explicit_warnings_remain() {
        let clean = PropId::new(27, 1);
        for (raw, expected) in [
            (0, "installed"),
            (1, "missing"),
            (2, "lowSupply"),
            (3, "installed"),
        ] {
            let mut status = Status::default();
            status.update(clean, &RawValue::Int(raw));
            assert_eq!(
                station_supplies(&status),
                vec![json!({ "name": "cleanTank", "state": expected })]
            );
        }
    }

    #[test]
    fn vacuum_routes_require_clean_route_and_allow_only_standard_and_quick() {
        use dreame_model::codec::cleaning_mode::ModePolarity;
        // 4:23 encodes modes 0/2 differently for the two supported polarities.
        // Set both the context and the actual packed wire value explicitly.
        for (polarity, sweep_raw, both_raw) in [
            (ModePolarity::Tasshack, 0x02_0a_02, 0x02_0a_00),
            (ModePolarity::NodeDreame, 0x02_0a_00, 0x02_0a_02),
        ] {
            let mut s = Status::new(DecodeContext {
                polarity,
                mop_pad_lifting: true,
                ..DecodeContext::default()
            });
            s.update(MODE, &RawValue::Int(sweep_raw));
            assert_eq!(mode(&s), Some(CleaningMode::Sweeping));
            assert!(route_options(&s).is_none());
            s.update(
                ROUTE,
                &RawValue::Str(r#"[{"k":"CleanType","v":0},{"k":"MopEffectSwitch","v":1}]"#.into()),
            );
            assert!(route_options(&s).is_none());
            assert!(vacuum_routes(&s).is_empty());
            for current in 1..=4 {
                s.update(ROUTE, &RawValue::Str(format!(r#"[{{"k":"CleanRoute","v":{current}}},{{"k":"CleanType","v":0}},{{"k":"MopEffectSwitch","v":1}}]"#)));
                let route = route_options(&s).unwrap();
                assert_eq!(route.property_key, keys::CLEAN_ROUTE);
                assert_eq!(route.options, &[("standard", 1), ("quick", 4)]);
                assert_eq!(route.current, current);
                assert_eq!(vacuum_routes(&s), vec!["standard", "quick"]);
            }
            s.update(
                ROUTE,
                &RawValue::Str(r#"[{"k":"CleanRoute","v":0}]"#.into()),
            );
            assert!(route_options(&s).is_none());
            s.update(
                ROUTE,
                &RawValue::Str(r#"[{"k":"CleanRoute","v":4}]"#.into()),
            );
            for (raw, expected_mode, expected_routes) in [
                (both_raw, CleaningMode::SweepingAndMopping, 2),
                (0x02_0a_01, CleaningMode::Mopping, 4),
                (0x02_0a_03, CleaningMode::MoppingAfterSweeping, 4),
            ] {
                s.update(MODE, &RawValue::Int(raw));
                assert_eq!(mode(&s), Some(expected_mode));
                let route = route_options(&s).unwrap();
                assert_eq!(route.property_key, keys::CLEAN_ROUTE);
                assert_eq!(route.options.len(), expected_routes);
                assert_eq!(vacuum_routes(&s), vec!["standard", "quick"]);
                assert!(route.options.contains(&("standard", 1)));
                assert!(route.options.contains(&("quick", 4)));
                assert_eq!(
                    route.options.contains(&("intensive", 2)),
                    expected_routes == 4
                );
                assert_eq!(route.options.contains(&("slow", 3)), expected_routes == 4);
            }
        }
    }

    #[test]
    fn legacy_route_requires_existing_mop_effect_mode() {
        let mut s = Status::new(DecodeContext::default());
        s.update(MODE, &RawValue::Int(1));
        s.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"CleanType","v":0},{"k":"MopEffectSwitch","v":0}]"#.into()),
        );
        assert!(route_options(&s).is_none());
        s.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"CleanType","v":0},{"k":"MopEffectSwitch","v":1}]"#.into()),
        );
        assert_eq!(route_options(&s).unwrap().property_key, "CleanType");
    }

    #[test]
    fn station_water_updates_only_humidity_bits() {
        let mut s = Status::new(DecodeContext::default());
        s.update(MODE, &RawValue::Int(0x02_0a_41));
        assert_eq!(water_level(&s), Some(WaterVolume::Medium));
        assert_eq!(
            water_write(&s, WaterVolume::Low).unwrap(),
            Command::write(MODE, RawValue::Int(0x01_0a_41))
        );
        s.update(MODE, &RawValue::Int(0x02_14_41));
        assert!(water_write(&s, WaterVolume::High).is_err());
    }

    #[test]
    fn l20_numeric_wetness_requires_a_supported_build_and_a_reported_level() {
        let mut status = Status::default();
        let model = "dreame.vacuum.r2253w";
        assert_eq!(supported_wetness(model, "4.3.6_1639", false, &status), None);
        status.update(WETNESS, &RawValue::Int(32));
        assert_eq!(
            supported_wetness(model, "4.3.6_1639", false, &status),
            Some(32)
        );
        assert_eq!(supported_wetness(model, "4.3.6_1617", false, &status), None);
        assert_eq!(
            supported_wetness("dreame.vacuum.other", "4.3.6_1639", false, &status),
            None
        );
        assert_eq!(
            supported_wetness("dreame.vacuum.other", "", true, &status),
            Some(32)
        );
        status.update(WETNESS, &RawValue::Int(0));
        assert_eq!(supported_wetness(model, "4.3.6_1639", false, &status), None);
    }

    #[test]
    fn drive_can_resume_before_remote_control_mode_expires() {
        let mut status = Status::new(Default::default());
        status.update(STATE, &RawValue::Int(State::RemoteControl.code()));
        assert!(!drive_phase_ready(&status, false));
        assert!(drive_phase_ready(&status, true));
        for docked in [ChargingStatus::Charging, ChargingStatus::ChargingCompleted] {
            status.update(CHARGING, &RawValue::Int(docked.code()));
            assert!(!drive_phase_ready(&status, true));
        }
    }

    #[test]
    fn native_navigation_allows_idle_dock_but_not_busy_or_unknown_dock() {
        let model = "dreame.vacuum.r2253w";
        let mut status = Status::default();
        let error = PropId::new(2, 2);
        let battery = PropId::new(3, 1);
        for (id, value) in [
            (STATE, State::Charging.code()),
            (CHARGING, ChargingStatus::Charging.code()),
            (TASK, TaskStatus::Completed.code()),
            (STATION, SelfWashBaseStatus::Idle.code()),
            (CLEANING_PAUSED, 0),
            (error, 0),
            (battery, 80),
        ] {
            status.update(id, &RawValue::Int(value));
        }
        assert!(navigation_status_safe(&status, model));
        assert!(!drive_phase_ready(&status, false));
        for property in [
            STATE,
            CHARGING,
            TASK,
            STATION,
            CLEANING_PAUSED,
            error,
            battery,
        ] {
            let mut partial = Status::default();
            for (key, value) in status.raw.iter().filter(|(key, _)| **key != property) {
                partial.update(*key, value);
            }
            assert!(
                !navigation_status_safe(&partial, model),
                "missing {property:?}"
            );
        }
        for (property, unsafe_value, restored) in [
            (battery, 19, 80),
            (error, 12, 0),
            (CLEANING_PAUSED, 1, 0),
            (
                STATION,
                SelfWashBaseStatus::Washing.code(),
                SelfWashBaseStatus::Idle.code(),
            ),
            (
                TASK,
                TaskStatus::AutoCleaning.code(),
                TaskStatus::Completed.code(),
            ),
        ] {
            status.update(property, &RawValue::Int(unsafe_value));
            assert!(!navigation_status_safe(&status, model));
            status.update(property, &RawValue::Int(restored));
        }
        status.update(STATE, &RawValue::Int(State::RemoteControl.code()));
        assert!(!navigation_status_safe(&status, model));
    }

    #[test]
    fn native_shortcut_accepts_the_l20_post_mopping_notice_with_confirmed_idle_state() {
        let model = "dreame.vacuum.r2253w";
        let primary = PropId::new(2, 2);
        let extended = PropId::new(4, 18);
        let battery = PropId::new(3, 1);
        let mut observed = Status::default();
        // Fresh read of the actual docked L20 that rejected the shortcut.
        for (id, value) in [
            (STATE, 13),
            (TASK, 0),
            (CLEANING_PAUSED, 0),
            (CHARGING, 1),
            (STATION, 0),
            (primary, 114),
            (battery, 100),
        ] {
            observed.update(id, &RawValue::Int(value));
        }
        assert!(shortcut_status_safe(&observed, model));
        assert!(!navigation_status_safe(&observed, model));
        assert_eq!(visible_faults(&observed, model, true)[0].meaning, 114);
        observed.update(extended, &RawValue::Str("114,12".into()));
        assert!(!shortcut_status_safe(&observed, model));
        observed.update(extended, &RawValue::Str("114".into()));
        assert!(shortcut_status_safe(&observed, model));
        for (property, unsafe_value, restored) in [
            (primary, 12, 114),
            (STATE, State::Error.code(), 13),
            (TASK, TaskStatus::AutoCleaning.code(), 0),
            (CLEANING_PAUSED, 1, 0),
            (STATION, SelfWashBaseStatus::Washing.code(), 0),
            (battery, 19, 100),
        ] {
            observed.update(property, &RawValue::Int(unsafe_value));
            assert!(!shortcut_status_safe(&observed, model), "{property:?}");
            observed.update(property, &RawValue::Int(restored));
        }
        assert!(shortcut_status_safe(&observed, model));
    }

    #[test]
    fn dock_exit_experiment_needs_an_idle_charging_robot_with_battery_and_no_fault() {
        let model = "dreame.vacuum.r2253w";
        let mut status = Status::default();
        let error = PropId::new(2, 2);
        let battery = PropId::new(3, 1);
        for (id, value) in [
            (STATE, State::Charging.code()),
            (CHARGING, ChargingStatus::Charging.code()),
            (TASK, TaskStatus::Completed.code()),
            (STATION, SelfWashBaseStatus::Idle.code()),
            (CLEANING_PAUSED, 0),
            (error, 0),
            (battery, 80),
        ] {
            status.update(id, &RawValue::Int(value));
        }
        assert!(dock_exit_ready(&status, model));
        // Not off the dock, so nothing to leave; and no robot that is busy, low or faulted.
        for (property, unsafe_value, restored) in [
            (battery, 29, 80),
            (error, 12, 0),
            (CLEANING_PAUSED, 1, 0),
            (
                STATION,
                SelfWashBaseStatus::Washing.code(),
                SelfWashBaseStatus::Idle.code(),
            ),
            (
                TASK,
                TaskStatus::AutoCleaning.code(),
                TaskStatus::Completed.code(),
            ),
            (
                CHARGING,
                ChargingStatus::NotCharging.code(),
                ChargingStatus::Charging.code(),
            ),
        ] {
            status.update(property, &RawValue::Int(unsafe_value));
            assert!(!dock_exit_ready(&status, model), "{property:?}");
            status.update(property, &RawValue::Int(restored));
        }
        assert!(dock_exit_ready(&status, model));
        status.update(STATE, &RawValue::Int(State::RemoteControl.code()));
        assert!(!dock_exit_ready(&status, model));
    }

    #[test]
    fn drive_recovery_requires_explicit_rest_evidence() {
        let mut status = Status::default();
        assert!(!is_docked_for_drive_recovery(&status));
        status.update(STATE, &RawValue::Int(State::Charging.code()));
        status.update(TASK, &RawValue::Int(TaskStatus::Completed.code()));
        status.update(CLEANING_PAUSED, &RawValue::Int(0));
        status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Idle.code()));
        assert!(!is_docked_for_drive_recovery(&status));
        status.update(CHARGING, &RawValue::Int(ChargingStatus::Charging.code()));
        assert!(is_docked_for_drive_recovery(&status));
        for property in [STATE, CHARGING, TASK, CLEANING_PAUSED, STATION] {
            let mut partial = Status::default();
            for (key, value) in status.raw.iter().filter(|(key, _)| **key != property) {
                partial.update(*key, value);
            }
            assert!(
                !is_docked_for_drive_recovery(&partial),
                "missing {property:?}"
            );
        }
        for value in [RawValue::Bool(true), RawValue::Int(42)] {
            status.update(CLEANING_PAUSED, &value);
            assert!(!is_docked_for_drive_recovery(&status));
        }
        status.update(CLEANING_PAUSED, &RawValue::Bool(false));
        assert!(is_docked_for_drive_recovery(&status));
        for value in [SelfWashBaseStatus::Washing.code(), 30001] {
            status.update(STATION, &RawValue::Int(value));
            assert!(!is_docked_for_drive_recovery(&status));
        }
        status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Idle.code()));
        status.update(STATE, &RawValue::Int(State::RemoteControl.code()));
        assert!(!is_docked_for_drive_recovery(&status));
    }

    #[test]
    fn visible_faults_hide_station_mop_removal_and_keep_other_codes() {
        let mut status = Status::default();
        let error = PropId::new(2, 2);
        let faults = PropId::new(4, 18);
        let model = "dreame.vacuum.r2253w";
        status.update(error, &RawValue::Int(68));
        assert!(visible_faults(&status, model, true).is_empty());
        assert_eq!(
            visible_faults(&status, model, false),
            vec![FaultAlert {
                code: 68,
                meaning: 68
            }]
        );
        status.update(faults, &RawValue::Str("68,12,999,12,84".into()));
        assert_eq!(
            visible_faults(&status, model, true),
            vec![
                FaultAlert {
                    code: 12,
                    meaning: 12
                },
                FaultAlert {
                    code: 999,
                    meaning: 999
                },
                FaultAlert {
                    code: 84,
                    meaning: 85
                },
            ]
        );
        status.update(faults, &RawValue::Str("20,68".into()));
        status.update(
            PropId::new(3, 2),
            &RawValue::Int(ChargingStatus::Charging.code()),
        );
        assert!(visible_faults(&status, model, true).is_empty());
    }

    #[test]
    fn station_fault_68_remains_visible_in_an_actual_error_state() {
        let mut status = Status::default();
        let error = PropId::new(2, 2);
        let faults = PropId::new(4, 18);
        let model = "dreame.vacuum.r2253w";
        status.update(STATE, &RawValue::Int(State::Error.code()));
        status.update(error, &RawValue::Int(68));
        let mop = FaultAlert {
            code: 68,
            meaning: 68,
        };
        assert_eq!(
            visible_faults(&status, model, true),
            vec![FaultAlert {
                code: 68,
                meaning: 68
            }]
        );
        status.update(faults, &RawValue::Str("12".into()));
        assert_eq!(
            visible_faults(&status, model, true),
            vec![
                FaultAlert {
                    code: 12,
                    meaning: 12
                },
                FaultAlert {
                    code: 68,
                    meaning: 68
                }
            ]
        );
        status.update(faults, &RawValue::Str("68,68,12".into()));
        assert_eq!(
            visible_faults(&status, model, true),
            vec![
                mop,
                FaultAlert {
                    code: 12,
                    meaning: 12
                }
            ]
        );
        status.update(STATE, &RawValue::Int(State::Charging.code()));
        assert_eq!(
            visible_faults(&status, model, true),
            vec![FaultAlert {
                code: 12,
                meaning: 12
            }]
        );
        status.update(faults, &RawValue::Str("68".into()));
        assert!(visible_faults(&status, model, true).is_empty());
        assert_eq!(status.error.map(|e| e.code()), Some(68));
        assert_eq!(status.faults.as_ref().unwrap().codes, vec![68]);
        assert_eq!(
            visible_faults(&status, model, false),
            vec![FaultAlert {
                code: 68,
                meaning: 68
            }]
        );
    }

    #[test]
    fn l20_offers_native_vacuum_then_mop_and_keeps_wash_settings() {
        let mut status = Status::new(DecodeContext::default());
        status.update(MODE, &RawValue::Int(0x02_0a_00));
        let sequence = CleaningMode::MoppingAfterSweeping;
        assert!(supported_modes("dreame.vacuum.r2253w", false, &status).contains(&sequence));
        assert!(!supported_modes("dreame.vacuum.unknown", false, &status).contains(&sequence));
        assert_eq!(
            wire::set_mop_mode(
                &status.cleaning_mode.unwrap(),
                sequence,
                status.ctx.polarity
            )
            .unwrap(),
            Command::write(MODE, RawValue::Int(0x02_0a_03)),
        );
        status.update(MODE, &RawValue::Int(2563));
        status.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"CleanRoute","v":2}]"#.into()),
        );
        assert!(supported_modes("dreame.vacuum.unknown", false, &status).contains(&sequence));
        let route = route_options(&status).unwrap();
        assert!(route.options.contains(&("intensive", 2)));
    }
}
