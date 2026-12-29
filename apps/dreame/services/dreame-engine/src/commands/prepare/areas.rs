//! Cleaning of rooms, of zones, and of a floor without its forbidden area.
use crate::commands::fresh;
use crate::commands::status::{
    ACTIVITY, CUSTOMIZED_CLEANING, MODE, ROUTE, SUCTION, WATER, WETNESS, free_for_work, genius,
    mode, mode_key, route_options, water_level, wetness_level,
};
use crate::commands::verify::{CompositeControl, Verify};
use crate::living_kitchen::{Calibration, PlanMode, PlanSettings, preview};
use crate::maps;
use dreame::Robot;
use dreame::control::{self, CleanOptions};
use dreame_cloud::{PropId, RawValue};
use dreame_map::model::Rect;
use dreame_model::codec::auto_switch::keys;
use dreame_model::codec::custom_clean::ZoneClean;
use dreame_model::enums::{CleaningMode, CodeEnum, WaterVolume};
use dreame_model::{Command, Status, commands as wire};
use std::collections::HashSet;

type Prepared = anyhow::Result<(Command, Verify)>;

pub(super) const ZONE_PROPERTIES: &[PropId] = &[MODE, SUCTION, WATER, WETNESS, ROUTE];
pub(super) const EXCLUSION_PROPERTIES: &[PropId] =
    &[MODE, SUCTION, WATER, WETNESS, ROUTE, CUSTOMIZED_CLEANING];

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
pub(super) fn independent_mode_guard(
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
                .get(&CUSTOMIZED_CLEANING)
                .and_then(RawValue::as_i64)
                == Some(0),
            "disable customized cleaning for independent passes"
        );
    }
    Ok(())
}

/// A saved map as the person saw it when choosing what to clean.
#[derive(Clone, Copy)]
pub(super) struct Floor<'a> {
    pub(super) id: i64,
    pub(super) revision: &'a str,
}

/// How often to clean, and the mode that must still be set for a separate count.
#[derive(Clone, Copy)]
pub(super) struct Passes<'a> {
    pub(super) count: Option<u32>,
    pub(super) expected_mode: Option<&'a str>,
}

pub(super) async fn rooms(
    robot: &Robot,
    status: &Status,
    floor: Floor<'_>,
    rooms: &[u32],
    Passes {
        count: passes,
        expected_mode,
    }: Passes<'_>,
    after_cancel: bool,
) -> Prepared {
    anyhow::ensure!(
        genius(status).is_none_or(|code| code == 0),
        "disable CleanGenius for room cleaning"
    );
    valid_passes(passes)?;
    anyhow::ensure!(
        !rooms.is_empty()
            && rooms.len() <= 63
            && rooms.iter().copied().collect::<HashSet<_>>().len() == rooms.len(),
        "invalid rooms"
    );
    let map = maps::read_target(robot, floor.id, floor.revision).await?;
    let profiles_available = rooms.iter().all(|id| {
        map.rooms
            .get(id)
            .and_then(|room| room.settings.as_ref())
            .is_some_and(|settings| settings.len() >= 3)
    });
    let mut options = CleanOptions {
        passes,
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
            independent_mode_guard(&observed, expected_mode, passes, true)?;
        }
        if !profiles_available {
            options = global_room_options(&observed, wetness_level(robot, &observed), passes)?;
        }
    }
    Ok((
        control::clean_rooms(&map, rooms, options)?,
        Verify::Rooms {
            order: maps::room_order(&map, rooms)?.map(Box::new),
        },
    ))
}

