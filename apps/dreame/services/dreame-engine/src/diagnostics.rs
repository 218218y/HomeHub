//! Health for the supervisor, and read-only reports for support.
use crate::fault::{self, Intact};
use crate::{Api, App, Bridge, commands, device_settings, robot_context, telemetry, timestamp};
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use uuid::Uuid;

pub(super) async fn diagnostics(State(app): State<App>) -> Json<Value> {
    let live = app.live.read().intact();
    let status = &live.snapshot;
    Json(json!({
        "engineVersion": env!("CARGO_PKG_VERSION"), "connection": status["connection"],
        "freshness": status["freshness"], "recovery": status["recovery"],
        "model": status["device"]["model"], "firmware": status["device"]["firmware"],
        "supportedModes": status["modes"], "supportedRoutes": status["routes"], "reportedRoute": status["route"],
        "reportedWater": status["water"], "reportedWetness": status["wetness"],
        "mapsAvailable": live.geometry.len(), "stationActions": status["station"],
        "cleanGenius": status["cleanGenius"],
        "rawCleanTank": live.telemetry.status.station.clean_water_tank.map(|value| value.code()),
        "rawFaultCode": live.telemetry.status.error.map(|code| code.code()),
        "faults": status["faults"],
        "phase": status["phase"], "pauseReason": status["pauseReason"],
        "charging": status["charging"], "stationStatus": status["stationStatus"],
        "rawStateCode": live.telemetry.status.state.map(|state| state.code()),
        "rawTaskTypeCode": live.telemetry.status.task_type.map(|task| task.code()),
        "cleaningProgress": status["cleaningProgress"], "cleaningTask": status["cleaningTask"],
        "rawTaskCode": (!live.telemetry.is_stale(telemetry::TASK)).then(|| live.telemetry.status.task_status.map(|task| task.code())).flatten(),
        "attention": status["attention"],
        "dryingProbe": live.telemetry.drying_probe(),
        "routeProbe": live.robot.as_ref().map(|_| commands::route_probe(&live.telemetry.status)),
        "dndProbe": live.robot.as_ref().map(|robot| device_settings::dnd_probe(&live.telemetry.status, |id| live.telemetry.is_stale(id), device_settings::known_task_dnd(robot))),
        "dndPresentation": dnd_presentation(status),
    }))
}

pub(super) async fn camera_diagnostics(State(app): State<App>) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    let link = robot.cloud_link();
    // STREAM_VENDOR is a property read. The camera is opened by a separate action.
    let session = Uuid::new_v4().simple().to_string();
    let properties = json!([
        {"did": link.device.did, "siid": 10001, "piid": 11, "value": json!({"session": session}).to_string()},
        {"did": link.device.did, "siid": 10001, "piid": 1}
    ]);
    let vendor_property = dreame_cloud::PropId::new(10001, 11);
    let vendor_properties = [vendor_property];
    let (reply, cached) = tokio::join!(
        tokio::time::timeout(
            Duration::from_secs(10),
            link.client
                .send_command(&link.device, "get_properties", properties, true)
        ),
        tokio::time::timeout(
            Duration::from_secs(10),
            link.client
                .cached_properties(&link.device.did, &vendor_properties)
        ),
    );
    if app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    let response_state = match &reply {
        Ok(Ok(_)) => "replied",
        Ok(Err(_)) => "unavailable",
        Err(_) => "timeout",
    };
    let cache_state = match &cached {
        Ok(Ok(_)) => "replied",
        Ok(Err(_)) => "unavailable",
        Err(_) => "timeout",
    };
    let cached = cached
        .ok()
        .and_then(Result::ok)
        .and_then(|values| {
            values
                .into_iter()
                .find(|property| property.id == vendor_property)
        })
        .map(|property| property.value.to_json());
    let reply = reply.ok().and_then(Result::ok).unwrap_or_default();
    let mut summary = camera_diagnostic_summary(&reply, cached.as_ref());
    summary["robotProbe"] = json!(response_state);
    summary["cacheProbe"] = json!(cache_state);
    summary["knownModelFlags"] = json!(
        robot
            .capabilities()
            .is_some_and(|caps| caps.model_flags.is_some())
    );
    summary["model"] = json!(link.device.model);
    summary["firmware"] = json!(link.device.firmware);
    if summary["provider"].is_null() && link.device.model == "dreame.vacuum.r2253w" {
        summary["candidateProvider"] = json!("alibaba");
    }
    Ok(Json(summary))
}

