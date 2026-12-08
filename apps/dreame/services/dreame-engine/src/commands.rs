use crate::device_settings::{self, DeviceSetting};
use crate::journal::{Entry, Journal};
use crate::maintenance;
use crate::maps;
use crate::schedules;
use axum::http::StatusCode;
use dreame::Robot;
use dreame::control::{self, CleanOptions};
use dreame::robot::Link;
use dreame_cloud::{PropId, RawValue};
use dreame_map::model::{Point, Rect};
use dreame_model::codec::auto_switch::{AutoSwitchSettings, keys};
use dreame_model::codec::consumables::{Consumable, ConsumableLife};
use dreame_model::codec::faults::{FaultFilter, Faults};
use dreame_model::codec::station::StationOp;
use dreame_model::enums::{
    ChargingStatus, CleanWaterTankStatus, CleaningMode, CodeEnum, DetergentStatus,
    DirtyWaterTankStatus, DustBagStatus, SelfWashBaseStatus, State, SuctionLevel, TaskStatus,
    WaterVolume,
};
use dreame_model::{Command, Feature, Status, commands as wire};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashSet, time::Duration};

const STATE: PropId = PropId::new(2, 1);
const SUCTION: PropId = PropId::new(4, 4);
const WATER: PropId = PropId::new(4, 5);
pub(crate) const MODE: PropId = PropId::new(4, 23);
pub(crate) const ROUTE: PropId = PropId::new(4, 50);
pub(crate) const GENIUS_MODE: PropId = PropId::new(28, 5);
const STATION: PropId = PropId::new(4, 25);
const WATER_TANK: PropId = PropId::new(4, 6);
const MOP_IN_STATION: PropId = PropId::new(4, 52);
const MOP_PAD_INSTALLED: PropId = PropId::new(4, 53);
pub(crate) const DUST_COLLECTION: PropId = PropId::new(15, 3);
pub(crate) const AUTO_EMPTY_STATUS: PropId = PropId::new(15, 5);
const STATION_READINESS: &[PropId] = &[WATER_TANK, MOP_IN_STATION, MOP_PAD_INSTALLED, DUST_COLLECTION, AUTO_EMPTY_STATUS];
const TASK: PropId = PropId::new(4, 7);
const CLEANING_PAUSED: PropId = PropId::new(4, 17);
const CHARGING: PropId = PropId::new(3, 2);
const ACTIVITY: &[PropId] = &[STATE, TASK, CLEANING_PAUSED, CHARGING, STATION];
pub(crate) const WETNESS: PropId = PropId::new(28, 1);

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Request {
    Start,
    Pause,
    Resume,
    Stop,
    Dock,
    Wash,
    Dry,
    Empty,
    StopWash,
    StopDry,
    Rooms {
        map_id: i64_string::Id,
        revision: String,
        rooms: Vec<u32>,
        passes: Option<u32>,
    },
    Zone {
        map_id: i64_string::Id,
        revision: String,
        zone: [f64; 4],
        passes: Option<u32>,
    },
    GoTo {
        map_id: i64_string::Id,
        revision: String,
        point: [f64; 2],
    },
    Mode {
        value: String,
    },
    Route {
        value: String,
    },
    Suction {
        value: String,
    },
    Water {
        value: String,
    },
    Wetness {
        value: u8,
    },
    CleanGenius {
        value: String,
    },
    CleanGeniusMode {
        value: String,
    },
    Setting {
        setting: DeviceSetting,
    },
    ResetConsumable {
        id: u32,
    },
    EditMap {
        map_id: i64_string::Id,
        revision: String,
        edit: maps::MapEdit,
    },
    Schedule {
        revision: uuid::Uuid,
        change: schedules::Change,
    },
}

impl Request {
    pub(super) fn can_initiate_motion(&self) -> bool {
        matches!(self, Self::Start | Self::Resume | Self::Dock | Self::Wash | Self::Dry |
            Self::Empty | Self::Rooms { .. } | Self::Zone { .. } | Self::GoTo { .. } | Self::Schedule { .. })
    }
}

mod i64_string {
    use serde::{Deserialize, Deserializer, de};
    #[derive(Clone, Debug, PartialEq)]
    pub struct Id(pub i64);
    impl<'de> Deserialize<'de> for Id {
        fn deserialize<D: Deserializer<'de>>(value: D) -> Result<Self, D::Error> {
            String::deserialize(value)?
                .parse()
                .map(Self)
                .map_err(de::Error::custom)
        }
    }
}

pub fn phase(s: &Status) -> &'static str {
    use dreame::phase::Phase;
    let state = s.state.and_then(|value| value.known());
    if washing_paused(s)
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

fn station_state(s: &Status) -> Option<SelfWashBaseStatus> {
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

fn washing_paused(s: &Status) -> bool {
    match station_state(s) {
        Some(SelfWashBaseStatus::Paused) => true,
        Some(
            SelfWashBaseStatus::Washing
            | SelfWashBaseStatus::Drying
            | SelfWashBaseStatus::CleanAddWater,
        ) => false,
        _ => s
            .task_status
            .and_then(|value| value.known())
            .is_some_and(|value| {
                matches!(
                    value,
                    TaskStatus::AutoCleaningWashingPaused
                        | TaskStatus::AreaCleaningWashingPaused
                        | TaskStatus::CustomCleaningWashingPaused
                )
            }),
    }
}

fn active_work(s: &Status) -> bool {
    matches!(
        phase(s),
        "cleaning" | "paused" | "returning" | "stationBusy"
    ) || s.task_status.is_some_and(|task| task.code() > 0)
        || s.raw
            .get(&CLEANING_PAUSED)
            .is_some_and(|value| matches!(value, RawValue::Bool(true)) || value.as_i64() == Some(1))
}

fn cleaning_job(s: &Status) -> bool {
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
    match s.task_status?.known()? {
        TaskStatus::AutoCleaning | TaskStatus::AutoCleaningPaused
        | TaskStatus::AutoMoppingPaused | TaskStatus::AutoDockingPaused
        | TaskStatus::AutoCleaningWashingPaused => Some("all"),
        TaskStatus::SegmentCleaning | TaskStatus::SegmentCleaningPaused
        | TaskStatus::SegmentMoppingPaused | TaskStatus::SegmentDockingPaused
        | TaskStatus::CustomCleaningWashingPaused => Some("rooms"),
        TaskStatus::ZoneCleaning | TaskStatus::ZoneCleaningPaused
        | TaskStatus::ZoneMoppingPaused | TaskStatus::ZoneDockingPaused
        | TaskStatus::AreaCleaningWashingPaused => Some("zone"),
        _ => None,
    }
}

fn free_for_work(s: &Status) -> bool {
    matches!(phase(s), "idle" | "docked") && !active_work(s)
}

fn can_cancel(s: &Status) -> bool {
    active_work(s)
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

fn mode(s: &Status) -> Option<CleaningMode> {
    s.cleaning_mode?.logical(s.ctx.polarity).known()
}

fn water_level(s: &Status) -> Option<WaterVolume> {
    if s.ctx.self_wash_base {
        let group = s.cleaning_mode?;
        WaterVolume::from_code(i64::from(group.hi))
    } else {
        s.water_volume?.known()
    }
}

fn water_write(status: &Status, value: WaterVolume) -> anyhow::Result<Command> {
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
    json!({
        "cleanRoute": value(keys::CLEAN_ROUTE), "cleanType": value(keys::CLEAN_TYPE),
        "mopEffectSwitch": value(keys::MOP_EFFECT_SWITCH), "mopEffectState": value("MopEffectState"),
        "cleaningModeGroup": s.cleaning_mode.map(|group| group.raw),
        "waterVolume": s.water_volume.map(|water| water.code()), "wetness": s.wetness,
    })
}

pub async fn read_hardware_probe(robot: &Robot) -> anyhow::Result<Value> {
    let status = fresh(
        robot,
        &[
            STATE,
            MODE,
            ROUTE,
            WATER,
            WETNESS,
            SUCTION,
            PropId::new(3, 1),
        ],
    )
    .await?;
    anyhow::ensure!(status.state.is_some(), "robot state unreadable");
    Ok(json!({
        "phase": phase(&status), "battery": status.battery,
        "mode": mode(&status).map(mode_key), "cleanGenius": genius(&status),
        "suction": status.raw.get(&SUCTION).and_then(RawValue::as_i64),
        "routeProbe": route_probe(&status),
    }))
}

fn mode_key(mode: CleaningMode) -> &'static str {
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
    supports_wetness(&device.model, &device.firmware, robot.has(Feature::Wetness) == Some(true))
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
    let primary = status.error.map(|error| error.code()).filter(|code| *code > 0);
    if let Some(code) = primary {
        // Normally 2.2 is only a fallback for an empty active fault list. An
        // explicit error 68 must not disappear behind unrelated 4.18 warnings.
        if faults.is_empty() || (in_error && code == 68 && !faults.iter().any(|fault| fault.code == code)) {
            faults.extend(visible(code));
        }
    }
    faults
}

fn modes(robot: &Robot, status: &Status) -> Vec<CleaningMode> {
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

struct RouteOptions {
    property_key: &'static str,
    options: &'static [(&'static str, i64)],
    current: i64,
}

