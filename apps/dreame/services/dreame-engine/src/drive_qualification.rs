use crate::{account, commands, drive::MotionRecord, lock_data_store};
use dreame_model::commands::{RemoteMove, remote_move};
use serde_json::json;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use uuid::Uuid;

const MODEL: &str = "dreame.vacuum.r2253w";
pub(crate) const DOCK_EXIT_CONFIRMATION: &str = "stand-by-the-robot";
// Leave the dock the way the official app does: one remote-control step, then a zero step about a
// second later. Observe for at most this long, one read a second.
const STEP_GAP: Duration = Duration::from_millis(1000);
const OBSERVE_FOR: Duration = Duration::from_secs(30);
const OBSERVE_EVERY: Duration = Duration::from_millis(1000);
const SETTLED_READS: usize = 3;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Sample {
    pub(crate) at_ms: u128,
    pub(crate) phase: &'static str,
    pub(crate) remote_control: bool,
    pub(crate) charging: bool,
    pub(crate) battery: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    NothingRead,
    StayedOnDock,
    LeftAndSettled,
    LeftNotSettled,
}

impl Outcome {
    fn name(self) -> &'static str {
        match self {
            Self::NothingRead => "nothingRead",
            Self::StayedOnDock => "stayedOnDock",
            Self::LeftAndSettled => "leftAndSettled",
            Self::LeftNotSettled => "leftNotSettled",
        }
    }
}

fn off_dock(sample: &Sample) -> bool {
    !sample.charging && sample.phase != "docked"
}

fn quiet_off_dock(sample: &Sample) -> bool {
    off_dock(sample) && sample.phase == "idle" && !sample.remote_control
}

/// Settled means the last reads are all idle and off the dock, outside remote-control mode.
pub(crate) fn settled(samples: &[Sample]) -> bool {
    samples.len() >= SETTLED_READS
        && samples[samples.len() - SETTLED_READS..]
            .iter()
            .all(quiet_off_dock)
}

/// A read that never saw the robot off the dock is a result too: the step did not undock it.
pub(crate) fn outcome(samples: &[Sample]) -> Outcome {
    if samples.is_empty() {
        Outcome::NothingRead
    } else if !samples.iter().any(off_dock) {
        Outcome::StayedOnDock
    } else if settled(samples) {
        Outcome::LeftAndSettled
    } else {
        Outcome::LeftNotSettled
    }
}

pub(super) async fn run_from_command_line() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let flag = args.next();
    let mode = args.next();
    anyhow::ensure!(
        flag.as_deref() == Some("--drive-qualification")
            && args.next().is_none()
            && std::env::var("DREAME_DRIVE_QUALIFICATION").as_deref() == Ok("1"),
        "explicit supervised qualification is required"
    );
    let observe = mode.as_deref() == Some("observe-dock-button");
    let dock_exit = match mode.as_deref() {
        Some("observe-dock-button") => None,
        Some("supervised-single-turn") => None,
        Some("supervised-dock-exit-prompt") => Some(true),
        Some("supervised-dock-exit-silent") => Some(false),
        _ => anyhow::bail!("explicit supervised qualification is required"),
    };
    // Observing sends nothing, so only the experiment modes that move the robot need the phrase.
    // A robot leaving its dock is a physical movement: the operator must say, in words, that they
    // are standing next to it with the way out clear.
    anyhow::ensure!(
        dock_exit.is_none()
            || std::env::var("DREAME_DOCK_EXIT_CONFIRM").as_deref() == Ok(DOCK_EXIT_CONFIRMATION),
        "the dock-exit experiment needs the operator's explicit confirmation"
    );
    let data = PathBuf::from(
        std::env::var_os("DREAME_QUALIFICATION_DATA")
            .ok_or_else(|| anyhow::anyhow!("a selected Dreame account is required"))?,
    );
    anyhow::ensure!(data.is_absolute(), "a selected Dreame account is required");
    let _lock = lock_data_store(&data)?;

    if observe {
        return observe_dock_button(&data).await;
    }
    if let Some(prompt) = dock_exit {
        return dock_exit_experiment(&data, prompt).await;
    }
    async {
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
    }.await
}

fn sample(started: Instant, status: &dreame_model::Status) -> Sample {
    use dreame_model::enums::{ChargingStatus, State};
    Sample {
        at_ms: started.elapsed().as_millis(),
        phase: commands::phase(status),
        remote_control: status.state.and_then(|state| state.known()) == Some(State::RemoteControl),
        charging: matches!(
            status.charging.and_then(|value| value.known()),
            Some(ChargingStatus::Charging | ChargingStatus::ChargingCompleted)
        ),
        battery: status.battery,
    }
}

