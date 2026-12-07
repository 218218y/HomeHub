use crate::{account, commands, drive::MotionRecord, lock_data_store};
use dreame_model::commands::{RemoteMove, remote_move};
use serde_json::json;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use uuid::Uuid;

const MODEL: &str = "dreame.vacuum.r2253w";

pub(super) async fn run_from_command_line() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    anyhow::ensure!(
        args.next().as_deref() == Some("--drive-qualification")
            && args.next().as_deref() == Some("supervised-single-turn")
            && args.next().is_none()
            && std::env::var("DREAME_DRIVE_QUALIFICATION").as_deref() == Ok("1"),
        "explicit supervised qualification is required"
    );
    let data = PathBuf::from(
        std::env::var_os("DREAME_QUALIFICATION_DATA")
            .ok_or_else(|| anyhow::anyhow!("a selected Dreame account is required"))?,
    );
    anyhow::ensure!(data.is_absolute(), "a selected Dreame account is required");
    let _lock = lock_data_store(&data)?;
    let outcome = async {
        let (selected, robot) = tokio::time::timeout(Duration::from_secs(16), account::qualification_robot(&data, MODEL))
            .await.ok().and_then(Result::ok).ok_or_else(|| anyhow::anyhow!("the selected robot is unavailable for qualification"))?;
        let device = &robot.cloud_link().device;
        let ready = tokio::time::timeout(Duration::from_secs(4), commands::drive_qualification_status(&robot, false))
            .await.is_ok_and(|result| result.is_ok_and(|status| status.is_some()));
        anyhow::ensure!(ready, "the robot must be idle, off the dock and free of active faults");
        let motion = MotionRecord::begin(&data, selected)
            .map_err(|_| anyhow::anyhow!("motion is blocked by the persistent stop interlock"))?;

        let nonce = u16::from_le_bytes(Uuid::new_v4().as_bytes()[..2].try_into().unwrap());
        let started = Instant::now();
        let turn = remote_move(RemoteMove::LEFT, false, nonce);
        let moved = tokio::time::timeout(Duration::from_millis(1500), commands::send_once(&robot, &turn))
            .await.ok().and_then(Result::ok).flatten();
        let motion_ms = started.elapsed().as_millis();
        let stop = remote_move(RemoteMove::STOP, false, nonce.wrapping_add(1));
        let stopped = tokio::time::timeout(Duration::from_secs(3), commands::send_once(&robot, &stop))
            .await.ok().and_then(Result::ok).flatten();
        println!("{}", json!({
            "model": MODEL, "firmware": device.firmware, "motionAck": moved == Some(0),
            "stopAck": stopped == Some(0), "motionReplyMs": motion_ms, "totalMs": started.elapsed().as_millis()
        }));
        anyhow::ensure!(moved == Some(0) && stopped == Some(0), "motion or stop acknowledgement is unconfirmed");
        motion.clear()?;
        Ok(())
    }.await;
    outcome
}