fn route_options(s: &Status) -> Option<RouteOptions> {
    let settings = s.settings.as_ref()?;
    let mode = mode(s)?;
    if mode == CleaningMode::Sweeping {
        return None;
    }
    if let Some(current @ 1..=4) = settings.get(keys::CLEAN_ROUTE) {
        let options: &[_] = if matches!(
            mode,
            CleaningMode::Mopping | CleaningMode::MoppingAfterSweeping
        ) {
            &[("standard", 1), ("intensive", 2), ("slow", 3), ("quick", 4)]
        } else {
            &[("standard", 1), ("quick", 4)]
        };
        return Some(RouteOptions {
            property_key: keys::CLEAN_ROUTE,
            options,
            current,
        });
    }
    // Tasshack enables this legacy mode using additional writes that include water. Limit
    // the single-key update to robots that already report the mode enabled.
    if settings.get(keys::MOP_EFFECT_SWITCH) == Some(1)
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
        || !s.task_status.and_then(|value| value.known()).is_some_and(|task| matches!(task,
            TaskStatus::AutoCleaning | TaskStatus::ZoneCleaning | TaskStatus::SegmentCleaning | TaskStatus::SpotCleaning
            | TaskStatus::AutoCleaningPaused | TaskStatus::ZoneCleaningPaused | TaskStatus::SegmentCleaningPaused
            | TaskStatus::SpotCleaningPaused | TaskStatus::MoppingPaused | TaskStatus::AutoMoppingPaused
            | TaskStatus::ZoneMoppingPaused | TaskStatus::SegmentMoppingPaused))
        || s.raw.get(&CLEANING_PAUSED).is_some_and(|value| matches!(value, RawValue::Bool(true)) || value.as_i64() == Some(1))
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
    if wash_base && (matches!(raw(WATER_TANK), Some(1 | 2 | 3 | 10))
        || raw(MOP_PAD_INSTALLED) == Some(0) || matches!(raw(MOP_IN_STATION), Some(1 | 4))) {
        out.push("wash");
    }
    if empty_base && raw(DUST_COLLECTION) == Some(1) {
        out.push("empty");
    }
    out
}

fn station_options(robot: &Robot, s: &Status, after_cancel: bool) -> Vec<&'static str> {
    let wash_base = robot.has(Feature::SelfWashBase) == Some(true);
    let empty_base = robot.has(Feature::AutoEmptyBase) == Some(true);
    // Only drying may be offered as a replacement. Washing/emptying never
    // authorize a stop, even from an older client sending interrupt=true.
    if after_cancel {
        return if wash_base && at_dock(s) { vec!["dry"] } else { vec![] };
    }
    let mut out = Vec::new();
    if wash_base {
        match station_state(s) {
            Some(SelfWashBaseStatus::Washing | SelfWashBaseStatus::CleanAddWater) => return vec!["stopWash"],
            Some(SelfWashBaseStatus::Drying) => return vec!["stopDry"],
            _ if washing_paused(s) => return vec!["wash"],
            _ => {}
        }
        if free_for_work(s) && station_state(s) == Some(SelfWashBaseStatus::Idle) {
            out.push("wash");
            if at_dock(s) { out.push("dry"); }
        }
    }
    if at_dock(s) && free_for_work(s) && empty_base { out.push("empty"); }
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

fn genius(status: &Status) -> Option<i64> {
    status
        .settings
        .as_ref()?
        .get(keys::SMART_HOST)
        .filter(|code| (0..=2).contains(code))
}

