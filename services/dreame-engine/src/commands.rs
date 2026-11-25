use crate::device_settings::{self, DeviceSetting};
use crate::maintenance;
use crate::maps;
use dreame::Robot;
use dreame::control::{self, CleanOptions};
use dreame::robot::Link;
use dreame_cloud::{PropId, RawValue};
use dreame_map::model::Rect;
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

fn supported_wetness(model: &str, firmware: &str, discovered: bool, status: &Status) -> Option<u8> {
    // Tasshack's DEVICE_INFO lists numeric wetness on these L20 variants from
    // builds 1617/1618. The pinned discovery table does not list those models.
    let listed = l20_variant(model).is_some_and(|variant| {
        let first_build = if variant == "r2253" { 1617 } else { 1618 };
        firmware
            .rsplit_once('_')
            .and_then(|(_, build)| build.parse::<u32>().ok())
            .is_some_and(|build| build >= first_build)
    });
    let level = u8::try_from(status.wetness?).ok()?;
    ((discovered || listed) && (1..=32).contains(&level)).then_some(level)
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
    let filter = FaultFilter {
        legacy_warnings: status.ctx.legacy_warnings
            || matches!(l20_variant(model), Some(variant) if variant != "r2253"),
        charging: status
            .charging
            .is_some_and(|value| value.is(ChargingStatus::Charging)),
        self_wash_base,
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
    if faults.is_empty() {
        faults.extend(
            status
                .error
                .map(|error| error.code())
                .filter(|code| *code > 0)
                .and_then(visible),
        );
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

fn station_options(robot: &Robot, s: &Status, after_cancel: bool) -> Vec<&'static str> {
    let mut out = Vec::new();
    if robot.has(Feature::SelfWashBase) == Some(true) {
        if !after_cancel {
            match station_state(s) {
                Some(SelfWashBaseStatus::Washing | SelfWashBaseStatus::CleanAddWater) => {
                    return vec!["stopWash"];
                }
                Some(SelfWashBaseStatus::Drying) => return vec!["stopDry"],
                _ if washing_paused(s) => return vec!["wash"],
                _ => {}
            }
        }
        if after_cancel || (free_for_work(s) && station_state(s) == Some(SelfWashBaseStatus::Idle))
        {
            out.push("wash");
            if at_dock(s) {
                out.push("dry");
            }
        }
    }
    if at_dock(s)
        && (after_cancel || free_for_work(s))
        && robot.has(Feature::AutoEmptyBase) == Some(true)
    {
        out.push("empty");
    }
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

async fn fresh(robot: &Robot, ids: &[PropId]) -> anyhow::Result<Status> {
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

fn valid_passes(passes: Option<u32>) -> anyhow::Result<()> {
    anyhow::ensure!(
        passes.is_none_or(|n| (1..=3).contains(&n)),
        "invalid pass count"
    );
    Ok(())
}

impl Request {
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
                | Self::Wash
                | Self::Dry
                | Self::Empty
        )
    }
}

async fn prepare(
    robot: &Robot,
    request: &Request,
    after_cancel: bool,
) -> anyhow::Result<(Command, Verify)> {
    use Request::*;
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
                    && station_state(&status) == Some(SelfWashBaseStatus::Paused) =>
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
        Stop | ResetConsumable { .. } => unreachable!(),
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

#[derive(Clone, Copy, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Accepted,
    Verified,
    Unknown,
    Submitted,
    SettingsChanged,
    StopUnconfirmed,
}

pub async fn execute(
    robot: &Robot,
    request: &Request,
    interrupt: bool,
    mut stop: tokio::sync::watch::Receiver<u64>,
) -> anyhow::Result<Outcome> {
    let explicit_stop = matches!(request, Request::Stop);
    if interrupt {
        anyhow::ensure!(
            request.can_replace_work(),
            "this command cannot replace a task"
        );
        // Validate the requested settings or map selection before ending any work.
        tokio::select! {
            biased;
            _ = stop.changed() => anyhow::bail!("interrupted by stop"),
            result = tokio::time::timeout(Duration::from_secs(12), prepare(robot, request, true)) => { result??; }
        }
    }
    if explicit_stop || interrupt {
        let Some(stopped) = cancel_work(robot, (!explicit_stop).then_some(&mut stop)).await else {
            return Ok(Outcome::StopUnconfirmed);
        };
        if explicit_stop || (matches!(request, Request::Dock) && phase(&stopped) == "docked") {
            return Ok(Outcome::Verified);
        }
    }
    let (mut command, mut verify) = tokio::select! {
        biased;
        _ = stop.changed() => anyhow::bail!("interrupted by stop"),
        result = tokio::time::timeout(Duration::from_secs(12), prepare(robot, request, false)) => result??,
    };
    if stop.has_changed().unwrap_or(true) {
        anyhow::bail!("interrupted by stop");
    }
    let switched_from_genius = matches!(
        verify,
        Verify::Mode {
            genius: Some(1 | 2),
            ..
        }
    );
    if switched_from_genius {
        let off_result =
            tokio::time::timeout(Duration::from_secs(10), send_once(robot, &genius_write(0))).await;
        if let Ok(Ok(Some(code))) = off_result {
            anyhow::ensure!(code == 0, "robot refused to turn off CleanGenius");
        }
        // Re-read the switch and rebuild the manual write from the latest packed value.
        let next = tokio::select! {
            biased;
            _ = stop.changed() => return Ok(Outcome::Unknown),
            result = tokio::time::timeout(Duration::from_secs(8), prepare(robot, request, false)) => result,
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
            return Ok(Outcome::Unknown);
        };
        if stop.has_changed().unwrap_or(true) {
            return Ok(Outcome::Unknown);
        }
        if already_set {
            return Ok(Outcome::Verified);
        }
        command = new_command;
        verify = new_verify;
    }
    // Once sending starts, transport errors and timeouts can both mean the command ran.
    let code = match tokio::time::timeout(Duration::from_secs(12), send_once(robot, &command)).await
    {
        Ok(Ok(value)) => value,
        Ok(Err(error))
            if matches!(
                error.downcast_ref::<dreame_cloud::Error>(),
                Some(dreame_cloud::Error::Api { .. })
            ) =>
        {
            if switched_from_genius {
                return Ok(Outcome::Unknown);
            }
            return Err(error);
        }
        _ => return Ok(Outcome::Unknown),
    };
    if switched_from_genius && code.is_some_and(|code| code != 0) {
        return Ok(Outcome::Unknown);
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
) -> Option<Status> {
    let status = until_stop(
        &mut stop,
        tokio::time::timeout(Duration::from_secs(4), fresh(robot, ACTIVITY)),
    )
    .await?
    .ok()?
    .ok()?;
    let observes_task = status.task_status.is_some() || robot.status().task_status.is_some();
    let observes_station =
        status.station.self_wash_base.is_some() || robot.status().station.self_wash_base.is_some();
    let mut sent = HashSet::new();
    let mut idle_reads = 0;
    let mut deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut current = Some(status);
    loop {
        if stop
            .as_ref()
            .is_some_and(|stop| stop.has_changed().unwrap_or(true))
        {
            return None;
        }
        if let Some(status) = current {
            if free_for_work(&status)
                && (!observes_task || status.task_status.is_some())
                && (!observes_station || station_state(&status) == Some(SelfWashBaseStatus::Idle))
            {
                idle_reads += 1;
                if idle_reads == 2 {
                    return Some(status);
                }
            } else {
                idle_reads = 0;
            }
            if let Some(step) = cancel_action(&status).filter(|step| sent.insert(*step)) {
                let command = match step {
                    CancelAction::Job => wire::stop(),
                    CancelAction::Drying => station_command(robot, StationOp::StopDrying),
                };
                if let Ok(Ok(Some(code))) =
                    tokio::time::timeout(Duration::from_secs(8), send_once(robot, &command)).await
                    && code != 0
                {
                    return None;
                }
                // An ended wash may turn into drying. Give each distinct
                // operation time to settle without repeating either write.
                deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            }
        } else {
            idle_reads = 0;
        }
        if tokio::time::Instant::now() >= deadline {
            return None;
        }
        current = until_stop(&mut stop, async {
            tokio::time::sleep(Duration::from_millis(650)).await;
            tokio::time::timeout_at(deadline, fresh(robot, ACTIVITY)).await
        })
        .await?
        .ok()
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
        }
        impl HttpTransport for ModeTransport {
            fn send(&self, req: HttpRequest) -> BoxFuture<'_, dreame_cloud::Result<HttpResponse>> {
                Box::pin(async move {
                    let reply = if req.path().ends_with("/oauth/token") {
                        json!({"access_token":"test-access","refresh_token":"test-refresh"})
                    } else {
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        let data = &payload["data"];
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
                                json!([{"code":0}])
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
        for (applies_off, value, mode_writes) in [
            (false, "sweepThenMop", 0),
            (true, "both", 0),
            (true, "sweepThenMop", 1),
        ] {
            let transport = Arc::new(ModeTransport {
                writes: Default::default(),
                applies_off,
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
            let receipt = execute(
                &robot,
                &Request::Mode {
                    value: value.into(),
                },
                false,
                stop,
            )
            .await
            .unwrap();
            assert!(if applies_off {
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
            let receipt = execute(&robot, &Request::Start, true, stop).await.unwrap();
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
