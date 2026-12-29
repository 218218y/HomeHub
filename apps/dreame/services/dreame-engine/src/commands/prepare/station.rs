//! Washing, drying and emptying at the station.
use super::job;
use crate::commands::Request;
use crate::commands::status::{station_options, washing_paused};
use crate::commands::verify::Verify;
use dreame::Robot;
use dreame_model::codec::station::StationOp;
use dreame_model::enums::SelfWashBaseStatus;
use dreame_model::{Command, Status, commands as wire};

pub(super) fn operation(
    robot: &Robot,
    status: &Status,
    request: &Request,
    after_cancel: bool,
) -> anyhow::Result<(Command, Verify)> {
    use Request::*;
    let (name, setting) = match request {
        Wash if !after_cancel && washing_paused(status) => ("wash", job::resume_washing(status)),
        Wash => ("wash", StationOp::ReturnAndWash),
        Dry => ("dry", StationOp::StartDrying),
        StopWash => ("stopWash", StationOp::PauseWashing),
        StopDry => ("stopDry", StationOp::StopDrying),
        _ => ("empty", StationOp::ReturnAndWash),
    };
    anyhow::ensure!(
        station_options(robot, status, after_cancel).contains(&name),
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
    Ok((cmd, verify))
}

pub(crate) fn station_command(robot: &Robot, operation: StationOp) -> Command {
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
