//! What follows a command that was sent: records of motion, cleanup after a stop, and a fresh reading.
use super::{CommandRequest, Receipt};
use crate::commands::{self, Outcome, Request};
use crate::device_runtime::{Observation, publish_status};
use crate::drive::{MotionRecord, NavigationArrival, NavigationRecord};
use crate::fault::Intact;
use crate::{App, telemetry};
use axum::http::StatusCode;
use dreame::Robot;
use dreame_cloud::PropId;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn has(receipt: Result<Receipt, StatusCode>, wanted: fn(&Outcome) -> bool) -> bool {
    receipt.is_ok_and(|receipt| wanted(&receipt.status))
}

/// Cleans up after a stop whose effect was read back from the robot.
/// Returns the receipt, and whether the map may be restored at once.
pub(super) async fn stopped(
    app: &App,
    input: &CommandRequest,
    robot: &Arc<Robot>,
    epoch: u64,
    deadline: tokio::time::Instant,
    navigation_pending: bool,
    mut receipt: Result<Receipt, StatusCode>,
) -> (Result<Receipt, StatusCode>, bool) {
    let verified = |outcome: &Outcome| matches!(outcome, Outcome::Verified);
    if navigation_pending
        && has(receipt, verified)
        && NavigationRecord::for_recovery(&app.data_dir, input.device_id)
            .and_then(MotionRecord::clear)
            .is_err()
    {
        receipt = Ok(Receipt {
            id: input.id,
            status: Outcome::StopUnconfirmed,
        });
    }
    if !has(receipt, verified) {
        return (receipt, false);
    }
    if crate::native_shortcuts::known_model(robot) {
        // Preserve the Stop receipt even when catalogue reconciliation is
        // unavailable. It can be attempted again with another explicit Stop.
        let _ = tokio::time::timeout_at(
            deadline.min(tokio::time::Instant::now() + Duration::from_secs(2)),
            crate::native_shortcuts::resolve_stopped_starts(
                app,
                robot,
                input.device_id,
                epoch,
                input.issued_at,
            ),
        )
        .await;
    }
    // Stop verification and map restoration are separate facts. Preserve
    // the Stop receipt while immediately scheduling safe shortcut cleanup.
    if let Err(error) =
        crate::exclusion_run::record_local_shortcut_stop(app, input.device_id, input.issued_at)
    {
        crate::activity::failed("record-local-stop", error.as_ref());
    }
    let expedite = crate::exclusion_run::expedite_verified_stop(app, input.device_id)
        .unwrap_or_else(|error| {
            crate::activity::failed("expedite-recovery", error.as_ref());
            false
        });
    app.drive.forget_navigation();
    (receipt, expedite)
}

/// Follows a drive that the robot accepted until it arrives.
pub(super) fn drive_accepted(
    app: &App,
    input: &CommandRequest,
    epoch: u64,
    receipt: Result<Receipt, StatusCode>,
) {
    if let Request::GoTo {
        map_id,
        revision,
        point,
    } = &input.command
        && has(receipt, |outcome| matches!(outcome, Outcome::Accepted))
    {
        let live = app.live.read().intact();
        if live.epoch == epoch && live.selected_device() == Some(input.device_id) {
            app.drive.navigation_accepted(NavigationArrival::accepted(
                input.device_id,
                epoch,
                input.id,
                map_id.0.to_string(),
                revision.clone(),
                *point,
                &live.snapshot,
            ));
        }
    }
}

/// Shows what the command changed without waiting for the next round of the worker.
pub(super) fn read_again(app: &App, robot: Arc<Robot>, epoch: u64, command: &Request) {
    let app = Arc::clone(app);
    let properties = changed_properties(command);
    tokio::spawn(async move {
        let observed = Instant::now();
        let read_after = async {
            if properties.is_empty() {
                let (status, cache) = telemetry::read(&robot).await?;
                Ok::<_, anyhow::Error>((status, Observation::Http(cache)))
            } else {
                Ok((
                    commands::fresh(&robot, &properties).await?,
                    Observation::Command,
                ))
            }
        };
        if let Ok(Ok((status, source))) =
            tokio::time::timeout(Duration::from_secs(3), read_after).await
        {
            publish_status(&app, epoch, &robot, &status, observed, source);
        }
    });
}

/// The properties that show the effect of a command. Empty: the whole state is read.
fn changed_properties(command: &Request) -> Vec<PropId> {
    match command {
        Request::DrainRobotWater | Request::CleanStation => {
            commands::MAINTENANCE_READINESS_PROPERTIES.to_vec()
        }
        Request::Wetness { .. } => vec![commands::WETNESS],
        Request::Suction { .. } => vec![
            commands::SUCTION,
            commands::ROUTE,
            commands::MODE,
            commands::CUSTOMIZED_CLEANING,
        ],
        Request::Mode { .. } | Request::CleanGenius { .. } => {
            vec![commands::MODE, commands::ROUTE]
        }
        Request::CleanGeniusMode { .. } => vec![commands::GENIUS_MODE, commands::ROUTE],
        Request::Route { .. } => vec![commands::MODE, commands::ROUTE, commands::WETNESS],
        Request::Setting { setting } => setting.refresh_properties(),
        Request::ResetConsumable { id } => {
            dreame_model::codec::consumables::Consumable::from_siid(*id)
                .map_or_else(Vec::new, |part| vec![part.percent_prop(), part.time_prop()])
        }
        _ => Vec::new(),
    }
}
