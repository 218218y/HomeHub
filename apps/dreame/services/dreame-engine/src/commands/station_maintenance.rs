//! Native maintenance actions, distinct from settings, cleaning and pad washing.
//! Wire evidence: pinned dreame-model codec/station.rs and Tasshack device.py
//! start_draining(clean_water_tank=true) / start_station_cleaning.
//! Restrict to the two model identifiers whose native app behaviour was reported.
//! The pinned library's static capability table does not cover these models.
use super::{
    Request, fresh,
    status::{
        AUTO_EMPTY_STATUS, CHARGING, CLEANING_PAUSED, DRAINAGE_STATUS, STATE, STATION, TASK,
        is_docked_for_drive_recovery, navigation_status_safe,
    },
    verify::Verify,
};
use dreame::Robot;
use dreame_cloud::{PropId, RawValue};
use dreame_model::{Command, Status, codec::station::StationOp, commands as wire};
use serde_json::{Value, json};

const ERROR: PropId = PropId::new(2, 2);
const BATTERY: PropId = PropId::new(3, 1);

// Include the same readiness properties in the live availability check and
// the fresh pre-dispatch check. The motion readiness helper checks the full
// state/task/charge/pause/station tuple, not just the UI's charging flag.
pub(crate) const READINESS_PROPERTIES: &[PropId] = &[
    STATE,
    TASK,
    CLEANING_PAUSED,
    CHARGING,
    STATION,
    ERROR,
    BATTERY,
    AUTO_EMPTY_STATUS,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Maintenance {
    DrainRobotWater,
    CleanStation,
}

impl Maintenance {
    fn key(self) -> &'static str {
        match self {
            Self::DrainRobotWater => "drainRobotWater",
            Self::CleanStation => "cleanStation",
        }
    }

    fn operation(self) -> StationOp {
        match self {
            // 9,1 is clean-water tank emptying, NOT 7,1 (base/plumbing drainage).
            Self::DrainRobotWater => StationOp::DrainCleanWaterTank,
            Self::CleanStation => StationOp::WashboardSelfClean,
        }
    }
}

fn profile(model: &str, firmware: &str) -> Option<(Maintenance, u32)> {
    // Old firmware strips the required input argument on 4.a4, which could
    // trigger ordinary mop washing instead. Never use that legacy fallback.
    let build = firmware.rsplit_once('_')?.1.parse::<u32>().ok()?;
    if build <= 1037 {
        return None;
    }
    let maintenance = match model {
        "dreame.vacuum.r2253w" => Maintenance::DrainRobotWater,
        "dreame.vacuum.r2416c" => Maintenance::CleanStation,
        _ => return None,
    };
    Some((maintenance, build))
}

fn robot_profile(robot: &Robot) -> Option<(Maintenance, u32)> {
    let device = &robot.cloud_link().device;
    profile(&device.model, &device.firmware)
}

pub(super) fn observes_drainage(robot: &Robot) -> bool {
    robot_profile(robot).is_some()
        && (robot.status().raw.contains_key(&DRAINAGE_STATUS)
            || robot
                .capabilities()
                .is_some_and(|caps| caps.present(DRAINAGE_STATUS)))
}

fn ready(status: &Status, model: &str, observes_drainage: bool) -> bool {
    // A missing previously-observed indicator is not proof of inactivity;
    // 2/3 are the completed/failed drainage results, not active operation.
    let drainage = status.raw.get(&DRAINAGE_STATUS);
    let drainage_idle = match drainage {
        Some(RawValue::Int(0 | 2 | 3)) => true,
        None => !observes_drainage,
        _ => false,
    };
    is_docked_for_drive_recovery(status)
        && navigation_status_safe(status, model)
        && drainage_idle
        && matches!(
            status.raw.get(&AUTO_EMPTY_STATUS),
            Some(RawValue::Int(0 | 2))
        )
        // 68 is the post-job mop-removal notification on a self-wash dock.
        // The docked-state and model-aware active-fault checks above must also pass.
        && matches!(status.raw.get(&ERROR).and_then(RawValue::as_i64), Some(0 | 68))
        && status
            .battery
            .is_some_and(|battery| (20..=100).contains(&battery))
}

