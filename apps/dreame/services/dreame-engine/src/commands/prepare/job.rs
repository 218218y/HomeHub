//! Pausing the job that the robot has now, and continuing the job that it reports as paused.
//!
//! While the station washes the pads, the wash is what is paused. Everywhere else the robot has one pause.
//!
//! The robot has one start action. It continues a paused job, but with no such job it begins to clean the
//! whole home. It also does that when only the drive to the station was paused. So the reported task decides
//! what is sent, and without a job that can go on nothing is sent.
use super::station::station_command;
use crate::commands::status::{
    JobControl, station_state, task_scope, washing, washing_paused, washing_paused_in_task,
};
use crate::commands::verify::Verify;
use dreame::Robot;
use dreame_model::codec::station::StationOp;
use dreame_model::enums::{AutoEmptyStatus, CodeEnum, SelfWashBaseStatus, TaskStatus};
use dreame_model::{Command, Status, commands as wire};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Paused {
    /// Cleaning, of a scope that the task names when it can.
    Cleaning(Option<&'static str>),
    /// Washing the pads at the station.
    Washing,
    /// The drive to the station to wash the pads.
    ReturningToWash,
    /// The drive to the station to empty the dust.
    ReturningToEmpty,
    /// The drive back to the dock.
    Docking,
}

fn paused(status: &Status) -> Option<Paused> {
    use TaskStatus::*;
    if washing_paused(status) {
        return Some(Paused::Washing);
    }
    if matches!(
        station_state(status),
        Some(SelfWashBaseStatus::Returning | SelfWashBaseStatus::ReturningForDryMop)
    ) {
        return Some(Paused::ReturningToWash);
    }
    if status.station.auto_empty.and_then(|value| value.known()) == Some(AutoEmptyStatus::Returning)
    {
        return Some(Paused::ReturningToEmpty);
    }
    let task = status.task_status?.known()?;
    match task {
        DockingPaused | AutoDockingPaused | SegmentDockingPaused | ZoneDockingPaused => {
            Some(Paused::Docking)
        }
        // The state can report the pause before the task does.
        AutoCleaning
        | ZoneCleaning
        | SegmentCleaning
        | SpotCleaning
        | AutoCleaningPaused
        | ZoneCleaningPaused
        | SegmentCleaningPaused
        | SpotCleaningPaused
        | MoppingPaused
        | AutoMoppingPaused
        | ZoneMoppingPaused
        | SegmentMoppingPaused => Some(Paused::Cleaning(task_scope(task.code()))),
        _ => None,
    }
}

pub(super) fn pause(robot: &Robot, status: &Status) -> (Command, Verify) {
    let command = if washing(status) {
        station_command(robot, StationOp::PauseWashing)
    } else {
        wire::pause()
    };
    (command, Verify::Job(JobControl::Resume))
}

/// Continues a paused wash. When the task itself tells of the pause, the wash is asked for again: that is how
/// a wash in the middle of a job goes on.
pub(super) fn resume_washing(status: &Status) -> StationOp {
    if washing_paused_in_task(status) {
        StationOp::ReturnAndWash
    } else {
        StationOp::ResumeWashing
    }
}

pub(super) fn resume(robot: &Robot, status: &Status) -> anyhow::Result<(Command, Verify)> {
    let paused =
        paused(status).ok_or_else(|| anyhow::anyhow!("the robot reports no paused cleaning"))?;
    Ok(match paused {
        Paused::Cleaning(scope) => (wire::start(), Verify::Resumed(scope)),
        Paused::Washing => (
            station_command(robot, resume_washing(status)),
            Verify::Job(JobControl::Pause),
        ),
        Paused::ReturningToWash => (
            station_command(robot, StationOp::ReturnAndWash),
            Verify::State("returning"),
        ),
        Paused::ReturningToEmpty => (
            station_command(robot, StationOp::Raw(8, 1)),
            Verify::State("returning"),
        ),
        Paused::Docking => (wire::dock(), Verify::State("returning")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use dreame_cloud::{PropId, RawValue};
    use dreame_model::enums::State;

    fn report(task: Option<TaskStatus>, station: SelfWashBaseStatus) -> Status {
        let mut status = Status::default();
        status.update(PropId::new(2, 1), &RawValue::Int(State::Paused.code()));
        status.update(PropId::new(4, 25), &RawValue::Int(station.code()));
        if let Some(task) = task {
            status.update(PropId::new(4, 7), &RawValue::Int(task.code()));
        }
        status
    }

    #[test]
    fn only_the_reported_job_goes_on_and_nothing_new_begins() {
        use TaskStatus::*;
        let idle = SelfWashBaseStatus::Idle;
        for (task, expected) in [
            (SegmentCleaningPaused, Some(Paused::Cleaning(Some("rooms")))),
            (SegmentMoppingPaused, Some(Paused::Cleaning(Some("rooms")))),
            (ZoneCleaningPaused, Some(Paused::Cleaning(Some("zone")))),
            (AutoCleaningPaused, Some(Paused::Cleaning(Some("all")))),
            (SpotCleaningPaused, Some(Paused::Cleaning(None))),
            (SegmentCleaning, Some(Paused::Cleaning(Some("rooms")))),
            (SegmentDockingPaused, Some(Paused::Docking)),
            (DockingPaused, Some(Paused::Docking)),
            (Completed, None),
            (MapCleaningPaused, None),
            (CruisingPointPaused, None),
        ] {
            assert_eq!(paused(&report(Some(task), idle)), expected, "{task:?}");
        }
        assert_eq!(paused(&report(None, idle)), None);
    }

    #[test]
    fn a_paused_drive_to_the_station_goes_on_to_the_station() {
        for station in [
            SelfWashBaseStatus::Returning,
            SelfWashBaseStatus::ReturningForDryMop,
        ] {
            let status = report(Some(TaskStatus::SegmentCleaningPaused), station);
            assert_eq!(paused(&status), Some(Paused::ReturningToWash));
        }
        let mut status = report(
            Some(TaskStatus::SegmentCleaningPaused),
            SelfWashBaseStatus::Idle,
        );
        status.update(
            crate::commands::AUTO_EMPTY_STATUS,
            &RawValue::Int(AutoEmptyStatus::Returning.code()),
        );
        assert_eq!(paused(&status), Some(Paused::ReturningToEmpty));
    }
}
