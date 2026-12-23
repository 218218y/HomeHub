use super::status::{
    ACTIVITY, CUSTOMIZED_CLEANING, GENIUS_MODE, MODE, ROUTE, STATION_READINESS, SUCTION,
    SUCTION_MAX_KEY, WATER, WETNESS, active_work, free_for_work, genius, genius_mode,
    maximum_suction_available, mode, mode_key, modes, motion_readiness_properties,
    navigation_status_safe, phase, route_options, station_options, washing_paused, water_level,
    water_write, wetness_level,
};
use super::{
    Request, fresh,
    verify::{COMPOSITE_PROPERTIES, CompositeControl, Verify},
};
use crate::maps;
use dreame::Robot;
use dreame::control::{self, CleanOptions};
use dreame_cloud::{PropId, RawValue};
use dreame_map::model::{Point, Rect};
use dreame_model::codec::auto_switch::{AutoSwitchSettings, keys};
use dreame_model::codec::consumables::Consumable;
use dreame_model::codec::custom_clean::ZoneClean;
use dreame_model::codec::station::StationOp;
use dreame_model::enums::{CleaningMode, CodeEnum, SelfWashBaseStatus, SuctionLevel, WaterVolume};
use dreame_model::{Command, Status, commands as wire};
use std::collections::HashSet;

