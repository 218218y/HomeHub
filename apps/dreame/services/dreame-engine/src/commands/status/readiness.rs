//! Whether the robot may be driven, sent to a point or taken off its dock.

use super::*;
use crate::activity::{self, Level};

pub(crate) fn motion_readiness_properties() -> Vec<PropId> {
    let mut properties = ACTIVITY.to_vec();
    properties.extend([PropId::new(2, 2), PropId::new(3, 1)]);
    properties
}

pub(crate) fn shortcut_readiness_properties() -> Vec<PropId> {
    let mut properties = motion_readiness_properties();
    properties.push(PropId::new(4, 18));
    properties
}

// Native navigation is allowed from an explicitly idle dock or from the floor.
// Do not reuse the manual-drive phase exception for RemoteControl here.
fn idle_motion_ready(status: &Status) -> bool {
    (is_docked_for_drive_recovery(status) || (drive_phase_ready(status, false) && !at_dock(status)))
        && !active_work(status)
        && status.battery.is_some_and(|value| value >= 20)
        && status.task_status.and_then(|v| v.known()) == Some(TaskStatus::Completed)
        && status.charging.and_then(|v| v.known()).is_some()
        && status.raw.contains_key(&PropId::new(2, 2))
        && matches!(
            status.raw.get(&CLEANING_PAUSED),
            Some(RawValue::Bool(false) | RawValue::Int(0))
        )
        && station_state(status) == Some(SelfWashBaseStatus::Idle)
}

pub(in crate::commands) fn navigation_status_safe(status: &Status, model: &str) -> bool {
    idle_motion_ready(status) && visible_faults(status, model, true).is_empty()
}

// The vendor's CleanMopPad (114) is the post-mopping maintenance reminder
// displayed as an informational notice in HomeHub. On a positively confirmed
// idle robot it does not prevent a new cleaning job. Other faults, including
// a simultaneous fault in 4.18, still prevent dispatch. Error state never
// qualifies as idle, even if 114 is the only reported code.
pub(in crate::commands) fn shortcut_status_safe(status: &Status, model: &str) -> bool {
    idle_motion_ready(status)
        && (!status.raw.contains_key(&PropId::new(4, 18)) || status.faults.is_some())
        && visible_faults(status, model, true)
            .iter()
            .all(|fault| fault.meaning == 114)
}

pub(crate) async fn drive_qualification_status(
    robot: &Robot,
    may_resume: bool,
) -> anyhow::Result<Option<Status>> {
    let status = fresh(robot, &motion_readiness_properties()).await?;
    let safe = drive_status_safe(robot, &status, may_resume);
    if !safe {
        // The page tells only that the robot is not free. The state tells what it was doing.
        let state = status.state.map_or(-1, |state| state.code());
        activity::record(Level::Warn, "drive-refused", &format!("state{state}"), None);
    }
    Ok(safe.then_some(status))
}

// Gate of the supervised dock-exit experiment only: an idle, charging robot with no work, no
// fault and enough battery to be steered back. Ordinary drive and navigation do not use it.
pub(in crate::commands) fn dock_exit_ready(status: &Status, model: &str) -> bool {
    is_docked_for_drive_recovery(status)
        && !active_work(status)
        && status.battery.is_some_and(|value| value >= 30)
        && visible_faults(status, model, true).is_empty()
}

/// The robot stands and has no work: a drive to a point is over.
pub(in crate::commands) fn navigation_ended(status: &Status) -> bool {
    free_for_work(status)
        && status.task_status.and_then(|v| v.known()) == Some(TaskStatus::Completed)
        && status.charging.and_then(|v| v.known()).is_some()
        && matches!(
            status.raw.get(&CLEANING_PAUSED),
            Some(RawValue::Bool(false) | RawValue::Int(0))
        )
        && station_state(status) == Some(SelfWashBaseStatus::Idle)
}

pub(crate) async fn navigation_status(robot: &Robot) -> anyhow::Result<(Status, bool)> {
    let status = fresh(robot, ACTIVITY).await?;
    let ended = navigation_ended(&status);
    Ok((status, ended))
}

pub(crate) async fn dock_exit_status(robot: &Robot) -> anyhow::Result<Option<Status>> {
    let status = fresh(robot, &motion_readiness_properties()).await?;
    Ok(dock_exit_ready(&status, &robot.cloud_link().device.model).then_some(status))
}

pub(crate) async fn drive_recovery_ready(robot: &Robot) -> anyhow::Result<bool> {
    Ok(is_docked_for_drive_recovery(&fresh(robot, ACTIVITY).await?))
}

pub(in crate::commands) fn is_docked_for_drive_recovery(status: &Status) -> bool {
    phase(status) == "docked"
        && matches!(
            status.charging.and_then(|value| value.known()),
            Some(ChargingStatus::Charging | ChargingStatus::ChargingCompleted)
        )
        && status.task_status.and_then(|value| value.known()) == Some(TaskStatus::Completed)
        && matches!(
            status.raw.get(&CLEANING_PAUSED),
            Some(RawValue::Bool(false) | RawValue::Int(0))
        )
        && status
            .station
            .self_wash_base
            .and_then(|value| value.known())
            == Some(SelfWashBaseStatus::Idle)
}

/// The robot calls its state `Monitoring` on a patrol and on the way to a point. The L20 keeps its
/// ordinary states while somebody looks through its camera; another firmware may report this one.
/// Without a task it stands, and the arrows may move it.
pub(super) fn only_watched(status: &Status) -> bool {
    status.state.and_then(|state| state.known()) == Some(State::Monitoring)
        && status.task_status.and_then(|task| task.known()) == Some(TaskStatus::Completed)
        && status.charging.and_then(|value| value.known()) == Some(ChargingStatus::NotCharging)
        && station_state(status) == Some(SelfWashBaseStatus::Idle)
        && !cleaning_paused(status)
}

pub(super) fn drive_phase_ready(status: &Status, may_resume: bool) -> bool {
    !matches!(
        status.charging.and_then(|value| value.known()),
        Some(ChargingStatus::Charging | ChargingStatus::ChargingCompleted)
    ) && match phase(status) {
        "idle" => true,
        "unknown" => {
            may_resume && status.state.and_then(|state| state.known()) == Some(State::RemoteControl)
        }
        _ => false,
    }
}

pub(crate) fn drive_status_safe(robot: &Robot, status: &Status, may_resume: bool) -> bool {
    (drive_phase_ready(status, may_resume) && !active_work(status) || only_watched(status))
        && status.battery.is_some_and(|value| value >= 20)
        && visible_faults(status, &robot.cloud_link().device.model, true).is_empty()
}
