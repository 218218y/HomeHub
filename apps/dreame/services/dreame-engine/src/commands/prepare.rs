//! Checks a request against the robot as it is now, and builds the command and the proof of its effect.
mod areas;
mod job;
mod levels;
mod native;
mod settings;
mod station;

use super::status::{
    ACTIVITY, AUTO_EMPTY_STATUS, CUSTOMIZED_CLEANING, GENIUS_MODE, JobControl, MODE, ROUTE,
    STATION_READINESS, SUCTION, WATER, WETNESS, active_work, free_for_work, job_control, phase,
};
use super::{
    Request, fresh,
    verify::{COMPOSITE_PROPERTIES, Verify},
};
use crate::maps;
use dreame::Robot;
use dreame_cloud::PropId;
use dreame_model::{Command, commands as wire};

use areas::{Floor, Passes, ZoneTarget, independent_mode_guard};
pub(crate) use areas::{MAX_CLEANING_ZONES, build_zone_command};
pub(super) use levels::starting_route;
pub(super) use station::station_command;

/// The commands that read what they need by themselves.
async fn prepare_alone(
    robot: &Robot,
    request: &Request,
    after_cancel: bool,
) -> anyhow::Result<Option<(Command, Verify)>> {
    use Request::*;
    Ok(match request {
        StartAllStage {
            map_id,
            revision,
            expected_mode,
        } => {
            anyhow::ensure!(!after_cancel, "coordinated plan cannot replace work");
            Some(native::start_stage(robot, map_id.0, revision, expected_mode).await?)
        }
        StartNativeShortcut {
            shortcut_id,
            revision,
            map_id,
            map_revision,
            stages,
            ..
        } => {
            anyhow::ensure!(!after_cancel, "native shortcut cannot replace work");
            let start = native::ShortcutStart {
                id: *shortcut_id,
                floor: map_id.0,
                map_revision,
                revision,
                stages: *stages,
            };
            Some(native::start_shortcut(robot, start).await?)
        }
        GoTo {
            map_id,
            revision,
            point,
        } => {
            anyhow::ensure!(!after_cancel, "invalid destination");
            Some(native::go_to(robot, map_id.0, revision, *point).await?)
        }
        DrainRobotWater | CleanStation => {
            anyhow::ensure!(!after_cancel, "maintenance cannot replace work");
            Some(super::station_maintenance::prepare(robot, request).await?)
        }
        ResetConsumable { id } => Some(settings::reset_consumable(robot, *id).await?),
        _ => None,
    })
}

/// What to read, beside the activity of the robot, before the request is checked.
fn extra_properties<'a>(request: &Request, setting_properties: &'a [PropId]) -> &'a [PropId] {
    use Request::*;
    match request {
        Suction { value } if value == "maximum" => {
            &[MODE, WATER, WETNESS, SUCTION, ROUTE, CUSTOMIZED_CLEANING]
        }
        Mode { .. } | Suction { .. } => COMPOSITE_PROPERTIES,
        Route { .. } => &[MODE, ROUTE, WATER, WETNESS],
        Zone { .. } => areas::ZONE_PROPERTIES,
        ExclusionClean { .. } => areas::EXCLUSION_PROPERTIES,
        Rooms { .. } => &[ROUTE],
        CleanGenius { .. } => &[ROUTE, MODE, WATER, WETNESS],
        CleanGeniusMode { .. } => &[ROUTE, GENIUS_MODE],
        Setting { .. } => setting_properties,
        Locate { .. } => &[settings::LOCATE_VOLUME],
        Water { .. } => &[MODE, ROUTE, WATER, WETNESS],
        Wetness { .. } => &[WETNESS],
        Wash | Empty => STATION_READINESS,
        Resume => &[AUTO_EMPTY_STATUS],
        _ => &[],
    }
}

pub(super) async fn prepare(
    robot: &Robot,
    request: &Request,
    after_cancel: bool,
) -> anyhow::Result<(Command, Verify)> {
    use Request::*;
    if let Some(ready) = prepare_alone(robot, request, after_cancel).await? {
        return Ok(ready);
    }
    let setting_properties = match request {
        Setting { setting } => settings::preflight_properties(setting),
        _ => Vec::new(),
    };
    let extras = extra_properties(request, &setting_properties);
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
            Pause => job_control(&status) == Some(JobControl::Pause),
            Resume => job_control(&status) == Some(JobControl::Resume),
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
    match request {
        Start => Ok((wire::start(), Verify::State("cleaning"))),
        Resume => job::resume(robot, &status),
        Pause => Ok(job::pause(robot, &status)),
        Dock => Ok((wire::dock(), Verify::State("returning"))),
        Locate { .. } => settings::locate(&status),
        Setting { setting } => settings::write(robot, status, setting),
        CleanGenius { value } => levels::clean_genius(status, value),
        CleanGeniusMode { value } => levels::clean_genius_mode(&status, value),
        Mode { value, .. } => levels::cleaning_mode(robot, status, value),
        Route {
            value,
            expected_mode,
        } => levels::route(status, value, expected_mode.as_ref()),
        Suction { value } => levels::suction(robot, status, value),
        Water { value } => levels::water(robot, &status, value),
        Wetness { value } => levels::wetness(robot, &status, *value),
        Wash | Dry | Empty | StopWash | StopDry => {
            station::operation(robot, &status, request, after_cancel)
        }
        EditMap {
            map_id,
            revision,
            edit,
        } => {
            let (action, change) = maps::prepare_edit(robot, map_id.0, revision, edit).await?;
            Ok((action, Verify::MapEdit(map_id.0, change)))
        }
        Rooms {
            map_id,
            revision,
            rooms,
            passes,
            expected_mode,
        } => {
            let floor = Floor {
                id: map_id.0,
                revision,
            };
            let passes = Passes {
                count: *passes,
                expected_mode: expected_mode.as_deref(),
            };
            areas::rooms(robot, &status, floor, rooms, passes, after_cancel).await
        }
        ExclusionClean {
            map_id,
            calibration,
            mode,
            native_only,
            settings,
        } => {
            anyhow::ensure!(!after_cancel, "exclusion plan cannot replace work");
            areas::exclusion(robot, map_id.0, calibration, mode, *native_only, settings).await
        }
        Zone {
            map_id,
            revision,
            zone,
            zones,
            passes,
            expected_mode,
        } => {
            let floor = Floor {
                id: map_id.0,
                revision,
            };
            let target = ZoneTarget {
                zone: zone.as_ref(),
                zones: zones.as_deref(),
            };
            let passes = Passes {
                count: *passes,
                expected_mode: expected_mode.as_deref(),
            };
            areas::zones(robot, status, floor, target, passes, after_cancel).await
        }
        CoordinatedClean { .. }
        | CoordinatedShortcut { .. }
        | CoordinatedPause { .. }
        | CoordinatedResume { .. }
        | CoordinatedStop { .. }
        | RemoveMapHold { .. } => anyhow::bail!("not a manual cleaning command"),
        // Handled above, or before this function.
        Stop
        | StartAllStage { .. }
        | ResetConsumable { .. }
        | Schedule { .. }
        | GoTo { .. }
        | StartNativeShortcut { .. }
        | DrainRobotWater
        | CleanStation => unreachable!(),
    }
}

fn property(command: Command) -> (Command, Verify) {
    let Command::SetProperty { id, value } = &command else {
        unreachable!()
    };
    let verify = Verify::Property(*id, value.clone());
    (command, verify)
}