fn setting_preflight_properties(setting: &crate::device_settings::DeviceSetting) -> Vec<PropId> {
    let mut ids = setting.read_properties();
    if setting.property() == ROUTE {
        for id in [MODE, ROUTE, WATER, WETNESS] {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
    }
    ids
}

const LOCATE_VOLUME: PropId = PropId::new(7, 1);

fn locate_command(status: &Status) -> anyhow::Result<(Command, Verify)> {
    // A fresh response from the speaker service is a conservative prerequisite,
    // not proof the sound was played. There is no observable playback state.
    anyhow::ensure!(
        status.volume.is_some_and(|n| (0..=100).contains(&n)),
        "speaker unavailable"
    );
    Ok((wire::locate(), Verify::Ack))
}

fn valid_passes(passes: Option<u32>) -> anyhow::Result<()> {
    anyhow::ensure!(
        passes.is_none_or(|n| (1..=3).contains(&n)),
        "invalid pass count"
    );
    Ok(())
}

// A guarded independent-pass command is eligible only when the freshly
// observed robot mode still agrees with the preview. The old unguarded
// request remains compatible with existing clients and saved room shortcuts.
fn independent_mode_guard(
    status: &Status,
    expected: Option<&str>,
    passes: Option<u32>,
    rooms: bool,
) -> anyhow::Result<()> {
    let Some(expected) = expected else {
        return Ok(());
    };
    anyhow::ensure!(
        matches!(expected, "both" | "sweepThenMop" | "sweep" | "mop")
            && passes
                .is_some_and(|n| (1..=3).contains(&n) && (expected != "sweepThenMop" || n == 1)),
        "invalid independent native cleaning plan"
    );
    anyhow::ensure!(
        free_for_work(status)
            && genius(status).is_none_or(|code| code == 0)
            && mode(status).map(mode_key) == Some(expected),
        "cleaning mode changed or robot busy"
    );
    if rooms {
        anyhow::ensure!(
            status
                .raw
                .get(&PropId::new(4, 26))
                .and_then(RawValue::as_i64)
                == Some(0),
            "disable customized cleaning for independent passes"
        );
    }
    Ok(())
}

pub(super) async fn prepare(
    robot: &Robot,
    request: &Request,
    after_cancel: bool,
) -> anyhow::Result<(Command, Verify)> {
    use Request::*;
    if let StartAllStage {
        map_id,
        revision,
        expected_mode,
    } = request
    {
        anyhow::ensure!(!after_cancel, "coordinated plan cannot replace work");
        maps::read_target(robot, map_id.0, revision).await?;
        let status = fresh(robot, &[ACTIVITY, &[MODE, ROUTE]].concat()).await?;
        independent_mode_guard(&status, Some(expected_mode), Some(1), false)?;
        return Ok((wire::start(), Verify::State("cleaning")));
    }
    if let StartNativeShortcut {
        shortcut_id,
        revision,
        map_id,
        map_revision,
        stages,
        ..
    } = request
    {
        anyhow::ensure!(!after_cancel, "native shortcut cannot replace work");
        let command = crate::native_shortcuts::prepare_start(
            robot,
            *shortcut_id,
            map_id.0,
            map_revision,
            revision,
            *stages,
        )
        .await?;
        if !super::shortcut_qualification_ready(robot).await? {
            return Err(super::Failure(axum::http::StatusCode::LOCKED).into());
        }
        return Ok((command, Verify::NativeShortcut(*shortcut_id)));
    }
    // Native point navigation is distinct from cleaning a zone. Validate the
    // current active map and fresh robot readiness before constructing it.
    if let GoTo {
        map_id,
        revision,
        point,
    } = request
    {
        anyhow::ensure!(
            !after_cancel && point.iter().all(|n| n.is_finite() && n.abs() < 100_000.),
            "invalid destination"
        );
        let map = maps::read_navigation_target(robot, map_id.0, revision).await?;
        let p = Point::new(point[0].round(), point[1].round());
        anyhow::ensure!(
            !map.restrictions.no_go.iter().any(|rect| rect.contains(p)),
            "restricted destination"
        );
        let command = control::go_to(&map, p)?;
        // Navigation can depart a quiet charging dock. Manual drive still cannot.
        let status = fresh(robot, &motion_readiness_properties()).await?;
        anyhow::ensure!(
            navigation_status_safe(&status, &robot.cloud_link().device.model),
            "robot is not ready for navigation"
        );
        return Ok((command, Verify::Ack));
    }
    if matches!(request, DrainRobotWater | CleanStation) {
        anyhow::ensure!(!after_cancel, "maintenance cannot replace work");
        return super::station_maintenance::prepare(robot, request).await;
    }
    let setting_properties = match request {
        Setting { setting } => setting_preflight_properties(setting),
        _ => Vec::new(),
    };
    let extras: &[PropId] = match request {
        Suction { value } if value == "maximum" => {
            &[MODE, WATER, WETNESS, SUCTION, ROUTE, CUSTOMIZED_CLEANING]
        }
        Mode { .. } | Suction { .. } => COMPOSITE_PROPERTIES,
        Route { .. } => &[MODE, ROUTE, WATER, WETNESS],
        Zone { .. } => &[MODE, SUCTION, WATER, WETNESS, ROUTE],
        ExclusionClean { .. } => &[MODE, SUCTION, WATER, WETNESS, ROUTE, PropId::new(4, 26)],
        Rooms { .. } => &[ROUTE],
        CleanGenius { .. } => &[ROUTE, MODE, WATER, WETNESS],
        CleanGeniusMode { .. } => &[ROUTE, GENIUS_MODE],
        Setting { .. } => &setting_properties,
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
        Locate { .. } => &[LOCATE_VOLUME],
        Water { .. } => &[MODE, ROUTE, WATER, WETNESS],
        Wetness { .. } => &[WETNESS],
        Wash | Empty => STATION_READINESS,
        _ => &[],
    };
    // Repeat-cleaning configuration requires an identified saved map, not a
    // temporary or ambiguous floor. Read it before the final activity check.
    if let Setting { setting } = request {
        setting.validate_robot(robot)?;
        if setting.requires_saved_map() {
            let floors = maps::read_floors(robot).await?;
            anyhow::ensure!(floors.active.is_some(), "saved map unavailable");
        }
    }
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
            Setting { setting } if setting.requires_saved_map() => free_for_work(&status),
            _ => after_cancel || free_for_work(&status),
        },
        "action unavailable in current phase"
    );
    let action = match request {
        Start | Resume => (wire::start(), Verify::State("cleaning")),
        StartAllStage { .. }
        | CoordinatedClean { .. }
        | CoordinatedShortcut { .. }
        | CoordinatedPause { .. }
        | CoordinatedResume { .. }
        | CoordinatedStop { .. }
        | RemoveMapHold { .. } => anyhow::bail!("not a manual cleaning command"),
        Pause => (wire::pause(), Verify::State("paused")),
        Dock => (wire::dock(), Verify::State("returning")),
        Locate { .. } => locate_command(&status)?,
        Setting { setting } => {
            setting.validate_observation(robot, &status)?;
            let command = setting.command(&status)?;
            if let Some((key, code)) = setting.auto_switch_write(&status)? {
                (command, Verify::Route(key, code, status))
            } else if let Some(guard) = setting.station_guard() {
                let Command::SetProperty { value, .. } = &command else {
                    anyhow::bail!("expected station property write")
                };
                let expected = value
                    .as_i64()
                    .ok_or_else(|| anyhow::anyhow!("invalid station property value"))?;
                let digest = super::verify::station_proof(guard, &status)
                    .ok_or_else(|| anyhow::anyhow!("station dependencies unavailable"))?;
                (
                    command,
                    Verify::GuardedStation {
                        guard,
                        expected,
                        digest,
                    },
                )
            } else if setting.property() == crate::device_settings::OFF_PEAK_CHARGING {
                let Command::SetProperty { value, .. } = &command else {
                    anyhow::bail!("expected charging window write")
                };
                let expected = dreame_model::codec::off_peak::OffPeakCharging::decode(value)?;
                (command, Verify::OffPeak(expected))
            } else if setting.property() == dreame_model::codec::dnd::DND_TASK {
                let Command::SetProperty { value, .. } = &command else {
                    anyhow::bail!("expected DND task write")
                };
                let expected = crate::device_settings::dnd_task_json(value)
                    .ok_or_else(|| anyhow::anyhow!("invalid DND task write"))?;
                let task_id = match setting {
                    crate::device_settings::DeviceSetting::DndTaskEdit { value } => {
                        i64::from(value.id)
                    }
                    crate::device_settings::DeviceSetting::DndTaskDelete { value } => {
                        i64::from(value.id)
                    }
                    crate::device_settings::DeviceSetting::DndTaskAdd { .. } => expected
                        .as_array()
                        .and_then(|tasks| tasks.last())
                        .and_then(|task| task.get("id"))
                        .and_then(serde_json::Value::as_i64)
                        .ok_or_else(|| anyhow::anyhow!("missing new DND task identity"))?,
                    _ => expected[0]["id"]
                        .as_i64()
                        .ok_or_else(|| anyhow::anyhow!("missing DND task identity"))?,
                };
                (command, Verify::DndTask(expected, task_id))
            } else if [
                dreame_model::codec::dnd::DND_START,
                dreame_model::codec::dnd::DND_END,
            ]
            .contains(&setting.property())
            {
                let Command::SetProperty { id, value } = &command else {
                    anyhow::bail!("expected DND clock write")
                };
                let verify = Verify::Clock(*id, dreame_model::codec::HhMm::decode(value)?);
                (command, verify)
            } else {
                property(command)
            }
        }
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
            expected_mode,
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
            let profiles_available = rooms.iter().all(|id| {
                map.rooms
                    .get(id)
                    .and_then(|room| room.settings.as_ref())
                    .is_some_and(|settings| settings.len() >= 3)
            });
            let mut options = CleanOptions {
                passes: *passes,
                ..Default::default()
            };
            if expected_mode.is_some() || !profiles_available {
                if expected_mode.is_some() {
                    anyhow::ensure!(!after_cancel, "independent plan cannot replace work");
                }
                let observed = fresh(
                    robot,
                    &[
                        ACTIVITY,
                        &[MODE, ROUTE, CUSTOMIZED_CLEANING, SUCTION, WATER, WETNESS],
                    ]
                    .concat(),
                )
                .await?;
                if expected_mode.is_some() {
                    independent_mode_guard(&observed, expected_mode.as_deref(), *passes, true)?;
                }
                if !profiles_available {
                    options =
                        global_room_options(&observed, wetness_level(robot, &observed), *passes)?;
                }
            }
            (
                control::clean_rooms(&map, rooms, options)?,
                Verify::State("cleaning"),
            )
        }
        ExclusionClean {
            map_id,
            calibration,
            mode: desired,
            native_only,
            settings,
        } => {
            use crate::living_kitchen::{PlanMode, preview};
            anyhow::ensure!(!after_cancel, "exclusion plan cannot replace work");
            let (map, restrictions_verified) =
                maps::read_exclusion_target(robot, map_id.0, &calibration.revision).await?;
            let report = preview(&map, calibration)
                .ok_or_else(|| anyhow::anyhow!("invalid exclusion plan"))?;
            let stage = match desired {
                PlanMode::Sweep => &report.sweep,
                PlanMode::Mop => &report.mop,
            };
            anyhow::ensure!(
                stage.all_rooms,
                "a selected room has no cleanable floor in this mode"
            );
            // Map reads may be slow. Re-read settings and readiness just before building
            // the motion command, not from the UI or from the initial preflight.
            let status = fresh(robot, &[ACTIVITY, extras].concat()).await?;
            anyhow::ensure!(
                free_for_work(&status) && genius(&status).is_none_or(|code| code == 0),
                "robot busy or CleanGenius enabled"
            );
            anyhow::ensure!(settings.valid(), "invalid shortcut settings");
            let expected = match desired {
                PlanMode::Sweep => CleaningMode::Sweeping,
                PlanMode::Mop => CleaningMode::Mopping,
            };
            anyhow::ensure!(
                mode(&status) == Some(expected),
                "select the plan cleaning mode first"
            );
            if matches!(desired, PlanMode::Mop) {
                anyhow::ensure!(
                    route_options(&status).is_some_and(|r| r
                        .options
                        .iter()
                        .any(|(key, code)| *key == settings.route() && *code == r.current)),
                    "requested mopping route not verified"
                );
            }
            if expected == CleaningMode::Sweeping {
                if let Some(value) = settings.sweep_route.as_deref() {
                    anyhow::ensure!(
                        route_options(&status).is_some_and(|r| r.property_key == keys::CLEAN_ROUTE
                            && r.options
                                .iter()
                                .any(|(key, code)| *key == value && *code == r.current)),
                        "requested vacuum route not verified"
                    );
                }
                if let Some(value) = settings.suction.as_deref() {
                    let max =
                        CompositeControl::Suction.observed_switch(&status, &robot.status())?;
                    anyhow::ensure!(
                        max.is_none_or(|code| code == 0)
                            && status.suction.and_then(|level| level.label()) == Some(value),
                        "requested suction not verified"
                    );
                }
            } else {
                anyhow::ensure!(
                    settings.water.as_deref().is_none_or(
                        |v| water_level(&status).is_some_and(|level| level.label() == v)
                    ),
                    "requested water level not verified"
                );
                anyhow::ensure!(
                    settings
                        .wetness
                        .is_none_or(|v| wetness_level(robot, &status) == Some(v)),
                    "requested wetness not verified"
                );
            }
            let passes = Some(u32::from(calibration.mop_passes));
            let suction = status.suction.map(|value| value.code());
            let water =
                zone_water(&status, wetness_level(robot, &status)).map(|value| value.code());
            anyhow::ensure!(
                (expected == CleaningMode::Mopping || suction.is_some())
                    && (expected == CleaningMode::Sweeping || water.is_some()),
                "cleaning settings unavailable"
            );
            let options = CleanOptions {
                passes,
                suction,
                water,
            };
            if let Some(areas) = stage.zones.as_ref().filter(|_| !*native_only) {
                (
                    build_zone_command(&map, areas, options)?,
                    Verify::State("cleaning"),
                )
            } else {
                anyhow::ensure!(
                    restrictions_verified && report.native_rooms && stage.minimum_zones > 0,
                    "no verified exclusion coverage"
                );
                // A customized room mode can override the requested global mode/route.
                anyhow::ensure!(
                    status
                        .raw
                        .get(&PropId::new(4, 26))
                        .and_then(RawValue::as_i64)
                        == Some(0),
                    "disable customized cleaning first"
                );
                anyhow::ensure!(
                    (options.suction.is_some() && options.water.is_some())
                        || calibration.room_ids.iter().all(|id| map
                            .rooms
                            .get(id)
                            .and_then(|r| r.settings.as_ref())
                            .is_some_and(|s| s.len() >= 3)),
                    "missing room settings"
                );
                (
                    control::clean_rooms(&map, &calibration.room_ids, options)?,
                    Verify::State("cleaning"),
                )
            }
        }
        Zone {
            map_id,
            revision,
            zone,
            zones,
            passes,
            expected_mode,
        } => {
            anyhow::ensure!(
                genius(&status).is_none_or(|code| code == 0),
                "disable CleanGenius for zone cleaning"
            );
            valid_passes(*passes)?;
            let areas = requested_zones(zone.as_ref(), zones.as_deref())?;
            let map = maps::read_target(robot, map_id.0, revision).await?;
            let status = if expected_mode.is_some() {
                anyhow::ensure!(!after_cancel, "independent plan cannot replace work");
                let observed = fresh(robot, &[ACTIVITY, extras].concat()).await?;
                independent_mode_guard(&observed, expected_mode.as_deref(), *passes, false)?;
                observed
            } else {
                status
            };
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
                build_zone_command(
                    &map,
                    areas,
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
            let control = CompositeControl::Mode;
            let switch = control.observed_switch(&status, &robot.status())?;
            let chosen = modes(robot, &status)
                .into_iter()
                .find(|m| mode_key(*m) == value)
                .ok_or_else(|| anyhow::anyhow!("unsupported mode"))?;
            let current = status
                .cleaning_mode
                .ok_or_else(|| anyhow::anyhow!("current mode unavailable"))?;
            let command = wire::set_mop_mode(&current, chosen, status.ctx.polarity)?;
            let Command::SetProperty { value, .. } = &command else {
                unreachable!()
            };
            let verify = Verify::Composite {
                control,
                expected: value.clone(),
                switch,
                before: status,
            };
            (command, verify)
        }
        Route {
            value,
            expected_mode,
        } => {
            if let Some(expected) = expected_mode {
                let required = match expected {
                    crate::living_kitchen::PlanMode::Sweep => CleaningMode::Sweeping,
                    crate::living_kitchen::PlanMode::Mop => CleaningMode::Mopping,
                };
                anyhow::ensure!(
                    mode(&status) == Some(required),
                    "cleaning mode changed before route write"
                );
            }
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
        Suction { value } if value == "maximum" => {
            anyhow::ensure!(
                maximum_suction_available(&status),
                "maximum suction unavailable in current settings"
            );
            let control = CompositeControl::Suction;
            anyhow::ensure!(
                control.observed_switch(&status, &robot.status())?.is_some(),
                "maximum suction observation unavailable"
            );
            (
                Command::write(ROUTE, AutoSwitchSettings::encode_single(SUCTION_MAX_KEY, 1)),
                Verify::Route(SUCTION_MAX_KEY, 1, status),
            )
        }
        Suction { value } => {
            anyhow::ensure!(status.suction.is_some(), "suction unavailable");
            let control = CompositeControl::Suction;
            let switch = control.observed_switch(&status, &robot.status())?;
            let command = wire::set_suction(parse_level::<SuctionLevel>(value)?);
            if switch.is_none() {
                property(command)
            } else {
                let Command::SetProperty { value, .. } = &command else {
                    unreachable!()
                };
                let verify = Verify::Composite {
                    control,
                    expected: value.clone(),
                    switch,
                    before: status,
                };
                (command, verify)
            }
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
                Wash if !after_cancel && washing_paused(&status) => {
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
        Stop
        | ResetConsumable { .. }
        | Schedule { .. }
        | GoTo { .. }
        | StartNativeShortcut { .. }
        | DrainRobotWater
        | CleanStation => unreachable!(),
    };
    Ok(action)
}

// Application limit shared with maxCleaningZones in the web contract.
pub(crate) const MAX_CLEANING_ZONES: usize = 4;

fn requested_zones<'a>(
    legacy: Option<&'a [f64; 4]>,
    zones: Option<&'a [[f64; 4]]>,
) -> anyhow::Result<&'a [[f64; 4]]> {
    let areas = match (legacy, zones) {
        (Some(zone), None) => std::slice::from_ref(zone),
        (None, Some(zones)) => zones,
        _ => anyhow::bail!("provide either zone or zones"),
    };
    anyhow::ensure!(
        !areas.is_empty() && areas.len() <= MAX_CLEANING_ZONES,
        "invalid zone count"
    );
    Ok(areas)
}