fn genius_mode(status: &Status) -> Option<i64> {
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

fn genius_write(code: i64) -> Command {
    Command::write(
        ROUTE,
        AutoSwitchSettings::encode_single(keys::SMART_HOST, code),
    )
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
    json!({
        "phase": phase(s), "battery": s.battery.filter(|n| (0..=100).contains(n)),
        "charging": s.charging.map(|v| v.known() == Some(ChargingStatus::Charging)),
        "warning": faults.first().map(|fault| fault.code), "faults": faults,
        "area": s.cleaned_area_m2, "minutes": s.cleaning_time_min, "updatedAt": crate::timestamp(),
        "mode": mode(s).map(mode_key), "modes": modes(robot, s).into_iter().map(mode_key).collect::<Vec<_>>(),
        "suction": s.suction.and_then(|v| v.label()), "suctionLevels": levels,
        "water": water_level(s).filter(|_| wetness.is_none()).map(|value| value.label()),
        "waterLevels": water_levels,
        "wetness": wetness,
        "route": current, "routes": routes.map(|r| r.options.iter().map(|p| p.0).collect::<Vec<_>>()).unwrap_or_default(),
        "workActive": active_work(s), "canCancel": can_cancel(s), "cleaningJob": cleaning_job(s),
        "cleaningScope": cleaning_scope(s),
        "station": station_options(robot, s, false),
        "stationAfterCancel": if can_cancel(s) { station_options(robot, s, true) } else { vec![] },
        "stationStatus": if washing_paused(s) { Some("stationPaused") } else { station_state(s).map(|value| match value {
            SelfWashBaseStatus::Idle => "stationIdle",
            SelfWashBaseStatus::Washing => "stationWashing",
            SelfWashBaseStatus::Drying => "stationDrying",
            SelfWashBaseStatus::Paused => "stationPaused",
            SelfWashBaseStatus::CleanAddWater => "stationRinsing",
            _ => "stationReturning",
        }) },
        "supplies": station_supplies(s), "deviceSettings": device_settings::values(s),
        "cleanGenius": genius(s).filter(|_| s.ctx.self_wash_base).map(|code| json!({
            "level": genius_key(code),
            "mode": genius_mode(s).map(|value| if value == 2 { "both" } else { "sweepThenMop" })
        })),
        "consumables": maintenance::report(s), "autoEmptyFrequency": device_settings::auto_empty_frequency(s),
    })
}

pub(crate) async fn fresh(robot: &Robot, ids: &[PropId]) -> anyhow::Result<Status> {
    let mut result = Status::new(robot.status().ctx);
    for property in robot.link().read(ids).await? {
        if let (0, Some(value)) = (property.code, property.value) {
            result.update(property.id, &value);
        }
    }
    Ok(result)
}

enum Verify {
    State(&'static str),
    Station(SelfWashBaseStatus),
    Property(PropId, RawValue),
    Mode {
        expected: RawValue,
        genius: Option<i64>,
        already_set: bool,
    },
    Route(&'static str, i64, Status),
    MapEdit(i64, maps::VerifyEdit),
    Consumable(Consumable, ConsumableLife),
    Ack,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Check {
    Property {
        siid: u32,
        piid: u32,
        expected: i64,
        manual: bool,
    },
    Route {
        key: String,
        expected: i64,
    },
    Map {
        id: i64,
        expected: maps::CheckEdit,
    },
}

impl Verify {
    fn check(&self) -> Option<Check> {
        let (id, value, manual) = match self {
            Self::Property(id, value) => (*id, value, false),
            Self::Mode {
                expected, genius, ..
            } => (MODE, expected, *genius == Some(0)),
            Self::Route(key, code, _) => {
                return Some(Check::Route {
                    key: (*key).into(),
                    expected: *code,
                });
            }
            Self::MapEdit(id, edit) => {
                return edit
                    .check()
                    .map(|expected| Check::Map { id: *id, expected });
            }
            _ => return None,
        };
        Some(Check::Property {
            siid: id.siid,
            piid: id.piid,
            expected: value.as_i64()?,
            manual,
        })
    }
}

impl Check {
    pub async fn observe(&self, robot: &Robot) -> anyhow::Result<Option<bool>> {
        Ok(match self {
            Self::Property {
                siid,
                piid,
                expected,
                manual,
            } => {
                let id = PropId::new(*siid, *piid);
                let ids = if *manual { vec![id, ROUTE] } else { vec![id] };
                let status = fresh(robot, &ids).await?;
                status
                    .raw
                    .get(&id)
                    .and_then(RawValue::as_i64)
                    .and_then(|value| {
                        let mode_matches = if *manual { genius(&status)? == 0 } else { true };
                        Some(value == *expected && mode_matches)
                    })
            }
            Self::Route { key, expected } => fresh(robot, &[ROUTE])
                .await?
                .settings
                .and_then(|settings| settings.get(key))
                .map(|value| value == *expected),
            Self::Map { id, expected } => expected.observe(robot, *id).await?,
        })
    }
}

fn valid_passes(passes: Option<u32>) -> anyhow::Result<()> {
    anyhow::ensure!(
        passes.is_none_or(|n| (1..=3).contains(&n)),
        "invalid pass count"
    );
    Ok(())
}

impl Request {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Pause => "pause",
            Self::Resume => "resume",
            Self::Stop => "stop",
            Self::Dock => "dock",
            Self::Wash => "wash",
            Self::Dry => "dry",
            Self::Empty => "empty",
            Self::StopWash => "stopWash",
            Self::StopDry => "stopDry",
            Self::Rooms { .. } => "rooms",
            Self::Zone { .. } => "zone",
            Self::GoTo { .. } => "goTo",
            Self::Mode { .. } => "mode",
            Self::Route { .. } => "route",
            Self::Suction { .. } => "suction",
            Self::Water { .. } => "water",
            Self::Wetness { .. } => "wetness",
            Self::CleanGenius { .. } => "cleanGenius",
            Self::CleanGeniusMode { .. } => "cleanGeniusMode",
            Self::Setting { .. } => "setting",
            Self::ResetConsumable { .. } => "resetConsumable",
            Self::EditMap { .. } => "editMap",
            Self::Schedule { change, .. } => change.kind(),
        }
    }

    pub fn ttl(&self) -> Duration {
        Duration::from_secs(match self {
            Self::Stop => 20,
            Self::Start | Self::Rooms { .. } | Self::Zone { .. } | Self::Resume => 15,
            _ => 25,
        })
    }

    pub fn can_replace_work(&self) -> bool {
        matches!(
            self,
            Self::Start
                | Self::Rooms { .. }
                | Self::Zone { .. }
                | Self::Dock
                | Self::Mode { .. }
                | Self::Route { .. }
                | Self::Suction { .. }
                | Self::Water { .. }
                | Self::Wetness { .. }
                | Self::Dry
        )
    }
}

async fn prepare(
    robot: &Robot,
    request: &Request,
    after_cancel: bool,
) -> anyhow::Result<(Command, Verify)> {
    use Request::*;
    // Native point navigation is distinct from cleaning a zone. Validate the
    // current active map and fresh robot readiness before constructing it.
    if let GoTo { map_id, revision, point } = request {
        anyhow::ensure!(!after_cancel && point.iter().all(|n| n.is_finite() && n.abs() < 100_000.), "invalid destination");
        let map = maps::read_navigation_target(robot, map_id.0, revision).await?;
        let p = Point::new(point[0].round(), point[1].round());
        anyhow::ensure!(!map.restrictions.no_go.iter().any(|rect| rect.contains(p)), "restricted destination");
        let command = control::go_to(&map, p)?;
        // Navigation can depart a quiet charging dock. Manual drive still cannot.
        let status = fresh(robot, &motion_readiness_properties()).await?;
        anyhow::ensure!(navigation_status_safe(&status, &robot.cloud_link().device.model),
            "robot is not ready for navigation");
        return Ok((command, Verify::Ack));
    }
    let extras: &[PropId] = match request {
        Mode { .. } | Route { .. } => &[MODE, ROUTE, WATER, WETNESS],
        Zone { .. } => &[MODE, SUCTION, WATER, WETNESS, ROUTE],
        Rooms { .. } => &[ROUTE],
        CleanGenius { .. } => &[ROUTE, MODE, WATER, WETNESS],
        CleanGeniusMode { .. } => &[ROUTE, GENIUS_MODE],
        Setting { setting } => &[setting.property()],
        ResetConsumable { id } => {
            let part =
                Consumable::from_siid(*id).ok_or_else(|| anyhow::anyhow!("unknown consumable"))?;
            let properties = [ACTIVITY, &[part.percent_prop(), part.time_prop()]].concat();
            let current = fresh(robot, &properties).await?;
            anyhow::ensure!(free_for_work(&current), "robot is busy");
            let before = *current
                .consumables
                .get(&part)
                .ok_or_else(|| anyhow::anyhow!("counter unavailable"))?;
            anyhow::ensure!(
                before.percent.is_some_and(|n| (0..=100).contains(&n))
                    || before.time_left.is_some_and(|n| n >= 0),
                "counter unavailable"
            );
            return Ok((
                wire::reset_consumable(part),
                Verify::Consumable(part, before),
            ));
        }
        Suction { .. } => &[SUCTION],
        Water { .. } => &[MODE, ROUTE, WATER, WETNESS],
        Wetness { .. } => &[WETNESS],
        Wash | Empty => STATION_READINESS,
        _ => &[],
    };
    let status = fresh(robot, &[ACTIVITY, extras].concat()).await?;
    let phase = phase(&status);
    anyhow::ensure!(
        match request {
            Pause => phase == "cleaning",
            Resume => phase == "paused",
            Dock =>
                after_cancel
                    || free_for_work(&status)
                    || (phase == "error" && !active_work(&status)),
            StopWash | StopDry | Wash | Dry | Empty => true,
            Setting { setting } if setting.can_set_while_busy() => true,
            _ => after_cancel || free_for_work(&status),
        },
        "action unavailable in current phase"
    );
    let action = match request {
        Start | Resume => (wire::start(), Verify::State("cleaning")),
        Pause => (wire::pause(), Verify::State("paused")),
        Dock => (wire::dock(), Verify::State("returning")),
        Setting { setting } => property(setting.command(&status)?),
        CleanGenius { value } => {
            anyhow::ensure!(
                status.ctx.self_wash_base && genius(&status).is_some(),
                "CleanGenius unavailable"
            );
            let code = match value.as_str() {
                "off" => 0,
                "routine" => 1,
                "deep" => 2,
                _ => anyhow::bail!("unsupported CleanGenius level"),
            };
            (
                genius_write(code),
                Verify::Route(keys::SMART_HOST, code, status),
            )
        }
        CleanGeniusMode { value } => {
            anyhow::ensure!(
                status.ctx.self_wash_base
                    && genius(&status).is_some()
                    && genius_mode(&status).is_some(),
                "CleanGenius mode unavailable"
            );
            let code = match value.as_str() {
                "both" => 2,
                "sweepThenMop" => 3,
                _ => anyhow::bail!("unsupported CleanGenius mode"),
            };
            property(Command::write(GENIUS_MODE, RawValue::Int(code)))
        }
        EditMap {
            map_id,
            revision,
            edit,
        } => {
            let (action, change) = maps::prepare_edit(robot, map_id.0, revision, edit).await?;
            (action, Verify::MapEdit(map_id.0, change))
        }
        Rooms {
            map_id,
            revision,
            rooms,
            passes,
        } => {
            anyhow::ensure!(
                genius(&status).is_none_or(|code| code == 0),
                "disable CleanGenius for room cleaning"
            );
            valid_passes(*passes)?;
            anyhow::ensure!(
                !rooms.is_empty()
                    && rooms.len() <= 63
                    && rooms.iter().copied().collect::<HashSet<_>>().len() == rooms.len(),
                "invalid rooms"
            );
            let map = maps::read_target(robot, map_id.0, revision).await?;
            anyhow::ensure!(
                rooms.iter().all(|id| map
                    .rooms
                    .get(id)
                    .and_then(|room| room.settings.as_ref())
                    .is_some_and(|s| s.len() >= 3)),
                "missing per-room settings"
            );
            (
                control::clean_rooms(
                    &map,
                    rooms,
                    CleanOptions {
                        passes: *passes,
                        ..Default::default()
                    },
                )?,
                Verify::State("cleaning"),
            )
        }
        Zone {
            map_id,
            revision,
            zone: [x0, y0, x1, y1],
            passes,
        } => {
            anyhow::ensure!(
                genius(&status).is_none_or(|code| code == 0),
                "disable CleanGenius for zone cleaning"
            );
            valid_passes(*passes)?;
            anyhow::ensure!(
                [x0, y0, x1, y1]
                    .iter()
                    .all(|n| n.is_finite() && n.abs() < 100_000.)
                    && x1 - x0 >= 100.
                    && y1 - y0 >= 100.,
                "invalid area"
            );
            let map = maps::read_target(robot, map_id.0, revision).await?;
            let rect = Rect::new(*x0, *y0, *x1, *y1);
            let minimum = 2.0 * map.grid.transform().grid_size;
            anyhow::ensure!(
                rect.width() > minimum && rect.height() > minimum,
                "zone is too small"
            );
            anyhow::ensure!(zone_has_floor(&map, rect), "area has no floor");
            let mode = mode(&status).ok_or_else(|| anyhow::anyhow!("cleaning mode unavailable"))?;
            let suction = status.suction.map(|value| value.code());
            let water =
                zone_water(&status, wetness_level(robot, &status)).map(|value| value.code());
            anyhow::ensure!(
                (mode == CleaningMode::Mopping || suction.is_some())
                    && (mode == CleaningMode::Sweeping || water.is_some()),
                "zone settings are unsupported on this firmware"
            );
            (
                control::clean_zone(
                    &map,
                    rect,
                    CleanOptions {
                        passes: *passes,
                        suction,
                        water,
                    },
                )?,
                Verify::State("cleaning"),
            )
        }
        Mode { value } => {
            let chosen = modes(robot, &status)
                .into_iter()
                .find(|m| mode_key(*m) == value)
                .ok_or_else(|| anyhow::anyhow!("unsupported mode"))?;
            let command =
                wire::set_mop_mode(&status.cleaning_mode.unwrap(), chosen, status.ctx.polarity)?;
            let Command::SetProperty { value, .. } = &command else {
                unreachable!()
            };
            let verify = Verify::Mode {
                expected: value.clone(),
                genius: genius(&status),
                already_set: mode(&status) == Some(chosen),
            };
            (command, verify)
        }
        Route { value } => {
            let route =
                route_options(&status).ok_or_else(|| anyhow::anyhow!("route is unavailable"))?;
            let target = route
                .options
                .iter()
                .find(|(key, _)| key == value)
                .ok_or_else(|| anyhow::anyhow!("unsupported route"))?
                .1;
            (
                Command::write(
                    ROUTE,
                    AutoSwitchSettings::encode_single(route.property_key, target),
                ),
                Verify::Route(route.property_key, target, status),
            )
        }
        Suction { value } => {
            anyhow::ensure!(status.suction.is_some(), "suction unavailable");
            property(wire::set_suction(parse_level::<SuctionLevel>(value)?))
        }
        Water { value } => {
            anyhow::ensure!(wetness_level(robot, &status).is_none(), "water unavailable");
            property(water_write(&status, parse_level::<WaterVolume>(value)?)?)
        }
        Wetness { value } => {
            anyhow::ensure!(
                wetness_level(robot, &status).is_some(),
                "wetness unavailable"
            );
            property(wire::set_wetness(*value)?)
        }
        Wash | Dry | Empty | StopWash | StopDry => {
            let (name, setting) = match request {
                Wash if !after_cancel
                    && washing_paused(&status) =>
                {
                    ("wash", StationOp::ResumeWashing)
                }
                Wash => ("wash", StationOp::ReturnAndWash),
                Dry => ("dry", StationOp::StartDrying),
                StopWash => ("stopWash", StationOp::PauseWashing),
                StopDry => ("stopDry", StationOp::StopDrying),
                _ => ("empty", StationOp::ReturnAndWash),
            };
            anyhow::ensure!(
                station_options(robot, &status, after_cancel).contains(&name),
                "station operation unavailable"
            );
            let cmd = if name == "empty" {
                wire::start_auto_empty()
            } else {
                station_command(robot, setting)
            };
            let verify = match request {
                StopWash => Verify::Station(SelfWashBaseStatus::Paused),
                StopDry => Verify::Station(SelfWashBaseStatus::Idle),
                Dry => Verify::Station(SelfWashBaseStatus::Drying),
                _ => Verify::Ack,
            };
            (cmd, verify)
        }
        Stop | ResetConsumable { .. } | Schedule { .. } | GoTo { .. } => unreachable!(),
    };
    Ok(action)
}

fn zone_water(status: &Status, wetness: Option<u8>) -> Option<WaterVolume> {
    // The areas payload carries the three-level preset, even on models with
    // a separate numeric wetness property. Match the reported wetness when
    // the packed cleaning mode does not carry its own preset.
    water_level(status).or_else(|| {
        wetness.map(|level| match level {
            1..=5 => WaterVolume::Low,
            27..=32 => WaterVolume::High,
            _ => WaterVolume::Medium,
        })
    })
}

fn station_command(robot: &Robot, operation: StationOp) -> Command {
    let build = robot.capabilities().and_then(|c| c.fw_build).or_else(|| {
        robot
            .cloud_link()
            .device
            .firmware
            .rsplit_once('_')
            .and_then(|(_, build)| build.parse().ok())
    });
    match (build, operation) {
        (Some(..=1037), StationOp::PauseWashing) => wire::pause(),
        (Some(..=1037), StationOp::ResumeWashing) => wire::start(),
        _ => wire::station(operation, build),
    }
}

fn zone_has_floor(map: &dreame_map::Map, rect: Rect) -> bool {
    if !map.bounds().contains_rect(&rect) {
        return false;
    }
    let t = map.grid.transform();
    let (x0, y0) = t.world_to_grid(rect.x0, rect.y0);
    let (x1, y1) = t.world_to_grid(rect.x1, rect.y1);
    (y0.floor() as usize..(y1.ceil() as usize).min(t.height)).any(|y| {
        (x0.floor() as usize..(x1.ceil() as usize).min(t.width))
            .any(|x| map.grid.get(x, y).class.is_floor())
    })
}

fn parse_level<T: CodeEnum>(label: &str) -> anyhow::Result<T> {
    T::ALL
        .iter()
        .copied()
        .find(|v| v.label() == label)
        .ok_or_else(|| anyhow::anyhow!("unsupported setting"))
}

fn property(command: Command) -> (Command, Verify) {
    let Command::SetProperty { id, value } = &command else {
        unreachable!()
    };
    let verify = Verify::Property(*id, value.clone());
    (command, verify)
}

#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Accepted,
    Verified,
    Unknown,
    Submitted,
    SettingsChanged,
    StopUnconfirmed,
    Partial,
}

#[derive(Debug)]
pub struct Failure(pub StatusCode);

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "command failed ({})", self.0)
    }
}
impl std::error::Error for Failure {}

