mod notifications;
mod worker;
pub(super) use worker::run_worker;

use crate::{Bridge, Live, commands, device_settings, maps, telemetry, timestamp};
use dreame::Robot;
use dreame_cloud::{CachedProp, PropId};
use dreame_map::model::WorldPose;
use dreame_model::enums::ChargingStatus;
use serde_json::{Value, json};
use std::time::Instant;

fn project_dock(live: &mut Live, floor: i64, at: Instant, dock: Option<WorldPose>) {
    let id = floor.to_string();
    if live.snapshot["activeMap"] != id || live.dock_observed_at.is_some_and(|newer| newer >= at) {
        return;
    }
    let Some(revision) = live
        .geometry
        .get(&floor)
        .and_then(|map| map["revision"].as_str())
    else {
        return;
    };
    live.dock_observed_at = Some(at);
    live.snapshot["liveDock"] = json!({
        "id": id, "revision": revision, "pose": dock.map(maps::pose),
        "observedAt": timestamp().saturating_sub(at.elapsed().as_millis() as u64),
    });
}

/// The robot is driving back to its dock. That is not a cleaning job, so it
/// has its own check: without it no map frame is read from the end of the job
/// until the robot sits on the dock, and the marker stays where the job ended.
fn returning_to_dock(snapshot: &Value) -> bool {
    snapshot["phase"] == "returning"
}

/// A program is running, also in the short rest between two of its stages, when the robot reports no task.
fn program_running(snapshot: &Value) -> bool {
    snapshot["cleaningJob"] == true || !snapshot["cleaningTask"].is_null()
}

pub(super) enum Observation<'a> {
    Http(Vec<CachedProp>),
    Mqtt(&'a [PropId]),
    Command,
}

pub(super) fn update_freshness(live: &mut Live) {
    let stale = live
        .telemetry
        .robot_at
        .is_none_or(|at| at.elapsed() >= telemetry::ROBOT_MAX_AGE);
    if stale && live.snapshot["connection"] == "online" {
        live.snapshot["connection"] = json!("stale");
    }
    // The last known task must not masquerade as the current task after its
    // own telemetry expires, even when battery/state messages remain fresh.
    live.snapshot["cleaningScope"] = if live.telemetry.is_stale(telemetry::TASK) {
        Value::Null
    } else {
        json!(commands::cleaning_scope(&live.telemetry.status))
    };
    live.snapshot["cleaningProgress"] = if !stale
        && live.snapshot["connection"] == "online"
        && live.snapshot["cleaningJob"] == true
    {
        json!(live.telemetry.cleaning_progress())
    } else {
        Value::Null
    };
    // The robot's own percentage is the better one. The map tells roughly as much until it arrives.
    live.snapshot["cleaningEstimate"] = if !stale
        && live.snapshot["connection"] == "online"
        && live.snapshot["cleaningJob"] == true
        && live.snapshot["cleaningProgress"].is_null()
    {
        // While the next stage waits for its pads to be washed, the map shows the stage before it.
        if live.telemetry.nothing_cleaned_yet() {
            json!(0)
        } else {
            json!(live.covered)
        }
    } else {
        Value::Null
    };
    live.snapshot["cleaningTask"] = if !stale && live.snapshot["connection"] == "online" {
        let path = live.snapshot["live"]["activity"].as_str();
        live.telemetry.cleaning_task(path)
    } else {
        Value::Null
    };
    if let Some(settings) = live.snapshot.get_mut("deviceSettings") {
        let telemetry = &live.telemetry;
        device_settings::retain_fresh_dnd(settings, &telemetry.status, |id| telemetry.is_stale(id));
        device_settings::retain_fresh_station(settings, &telemetry.status, |id| {
            telemetry.is_stale(id)
        });
    }
    live.snapshot["dryingProgress"] = if stale {
        Value::Null
    } else {
        json!(live.telemetry.drying_progress())
    };
    live.snapshot["dryingEstimate"] = if stale {
        Value::Null
    } else {
        let hours = live.snapshot["deviceSettings"]["dryingTime"].as_u64();
        live.telemetry.drying_estimate(hours)
    };
    let maintenance_stale = stale
        || commands::MAINTENANCE_READINESS_PROPERTIES
            .iter()
            .any(|id| live.telemetry.is_stale(*id))
        || (live
            .telemetry
            .status
            .raw
            .contains_key(&commands::DRAINAGE_STATUS)
            && live.telemetry.is_stale(commands::DRAINAGE_STATUS));
    if maintenance_stale
        && let Some(actions) = live
            .snapshot
            .get_mut("stationMaintenance")
            .and_then(Value::as_array_mut)
    {
        for action in actions {
            action["available"] = json!(false);
        }
    }
    if stale || live.telemetry.is_stale(commands::ROUTE) || live.telemetry.is_stale(commands::MODE)
    {
        live.snapshot["vacuumRoutes"] = json!([]);
    }
    if live.telemetry.is_stale(commands::ROUTE) {
        live.snapshot["maximumSuctionActive"] = Value::Null;
        live.snapshot["maximumSuctionAvailable"] = json!(false);
    }
    if [
        commands::MODE,
        commands::SUCTION,
        commands::CUSTOMIZED_CLEANING,
    ]
    .iter()
    .any(|id| live.telemetry.is_stale(*id))
        || stale
    {
        live.snapshot["maximumSuctionAvailable"] = json!(false);
    }
    let now = timestamp();
    let age = |key: &str, limit| {
        live.snapshot["freshness"][key]
            .as_u64()
            .map_or("unknown", |at| {
                if now.saturating_sub(at) >= limit {
                    "stale"
                } else {
                    "fresh"
                }
            })
    };
    let (http, mqtt, geometry, progress) = (
        age("httpAt", 90_000),
        age("mqttAt", 90_000),
        age("geometryAt", 240_000),
        age("progressAt", 90_000),
    );
    let freshness = &mut live.snapshot["freshness"];
    freshness["robot"] = json!(if stale { "stale" } else { "fresh" });
    freshness["httpData"] = json!(http);
    freshness["mqttData"] = json!(mqtt);
    freshness["geometry"] = json!(geometry);
    freshness["progress"] = json!(progress);
    freshness["stationSettingsStale"] = json!(
        live.telemetry
            .is_stale(device_settings::AUTO_EMPTY_FREQUENCY)
    );
}