pub(super) fn build_zone_command(
    map: &dreame_map::Map,
    areas: &[[f64; 4]],
    options: CleanOptions,
) -> anyhow::Result<Command> {
    let minimum = 2.0 * map.grid.transform().grid_size;
    let (passes, suction, water) = control::ZONE_DEFAULTS;
    let mut targets = Vec::with_capacity(areas.len());
    let mut seen = HashSet::new();
    for &[x0, y0, x1, y1] in areas {
        anyhow::ensure!(
            [x0, y0, x1, y1]
                .iter()
                .all(|n| n.is_finite() && n.abs() < 100_000.)
                && x1 - x0 >= 100.
                && y1 - y0 >= 100.,
            "invalid area"
        );
        // Validate the actual integer wire coordinates as well as the draft.
        let rect = Rect::new(x0, y0, x1, y1);
        let quad = rect.to_quad();
        let [x0, y0, x1, y1] = quad;
        let rounded = Rect::new(x0 as f64, y0 as f64, x1 as f64, y1 as f64);
        anyhow::ensure!(
            rect.width() > minimum
                && rect.height() > minimum
                && rounded.width() > minimum
                && rounded.height() > minimum,
            "zone is too small"
        );
        anyhow::ensure!(
            zone_has_floor(map, rect) && zone_has_floor(map, rounded),
            "area has no floor"
        );
        anyhow::ensure!(seen.insert(quad), "duplicate area");
        targets.push(ZoneClean {
            x0,
            y0,
            x1,
            y1,
            repeats: options.passes.unwrap_or(passes),
            suction: options.suction.unwrap_or(suction),
            water: options.water.unwrap_or(water),
        });
    }
    // One atomic native action: never start only a subset of the requested zones.
    Ok(wire::clean_zones(&targets)?)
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

/// When the robot only returns a cleaning-log frame, never copy the
/// previous run's room settings. With customized cleaning explicitly off,
/// the current global settings are the intended inputs to the native room
/// command. If any setting is unreadable, require a current room profile.
fn global_room_options(
    status: &Status,
    wetness: Option<u8>,
    passes: Option<u32>,
) -> anyhow::Result<CleanOptions> {
    anyhow::ensure!(
        free_for_work(status)
            && genius(status).is_none_or(|code| code == 0)
            && status
                .raw
                .get(&CUSTOMIZED_CLEANING)
                .and_then(RawValue::as_i64)
                == Some(0)
            && mode(status).is_some(),
        "current room settings unavailable for customized cleaning"
    );
    let suction = status
        .suction
        .and_then(|value| value.known())
        .map(|value| value.code());
    let water = zone_water(status, wetness).map(|value| value.code());
    anyhow::ensure!(
        suction.is_some() && water.is_some(),
        "current global cleaning settings unavailable"
    );
    Ok(CleanOptions {
        passes: Some(passes.unwrap_or(1)),
        suction,
        water,
    })
}

pub(super) fn station_command(robot: &Robot, operation: StationOp) -> Command {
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

pub(super) fn genius_write(code: i64) -> Command {
    Command::write(
        ROUTE,
        AutoSwitchSettings::encode_single(keys::SMART_HOST, code),
    )
}

#[cfg(test)]
mod tests {
    #[test]
    fn global_room_options_require_explicit_current_settings_and_no_customization() {
        use super::*;
        use dreame_model::enums::{ChargingStatus, State, TaskStatus};
        let mut status = Status::default();
        for (id, value) in [
            (PropId::new(2, 1), State::Charging.code()),
            (PropId::new(3, 2), ChargingStatus::Charging.code()),
            (PropId::new(4, 7), TaskStatus::Completed.code()),
            (PropId::new(4, 17), 0),
            (PropId::new(4, 25), SelfWashBaseStatus::Idle.code()),
            (MODE, CleaningMode::Sweeping.code()),
            (SUCTION, 1),
            (WATER, WaterVolume::Medium.code()),
        ] {
            status.update(id, &RawValue::Int(value));
        }
        assert!(global_room_options(&status, Some(17), Some(2)).is_err());
        status.update(CUSTOMIZED_CLEANING, &RawValue::Int(0));
        let options = global_room_options(&status, Some(17), Some(2)).unwrap();
        assert_eq!(
            options,
            CleanOptions {
                passes: Some(2),
                suction: Some(1),
                water: Some(WaterVolume::Medium.code())
            }
        );
        status.update(CUSTOMIZED_CLEANING, &RawValue::Int(1));
        assert!(global_room_options(&status, Some(17), Some(2)).is_err());
    }

    #[test]
    fn setting_preflight_keeps_dependencies_and_route_verification_context() {
        use crate::device_settings::DeviceSetting;
        for setting in [
            DeviceSetting::StainAvoidance { value: true },
            DeviceSetting::HotWashing { value: false },
            DeviceSetting::UltraCleanMode { value: true },
            DeviceSetting::AutoDry { value: true },
            DeviceSetting::IntensiveCarpet { value: true },
            DeviceSetting::MopPadSwing {
                value: crate::device_settings::MopPadSwing::Weekly,
            },
        ] {
            let ids = super::setting_preflight_properties(&setting);
            for id in setting.read_properties().into_iter().chain([
                super::MODE,
                super::ROUTE,
                super::WATER,
                super::WETNESS,
            ]) {
                assert_eq!(ids.iter().filter(|candidate| **candidate == id).count(), 1);
            }
        }
        let volume = DeviceSetting::Volume { value: 30 };
        assert_eq!(
            super::setting_preflight_properties(&volume),
            volume.read_properties()
        );
    }

    use super::*;
    use dreame_map::{
        Frame, Trailer,
        header::{FrameType, Header, Pose},
    };
    use serde_json::json;

    #[test]
    fn locate_is_sound_only_and_cannot_replace_work() {
        let request: Request = serde_json::from_value(json!({"kind":"locate"})).unwrap();
        assert_eq!(request, Request::Locate {});
        assert_eq!(request.kind(), "locate");
        assert!(!request.can_replace_work());
        assert!(!request.can_initiate_motion());
        let mut status = Status::default();
        assert!(locate_command(&status).is_err());
        status.update(LOCATE_VOLUME, &RawValue::Int(55));
        let (command, verify) = locate_command(&status).unwrap();
        let Command::Action { id, input } = command else {
            panic!("not an action")
        };
        assert_eq!((id.siid, id.aiid), (7, 1));
        assert!(input.is_empty());
        assert!(matches!(verify, Verify::Ack));
        assert!(serde_json::from_value::<Request>(json!({"kind":"locate","value":1})).is_err());
    }

    fn zone_test_map() -> dreame_map::Map {
        dreame_map::Map::from_frame(
            &Frame {
                header: Header {
                    map_id: 1,
                    frame_id: 0,
                    frame_type: FrameType::I,
                    robot: Pose::new(0, 0, 0),
                    charger: Pose::new(0, 0, 0),
                    grid_size: 50,
                    width: 20,
                    height: 20,
                    left: 25,
                    top: 25,
                },
                pixels: vec![1; 400],
                aes: None,
                trailer: Trailer::from_value(json!({})).unwrap(),
            },
            2,
            true,
        )
        .unwrap()
    }

    #[test]
    fn independent_mode_guard_is_opt_in_for_room_and_zone_requests() {
        let room = json!({"kind":"rooms","mapId":"1","revision":"r","rooms":[1],"passes":2,"expectedMode":"both"});
        let zone =
            json!({"kind":"zone","mapId":"1","revision":"r","zone":[0,0,100,100],"passes":2});
        assert!(
            matches!(serde_json::from_value::<Request>(room).unwrap(), Request::Rooms { expected_mode: Some(mode), .. } if mode == "both")
        );
        assert!(matches!(
            serde_json::from_value::<Request>(zone).unwrap(),
            Request::Zone {
                expected_mode: None,
                ..
            }
        ));
    }

    #[test]
    fn zone_request_supports_legacy_or_plural_but_not_both() {
        let a = [100., 100., 300., 300.];
        let b = [400., 400., 650., 650.];
        for (payload, expected) in [
            (
                json!({"kind":"zone","mapId":"1","revision":"r","zone":a}),
                vec![a],
            ),
            (
                json!({"kind":"zone","mapId":"1","revision":"r","zones":[a,b]}),
                vec![a, b],
            ),
        ] {
            let Request::Zone { zone, zones, .. } =
                serde_json::from_value::<Request>(payload).unwrap()
            else {
                panic!("not zone")
            };
            assert_eq!(
                requested_zones(zone.as_ref(), zones.as_deref()).unwrap(),
                expected.as_slice()
            );
        }
        assert!(requested_zones(None, None).is_err());
        assert!(requested_zones(Some(&a), Some(&[b])).is_err());
        assert!(requested_zones(None, Some(&[])).is_err());
        assert!(requested_zones(None, Some(&[a; MAX_CLEANING_ZONES + 1])).is_err());
    }

    #[test]
    fn zone_builder_preserves_order_and_settings_in_one_native_action() {
        let map = zone_test_map();
        let a = [100., 100., 300., 300.];
        let b = [400., 400., 650., 650.];
        let options = CleanOptions {
            passes: Some(2),
            suction: Some(3),
            water: Some(2),
        };
        let cmd = build_zone_command(&map, &[a, b], options).unwrap();
        let Command::Action { id, input } = cmd else {
            panic!("not an action")
        };
        assert_eq!((id.siid, id.aiid), (4, 1));
        assert_eq!(input[0], json!({"piid":1,"value":19}));
        let payload: serde_json::Value =
            serde_json::from_str(input[1]["value"].as_str().unwrap()).unwrap();
        assert_eq!(
            payload,
            json!({"areas":[[100,100,300,300,2,3,2],[400,400,650,650,2,3,2]]})
        );
        // Compare the single-zone wire result to the previously used library builder.
        assert_eq!(
            build_zone_command(&map, &[a], options).unwrap(),
            control::clean_zone(&map, Rect::new(100., 100., 300., 300.), options).unwrap()
        );
        for invalid in [
            [400., 400., 450., 450.],
            [-500., 0., 200., 200.],
            [650., 650., 400., 400.],
            [f64::NAN, 0., 300., 300.],
            a,
        ] {
            assert!(build_zone_command(&map, &[a, invalid], options).is_err());
        }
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
}
