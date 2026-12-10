use super::status::{
    ACTIVITY, GENIUS_MODE, MODE, ROUTE, STATION_READINESS, SUCTION, WATER, WETNESS,
    active_work, free_for_work, genius, genius_mode, mode, mode_key, modes, motion_readiness_properties,
    navigation_status_safe, phase, route_options, station_options, washing_paused, water_level,
    water_write, wetness_level,
};
use super::{Request, fresh, verify::Verify};
use crate::maps;
use dreame::Robot;
use dreame::control::{self, CleanOptions};
use dreame_cloud::{PropId, RawValue};
use dreame_map::model::{Point, Rect};
use dreame_model::codec::auto_switch::{AutoSwitchSettings, keys};
use dreame_model::codec::consumables::Consumable;
use dreame_model::codec::station::StationOp;
use dreame_model::enums::{CleaningMode, CodeEnum, SelfWashBaseStatus, SuctionLevel, WaterVolume};
use dreame_model::{Command, Status, commands as wire};
use std::collections::HashSet;

fn valid_passes(passes: Option<u32>) -> anyhow::Result<()> {
    anyhow::ensure!(
        passes.is_none_or(|n| (1..=3).contains(&n)),
        "invalid pass count"
    );
    Ok(())
}

pub(super) async fn prepare(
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
    use super::*;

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