pub struct Dispatch<'a> {
    pub id: uuid::Uuid,
    pub deadline: tokio::time::Instant,
    pub journal: &'a Journal,
    pub entry: &'a mut Entry,
}

impl Dispatch<'_> {
    pub fn check(&self, stop: Option<&tokio::sync::watch::Receiver<u64>>) -> anyhow::Result<()> {
        if tokio::time::Instant::now() >= self.deadline {
            return Err(Failure(StatusCode::REQUEST_TIMEOUT).into());
        }
        if stop.is_some_and(|signal| signal.has_changed().unwrap_or(true)) {
            return Err(Failure(StatusCode::CONFLICT).into());
        }
        Ok(())
    }

    pub fn before_send(
        &mut self,
        stop: Option<&tokio::sync::watch::Receiver<u64>>,
    ) -> anyhow::Result<()> {
        self.check(stop)?;
        if self.entry.dispatched != Some(true) {
            self.entry.dispatched = Some(true);
            self.journal
                .finish(self.id, self.entry)
                .map_err(|_| Failure(StatusCode::SERVICE_UNAVAILABLE))?;
        }
        self.check(stop)
    }

    fn record_check(
        &mut self,
        verify: &Verify,
        stop: &tokio::sync::watch::Receiver<u64>,
    ) -> anyhow::Result<()> {
        self.check(Some(stop))?;
        self.entry.check = verify.check();
        if self.entry.dispatched == Some(true) {
            self.journal
                .finish(self.id, self.entry)
                .map_err(|_| Failure(StatusCode::SERVICE_UNAVAILABLE))?;
        }
        self.before_send(Some(stop))
    }
}

