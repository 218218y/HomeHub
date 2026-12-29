//! What this robot can be asked for: modes, routes, water, suction and station work.

use super::*;

pub(in crate::commands) fn mode(s: &Status) -> Option<CleaningMode> {
    s.cleaning_mode?.logical(s.ctx.polarity).known()
}

pub(in crate::commands) fn water_level(s: &Status) -> Option<WaterVolume> {
    if s.ctx.self_wash_base {
        let group = s.cleaning_mode?;
        WaterVolume::from_code(i64::from(group.hi))
    } else {
        s.water_volume?.known()
    }
}

pub(in crate::commands) fn water_write(
    status: &Status,
    value: WaterVolume,
) -> anyhow::Result<Command> {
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

pub(in crate::commands) fn mode_key(mode: CleaningMode) -> &'static str {
    match mode {
        CleaningMode::Sweeping => "sweep",
        CleaningMode::Mopping => "mop",
        CleaningMode::SweepingAndMopping => "both",
        CleaningMode::MoppingAfterSweeping => "sweepThenMop",
    }
}

pub(super) fn l20_variant(model: &str) -> Option<&str> {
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

pub(super) fn supported_wetness(
    model: &str,
    firmware: &str,
    discovered: bool,
    status: &Status,
) -> Option<u8> {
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

pub(in crate::commands) fn modes(robot: &Robot, status: &Status) -> Vec<CleaningMode> {
    supported_modes(
        &robot.cloud_link().device.model,
        robot
            .capabilities()
            .is_some_and(|c| c.has_flag("MOPPING_AFTER_SWEEPING")),
        status,
    )
}

pub(super) fn supported_modes(
    model: &str,
    discovered_sequence: bool,
    status: &Status,
) -> Vec<CleaningMode> {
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

pub(in crate::commands) struct RouteOptions {
    pub(in crate::commands) property_key: &'static str,
    pub(in crate::commands) options: &'static [(&'static str, i64)],
    pub(in crate::commands) current: i64,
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

pub(in crate::commands) fn route_options(s: &Status) -> Option<RouteOptions> {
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
pub(super) fn mid_job_station_options(
    s: &Status,
    wash_base: bool,
    empty_base: bool,
) -> Vec<&'static str> {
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

pub(in crate::commands) fn station_options(
    robot: &Robot,
    s: &Status,
    after_cancel: bool,
) -> Vec<&'static str> {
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

pub(super) fn station_supplies(s: &Status) -> Vec<Value> {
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

pub(in crate::commands) fn genius(status: &Status) -> Option<i64> {
    status
        .settings
        .as_ref()?
        .get(keys::SMART_HOST)
        .filter(|code| (0..=2).contains(code))
}

pub(in crate::commands) const SUCTION_MAX_KEY: &str = "SuctionMax";
pub(crate) const CUSTOMIZED_CLEANING: PropId = PropId::new(4, 26);

pub(in crate::commands) fn maximum_suction_active(status: &Status) -> Option<bool> {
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
pub(in crate::commands) fn customized_cleaning_off(status: &Status) -> Option<bool> {
    match status.raw.get(&CUSTOMIZED_CLEANING)? {
        RawValue::Int(0) | RawValue::Bool(false) => Some(true),
        RawValue::Int(1) | RawValue::Bool(true) => Some(false),
        _ => None,
    }
}

pub(in crate::commands) fn maximum_suction_available(status: &Status) -> bool {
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

pub(in crate::commands) fn genius_mode(status: &Status) -> Option<i64> {
    status
        .raw
        .get(&GENIUS_MODE)?
        .as_i64()
        .filter(|code| matches!(code, 2 | 3))
}

pub(super) fn genius_key(code: i64) -> &'static str {
    match code {
        1 => "routine",
        2 => "deep",
        _ => "off",
    }
}