pub(super) async fn exclusion(
    robot: &Robot,
    floor: i64,
    calibration: &Calibration,
    desired: &PlanMode,
    native_only: bool,
    settings: &PlanSettings,
) -> Prepared {
    let (map, restrictions_verified) =
        maps::read_exclusion_target(robot, floor, &calibration.revision).await?;
    let report =
        preview(&map, calibration).ok_or_else(|| anyhow::anyhow!("invalid exclusion plan"))?;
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
    let status = fresh(robot, &[ACTIVITY, EXCLUSION_PROPERTIES].concat()).await?;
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
    settings_verified(robot, &status, desired, settings)?;
    let passes = Some(u32::from(calibration.mop_passes));
    let suction = status.suction.map(|value| value.code());
    let water = zone_water(&status, wetness_level(robot, &status)).map(|value| value.code());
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
    if let Some(areas) = stage.zones.as_ref().filter(|_| !native_only) {
        return Ok((
            build_zone_command(&map, areas, options)?,
            Verify::State("cleaning"),
        ));
    }
    anyhow::ensure!(
        restrictions_verified && report.native_rooms && stage.minimum_zones > 0,
        "no verified exclusion coverage"
    );
    // A customized room mode can override the requested global mode/route.
    anyhow::ensure!(
        status
            .raw
            .get(&CUSTOMIZED_CLEANING)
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
    Ok((
        control::clean_rooms(&map, &calibration.room_ids, options)?,
        Verify::State("cleaning"),
    ))
}

/// The plan's own settings were written before this command; each must be what the robot reports now.
fn settings_verified(
    robot: &Robot,
    status: &Status,
    desired: &PlanMode,
    settings: &PlanSettings,
) -> anyhow::Result<()> {
    if matches!(desired, PlanMode::Mop) {
        anyhow::ensure!(
            route_options(status).is_some_and(|r| r
                .options
                .iter()
                .any(|(key, code)| *key == settings.route() && *code == r.current)),
            "requested mopping route not verified"
        );
    }
    if matches!(desired, PlanMode::Sweep) {
        if let Some(value) = settings.sweep_route.as_deref() {
            anyhow::ensure!(
                route_options(status).is_some_and(|r| r.property_key == keys::CLEAN_ROUTE
                    && r.options
                        .iter()
                        .any(|(key, code)| *key == value && *code == r.current)),
                "requested vacuum route not verified"
            );
        }
        if let Some(value) = settings.suction.as_deref() {
            let max = CompositeControl::Suction.observed_switch(status, &robot.status())?;
            anyhow::ensure!(
                max.is_none_or(|code| code == 0)
                    && status.suction.and_then(|level| level.label()) == Some(value),
                "requested suction not verified"
            );
        }
    } else {
        anyhow::ensure!(
            settings
                .water
                .as_deref()
                .is_none_or(|v| water_level(status).is_some_and(|level| level.label() == v)),
            "requested water level not verified"
        );
        anyhow::ensure!(
            settings
                .wetness
                .is_none_or(|v| wetness_level(robot, status) == Some(v)),
            "requested wetness not verified"
        );
    }
    Ok(())
}

pub(super) struct ZoneTarget<'a> {
    /// One zone, as older clients send it.
    pub(super) zone: Option<&'a [f64; 4]>,
    pub(super) zones: Option<&'a [[f64; 4]]>,
}

pub(super) async fn zones(
    robot: &Robot,
    status: Status,
    floor: Floor<'_>,
    target: ZoneTarget<'_>,
    Passes {
        count: passes,
        expected_mode,
    }: Passes<'_>,
    after_cancel: bool,
) -> Prepared {
    anyhow::ensure!(
        genius(&status).is_none_or(|code| code == 0),
        "disable CleanGenius for zone cleaning"
    );
    valid_passes(passes)?;
    let areas = requested_zones(target.zone, target.zones)?;
    let map = maps::read_target(robot, floor.id, floor.revision).await?;
    let status = if expected_mode.is_some() {
        anyhow::ensure!(!after_cancel, "independent plan cannot replace work");
        let observed = fresh(robot, &[ACTIVITY, ZONE_PROPERTIES].concat()).await?;
        independent_mode_guard(&observed, expected_mode, passes, false)?;
        observed
    } else {
        status
    };
    let mode = mode(&status).ok_or_else(|| anyhow::anyhow!("cleaning mode unavailable"))?;
    let suction = status.suction.map(|value| value.code());
    let water = zone_water(&status, wetness_level(robot, &status)).map(|value| value.code());
    anyhow::ensure!(
        (mode == CleaningMode::Mopping || suction.is_some())
            && (mode == CleaningMode::Sweeping || water.is_some()),
        "zone settings are unsupported on this firmware"
    );
    Ok((
        build_zone_command(
            &map,
            areas,
            CleanOptions {
                passes,
                suction,
                water,
            },
        )?,
        Verify::State("cleaning"),
    ))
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

pub(crate) fn build_zone_command(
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::Request;
    use dreame_map::{
        Frame, Trailer,
        header::{FrameType, Header, Pose},
    };
    use dreame_model::enums::SelfWashBaseStatus;
    use serde_json::json;

    #[test]
    fn global_room_options_require_explicit_current_settings_and_no_customization() {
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