pub async fn execute(
    robot: &Robot,
    request: &Request,
    interrupt: bool,
    force_navigation_stop: bool,
    mut stop: tokio::sync::watch::Receiver<u64>,
    dispatch: &mut Dispatch<'_>,
) -> anyhow::Result<Outcome> {
    if let Request::Schedule { revision, change } = request {
        anyhow::ensure!(!interrupt, "a schedule cannot replace a task");
        return schedules::execute(robot, *revision, change, stop, dispatch).await;
    }
    let explicit_stop = matches!(request, Request::Stop);
    let mut partial = false;
    if interrupt {
        anyhow::ensure!(
            request.can_replace_work(),
            "this command cannot replace a task"
        );
        // Validate the requested settings or map selection before ending any work.
        tokio::select! {
            biased;
            _ = stop.changed() => return Err(Failure(StatusCode::CONFLICT).into()),
            result = tokio::time::timeout_at(dispatch.deadline, prepare(robot, request, true)) => {
                result.map_err(|_| Failure(StatusCode::REQUEST_TIMEOUT))??;
            }
        }
    }
    if explicit_stop || interrupt {
        let Some(stopped) =
            cancel_work(robot, (!explicit_stop).then_some(&mut stop), force_navigation_stop, dispatch).await?
        else {
            return Ok(Outcome::StopUnconfirmed);
        };
        if explicit_stop || (matches!(request, Request::Dock) && phase(&stopped) == "docked") {
            return Ok(Outcome::Verified);
        }
        partial = dispatch.entry.dispatched == Some(true);
    }
    let prepared = tokio::select! {
        biased;
        _ = stop.changed() => Err(Failure(StatusCode::CONFLICT).into()),
        result = tokio::time::timeout_at(dispatch.deadline, prepare(robot, request, false)) => {
            result.map_err(|_| anyhow::Error::from(Failure(StatusCode::REQUEST_TIMEOUT))).and_then(|result| result)
        },
    };
    let (mut command, mut verify) = match prepared.and_then(|prepared| {
        dispatch.check(Some(&stop))?;
        Ok(prepared)
    }) {
        Ok(prepared) => prepared,
        Err(_) if partial => return Ok(Outcome::Partial),
        Err(error) => return Err(error),
    };
    let switched_from_genius = matches!(
        verify,
        Verify::Mode {
            genius: Some(1 | 2),
            ..
        }
    );
    if switched_from_genius {
        if let Err(error) = dispatch.before_send(Some(&stop)) {
            return if partial {
                Ok(Outcome::Partial)
            } else {
                Err(error)
            };
        }
        let off_result =
            tokio::time::timeout(Duration::from_secs(8), send_once(robot, &genius_write(0))).await;
        if let Ok(Ok(Some(code))) = off_result {
            if code != 0 {
                return if partial {
                    Ok(Outcome::Partial)
                } else {
                    Err(Failure(StatusCode::UNPROCESSABLE_ENTITY).into())
                };
            }
        }
        // Re-read the switch and rebuild the manual write from the latest packed value.
        let next = tokio::select! {
            biased;
            _ = stop.changed() => return Ok(if partial { Outcome::Partial } else { Outcome::Unknown }),
            result = tokio::time::timeout_at(dispatch.deadline, prepare(robot, request, false)) => result,
        };
        let Ok(Ok((
            new_command,
            new_verify @ Verify::Mode {
                genius: Some(0),
                already_set,
                ..
            },
        ))) = next
        else {
            return Ok(if partial {
                Outcome::Partial
            } else {
                Outcome::Unknown
            });
        };
        partial = true;
        if already_set {
            return Ok(Outcome::Verified);
        }
        command = new_command;
        verify = new_verify;
    }
    if let Err(error) = dispatch.record_check(&verify, &stop) {
        return if partial {
            Ok(Outcome::Partial)
        } else {
            Err(error)
        };
    }
    // Once sending starts, transport errors and timeouts can both mean the command ran.
    let (code, uncertain) =
        match tokio::time::timeout(Duration::from_secs(10), send_once(robot, &command)).await {
            Ok(Ok(value)) => (value, false),
            Ok(Err(error))
                if matches!(
                    error.downcast_ref::<dreame_cloud::Error>(),
                    Some(dreame_cloud::Error::Api { .. })
                ) =>
            {
                if partial {
                    return Ok(Outcome::Partial);
                }
                return Err(error);
            }
            _ => (None, true),
        };
    if partial && code.is_some_and(|code| code != 0) {
        return Ok(Outcome::Partial);
    }
    anyhow::ensure!(
        code.is_none_or(|code| code == 0),
        "robot rejected the command"
    );
    let verify_seconds = if matches!(verify, Verify::MapEdit(..)) {
        6
    } else {
        3
    };
    let verification = tokio::select! {
        biased;
        _ = stop.changed() => None,
        result = tokio::time::timeout(Duration::from_secs(verify_seconds), verify_after(robot, verify)) => result.ok(),
    };
    Ok(match (verification, code) {
        (Some(Ok(Verification::Passed)), _) => Outcome::Verified,
        (Some(Ok(Verification::OtherSettingsChanged)), _) => Outcome::SettingsChanged,
        _ if partial && uncertain => Outcome::Partial,
        _ if uncertain => Outcome::Unknown,
        (_, Some(0)) => Outcome::Accepted,
        _ => Outcome::Submitted,
    })
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum CancelAction {
    Job,
    Drying,
}

fn cancel_action(s: &Status) -> Option<CancelAction> {
    if !can_cancel(s) {
        return None;
    }
    if station_state(s) == Some(SelfWashBaseStatus::Drying)
        || s.state.is_some_and(|state| state.is(State::Drying))
    {
        Some(CancelAction::Drying)
    } else {
        Some(CancelAction::Job)
    }
}

async fn cancel_work(
    robot: &Robot,
    mut stop: Option<&mut tokio::sync::watch::Receiver<u64>>,
    force_navigation_stop: bool,
    dispatch: &mut Dispatch<'_>,
) -> anyhow::Result<Option<Status>> {
    let explicit = stop.is_none();
    let initial_read = Duration::from_secs(if explicit { 2 } else { 3 });
    let status = until_stop(
        &mut stop,
        tokio::time::timeout(initial_read, fresh(robot, ACTIVITY)),
    )
    .await
    .and_then(Result::ok)
    .and_then(Result::ok)
    .filter(|status| status.state.is_some());
    if status.is_none() && !explicit {
        dispatch.check(stop.as_deref())?;
        return Ok(None);
    }
    let cached = robot.status();
    let observes_task =
        status.as_ref().is_some_and(|s| s.task_status.is_some()) || cached.task_status.is_some();
    let observes_station = status
        .as_ref()
        .is_some_and(|s| s.station.self_wash_base.is_some())
        || cached.station.self_wash_base.is_some();
    let mut sent = HashSet::new();
    let mut idle_reads = 0;
    let mut navigation_stop_ack = !force_navigation_stop;
    let mut deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut current = status;
    // For an explicit stop, a failed status read still permits a single
    // stop attempt over the command transport.
    let mut fallback = explicit && current.is_none();
    loop {
        if stop
            .as_ref()
            .is_some_and(|stop| stop.has_changed().unwrap_or(true))
        {
            return Ok(None);
        }
        let step = if let Some(status) = current {
            let navigation_idle = !force_navigation_stop || (
                status.task_status.and_then(|v| v.known()) == Some(TaskStatus::Completed)
                && status.charging.and_then(|v| v.known()).is_some()
                && matches!(status.raw.get(&CLEANING_PAUSED), Some(RawValue::Bool(false) | RawValue::Int(0)))
                && station_state(&status) == Some(SelfWashBaseStatus::Idle));
            if navigation_stop_ack && navigation_idle && free_for_work(&status)
                && (!observes_task || status.task_status.is_some())
                && (!observes_station || station_state(&status) == Some(SelfWashBaseStatus::Idle))
            {
                idle_reads += 1;
                if idle_reads == 2 {
                    return Ok(Some(status));
                }
            } else {
                idle_reads = 0;
            }
            cancel_action(&status).or_else(|| (!navigation_stop_ack && !sent.contains(&CancelAction::Job)).then_some(CancelAction::Job))
        } else {
            idle_reads = 0;
            std::mem::take(&mut fallback)
                .then(|| cancel_action(&cached).unwrap_or(CancelAction::Job))
        };
        if let Some(step) = step.filter(|step| !sent.contains(step)) {
            if let Err(error) = dispatch.before_send(stop.as_deref()) {
                return if sent.is_empty() {
                    Err(error)
                } else {
                    Ok(None)
                };
            }
            let command = match step {
                CancelAction::Job => wire::stop(),
                CancelAction::Drying => station_command(robot, StationOp::StopDrying),
            };
            let result =
                tokio::time::timeout(Duration::from_secs(8), send_once(robot, &command)).await;
            if force_navigation_stop && step == CancelAction::Job {
                if !matches!(result, Ok(Ok(Some(0)))) { return Ok(None); }
                navigation_stop_ack = true;
            }
            if matches!(result, Ok(Ok(Some(code))) if code != 0) && sent.is_empty() {
                return if explicit {
                    Err(Failure(StatusCode::UNPROCESSABLE_ENTITY).into())
                } else {
                    Ok(None)
                };
            }
            sent.insert(step);
            deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        }
        if tokio::time::Instant::now() >= deadline {
            return Ok(None);
        }
        current = until_stop(&mut stop, async {
            tokio::time::sleep(Duration::from_millis(650)).await;
            tokio::time::timeout_at(deadline, fresh(robot, ACTIVITY)).await
        })
        .await
        .and_then(Result::ok)
        .and_then(Result::ok);
    }
}

async fn until_stop<T>(
    stop: &mut Option<&mut tokio::sync::watch::Receiver<u64>>,
    work: impl std::future::Future<Output = T>,
) -> Option<T> {
    match stop {
        Some(stop) => tokio::select! {
            biased;
            _ = stop.changed() => None,
            result = work => Some(result),
        },
        None => Some(work.await),
    }
}

#[cfg(test)]
#[tokio::test]
async fn stop_preempts_a_pending_verification_read() {
    let (sender, mut receiver) = tokio::sync::watch::channel(0_u64);
    let task = tokio::spawn(async move {
        until_stop(&mut Some(&mut receiver), std::future::pending::<()>()).await
    });
    sender.send_replace(1);
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap(),
        None
    );
}