pub(super) async fn hardware_probe(State(app): State<App>) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    let mut stop = app.stop.subscribe();
    let start = Instant::now();
    let (mut probe, station) = tokio::select! {
        biased;
        _ = stop.changed() => return Err(StatusCode::CONFLICT),
        (read, station) = async { tokio::join!(
            tokio::time::timeout(Duration::from_secs(8), commands::read_hardware_probe(&robot)),
            station_probe(&robot)
        ) } => {
            (read.map_err(|_| StatusCode::GATEWAY_TIMEOUT)?.map_err(|_| StatusCode::BAD_GATEWAY)?, station)
        }
    };
    let live = app.live.read().intact();
    if live.epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    let settings = &live.snapshot["deviceSettings"];
    let presented = [
        "autoDry",
        "smartDrying",
        "silentDrying",
        "storedDryingTime",
        "dryingTime",
        "selfClean",
        "storedMopWashLevel",
        "mopWashLevel",
        "autoEmptyMode",
    ];
    probe["stationSettings"] = station;
    probe["stationSettings"]["presented"] = Value::Object(
        presented
            .into_iter()
            .filter_map(|key| {
                settings
                    .get(key)
                    .map(|value| (key.to_owned(), value.clone()))
            })
            .collect(),
    );
    let device = &robot.cloud_link().device;
    probe["model"] = json!(device.model);
    probe["firmware"] = json!(device.firmware);
    probe["engineVersion"] = json!(env!("CARGO_PKG_VERSION"));
    probe["observedAt"] = json!(timestamp());
    probe["readMillis"] = json!(start.elapsed().as_millis());
    Ok(Json(probe))
}

async fn station_probe(robot: &dreame::Robot) -> Value {
    use dreame_model::{PropertyReader, discovery::CloudReader, profile::Access};
    let ids = device_settings::STATION_PROBE_PROPERTIES;
    let link = robot.cloud_link();
    let reader = CloudReader::new(&link.client, &link.device);
    let replies = tokio::time::timeout(Duration::from_secs(5), reader.read(ids)).await;
    let (state, replies) = match replies {
        Ok(Ok(replies)) => ("replied", replies),
        Ok(Err(_)) => ("unavailable", Vec::new()),
        Err(_) => ("timeout", Vec::new()),
    };
    let ambiguous = reader.issues().iter().any(|issue| issue.code == Some(0));
    let profile = robot.profile();
    let capabilities = robot.capabilities();
    let properties: Vec<_> = ids.iter().map(|id| {
        let definition = profile.prop(*id);
        let mut matches = replies.iter().filter(|reply| reply.id == *id);
        let first = matches.next();
        let reply = first.filter(|_| matches.next().is_none());
        let raw = reply.filter(|reply| reply.code == 0).and_then(|reply| reply.value.as_ref());
        let (kind, value) = station_probe_value(*id, raw);
        json!({"siid":id.siid,"piid":id.piid,
            "documentedRead":definition.is_some_and(|p| p.access.contains(Access::READ)),
            "documentedWrite":definition.is_some_and(|p| p.access.contains(Access::WRITE)),
            "discovered":capabilities.as_ref().map(|caps| caps.present(*id)),
            "state": if first.is_some() && reply.is_none() || first.is_none() && ambiguous { "ambiguous" }
                else if raw.is_some() { "reported" } else if reply.is_some() { "rejected" }
                else if state == "replied" { "missing" } else { state },
            "code":reply.map(|item| item.code), "kind":kind, "value":value})
    }).collect();
    json!({"source":"direct","observedAt":timestamp(),"state":state,"properties":properties,
        "knownModelFlags":capabilities.is_some_and(|caps| caps.model_flags.is_some()),
        "nativeEmptyPolicy":device_settings::native_empty_policy(robot)})
}

fn station_probe_value(
    id: dreame_cloud::PropId,
    raw: Option<&dreame_cloud::RawValue>,
) -> (&'static str, Value) {
    use dreame_cloud::RawValue;
    match raw {
        Some(RawValue::Int(value)) => ("integer", json!(value)),
        Some(RawValue::Bool(value)) => ("boolean", json!(value)),
        Some(raw) if id == commands::ROUTE => {
            use dreame_model::codec::auto_switch::AutoSwitchSettings;
            let store = AutoSwitchSettings::decode(raw).ok();
            let fields = [
                "AutoDry",
                "SmartDrying",
                "SuperWash",
                "BackWashType",
                "HotWash",
            ];
            (
                "autoSwitch",
                store.map_or(Value::Null, |store| {
                    Value::Object(
                        fields
                            .into_iter()
                            .filter_map(|key| {
                                store.get(key).map(|value| (key.to_owned(), json!(value)))
                            })
                            .collect(),
                    )
                }),
            )
        }
        Some(_) => ("unexpected", Value::Null),
        None => ("missing", Value::Null),
    }
}