pub(super) fn snapshot(robot: &Robot, status: &Status) -> Value {
    let Some((action, _)) = robot_profile(robot) else {
        return json!([]);
    };
    if status.station.self_wash_base.is_none() {
        return json!([]);
    }
    json!([{
        "kind": action.key(),
        "available": ready(status, &robot.cloud_link().device.model, observes_drainage(robot))
    }])
}

fn plan(
    model: &str,
    firmware: &str,
    requested: Maintenance,
    status: &Status,
    observes_drainage: bool,
) -> anyhow::Result<Command> {
    let (supported, build) = profile(model, firmware)
        .ok_or_else(|| anyhow::anyhow!("maintenance model or firmware unavailable"))?;
    anyhow::ensure!(supported == requested, "maintenance operation unsupported");
    anyhow::ensure!(
        ready(status, model, observes_drainage),
        "maintenance requires an idle docked robot"
    );
    Ok(wire::station(requested.operation(), Some(build)))
}

pub(super) async fn prepare(robot: &Robot, request: &Request) -> anyhow::Result<(Command, Verify)> {
    let requested = match request {
        Request::DrainRobotWater => Maintenance::DrainRobotWater,
        Request::CleanStation => Maintenance::CleanStation,
        _ => anyhow::bail!("not a station maintenance command"),
    };
    let (supported, _) = robot_profile(robot)
        .ok_or_else(|| anyhow::anyhow!("maintenance model or firmware unavailable"))?;
    anyhow::ensure!(supported == requested, "maintenance operation unsupported");
    let status = fresh(robot, READINESS_PROPERTIES).await?;
    let device = &robot.cloud_link().device;
    let command = plan(
        &device.model,
        &device.firmware,
        requested,
        &status,
        observes_drainage(robot),
    )?;
    // An action ACK proves receipt, not the completion of a several-minute
    // cycle. Keep the ordinary command receipt semantics; activity is reported
    // solely by the robot, with no synthetic completion time or retry.
    Ok((command, Verify::Ack))
}

#[cfg(test)]
mod tests {
    use super::super::status::{
        can_cancel, cleaning_scope, free_for_work, maintenance_activity, phase,
    };
    use super::*;
    use dreame_model::enums::{ChargingStatus, CodeEnum, SelfWashBaseStatus, State, TaskStatus};

    const L20: &str = "dreame.vacuum.r2253w";
    const X40: &str = "dreame.vacuum.r2416c";
    const L20_FW: &str = "4.3.6_1639";
    const X40_FW: &str = "4.3.9_1771";