/// One supervised leave-the-dock trial. It only sends the official remote-control step and its stop;
/// it never sends a dock, navigation or cleaning command, and leaves the robot where it stops.
async fn dock_exit_experiment(data: &std::path::Path, prompt: bool) -> anyhow::Result<()> {
    // The caller already holds the data-store lock; taking it again here would fail.
    let (selected, robot) = tokio::time::timeout(
        Duration::from_secs(16),
        account::qualification_robot(data, MODEL),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .ok_or_else(|| anyhow::anyhow!("the selected robot is unavailable for qualification"))?;
    let device = &robot.cloud_link().device;
    let before = tokio::time::timeout(Duration::from_secs(4), commands::dock_exit_status(&robot))
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
        .ok_or_else(|| {
            anyhow::anyhow!(
                "the robot must be idle and charging on its dock, with enough battery and no fault"
            )
        })?;
    let motion = MotionRecord::begin(data, selected)
        .map_err(|_| anyhow::anyhow!("motion is blocked by the persistent stop interlock"))?;

    let nonce = u16::from_le_bytes(Uuid::new_v4().as_bytes()[..2].try_into().unwrap());
    let started = Instant::now();
    let first_step = remote_move(RemoteMove::LEFT, prompt, nonce);
    let first = tokio::time::timeout(
        Duration::from_millis(1500),
        commands::send_once(&robot, &first_step),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .flatten();
    let first_ms = started.elapsed().as_millis();
    // The stop is sent whether or not the first reply arrived: an unanswered step may still have moved the robot.
    tokio::time::sleep(STEP_GAP.saturating_sub(started.elapsed())).await;
    let stop_step = remote_move(RemoteMove::STOP, false, nonce.wrapping_add(1));
    let stop = tokio::time::timeout(
        Duration::from_secs(3),
        commands::send_once(&robot, &stop_step),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .flatten();

    let mut timeline = vec![sample(started, &before)];
    while started.elapsed() < OBSERVE_FOR && !settled(&timeline) {
        tokio::time::sleep(OBSERVE_EVERY).await;
        if let Some(status) = tokio::time::timeout(
            Duration::from_secs(4),
            commands::fresh(&robot, &commands::motion_readiness_properties()),
        )
        .await
        .ok()
        .and_then(Result::ok)
        {
            timeline.push(sample(started, &status));
        }
    }
    let result = outcome(&timeline);
    println!(
        "{}",
        json!({
            "model": MODEL, "firmware": device.firmware, "mode": if prompt { "prompt" } else { "silent" },
            "firstStepAck": first == Some(0), "firstStepReplyMs": first_ms, "stopAck": stop == Some(0),
            "outcome": result.name(),
            "timeline": timeline.iter().map(|item| json!({
                "ms": item.at_ms, "phase": item.phase, "remoteControl": item.remote_control,
                "charging": item.charging, "battery": item.battery,
            })).collect::<Vec<_>>(),
            "operatorQuestions": ["voice prompt heard (exact words, or none)", "left the dock by itself", "distance and direction moved", "did it turn", "where it stopped"],
        })
    );
    // A stop that was not acknowledged leaves the persistent interlock in place for the ordinary recovery.
    anyhow::ensure!(
        stop == Some(0),
        "the stop acknowledgement is unconfirmed; the robot must be checked by hand"
    );
    motion.clear()?;
    Ok(())
}

const OBSERVE_FOR_BUTTON: Duration = Duration::from_secs(150);

/// Redacts a pushed value for display: numbers and booleans as they are, short plain text as it is,
/// long text as its length (it may be a map, an address or a token), objects and lists member by member.
pub(crate) fn redact(value: &serde_json::Value, depth: usize) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => value.clone(),
        Value::String(text) if text.len() <= 16 && !text.contains(['.', ':', '/', '@']) => {
            value.clone()
        }
        Value::String(text) => json!(format!("<text {}>", text.len())),
        Value::Array(items) if depth < 2 => json!({
            "len": items.len(),
            "first": items.iter().take(8).map(|item| redact(item, depth + 1)).collect::<Vec<_>>(),
        }),
        Value::Object(members) if depth < 2 => Value::Object(
            members
                .iter()
                .map(|(key, item)| (key.clone(), redact(item, depth + 1)))
                .collect(),
        ),
        _ => json!("<nested>"),
    }
}

/// Listens only, and prints every property change and robot event for a while, so that a press of the
/// physical button on the dock can be compared with what the robot reports. Sends nothing.
async fn observe_dock_button(data: &std::path::Path) -> anyhow::Result<()> {
    let (_, robot) = tokio::time::timeout(
        Duration::from_secs(16),
        account::qualification_robot(data, MODEL),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .ok_or_else(|| anyhow::anyhow!("the selected robot is unavailable for qualification"))?;
    let mut events = robot
        .events()
        .map_err(|_| anyhow::anyhow!("the live event stream is unavailable"))?;
    let started = Instant::now();
    let mut ready = false;
    let mut maps = 0usize;
    while started.elapsed() < OBSERVE_FOR_BUTTON {
        let wait = OBSERVE_FOR_BUTTON.saturating_sub(started.elapsed());
        let Ok(next) = tokio::time::timeout(wait.min(Duration::from_secs(2)), events.next()).await
        else {
            continue;
        };
        let Some(event) = next else { break };
        let ms = started.elapsed().as_millis();
        let line = match event {
            dreame::Event::Status { changed, status } => json!({
                "ms": ms, "changed": changed.iter().map(|id| {
                    let value = status.raw.get(id).map(|raw| redact(&raw.to_json(), 0));
                    json!({ "id": format!("{}.{}", id.siid, id.piid), "value": value })
                }).collect::<Vec<_>>(),
            }),
            dreame::Event::RobotEvent {
                siid,
                eiid,
                arguments,
            } => json!({
                "ms": ms, "event": format!("{siid}.{eiid}"),
                "arguments": arguments.iter().map(|(piid, raw)| json!({ "piid": piid, "value": redact(&raw.to_json(), 0) })).collect::<Vec<_>>(),
            }),
            dreame::Event::MapFrame(_) => {
                maps += 1;
                continue;
            }
            dreame::Event::Connection(state) => {
                ready |= format!("{state:?}").contains("Connected");
                json!({ "ms": ms, "connection": format!("{state:?}") })
            }
        };
        println!("{line}");
        if ready {
            ready = false;
            println!("{}", json!({ "ms": ms, "listening": true }));
        }
    }
    println!(
        "{}",
        json!({ "done": true, "mapFramesSkipped": maps, "totalMs": started.elapsed().as_millis() })
    );
    events.stop().await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(at_ms: u128, phase: &'static str, charging: bool, remote_control: bool) -> Sample {
        Sample {
            at_ms,
            phase,
            remote_control,
            charging,
            battery: Some(80),
        }
    }

    #[test]
    fn a_robot_that_never_leaves_the_dock_is_a_result_not_a_failure() {
        let samples = [
            read(0, "docked", true, false),
            read(1000, "docked", true, false),
            read(2000, "docked", true, false),
        ];
        assert_eq!(outcome(&samples), Outcome::StayedOnDock);
        assert!(!settled(&samples));
    }

    #[test]
    fn leaving_counts_only_when_the_robot_ends_idle_off_the_dock_outside_remote_control() {
        let leaving = [
            read(0, "docked", true, false),
            read(1000, "unknown", false, true),
            read(2000, "unknown", false, true),
        ];
        assert_eq!(outcome(&leaving), Outcome::LeftNotSettled);
        let mut done = leaving.to_vec();
        done.extend([
            read(3000, "idle", false, false),
            read(4000, "idle", false, false),
            read(5000, "idle", false, false),
        ]);
        assert_eq!(outcome(&done), Outcome::LeftAndSettled);
        // Two quiet reads are not enough, and a later return to remote control un-settles it.
        assert!(!settled(&done[..5]));
        done.push(read(6000, "unknown", false, true));
        assert_eq!(outcome(&done), Outcome::LeftNotSettled);
    }

    #[test]
    fn charging_on_the_dock_is_never_off_the_dock() {
        assert!(!off_dock(&read(0, "unknown", true, true)));
        assert!(off_dock(&read(0, "unknown", false, true)));
        assert_eq!(outcome(&[]), Outcome::NothingRead);
    }

    #[test]
    fn observed_values_hide_text_that_could_be_a_map_address_or_token() {
        let value = json!({"state": 5, "ok": true, "name": "short", "ip": "192.168.1.7", "map": "x".repeat(500),
            "list": [1, 2, "abc"], "deep": {"a": {"b": {"c": 1}}}});
        let shown = redact(&value, 0);
        assert_eq!(shown["state"], 5);
        assert_eq!(shown["name"], "short");
        assert_eq!(shown["ip"], "<text 11>");
        assert_eq!(shown["map"], "<text 500>");
        assert_eq!(shown["list"]["len"], 3);
        assert_eq!(shown["deep"]["a"], "<nested>");
        assert!(!shown.to_string().contains("192.168"));
    }

    #[test]
    fn the_confirmation_phrase_and_modes_are_explicit() {
        assert_eq!(DOCK_EXIT_CONFIRMATION, "stand-by-the-robot");
        let first = remote_move(RemoteMove::LEFT, true, 7);
        let silent = remote_move(RemoteMove::LEFT, false, 7);
        assert_ne!(first, silent);
        assert_eq!(
            remote_move(RemoteMove::STOP, false, 8),
            remote_move(RemoteMove::STOP, false, 8)
        );
    }
}