pub(crate) async fn send_once(robot: &Robot, command: &Command) -> anyhow::Result<Option<i64>> {
    match command {
        Command::Action { .. } => Ok(control::result_code(&robot.link().send(command).await?)),
        Command::SetProperty { id, value } => {
            // The upstream set_properties helper retries missing replies. Use its underlying
            // relay with retries disabled for potentially delivered writes.
            let link = robot.cloud_link();
            let params = json!([{ "did": link.device.did, "siid": id.siid, "piid": id.piid, "value": value }]);
            let result = link
                .client
                .send_command(&link.device, "set_properties", params, false)
                .await?;
            Ok(result
                .pointer("/data/result")
                .or_else(|| result.get("result"))
                .and_then(Value::as_array)
                .filter(|items| items.len() == 1)
                .and_then(|items| items[0].get("code"))
                .and_then(Value::as_i64))
        }
    }
}

fn motion_readiness_properties() -> Vec<PropId> {
    let mut properties = ACTIVITY.to_vec();
    properties.extend([PropId::new(2, 2), PropId::new(3, 1)]);
    properties
}

// Native navigation is allowed from an explicitly idle dock or from the floor.
// Do not reuse the manual-drive phase exception for RemoteControl here.
fn navigation_status_safe(status: &Status, model: &str) -> bool {
    (is_docked_for_drive_recovery(status) || (drive_phase_ready(status, false) && !at_dock(status)))
        && !active_work(status)
        && status.battery.is_some_and(|value| value >= 20)
        && status.task_status.and_then(|v| v.known()) == Some(TaskStatus::Completed)
        && status.charging.and_then(|v| v.known()).is_some()
        && status.raw.contains_key(&PropId::new(2, 2))
        && matches!(status.raw.get(&CLEANING_PAUSED), Some(RawValue::Bool(false) | RawValue::Int(0)))
        && station_state(status) == Some(SelfWashBaseStatus::Idle)
        && visible_faults(status, model, true).is_empty()
}

pub(crate) async fn drive_qualification_status(robot: &Robot, may_resume: bool) -> anyhow::Result<Option<Status>> {
    let status = fresh(robot, &motion_readiness_properties()).await?;
    Ok(drive_status_safe(robot, &status, may_resume).then_some(status))
}

pub(super) async fn drive_recovery_ready(robot: &Robot) -> anyhow::Result<bool> {
    Ok(is_docked_for_drive_recovery(&fresh(robot, ACTIVITY).await?))
}

fn is_docked_for_drive_recovery(status: &Status) -> bool {
    phase(status) == "docked"
        && matches!(status.charging.and_then(|value| value.known()),
            Some(ChargingStatus::Charging | ChargingStatus::ChargingCompleted))
        && status.task_status.and_then(|value| value.known()) == Some(TaskStatus::Completed)
        && matches!(status.raw.get(&CLEANING_PAUSED), Some(RawValue::Bool(false) | RawValue::Int(0)))
        && status.station.self_wash_base.and_then(|value| value.known()) == Some(SelfWashBaseStatus::Idle)
}

fn drive_phase_ready(status: &Status, may_resume: bool) -> bool {
    !matches!(status.charging.and_then(|value| value.known()),
        Some(ChargingStatus::Charging | ChargingStatus::ChargingCompleted))
        && match phase(status) {
            "idle" => true,
            "unknown" => may_resume && status.state.and_then(|state| state.known()) == Some(State::RemoteControl),
            _ => false,
        }
}

pub(crate) fn drive_status_safe(robot: &Robot, status: &Status, may_resume: bool) -> bool {
    drive_phase_ready(status, may_resume)
        && !active_work(status)
        && status.battery.is_some_and(|value| value >= 20)
        && visible_faults(status, &robot.cloud_link().device.model, true).is_empty()
}

#[derive(Debug, PartialEq, Eq)]
enum Verification {
    Passed,
    Incomplete,
    OtherSettingsChanged,
}

async fn verify_after(robot: &Robot, verify: Verify) -> anyhow::Result<Verification> {
    let verified = match verify {
        Verify::Ack => false,
        Verify::Property(id, value) => fresh(robot, &[id])
            .await?
            .raw
            .get(&id)
            .is_some_and(|actual| actual.as_i64() == value.as_i64()),
        Verify::Mode {
            expected,
            genius: old_genius,
            ..
        } => {
            let status = fresh(robot, &[MODE, ROUTE]).await?;
            status
                .raw
                .get(&MODE)
                .is_some_and(|actual| actual.as_i64() == expected.as_i64())
                && (old_genius != Some(0) || genius(&status) == Some(0))
        }
        Verify::State(expected) => {
            let status = fresh(robot, &[STATE]).await?;
            phase(&status) == expected || expected == "returning" && phase(&status) == "docked"
        }
        Verify::Station(expected) => {
            station_state(&fresh(robot, &[STATION]).await?) == Some(expected)
        }
        Verify::Route(key, code, before) => {
            let after = fresh(robot, &[ROUTE, MODE, WATER, WETNESS]).await?;
            return Ok(route_verification(key, code, &before, &after));
        }
        Verify::MapEdit(id, edit) => {
            let mut verified = false;
            for pause in [0, 500, 1000] {
                tokio::time::sleep(Duration::from_millis(pause)).await;
                if maps::verify_edit(robot, id, &edit).await.unwrap_or(false) {
                    verified = true;
                    break;
                }
            }
            verified
        }
        Verify::Consumable(part, before) => {
            let current = fresh(robot, &[part.percent_prop(), part.time_prop()]).await?;
            current
                .consumables
                .get(&part)
                .is_some_and(|after| maintenance::counter_refreshed(before, *after))
        }
    };
    Ok(if verified {
        Verification::Passed
    } else {
        Verification::Incomplete
    })
}

