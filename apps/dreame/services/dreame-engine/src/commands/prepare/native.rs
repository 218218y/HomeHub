//! Starts that the robot's own program carries out, and a drive to a point.
use super::independent_mode_guard;
use crate::commands::status::{
    ACTIVITY, MODE, ROUTE, motion_readiness_properties, navigation_status_safe,
};
use crate::commands::{Failure, fresh, shortcut_qualification_ready, verify::Verify};
use crate::maps;
use dreame::Robot;
use dreame::control;
use dreame_map::model::Point;
use dreame_model::{Command, commands as wire};

pub(super) async fn start_stage(
    robot: &Robot,
    floor: i64,
    revision: &str,
    expected_mode: &str,
) -> anyhow::Result<(Command, Verify)> {
    maps::read_target(robot, floor, revision).await?;
    let status = fresh(robot, &[ACTIVITY, &[MODE, ROUTE]].concat()).await?;
    independent_mode_guard(&status, Some(expected_mode), Some(1), false)?;
    Ok((wire::start(), Verify::State("cleaning")))
}

pub(super) struct ShortcutStart<'a> {
    pub(super) id: u32,
    pub(super) floor: i64,
    pub(super) map_revision: &'a str,
    pub(super) revision: &'a str,
    pub(super) stages: Option<usize>,
}

pub(super) async fn start_shortcut(
    robot: &Robot,
    start: ShortcutStart<'_>,
) -> anyhow::Result<(Command, Verify)> {
    let command = crate::native_shortcuts::prepare_start(
        robot,
        start.id,
        start.floor,
        start.map_revision,
        start.revision,
        start.stages,
    )
    .await?;
    if !shortcut_qualification_ready(robot).await? {
        return Err(Failure(axum::http::StatusCode::LOCKED).into());
    }
    Ok((command, Verify::NativeShortcut(start.id)))
}

/// Native point navigation is distinct from cleaning a zone. Validate the
/// current active map and fresh robot readiness before constructing it.
pub(super) async fn go_to(
    robot: &Robot,
    floor: i64,
    revision: &str,
    point: [f64; 2],
) -> anyhow::Result<(Command, Verify)> {
    anyhow::ensure!(
        point.iter().all(|n| n.is_finite() && n.abs() < 100_000.),
        "invalid destination"
    );
    let map = maps::read_navigation_target(robot, floor, revision).await?;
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
    Ok((command, Verify::Ack))
}