    #[tokio::test]
    #[ignore = "requires the enrolled L20 and makes read-only diagnostic requests"]
    async fn hardware_maintenance_readiness() {
        let data = std::path::PathBuf::from(std::env::var_os("DREAME_QUALIFICATION_DATA").unwrap());
        let (_, mut robot) = crate::account::qualification_robot(&data, L20)
            .await
            .map_err(|_| "enrolled L20 unavailable")
            .unwrap();
        use dreame::robot::Link;
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(30),
            robot.discover(&Default::default()),
        )
        .await;
        let (live, _) = crate::telemetry::read(&robot)
            .await
            .expect("read-only live telemetry failed");
        assert_eq!(
            snapshot(&robot, &live)[0]["available"],
            true,
            "live snapshot must expose the ready action"
        );
        let ids = [READINESS_PROPERTIES, &[DRAINAGE_STATUS]].concat();
        let status = fresh(&robot, &ids)
            .await
            .expect("read-only readiness query failed");
        assert!(
            ready(&status, L20, true),
            "the enrolled robot must be rested at the dock before running this diagnostic"
        );
        for property in robot.link().read(&ids).await.unwrap() {
            let raw = property.value.as_ref().and_then(RawValue::as_i64);
            let flag = matches!(property.value.as_ref(), Some(RawValue::Bool(false)));
            println!(
                "{}:{} code={} value={raw:?} false_flag={flag}",
                property.id.siid, property.id.piid, property.code
            );
        }
    }

    fn parked() -> Status {
        let mut status = Status::default();
        for (id, value) in [
            (STATE, State::Charging.code()),
            (TASK, TaskStatus::Completed.code()),
            (CLEANING_PAUSED, 0),
            (CHARGING, ChargingStatus::Charging.code()),
            (STATION, SelfWashBaseStatus::Idle.code()),
            (ERROR, 0),
            (BATTERY, 80),
            (AUTO_EMPTY_STATUS, 0),
        ] {
            status.update(id, &RawValue::Int(value));
        }
        status
    }

    #[test]
    fn native_actions_are_model_specific_and_never_use_the_legacy_argumentless_action() {
        let status = parked();
        for (model, fw, action, payload) in [
            (L20, L20_FW, Maintenance::DrainRobotWater, "9,1"),
            (X40, X40_FW, Maintenance::CleanStation, "5,1"),
        ] {
            assert_eq!(action.operation().encode(), payload);
            let command = plan(model, fw, action, &status, false).unwrap();
            let Command::Action { id, input } = command else {
                panic!("expected a native action")
            };
            assert_eq!((id.siid, id.aiid), (4, 4));
            assert_eq!(input, vec![json!({"piid":10, "value":payload})]);
            let other = if action == Maintenance::CleanStation {
                Maintenance::DrainRobotWater
            } else {
                Maintenance::CleanStation
            };
            assert!(plan(model, fw, other, &status, false).is_err());
            for firmware in ["unknown", "4.3.6_1037", "4.3.6_"] {
                assert!(plan(model, firmware, action, &status, false).is_err());
            }
            assert!(plan("dreame.vacuum.unknown", fw, action, &status, false).is_err());
        }
        for request in [Request::DrainRobotWater, Request::CleanStation] {
            assert!(request.can_initiate_motion());
            assert!(!request.can_replace_work());
            assert_eq!(
                serde_json::from_value::<Request>(json!({"kind": request.kind()})).unwrap(),
                request
            );
        }
    }

    #[test]
    fn fresh_readiness_fails_closed_on_missing_or_busy_observations() {
        let status = parked();
        assert!(ready(&status, L20, false));
        assert!(ready(&status, X40, false));
        let mut post_job = parked();
        post_job.update(ERROR, &RawValue::Int(68));
        assert!(ready(&post_job, L20, false));
        post_job.update(STATE, &RawValue::Int(State::Error.code()));
        assert!(!ready(&post_job, L20, false));
        for property in READINESS_PROPERTIES {
            let mut partial = Status::default();
            for (id, value) in status.raw.iter().filter(|(id, _)| *id != property) {
                partial.update(*id, value);
            }
            assert!(!ready(&partial, L20, false), "missing {property:?}");
        }
        for (id, value) in [
            (STATE, State::Idle.code()),
            (STATE, State::AutoWaterDraining.code()),
            (TASK, TaskStatus::StationCleaning.code()),
            (CLEANING_PAUSED, 1),
            (STATION, SelfWashBaseStatus::Drying.code()),
            (STATION, 999),
            (ERROR, 12),
            (BATTERY, 19),
            (AUTO_EMPTY_STATUS, 1),
            (AUTO_EMPTY_STATUS, 3),
            (DRAINAGE_STATUS, 1),
            (DRAINAGE_STATUS, 999),
        ] {
            let mut status = parked();
            status.update(id, &RawValue::Int(value));
            assert!(!ready(&status, L20, false), "unsafe {id:?}={value}");
        }
        let mut status = parked();
        assert!(!ready(&status, L20, true));
        for result in [0, 2, 3] {
            status.update(DRAINAGE_STATUS, &RawValue::Int(result));
            assert!(ready(&status, L20, true));
        }
    }

    #[test]
    fn water_maintenance_is_busy_even_if_other_activity_fields_still_report_idle() {
        for (id, value, label) in [
            (
                STATE,
                State::StationCleaning.code(),
                "stationCleaningWashboard",
            ),
            (
                TASK,
                TaskStatus::StationCleaning.code(),
                "stationCleaningWashboard",
            ),
            (
                STATE,
                State::AutoWaterDraining.code(),
                "stationDrainingWater",
            ),
            (STATE, State::Draining.code(), "stationDrainingWater"),
            (
                STATE,
                State::ReturningToDrain.code(),
                "stationDrainingWater",
            ),
            (
                STATION,
                SelfWashBaseStatus::ReturningToDrain.code(),
                "stationDrainingWater",
            ),
            (DRAINAGE_STATUS, 1, "stationDrainingWater"),
        ] {
            let mut status = parked();
            status.update(id, &RawValue::Int(value));
            assert_eq!(maintenance_activity(&status), Some(label));
            assert_eq!(phase(&status), "stationBusy");
            assert!(!free_for_work(&status));
            assert!(!can_cancel(&status));
            assert_eq!(cleaning_scope(&status), None);
        }
    }
}