fn route_verification(key: &str, code: i64, before: &Status, after: &Status) -> Verification {
    let (Some(before_settings), Some(after_settings)) = (&before.settings, &after.settings) else {
        return Verification::Incomplete;
    };
    if after_settings.get(key) != Some(code) {
        return Verification::Incomplete;
    }
    let mut expected = before_settings.clone();
    expected.values.insert(key.to_string(), code);
    let fields = [MODE, WATER, WETNESS].map(|id| {
        (
            before.raw.get(&id).and_then(RawValue::as_i64),
            after.raw.get(&id).and_then(RawValue::as_i64),
        )
    });
    if fields
        .iter()
        .any(|(before, after)| matches!((before, after), (Some(a), Some(b)) if a != b))
        || expected.values.iter().any(|(key, before)| {
            after_settings
                .get(key)
                .is_some_and(|after| after != *before)
        })
    {
        Verification::OtherSettingsChanged
    } else if &expected == after_settings && fields.iter().all(|(before, after)| before == after) {
        Verification::Passed
    } else {
        Verification::Incomplete
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn execute_with_journal(
        robot: &Robot,
        request: &Request,
        interrupt: bool,
        stop: tokio::sync::watch::Receiver<u64>,
        ttl: Duration,
    ) -> anyhow::Result<Outcome> {
        let id = uuid::Uuid::new_v4();
        let dir = std::env::temp_dir().join(format!("dreame-test-{id}"));
        let journal = Journal::new(&dir);
        let mut entry = Entry {
            device_id: uuid::Uuid::new_v4(),
            outcome: None,
            rejected: false,
            kind: None,
            issued_at: 0,
            dispatched: Some(false),
            ..Entry::default()
        };
        journal.reserve(id, &entry).unwrap();
        let result = execute(
            robot,
            request,
            interrupt,
            false,
            stop,
            &mut Dispatch {
                id,
                journal: &journal,
                entry: &mut entry,
                deadline: tokio::time::Instant::now() + ttl,
            },
        )
        .await;
        std::fs::remove_file(dir.join("command-receipts").join(format!("{id}.json"))).unwrap();
        std::fs::remove_dir(dir.join("command-receipts")).unwrap();
        std::fs::remove_dir(dir).unwrap();
        result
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
        assert_eq!(mid_job_station_options(&status, true, true), vec!["wash", "empty"]);
        status.update(DUST_COLLECTION, &RawValue::Int(0));
        assert_eq!(mid_job_station_options(&status, true, true), vec!["wash"]);
        status.update(AUTO_EMPTY_STATUS, &RawValue::Int(3));
        assert!(mid_job_station_options(&status, true, true).is_empty());
        status.update(AUTO_EMPTY_STATUS, &RawValue::Int(0));
        status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Washing.code()));
        assert!(mid_job_station_options(&status, true, true).is_empty());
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
    fn clean_genius_requires_known_reported_values_and_verifies_the_setting() {
        let mut before = Status::default();
        before.update(ROUTE, &RawValue::Str(r#"[{"k":"SmartHost","v":0}]"#.into()));
        before.update(GENIUS_MODE, &RawValue::Int(3));
        assert_eq!(genius(&before), Some(0));
        assert_eq!(genius_mode(&before), Some(3));
        let mut after = before.clone();
        after.update(ROUTE, &RawValue::Str(r#"[{"k":"SmartHost","v":2}]"#.into()));
        assert_eq!(
            route_verification(keys::SMART_HOST, 2, &before, &after),
            Verification::Passed
        );
        after.update(ROUTE, &RawValue::Str(r#"[{"k":"SmartHost","v":8}]"#.into()));
        assert_eq!(genius(&after), None);
    }
    use dreame_model::DecodeContext;
    #[test]
    fn route_uses_one_key_and_water_is_part_of_verification() {
        let mut before = Status::new(DecodeContext::default());
        before.update(MODE, &RawValue::Int(0x020a01));
        before.update(WATER, &RawValue::Int(2));
        before.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"CleanRoute","v":1},{"k":"AutoDry","v":1}]"#.into()),
        );
        let choices = route_options(&before).unwrap();
        assert_eq!(choices.property_key, "CleanRoute");
        assert_eq!(
            serde_json::to_value(AutoSwitchSettings::encode_single(choices.property_key, 3))
                .unwrap(),
            json!(r#"{"k":"CleanRoute","v":3}"#)
        );
        let mut after = before.clone();
        after.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"CleanRoute","v":3},{"k":"AutoDry","v":1}]"#.into()),
        );
        assert_eq!(
            route_verification("CleanRoute", 3, &before, &after),
            Verification::Passed
        );
        after.update(WATER, &RawValue::Int(3));
        assert_eq!(
            route_verification("CleanRoute", 3, &before, &after),
            Verification::OtherSettingsChanged
        );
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
    fn zone_uses_a_water_preset_for_numeric_wetness() {
        let mut status = Status::default();
        status.update(MODE, &RawValue::Int(2561));
        assert_eq!(zone_water(&status, Some(32)), Some(WaterVolume::High));
        assert_eq!(zone_water(&status, Some(16)), Some(WaterVolume::Medium));
        assert_eq!(zone_water(&status, Some(5)), Some(WaterVolume::Low));
        status.update(MODE, &RawValue::Int(0x02_0a_01));
        assert_eq!(zone_water(&status, Some(32)), Some(WaterVolume::Medium));
    }

    #[tokio::test]
    async fn a_manual_mode_requires_confirmed_genius_shutdown_and_preserves_packed_values() {
        use dreame_cloud::http::BoxFuture;
        use dreame_cloud::{
            CloudClient, CloudConfig, DeviceInfo, HttpRequest, HttpResponse, HttpTransport, Region,
        };
        use std::sync::{Arc, Mutex};

        struct ModeTransport {
            writes: Mutex<Vec<(i64, Value)>>,
            applies_off: bool,
            reject_mode: bool,
            slow_read: bool,
        }
        impl HttpTransport for ModeTransport {
            fn send(&self, req: HttpRequest) -> BoxFuture<'_, dreame_cloud::Result<HttpResponse>> {
                Box::pin(async move {
                    let reply = if req.path().ends_with("/oauth/token") {
                        json!({"access_token":"test-access","refresh_token":"test-refresh"})
                    } else {
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        let data = &payload["data"];
                        if self.slow_read && data["method"] == "get_properties" {
                            tokio::time::sleep(Duration::from_millis(500)).await;
                        }
                        let mut writes = self.writes.lock().unwrap();
                        let result = match data["method"].as_str().unwrap() {
                            "get_properties" => {
                                let off = self.applies_off && !writes.is_empty();
                                let packed = writes
                                    .last()
                                    .filter(|(id, _)| *id == 23)
                                    .and_then(|(_, value)| value.as_i64())
                                    .unwrap_or(if off { 0x020b00 } else { 0x020a00 });
                                json!([
                                    {"siid":2,"piid":1,"code":0,"value":State::Charging.code()},
                                    {"siid":4,"piid":7,"code":0,"value":TaskStatus::Completed.code()},
                                    {"siid":4,"piid":25,"code":0,"value":SelfWashBaseStatus::Idle.code()},
                                    {"siid":4,"piid":23,"code":0,"value":packed},
                                    {"siid":4,"piid":50,"code":0,"value":format!("[{{\"k\":\"SmartHost\",\"v\":{}}}]", if off {0} else {2})},
                                ])
                            }
                            "set_properties" => {
                                let property = &data["params"][0];
                                writes.push((
                                    property["piid"].as_i64().unwrap(),
                                    property["value"].clone(),
                                ));
                                json!([{"code":i64::from(self.reject_mode && property["piid"] == 23)}])
                            }
                            method => panic!("unexpected method: {method}"),
                        };
                        json!({"code":0,"success":true,"data":{"result":result}})
                    };
                    Ok(HttpResponse {
                        status: 200,
                        body: serde_json::to_vec(&reply).unwrap(),
                    })
                })
            }
        }
        for (applies_off, value, mode_writes, reject_mode, slow_read) in [
            (false, "sweepThenMop", 0, false, false),
            (true, "both", 0, false, false),
            (true, "sweepThenMop", 1, false, false),
            (true, "sweepThenMop", 1, true, false),
            (true, "sweepThenMop", 0, false, true),
        ] {
            let transport = Arc::new(ModeTransport {
                writes: Default::default(),
                applies_off,
                reject_mode,
                slow_read,
            });
            let config = CloudConfig::default().with_transport(transport.clone());
            let client =
                CloudClient::login_with(config, Region::Eu, "test@example.invalid", "test")
                    .await
                    .unwrap();
            let robot = Robot::cloud(
                Arc::new(client),
                DeviceInfo {
                    did: "test".into(),
                    model: "dreame.vacuum.r2253w".into(),
                    firmware: "4.3.6_1639".into(),
                    ..Default::default()
                },
            );
            let (_signal, stop) = tokio::sync::watch::channel(0);
            let receipt = execute_with_journal(
                &robot,
                &Request::Mode {
                    value: value.into(),
                },
                false,
                stop,
                if slow_read {
                    Duration::from_millis(75)
                } else {
                    Duration::from_secs(3)
                },
            )
            .await;
            if slow_read {
                assert_eq!(
                    receipt.unwrap_err().downcast_ref::<Failure>().unwrap().0,
                    StatusCode::REQUEST_TIMEOUT
                );
                assert!(transport.writes.lock().unwrap().is_empty());
                continue;
            }
            let receipt = receipt.unwrap();
            assert!(if reject_mode {
                matches!(receipt, Outcome::Partial)
            } else if applies_off {
                matches!(receipt, Outcome::Verified)
            } else {
                matches!(receipt, Outcome::Unknown)
            });
            let writes = transport.writes.lock().unwrap();
            assert_eq!(writes.len(), 1 + mode_writes);
            assert_eq!(writes[0].0, 50);
            assert!(writes[0].1.as_str().unwrap().contains("SmartHost"));
            if mode_writes == 1 {
                assert_eq!(writes[1], (23, json!(0x020b03)));
            }
        }
    }

    #[tokio::test]
    async fn replacement_waits_for_washing_and_drying_to_end() {
        use dreame_cloud::http::BoxFuture;
        use dreame_cloud::{
            CloudClient, CloudConfig, DeviceInfo, HttpRequest, HttpResponse, HttpTransport, Region,
        };
        use std::sync::{Arc, Mutex};

        struct StationTransport {
            actions: Mutex<Vec<(i64, i64)>>,
            reject_stop: bool,
        }
        impl HttpTransport for StationTransport {
            fn send(&self, req: HttpRequest) -> BoxFuture<'_, dreame_cloud::Result<HttpResponse>> {
                Box::pin(async move {
                    let reply = if req.path().ends_with("/oauth/token") {
                        json!({ "access_token": "test-access", "refresh_token": "test-refresh" })
                    } else {
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        let data = &payload["data"];
                        let mut actions = self.actions.lock().unwrap();
                        let result = match data["method"].as_str().unwrap() {
                            "get_properties" => {
                                let (state, task, station) = match actions.len() {
                                    0 => (
                                        State::Washing,
                                        TaskStatus::AreaCleaningWashingPaused,
                                        SelfWashBaseStatus::Washing,
                                    ),
                                    1 => (
                                        State::Drying,
                                        TaskStatus::Completed,
                                        SelfWashBaseStatus::Drying,
                                    ),
                                    2 => (
                                        State::Charging,
                                        TaskStatus::Completed,
                                        SelfWashBaseStatus::Idle,
                                    ),
                                    _ => (
                                        State::Sweeping,
                                        TaskStatus::AutoCleaning,
                                        SelfWashBaseStatus::Idle,
                                    ),
                                };
                                json!([
                                    {"siid":2,"piid":1,"code":0,"value":state.code()},
                                    {"siid":4,"piid":7,"code":0,"value":task.code()},
                                    {"siid":4,"piid":25,"code":0,"value":station.code()},
                                ])
                            }
                            "action" => {
                                let params = &data["params"];
                                let action = (
                                    params["siid"].as_i64().unwrap(),
                                    params["aiid"].as_i64().unwrap(),
                                );
                                if action == (4, 4) {
                                    assert_eq!(params["in"][0]["value"], "3,0");
                                }
                                actions.push(action);
                                json!({"code":i64::from(self.reject_stop && action == (4, 2))})
                            }
                            method => panic!("unexpected method: {method}"),
                        };
                        json!({"code":0,"success":true,"data":{"result":result}})
                    };
                    Ok(HttpResponse {
                        status: 200,
                        body: serde_json::to_vec(&reply).unwrap(),
                    })
                })
            }
        }

        for reject_stop in [false, true] {
            let transport = Arc::new(StationTransport {
                actions: Mutex::new(Vec::new()),
                reject_stop,
            });
            let config = CloudConfig::default().with_transport(transport.clone());
            let client =
                CloudClient::login_with(config, Region::Eu, "test@example.invalid", "test")
                    .await
                    .unwrap();
            let robot = Robot::cloud(
                Arc::new(client),
                DeviceInfo {
                    did: "test".into(),
                    model: "dreame.vacuum.r2253w".into(),
                    firmware: "4.3.6_1639".into(),
                    ..Default::default()
                },
            );
            let (_signal, stop) = tokio::sync::watch::channel(0);
            let receipt =
                execute_with_journal(&robot, &Request::Start, true, stop, Request::Start.ttl())
                    .await
                    .unwrap();
            let actions = transport.actions.lock().unwrap();
            if reject_stop {
                assert!(matches!(receipt, Outcome::StopUnconfirmed));
                assert_eq!(*actions, [(4, 2)]);
            } else {
                assert!(matches!(receipt, Outcome::Verified));
                assert_eq!(*actions, [(4, 2), (4, 4), (2, 1)]);
            }
        }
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
            (STATE, State::Charging.code()), (CHARGING, ChargingStatus::Charging.code()),
            (TASK, TaskStatus::Completed.code()), (STATION, SelfWashBaseStatus::Idle.code()),
            (CLEANING_PAUSED, 0), (error, 0), (battery, 80),
        ] { status.update(id, &RawValue::Int(value)); }
        assert!(navigation_status_safe(&status, model));
        assert!(!drive_phase_ready(&status, false));
        for property in [STATE, CHARGING, TASK, STATION, CLEANING_PAUSED, error, battery] {
            let mut partial = Status::default();
            for (key, value) in status.raw.iter().filter(|(key, _)| **key != property) {
                partial.update(*key, value);
            }
            assert!(!navigation_status_safe(&partial, model), "missing {property:?}");
        }
        for (property, unsafe_value, restored) in [
            (battery, 19, 80), (error, 12, 0), (CLEANING_PAUSED, 1, 0),
            (STATION, SelfWashBaseStatus::Washing.code(), SelfWashBaseStatus::Idle.code()),
            (TASK, TaskStatus::AutoCleaning.code(), TaskStatus::Completed.code()),
        ] {
            status.update(property, &RawValue::Int(unsafe_value));
            assert!(!navigation_status_safe(&status, model));
            status.update(property, &RawValue::Int(restored));
        }
        status.update(STATE, &RawValue::Int(State::RemoteControl.code()));
        assert!(!navigation_status_safe(&status, model));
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
            assert!(!is_docked_for_drive_recovery(&partial), "missing {property:?}");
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
        let mop = FaultAlert { code: 68, meaning: 68 };
        assert_eq!(visible_faults(&status, model, true), vec![FaultAlert { code: 68, meaning: 68 }]);
        status.update(faults, &RawValue::Str("12".into()));
        assert_eq!(visible_faults(&status, model, true), vec![FaultAlert { code: 12, meaning: 12 }, FaultAlert { code: 68, meaning: 68 }]);
        status.update(faults, &RawValue::Str("68,68,12".into()));
        assert_eq!(visible_faults(&status, model, true), vec![mop, FaultAlert { code: 12, meaning: 12 }]);
        status.update(STATE, &RawValue::Int(State::Charging.code()));
        assert_eq!(visible_faults(&status, model, true), vec![FaultAlert { code: 12, meaning: 12 }]);
        status.update(faults, &RawValue::Str("68".into()));
        assert!(visible_faults(&status, model, true).is_empty());
        assert_eq!(status.error.map(|e| e.code()), Some(68));
        assert_eq!(status.faults.as_ref().unwrap().codes, vec![68]);
        assert_eq!(visible_faults(&status, model, false), vec![FaultAlert { code: 68, meaning: 68 }]);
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