pub(super) fn publish_status(
    app: &Bridge,
    epoch: u64,
    robot: &Robot,
    status: &dreame_model::Status,
    observed: Instant,
    source: Observation<'_>,
) {
    app.update(epoch, |live| {
        if live
            .robot
            .as_ref()
            .is_some_and(|current| !std::ptr::eq(current.as_ref(), robot))
        {
            return;
        }
        let (transport, seen, changed) = match source {
            Observation::Http(ref cache) => {
                live.telemetry.merge(status, observed, None);
                live.telemetry.merge_cache(cache, observed);
                (Some(("http", "httpAt")), status.state.is_some(), None)
            }
            Observation::Mqtt(changed) => (
                Some(("mqtt", "mqttAt")),
                telemetry::mqtt_reports_state(status, changed),
                Some(changed),
            ),
            Observation::Command => (None, false, None),
        };
        if !matches!(source, Observation::Http(_)) {
            live.telemetry.merge(status, observed, changed);
        }
        let fields = commands::snapshot(robot, &live.telemetry.status);
        if let (Some(target), Value::Object(fields)) = (live.snapshot.as_object_mut(), fields) {
            target.extend(fields);
        }
        if let Some((transport, at)) = transport {
            live.snapshot["freshness"][transport] = json!("online");
            live.snapshot["freshness"][at] = json!(timestamp());
        }
        if seen
            && live.snapshot["connection"] != "reauthRequired"
            && live.telemetry.observe_robot(observed)
        {
            live.snapshot["freshness"]["robotAt"] =
                json!(timestamp().saturating_sub(observed.elapsed().as_millis() as u64));
            live.snapshot["connection"] = json!("online");
        }
        update_freshness(live);
        if let Some(device) = live.selected_device() {
            // A malformed MQTT update can leave a previous typed value in
            // the vendor snapshot. Decode only the accepted raw observations.
            let mut evidence = dreame_model::Status::new(status.ctx);
            for id in [
                PropId::new(2, 1),
                PropId::new(2, 2),
                PropId::new(3, 2),
                telemetry::TASK,
                PropId::new(4, 18),
            ] {
                if live
                    .telemetry
                    .accepted_report(status, observed, changed, id)
                {
                    evidence.update(id, &status.raw[&id]);
                }
            }
            let phase = live.snapshot["phase"].as_str().unwrap_or("unknown");
            let state_reported = evidence.state.is_some_and(|state| state.known().is_some());
            let task = evidence.task_status.and_then(|value| value.known());
            let charging = evidence
                .charging
                .and_then(|value| value.known())
                .map(|value| {
                    matches!(
                        value,
                        ChargingStatus::Charging | ChargingStatus::ChargingCompleted
                    )
                });
            let primary = evidence.error.map(|value| value.code());
            let extended = evidence.faults.as_ref().map(|value| value.codes.as_slice());
            live.attention.record(
                &app.data_dir,
                device,
                crate::attention::Observation {
                    at: observed,
                    phase,
                    state_reported,
                    task,
                    charging,
                    primary,
                    extended,
                    visible: &live.snapshot["faults"],
                },
            );
            let pause = if phase == "paused" && live.attention.docking_paused() {
                json!("docking")
            } else {
                Value::Null
            };
            live.snapshot["attention"] = live.attention.visible();
            live.snapshot["pauseReason"] = pause;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    #[test]
    fn relocated_dock_overlay_is_scoped_to_the_confirmed_floor_and_does_not_replace_geometry() {
        let app = crate::Bridge::new(
            "127.0.0.1:38731".into(),
            Default::default(),
            std::env::temp_dir(),
        );
        let mut live = app.live.write().unwrap();
        live.snapshot["activeMap"] = json!("5");
        let saved = json!({"revision":"floor-geometry", "dock":{"x":10,"y":20,"angle":0}});
        live.geometry.insert(5, saved.clone());
        let old = Instant::now() - Duration::from_secs(1);
        let new = Instant::now();
        let pose = WorldPose {
            x: 100.,
            y: 200.,
            angle: 90.,
        };
        project_dock(&mut live, 7, new, Some(pose));
        assert!(live.snapshot["liveDock"].is_null());
        project_dock(&mut live, 5, new, Some(pose));
        assert_eq!(live.snapshot["liveDock"]["revision"], saved["revision"]);
        assert_eq!(live.snapshot["liveDock"]["pose"]["x"], 100.);
        project_dock(&mut live, 5, old, None);
        assert_eq!(live.snapshot["liveDock"]["pose"]["x"], 100.);
        assert_eq!(live.geometry[&5], saved);
    }

    #[test]
    fn the_covered_floor_is_told_only_while_a_task_runs_without_a_percentage() {
        use dreame_cloud::RawValue;
        use dreame_model::{Status, enums::CodeEnum, enums::TaskStatus};
        let app = crate::Bridge::new(
            "127.0.0.1:38731".into(),
            Default::default(),
            std::env::temp_dir(),
        );
        let mut live = app.live.write().unwrap();
        live.telemetry.robot_at = Some(Instant::now());
        live.snapshot["connection"] = json!("online");
        live.snapshot["cleaningJob"] = json!(true);
        live.covered = Some(40);
        update_freshness(&mut live);
        assert_eq!(live.snapshot["cleaningEstimate"], 40);
        let mut report = Status::default();
        report.update(
            telemetry::TASK,
            &RawValue::Int(TaskStatus::SegmentCleaning.code()),
        );
        report.update(telemetry::CLEANING_PROGRESS, &RawValue::Int(12));
        live.telemetry.merge(
            &report,
            Instant::now(),
            Some(&[telemetry::TASK, telemetry::CLEANING_PROGRESS]),
        );
        update_freshness(&mut live);
        assert_eq!(live.snapshot["cleaningProgress"], 12);
        assert!(live.snapshot["cleaningEstimate"].is_null());
        live.snapshot["cleaningJob"] = json!(false);
        update_freshness(&mut live);
        assert!(live.snapshot["cleaningEstimate"].is_null());
        let state_id = dreame_cloud::PropId::new(2, 1);
        // The next task washes its pads. The map is still that of the task before it.
        for (task, state) in [
            (TaskStatus::Completed.code(), 6),
            (TaskStatus::SegmentCleaning.code(), 9),
        ] {
            let mut report = Status::default();
            report.update(telemetry::TASK, &RawValue::Int(task));
            report.update(state_id, &RawValue::Int(state));
            let changed = [telemetry::TASK, state_id];
            live.telemetry
                .merge(&report, Instant::now(), Some(&changed));
        }
        live.snapshot["cleaningJob"] = json!(true);
        live.covered = Some(57);
        update_freshness(&mut live);
        assert_eq!(live.snapshot["cleaningEstimate"], 0);
    }

    #[test]
    fn position_is_followed_while_the_robot_returns_to_the_dock() {
        assert!(returning_to_dock(
            &json!({ "phase": "returning", "cleaningJob": false })
        ));
        for phase in [
            "cleaning",
            "paused",
            "docked",
            "idle",
            "stationBusy",
            "error",
            "unknown",
        ] {
            assert!(!returning_to_dock(&json!({ "phase": phase })), "{phase}");
        }
        assert!(!returning_to_dock(&json!({})));
    }
}
