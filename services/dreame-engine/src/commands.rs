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
    DirtyWaterTankStatus, DustBagStatus, SelfWashBaseStatus, State, SuctionLevel, WaterVolume,
};
use dreame_model::{Command, Feature, Status, commands as wire};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashSet, time::Duration};

const STATE: PropId = PropId::new(2, 1);
const SUCTION: PropId = PropId::new(4, 4);
const WATER: PropId = PropId::new(4, 5);
const MODE: PropId = PropId::new(4, 23);
const ROUTE: PropId = PropId::new(4, 50);
const STATION: PropId = PropId::new(4, 25);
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

fn wetness_level(robot: &Robot, status: &Status) -> Option<u8> {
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

fn station_options(robot: &Robot, s: &Status) -> Vec<&'static str> {
    let docked = phase(s) == "docked";
    let mut out = Vec::new();
    if robot.has(Feature::SelfWashBase) == Some(true) {
        match s.station.self_wash_base.and_then(|v| v.known()) {
            Some(SelfWashBaseStatus::Washing) => out.push("stopWash"),
            Some(SelfWashBaseStatus::Drying) => out.push("stopDry"),
            Some(SelfWashBaseStatus::Paused) => out.push("wash"),
            Some(SelfWashBaseStatus::Idle) if docked => out.extend(["wash", "dry"]),
            _ => {}
        }
    }
    if docked && robot.has(Feature::AutoEmptyBase) == Some(true) {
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
            CleanWaterTankStatus::Installed => "installed",
            CleanWaterTankStatus::NotInstalled => "missing",
            CleanWaterTankStatus::LowWater => "lowSupply",
            CleanWaterTankStatus::Checking => "checking",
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
        "station": station_options(robot, s),
        "stationStatus": s.station.self_wash_base.and_then(|v| v.known()).map(|value| match value {
            SelfWashBaseStatus::Idle => "stationIdle",
            SelfWashBaseStatus::Washing => "stationWashing",
            SelfWashBaseStatus::Drying => "stationDrying",
            SelfWashBaseStatus::Paused => "stationPaused",
            SelfWashBaseStatus::CleanAddWater => "stationRinsing",
            _ => "stationReturning",
        }),
        "supplies": station_supplies(s), "deviceSettings": device_settings::values(s),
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
    Property(PropId, RawValue),
    Route(&'static str, i64, Status),
    MapEdit(i64, dreame::mapedit::Edit),
    Consumable(Consumable, ConsumableLife),
    Ack,
}

fn valid_passes(passes: Option<u32>) -> anyhow::Result<()> {
    anyhow::ensure!(
        passes.is_none_or(|n| (1..=2).contains(&n)),
        "invalid pass count"
    );
    Ok(())
}

async fn prepare(robot: &Robot, request: &Request) -> anyhow::Result<(Command, Verify)> {
    use Request::*;
    let status = match request {
        Stop => return Ok((wire::stop(), Verify::Ack)),
        Mode { .. } | Route { .. } => fresh(robot, &[STATE, MODE, ROUTE, WATER, WETNESS]).await?,
        Zone { .. } => fresh(robot, &[STATE, MODE, SUCTION, WATER, WETNESS]).await?,
        Setting { setting } => fresh(robot, &[STATE, setting.property()]).await?,
        ResetConsumable { id } => {
            let part =
                Consumable::from_siid(*id).ok_or_else(|| anyhow::anyhow!("unknown consumable"))?;
            let current = fresh(robot, &[STATE, part.percent_prop(), part.time_prop()]).await?;
            anyhow::ensure!(
                matches!(phase(&current), "idle" | "docked"),
                "robot is cleaning"
            );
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
        request => {
            let properties: &[_] = match request {
                Suction { .. } => &[STATE, SUCTION],
                Water { .. } => &[STATE, MODE, ROUTE, WATER, WETNESS],
                Wetness { .. } => &[STATE, WETNESS],
                Wash | Dry | Empty | StopWash | StopDry => &[STATE, STATION],
                _ => &[STATE],
            };
            fresh(robot, properties).await?
        }
    };
    let phase = phase(&status);
    let free = phase == "idle" || phase == "docked";
    anyhow::ensure!(
        match request {
            Pause => phase == "cleaning",
            Resume => phase == "paused",
            Dock => matches!(phase, "idle" | "cleaning" | "paused" | "error"),
            StopWash | StopDry | Wash | Dry | Empty => true,
            Setting { setting } if setting.can_set_while_busy() => true,
            _ => free,
        },
        "action unavailable in current phase"
    );
    let action = match request {
        Start | Resume => (wire::start(), Verify::State("cleaning")),
        Pause => (wire::pause(), Verify::State("paused")),
        Dock => (wire::dock(), Verify::State("returning")),
        Setting { setting } => property(setting.command(&status)?),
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
            anyhow::ensure!(zone_has_floor(&map, rect), "area has no floor");
            let mode = mode(&status).ok_or_else(|| anyhow::anyhow!("cleaning mode unavailable"))?;
            let suction = status.suction.map(|value| value.code());
            let water = water_level(&status).map(|value| value.code());
            anyhow::ensure!(
                (mode == CleaningMode::Mopping || suction.is_some())
                    && (mode == CleaningMode::Sweeping
                        || (status.wetness.is_none_or(|x| x == 0) && water.is_some())),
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
            property(wire::set_mop_mode(
                &status.cleaning_mode.unwrap(),
                chosen,
                status.ctx.polarity,
            )?)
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
                Wash if status.station.self_wash_base.and_then(|v| v.known())
                    == Some(SelfWashBaseStatus::Paused) =>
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
                station_options(robot, &status).contains(&name),
                "station operation unavailable"
            );
            let cmd = if name == "empty" {
                wire::start_auto_empty()
            } else {
                wire::station(setting, robot.capabilities().and_then(|c| c.fw_build))
            };
            (cmd, Verify::Ack)
        }
        Stop | ResetConsumable { .. } => unreachable!(),
    };
    Ok(action)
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

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Accepted,
    Verified,
    Unknown,
    Submitted,
    SettingsChanged,
}

pub async fn execute(
    robot: &Robot,
    request: &Request,
    mut stop: tokio::sync::watch::Receiver<u64>,
) -> anyhow::Result<Outcome> {
    let (command, verify) = tokio::select! {
        biased;
        _ = stop.changed(), if !matches!(request, Request::Stop) => anyhow::bail!("interrupted by stop"),
        result = tokio::time::timeout(Duration::from_secs(12), prepare(robot, request)) => result??,
    };
    if !matches!(request, Request::Stop) && stop.has_changed().unwrap_or(true) {
        anyhow::bail!("interrupted by stop");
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
            return Err(error);
        }
        _ => return Ok(Outcome::Unknown),
    };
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
        _ = stop.changed(), if !matches!(request, Request::Stop) => None,
        result = tokio::time::timeout(Duration::from_secs(verify_seconds), verify_after(robot, verify)) => result.ok(),
    };
    Ok(match (verification, code) {
        (Some(Ok(Verification::Passed)), _) => Outcome::Verified,
        (Some(Ok(Verification::OtherSettingsChanged)), _) => Outcome::SettingsChanged,
        (_, Some(0)) => Outcome::Accepted,
        _ => Outcome::Submitted,
    })
}

async fn send_once(robot: &Robot, command: &Command) -> anyhow::Result<Option<i64>> {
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
        Verify::State(expected) => {
            let status = fresh(robot, &[STATE]).await?;
            phase(&status) == expected || expected == "returning" && phase(&status) == "docked"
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