pub(super) fn camera_diagnostic_summary(reply: &Value, cached_vendor: Option<&Value>) -> Value {
    let property = |id| {
        reply
            .pointer("/data/result")
            .or_else(|| reply.get("result"))?
            .as_array()?
            .iter()
            .find(|p| p["piid"].as_u64() == Some(id))
    };
    let vendor = property(11);
    let value = vendor
        .filter(|p| p["code"].as_i64() == Some(0))
        .and_then(|p| p.get("value"));
    let decode = |value: Option<&Value>| match value {
        Some(Value::String(text)) => serde_json::from_str(text).ok(),
        Some(value) => Some(value.clone()),
        None => None,
    };
    let classify =
        |decoded: Option<&Value>| match decoded.and_then(|value| value["vendor"].as_str()) {
            Some("tx" | "tencent") => Some("tencent"),
            Some("ali" | "alibaba") => Some("alibaba"),
            Some("agora") => Some("agora"),
            _ => None,
        };
    let live = decode(value);
    let cached = decode(cached_vendor);
    let shape = |value: Option<&Value>, decoded: Option<&Value>| match (value, decoded) {
        (None | Some(Value::Null), _) => "absent",
        (_, Some(Value::Object(_))) => "object",
        (Some(Value::String(_)), None) => "invalidJson",
        _ => "other",
    };
    let vendor_shape = shape(value, live.as_ref());
    let cache_shape = shape(cached_vendor, cached.as_ref());
    let (provider, source, decoded) = match classify(live.as_ref()) {
        Some(provider) => (Some(provider), Some("robot"), live),
        None => match classify(cached.as_ref()) {
            Some(provider) => (Some(provider), Some("cloudCache"), cached),
            None => (None, None, live),
        },
    };
    json!({
        "provider": provider,
        "providerSource": source,
        "providerReadCode": vendor.and_then(|p| p["code"].as_i64()),
        "providerInitialized": decoded.as_ref().and_then(|value| value["initStatus"].as_i64()).map(|status| status == 1),
        "cameraStatusReadable": property(1).is_some_and(|p| p["code"].as_i64() == Some(0)),
        "cameraStatusCode": property(1).and_then(|p| p["code"].as_i64()),
        "vendorValueShape": vendor_shape,
        "cacheValueShape": cache_shape,
    })
}

pub(super) fn supervised(app: &Bridge) -> bool {
    let Ok(status) = std::fs::read_to_string(app.data_dir.join("supervisor-heartbeat")) else {
        return false;
    };
    let mut fields = status.split_whitespace();
    fields.next().and_then(|field| field.parse::<u32>().ok()) == Some(std::process::id())
        && fields
            .next()
            .and_then(|field| field.parse::<u64>().ok())
            .is_some_and(|at| timestamp().abs_diff(at) < 45_000)
}

pub(super) async fn health(State(app): State<App>) -> Response {
    let fault = fault::find(&app);
    let mut report = json!({
        "service": "dreame-bridge", "version": env!("CARGO_PKG_VERSION"), "apiVersion": 1,
        "processId": std::process::id(), "supervised": supervised(&app),
        "localReady": fault.is_none(), "startup": app.startup.get()
    });
    match fault {
        // The snapshot can be behind the damaged lock.
        Some(reason) => {
            report["fault"] = json!(reason);
            (StatusCode::SERVICE_UNAVAILABLE, Json(report)).into_response()
        }
        None => {
            report["deviceConnection"] = app.visible_snapshot()["connection"].clone();
            Json(report).into_response()
        }
    }
}

pub(super) fn dnd_presentation(snapshot: &Value) -> Value {
    let settings = &snapshot["deviceSettings"];
    json!({
        "scheduleSource": settings["dndSchedule"]["source"].as_str(),
        "taskListAvailable": settings["dndTaskList"].is_object(),
        "emptyTaskListAvailable": settings["dndTaskEmptyRevision"].is_string(),
        "unavailable": settings["dndUnavailable"].as_str(),
        "disableResumeAvailable": settings["dndDisableResumeCleaning"].is_boolean(),
        "disableEmptyAvailable": settings["dndDisableAutoEmpty"].is_boolean(),
        "reduceVolumeAvailable": settings["dndReduceVolume"].is_boolean(),
    })
}
