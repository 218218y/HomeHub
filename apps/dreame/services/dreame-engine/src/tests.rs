use super::*;
use crate::access::valid_shortcut_query;
use crate::account::switch_device;
use crate::command_api::{CommandRequest, execute};
use crate::device_runtime::update_freshness;
use crate::diagnostics::{camera_diagnostic_summary, dnd_presentation};
use crate::web::asset_cache_control;
use axum::body::Body;
use axum::extract::{Path, Request};
use axum::http::{Method, header};
use axum::response::{IntoResponse, Response};
use dreame_cloud::{CloudClient, CloudConfig, DeviceInfo, Region};
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use tower::ServiceExt;
use uuid::Uuid;

#[test]
fn dnd_diagnostics_distinguish_snapshot_projection_from_raw_probe_without_exporting_times() {
    let snapshot = json!({"deviceSettings": {
        "dndSchedule": {"source":"legacy", "enabled":true, "start":"21:45", "end":"06:15"},
        "dndReadUnavailable": false, "dndDisableAutoEmpty": false, "dndReduceVolume": true
    }});
    let result = dnd_presentation(&snapshot);
    assert_eq!(
        result,
        json!({"scheduleSource":"legacy", "taskListAvailable":false,
            "emptyTaskListAvailable":false, "readUnavailable":false, "disableResumeAvailable":false,
            "disableEmptyAvailable":true, "reduceVolumeAvailable":true})
    );
    assert!(!result.to_string().contains("21:45"));
    let unavailable = dnd_presentation(&json!({"deviceSettings":{"dndReadUnavailable":true}}));
    assert_eq!(unavailable["readUnavailable"], true);
    assert!(unavailable["scheduleSource"].is_null());
    assert!(dnd_presentation(&json!({}))["readUnavailable"].is_null());
    let tasks = dnd_presentation(&json!({"deviceSettings":{"dndTaskList":{"tasks":[]}}}));
    assert_eq!(tasks["taskListAvailable"], true);
    let empty = dnd_presentation(&json!({"deviceSettings":{"dndTaskEmptyRevision":"revision"}}));
    assert_eq!(empty["emptyTaskListAvailable"], true);
}

#[test]
fn shared_presentation_assets_are_never_immutable() {
    assert_eq!(asset_cache_control("presentation.js"), "no-store");
    assert_eq!(asset_cache_control("presentation.css"), "no-store");
    assert_eq!(asset_cache_control("heebo-hebrew.woff2"), "max-age=604800");
    assert_eq!(
        asset_cache_control("index-C0ntentHash.js"),
        "public, max-age=31536000, immutable"
    );
}

#[test]
fn a_connected_transport_does_not_keep_old_robot_data_fresh() {
    let app = Bridge::new(
        "127.0.0.1:38731".into(),
        PathBuf::new(),
        std::env::temp_dir(),
    );
    let mut live = app.live.write().unwrap();
    live.snapshot["connection"] = json!("online");
    live.snapshot["freshness"]["mqtt"] = json!("online");
    live.telemetry.robot_at = Some(Instant::now() - telemetry::ROBOT_MAX_AGE);
    update_freshness(&mut live);
    assert_eq!(live.snapshot["connection"], "stale");
    assert_eq!(live.snapshot["freshness"]["mqtt"], "online");
}

#[test]
fn the_snapshot_keeps_the_drying_percentage_between_two_reports() {
    use dreame_cloud::{PropId, RawValue};
    use dreame_model::enums::{CodeEnum, SelfWashBaseStatus};
    let app = Bridge::new(
        "127.0.0.1:38731".into(),
        PathBuf::new(),
        std::env::temp_dir(),
    );
    let mut live = app.live.write().unwrap();
    let station = PropId::new(4, 25);
    let progress = commands::DRYING_PROGRESS;
    let mut report = dreame_model::Status::default();
    report.update(station, &RawValue::Int(SelfWashBaseStatus::Drying.code()));
    report.update(progress, &RawValue::Int(60));
    let now = Instant::now();
    // The robot repeats the number only when it changes, about every 108 seconds.
    let earlier = now - std::time::Duration::from_secs(108);
    live.telemetry
        .merge(&report, earlier, Some(&[station, progress]));
    live.telemetry.merge(&report, now, Some(&[station]));
    live.telemetry.robot_at = Some(now);
    update_freshness(&mut live);
    assert_eq!(live.snapshot["dryingProgress"], 60);
    live.telemetry.robot_at = Some(now - telemetry::ROBOT_MAX_AGE);
    update_freshness(&mut live);
    assert!(live.snapshot["dryingProgress"].is_null());
}

#[test]
fn camera_diagnostics_return_only_provider_and_read_status() {
    let reply = json!({"data":{"result":[
        {"piid":11,"code":-1},{"piid":1,"code":0,"value":{"session":"private"}},
    ]}});
    let cached = json!("{\"vendor\":\"ali\",\"initStatus\":1,\"session\":\"private\"}");
    assert_eq!(
        camera_diagnostic_summary(&reply, Some(&cached)),
        json!({
            "provider":"alibaba", "providerSource":"cloudCache", "providerReadCode":-1,
            "providerInitialized":true, "cameraStatusReadable":true,
            "cameraStatusCode":0, "vendorValueShape":"absent", "cacheValueShape":"object",
        })
    );
}
#[tokio::test]
async fn refusals_made_before_any_handler_say_that_nothing_was_sent() {
    let address = "127.0.0.1:38732";
    let dir = std::env::temp_dir().join(format!("dreame-refusal-test-{}", Uuid::new_v4()));
    let app = Bridge::new(address.into(), PathBuf::new(), dir);
    let device = Uuid::new_v4();
    let service = routes(app.clone());
    let write = |cookie: Option<&str>, csrf: Option<&str>, body: &str| {
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri(format!("/api/v1/devices/{device}/native-shortcuts"))
            .header(header::HOST, address)
            .header(header::ORIGIN, format!("http://{address}"))
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(cookie) = cookie {
            builder = builder.header(header::COOKIE, format!("dreame_local={cookie}"));
        }
        if let Some(csrf) = csrf {
            builder = builder.header("x-dreame-csrf", csrf);
        }
        builder.body(Body::from(body.to_owned())).unwrap()
    };
    let mark = |response: &Response| {
        response
            .headers()
            .get("x-homehub-dispatch")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    };
    let edit = json!({"operation": "reconcile"}).to_string();
    // Not signed in, or without the write token: the handler never ran.
    let anonymous = service
        .clone()
        .oneshot(write(None, None, &edit))
        .await
        .unwrap();
    assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(mark(&anonymous).as_deref(), Some("none"));
    let tokenless = service
        .clone()
        .oneshot(write(Some(&app.cookie), None, &edit))
        .await
        .unwrap();
    assert_eq!(tokenless.status(), StatusCode::FORBIDDEN);
    assert_eq!(mark(&tokenless).as_deref(), Some("none"));
    // A body the handler cannot read is refused before it acts.
    let malformed = service
        .clone()
        .oneshot(write(Some(&app.cookie), Some(&app.csrf), "{not json"))
        .await
        .unwrap();
    assert!(malformed.status().is_client_error());
    assert_eq!(mark(&malformed).as_deref(), Some("none"));
    // No robot is attached: a refusal that is not in the set of provable ones stays unmarked.
    let unavailable = service
        .clone()
        .oneshot(write(Some(&app.cookie), Some(&app.csrf), &edit))
        .await
        .unwrap();
    assert!(unavailable.status().is_server_error());
    assert_eq!(mark(&unavailable), None);
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "one sequence, each part of which starts from the state that the one before it left"
)]
async fn shortcut_replica_requires_supervisor_and_cannot_overwrite_new_local_state() {
    let address = "127.0.0.1:38731";
    let dir = std::env::temp_dir().join(format!("dreame-replica-test-{}", Uuid::new_v4()));
    let mut app = Bridge::new(address.into(), PathBuf::new(), dir.clone());
    let token = "a".repeat(64);
    Arc::get_mut(&mut app).unwrap().replica_token = Some(token.clone());
    let device = Uuid::new_v4();
    let id = Uuid::new_v4();
    let url = format!("/internal/dreame/replica/{device}/1");
    let service = routes(app.clone());
    let replace = |candidate: &str| {
        Request::builder().method(Method::PUT).uri(&url).header(header::HOST, address)
                .header("x-homehub-replica", candidate).header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({"expected": [], "saved": [{
                    "format": 2, "id": id, "name": "Living room", "mode": "mop", "sweepPasses": 1,
                    "baseSignature": Uuid::new_v4(), "strategy": "rooms",
                    "calibration": {"revision": "map", "roomIds": [1], "tableExclusion": [0,0,100,200],
                        "marginMm": 20, "mopPasses": 2}
                }]}).to_string())).unwrap()
    };
    assert_eq!(
        service
            .clone()
            .oneshot(replace("bad"))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    // A definition-only sync must work while a physical stage owns the gate.
    let gate = app.device_gate(device).lock_owned().await;
    assert_eq!(
        service
            .clone()
            .oneshot(replace(&token))
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        service
            .clone()
            .oneshot(replace(&token))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    drop(gate);
    app.update(0, |live| {
        live.snapshot["device"] = json!({"id": device});
        live.snapshot["activeMap"] = json!("1");
        live.geometry.insert(1, json!({"revision": "map"}));
    });
    let saved = living_kitchen::saved(&app, device, 1).unwrap().remove(0);
    let overrides = serde_json::from_value(
        json!({"passes":1,"wetness":22,"route":"quick","sweepPasses":2,"sweepRoute":"standard"}),
    )
    .unwrap();
    let snapshot =
        exclusion_run::coordinated_shortcut(&app, device, 1, "map", &saved, &overrides).unwrap();
    assert_eq!(snapshot.calibration.mop_passes, 1);
    assert_eq!(snapshot.sweep_passes, Some(2));
    assert_eq!(snapshot.settings.wetness, Some(22));
    assert_eq!(snapshot.settings.route.as_deref(), Some("quick"));
    assert_eq!(snapshot.settings.sweep_route.as_deref(), Some("standard"));
    let mut stale = saved.clone();
    stale.name.push('!');
    assert_eq!(
        exclusion_run::coordinated_shortcut(&app, device, 1, "map", &stale, &overrides)
            .unwrap_err(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        exclusion_run::coordinated_shortcut(&app, device, 1, "old-map", &saved, &overrides)
            .unwrap_err(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        living_kitchen::saved(&app, device, 1).unwrap(),
        vec![saved.clone()]
    );
    assert_eq!(living_kitchen::saved(&app, device, 1).unwrap()[0].id, id);
    app.update(0, |live| {
        live.snapshot["connection"] = json!("online");
        live.snapshot["workActive"] = json!(false);
    });
    let armed = exclusion_run::arm_coordinated(State(app.clone()), Path(device))
        .await
        .unwrap();
    assert_eq!(armed.0, json!({"armed": true}));
    let internal = |path: &str, body: Option<Value>| {
        Request::builder()
            .method(if body.is_some() {
                Method::POST
            } else {
                Method::GET
            })
            .uri(format!("/internal/dreame/{path}/{device}"))
            .header(header::HOST, address)
            .header("x-homehub-replica", &token)
            .header(header::CONTENT_TYPE, "application/json")
            .body(body.map_or_else(Body::empty, |value| Body::from(value.to_string())))
            .unwrap()
    };
    let wake = service.clone().oneshot(internal("run-manual-wait", None));
    tokio::pin!(wake);
    assert!(futures_util::poll!(&mut wake).is_pending());
    let run = Uuid::new_v4();
    let submit = Request::builder().method(Method::POST).uri("/api/v1/commands")
            .header(header::HOST, address).header(header::ORIGIN, format!("http://{address}"))
            .header(header::COOKIE, format!("dreame_local={}", app.cookie))
            .header("x-dreame-csrf", &app.csrf).header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"id":run,"deviceId":device,"issuedAt":timestamp(),"command":{
                "kind":"coordinatedShortcut","floor":"1","revision":"map","shortcut":saved,"overrides":overrides
            }}).to_string())).unwrap();
    let receipt = tokio::spawn(service.clone().oneshot(submit));
    let woken = tokio::time::timeout(Duration::from_secs(1), wake)
        .await
        .unwrap()
        .unwrap();
    let body = axum::body::to_bytes(woken.into_body(), 4096).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"wake":true})
    );
    let pending = service
        .clone()
        .oneshot(internal("run-manual", None))
        .await
        .unwrap();
    let body = axum::body::to_bytes(pending.into_body(), 8192)
        .await
        .unwrap();
    let pending: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        pending,
        json!({"request":run,"action":"submit","floor":"1","plan":snapshot})
    );
    let reply = service
        .clone()
        .oneshot(internal(
            "run-manual",
            Some(json!({
                "request":run,"expires":null,"outcome":"submitted"
            })),
        ))
        .await
        .unwrap();
    assert_eq!(reply.status(), StatusCode::OK);
    let result = receipt.await.unwrap().unwrap();
    let body = axum::body::to_bytes(result.into_body(), 4096)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"id":run,"status":"submitted"})
    );
    // A controller with no provider connection can rename a saved
    // definition without reading the map or changing the queued plan.
    let rename = || {
        Request::builder()
            .method(Method::POST)
            .uri(format!("/api/v1/devices/{device}/maps/1/exclusion-plans"))
            .header(header::HOST, address)
            .header(header::ORIGIN, format!("http://{address}"))
            .header(header::COOKIE, format!("dreame_local={}", app.cookie))
            .header("x-dreame-csrf", &app.csrf)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({"action":"rename","id":id,"expected":saved,"name":"Renamed"}).to_string(),
            ))
            .unwrap()
    };
    assert_eq!(
        service.clone().oneshot(rename()).await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        service.oneshot(rename()).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let renamed = living_kitchen::saved(&app, device, 1).unwrap().remove(0);
    assert_eq!(renamed.name, "Renamed");
    assert_eq!(renamed.calibration.revision, saved.calibration.revision);
    assert_eq!(snapshot.name, "Living room");
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn regular_pass_presets_save_and_replicate_without_a_robot() {
    let address = "127.0.0.1:38731";
    let data = std::env::temp_dir().join(format!("dreame-preset-test-{}", Uuid::new_v4()));
    let token = "c".repeat(64);
    let mut app = Bridge::new(address.into(), PathBuf::new(), data.clone());
    Arc::get_mut(&mut app).unwrap().replica_token = Some(token.clone());
    let device = Uuid::new_v4();
    {
        let mut live = app.live.write().unwrap();
        live.snapshot["device"] = json!({"id":device});
        live.snapshot["activeMap"] = json!("5");
        live.geometry.insert(5, json!({"revision":"test-map"}));
    }
    let local = format!("/api/v1/devices/{device}/maps/5/pass-presets");
    let replica = format!("/internal/dreame/pass-presets/{device}/5");
    let service = routes(app.clone());
    let plan = json!({"format":1,"id":Uuid::new_v4(),"name":"חדרים","mode":"sweepThenMop",
            "sweepPasses":1,"mopPasses":3,"mapRevision":"test-map","target":{"scope":"rooms","rooms":[6,1]}});
    let request = |plan: &Value, expected: &Value| {
        Request::builder()
            .method(Method::POST)
            .uri(&local)
            .header(header::HOST, address)
            .header(header::ORIGIN, format!("http://{address}"))
            .header(header::COOKIE, format!("dreame_local={}", app.cookie))
            .header("x-dreame-csrf", &app.csrf)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({"action":"save","preset":plan,"expected":expected}).to_string(),
            ))
            .unwrap()
    };
    assert_eq!(
        service
            .clone()
            .oneshot(request(&plan, &Value::Null))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        service
            .clone()
            .oneshot(request(&plan, &Value::Null))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    let mut stale = plan.clone();
    stale["mapRevision"] = json!("old-map");
    assert_eq!(
        service
            .clone()
            .oneshot(request(&stale, &plan))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    let read = Request::builder()
        .uri(replica)
        .header(header::HOST, address)
        .header("x-homehub-replica", token)
        .body(Body::empty())
        .unwrap();
    let result = service.oneshot(read).await.unwrap();
    assert_eq!(result.status(), StatusCode::OK);
    let body = axum::body::to_bytes(result.into_body(), 65536)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!([plan])
    );
    assert!(app.live.read().unwrap().robot.is_none());
    std::fs::remove_dir_all(data).unwrap();
}

#[tokio::test]
async fn shortcut_navigation_only_allows_the_configured_home_origin() {
    let address = "127.0.0.1:38731";
    let dir = std::env::temp_dir().join(format!("dreame-shortcut-test-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("index.html"),
        "<!doctype html><title>Dreame</title>",
    )
    .unwrap();
    let app = Bridge::new(address.into(), dir.clone(), dir.clone());
    let service = routes(app);
    let port = std::env::var("HOMEHUB_HOME_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|port| *port >= 1024)
        .unwrap_or(38732);
    let expected = format!("frame-ancestors http://127.0.0.1:{port};");
    let cases = [
        (
            "/?homeShortcut=robot-123&shortcutParent=http%3A%2F%2F127.0.0.1%3A38732",
            "iframe",
            "same-site",
            true,
        ),
        (
            "/?shortcutParent=http%3A%2F%2F127.0.0.1%3A38732&homeShortcut=robot%3A123",
            "iframe",
            "same-site",
            true,
        ),
        ("/?homeShortcut=robot-123", "iframe", "same-site", true),
        (
            "/?homeShortcut=robot-123&shortcutParent=https%3A%2F%2Fevil.example",
            "iframe",
            "same-site",
            true,
        ),
        (
            "/?homeShortcut=one&homeShortcut=two",
            "iframe",
            "same-site",
            false,
        ),
        (
            "/?homeShortcut=one&%68omeShortcut=two",
            "iframe",
            "same-site",
            false,
        ),
        ("/?homeShortcut=", "iframe", "same-site", false),
        ("/?homeShortcut=robot%26other", "iframe", "same-site", false),
        ("/?homeShortcut=robot+123", "iframe", "same-site", false),
        ("/?homeShortcut=robot%ZZ", "iframe", "same-site", false),
        (
            "/?shortcutParent=http%3A%2F%2F127.0.0.1%3A38732",
            "iframe",
            "same-site",
            false,
        ),
        ("/?homeShortcut=robot-123", "document", "same-site", false),
        ("/?homeShortcut=robot-123", "iframe", "same-origin", false),
        (
            "/index.html?homeShortcut=robot-123",
            "iframe",
            "same-site",
            false,
        ),
        ("/?homeShortcut=robot-123", "iframe", "cross-site", false),
    ];
    for (path, dest, site, allowed) in cases {
        let response = service
            .clone()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(header::HOST, address)
                    .header("sec-fetch-dest", dest)
                    .header("sec-fetch-site", site)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        if site == "cross-site" {
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{path}");
            continue;
        }
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        let headers = response.headers();
        let csp = headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
        assert!(
            csp.contains(if allowed {
                expected.as_str()
            } else {
                "frame-ancestors 'none';"
            }),
            "{path}: {csp}"
        );
        assert!(!csp.contains("evil.example"), "{path}");
        if allowed {
            assert!(!headers.contains_key(header::X_FRAME_OPTIONS), "{path}");
        } else {
            assert_eq!(headers[header::X_FRAME_OPTIONS], "DENY", "{path}");
        }
    }
    let long_id = format!("/?homeShortcut={}", "a".repeat(97));
    assert!(!valid_shortcut_query(&long_id.parse().unwrap()));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn live_geometry_is_scoped_to_the_selected_robot_and_exact_revision() {
    let address = "127.0.0.1:38731";
    let app = Bridge::new(address.into(), PathBuf::new(), std::env::temp_dir());
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let service = routes(app.clone());
    let select = |device, name: &str| {
        let epoch = app.reset(json!({"device": { "id": device }}));
        assert!(app.update(epoch, |live| {
            live.geometry
                .insert(7, json!({"id": "7", "name": name, "revision": "current"}));
        }));
    };
    let read = |uri: String| {
        service.clone().oneshot(
            Request::builder()
                .uri(uri)
                .header(header::HOST, address)
                .header(header::COOKIE, format!("dreame_local={}", app.cookie))
                .body(Body::empty())
                .unwrap(),
        )
    };
    let first_map = format!("/api/v1/maps/7?deviceId={first}&revision=current");
    select(first, "First");
    for (uri, status) in [
        ("/api/v1/maps/7".into(), StatusCode::BAD_REQUEST),
        (
            format!("{first_map}&revision=duplicate"),
            StatusCode::BAD_REQUEST,
        ),
        (
            format!("/api/v1/maps/7?deviceId={first}&revision=old"),
            StatusCode::CONFLICT,
        ),
        (
            format!("/api/v1/maps/9?deviceId={first}&revision=current"),
            StatusCode::NOT_FOUND,
        ),
        (first_map.clone(), StatusCode::OK),
    ] {
        assert_eq!(read(uri).await.unwrap().status(), status);
    }
    select(second, "Second");
    assert_eq!(
        read(first_map).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let response = read(format!("/api/v1/maps/7?deviceId={second}&revision=current"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(response.into_body(), 1024)
        .await
        .unwrap();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        body,
        json!({"deviceId": second, "id": "7", "revision": "current", "name": "Second"})
    );
}

#[tokio::test]
async fn exclusion_run_advertises_level_overrides_on_the_real_route() {
    let address = "127.0.0.1:38731";
    let dir = std::env::temp_dir().join(format!("dreame-exclusion-capability-{}", Uuid::new_v4()));
    let records = dir.join("command-receipts").join("exclusion-runs");
    std::fs::create_dir_all(&records).unwrap();
    let app = Bridge::new(address.into(), PathBuf::new(), dir.clone());
    let device = Uuid::new_v4();
    app.reset(json!({"device": {"id": device}}));
    let service = routes(app.clone());
    let read = || {
        service.clone().oneshot(
            Request::builder()
                .uri(format!("/api/v1/devices/{device}/maps/7/exclusion-run"))
                .header(header::HOST, address)
                .header(header::COOKIE, format!("dreame_local={}", app.cookie))
                .body(Body::empty())
                .unwrap(),
        )
    };
    for (stored, phase, restriction) in [
        (None, "idle", "inactive"),
        (Some("completed"), "completed", "inactive"),
        (Some("restored"), "idle", "inactive"),
        (Some("cancelled"), "interrupted", "inactive"),
        (Some("malformed"), "recovery", "unknown"),
    ] {
        if stored == Some("malformed") {
            std::fs::write(records.join(format!("{device}.json")), "invalid journal").unwrap();
        } else if let Some(stored) = stored {
            std::fs::write(
                records.join(format!("{device}.last.json")),
                json!({"phase":stored,"levelOverrides":false}).to_string(),
            )
            .unwrap();
        }
        let response = read().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["phase"], phase);
        assert_eq!(body["restriction"], restriction);
        assert_eq!(body["levelOverrides"], true);
        assert_eq!(body["shortcutSweepRoute"], true);
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn local_session_and_command_boundary() {
    let address = "127.0.0.1:38731";
    let origin = format!("http://{address}");
    let app = Bridge::new(address.into(), PathBuf::new(), std::env::temp_dir());
    let service = routes(app.clone());
    let request = |path, host| Request::builder().uri(path).header(header::HOST, host);
    let denied = service
        .clone()
        .oneshot(
            request("/api/v1/session", "example.test")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    let denied = service
        .clone()
        .oneshot(
            request("/api/v1/session", address)
                .header(header::ORIGIN, "https://example.test")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    let private = service
        .clone()
        .oneshot(
            request("/api/v1/diagnostics", address)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(private.status(), StatusCode::UNAUTHORIZED);
    let session = service
        .clone()
        .oneshot(
            request("/api/v1/session", address)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(session.status(), StatusCode::OK);
    let cookie = session.headers()[header::SET_COOKIE].to_str().unwrap();
    assert!(cookie.contains("HttpOnly") && cookie.contains("SameSite=Strict"));
    let cookie = cookie.split(';').next().unwrap();
    let history = "/api/v1/diagnostics/handoff-history";
    let challenge = Uuid::new_v4().to_string();
    for (with_cookie, probe, expected) in [
        (false, challenge.as_str(), StatusCode::UNAUTHORIZED),
        (true, "invalid", StatusCode::BAD_REQUEST),
        (true, challenge.as_str(), StatusCode::SERVICE_UNAVAILABLE),
    ] {
        let mut read = request(history, address).header("x-homehub-history-challenge", probe);
        if with_cookie {
            read = read.header(header::COOKIE, cookie);
        }
        let reply = service
            .clone()
            .oneshot(read.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(reply.status(), expected);
    }
    let post = || {
        request("/api/v1/commands", address)
            .method(Method::POST)
            .header(header::COOKIE, cookie)
            .header(header::ORIGIN, &origin)
            .header(header::CONTENT_TYPE, "application/json")
    };
    let body = |issued_at| {
        Body::from(
                json!({
                    "id": Uuid::new_v4(), "deviceId": Uuid::nil(), "issuedAt": issued_at, "command": { "kind": "start" },
                })
                .to_string(),
            )
    };
    for (csrf, issued_at, expected) in [
        ("missing", timestamp(), StatusCode::FORBIDDEN),
        (app.csrf.as_str(), 1, StatusCode::REQUEST_TIMEOUT),
        (
            app.csrf.as_str(),
            timestamp(),
            StatusCode::SERVICE_UNAVAILABLE,
        ),
    ] {
        let response = service
            .clone()
            .oneshot(
                post()
                    .header("x-dreame-csrf", csrf)
                    .body(body(issued_at))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
    }
}

#[tokio::test]
async fn the_home_default_robot_is_a_protected_choice_that_switches_nothing() {
    let address = "127.0.0.1:38731";
    let dir = std::env::temp_dir().join(format!("dreame-home-default-{}", Uuid::new_v4()));
    let app = Bridge::new(address.into(), PathBuf::new(), dir.clone());
    let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
    app.account.lock().await.devices = vec![
        (
            first,
            DeviceInfo {
                did: "first".into(),
                ..Default::default()
            },
        ),
        (
            second,
            DeviceInfo {
                did: "second".into(),
                ..Default::default()
            },
        ),
    ];
    let service = routes(app.clone());
    let session = || async {
        let reply = service
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/session")
                    .header(header::HOST, address)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let cookie = reply.headers()[header::SET_COOKIE].to_str().unwrap();
        let cookie = cookie.split(';').next().unwrap().to_owned();
        let body = axum::body::to_bytes(reply.into_body(), 1024 * 1024)
            .await
            .unwrap();
        (cookie, serde_json::from_slice::<Value>(&body).unwrap())
    };
    let (cookie, body) = session().await;
    assert_eq!(
        body["defaultDevice"],
        json!({ "id": null, "conflict": false })
    );
    let choose = |choice: Value, csrf: &str| {
        Request::builder()
            .method(Method::POST)
            .uri("/api/v1/default-device")
            .header(header::HOST, address)
            .header(header::ORIGIN, format!("http://{address}"))
            .header(header::COOKIE, &cookie)
            .header("x-dreame-csrf", csrf)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(choice.to_string()))
            .unwrap()
    };
    for (choice, csrf, expected) in [
        (
            json!({ "id": first, "expected": null }),
            "missing",
            StatusCode::FORBIDDEN,
        ),
        (
            json!({ "id": Uuid::new_v4(), "expected": null }),
            app.csrf.as_str(),
            StatusCode::NOT_FOUND,
        ),
        (
            json!({ "id": first, "expected": null, "device": first }),
            app.csrf.as_str(),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            json!({ "id": first, "expected": null }),
            app.csrf.as_str(),
            StatusCode::OK,
        ),
        (
            json!({ "id": second, "expected": null }),
            app.csrf.as_str(),
            StatusCode::CONFLICT,
        ),
    ] {
        let reply = service.clone().oneshot(choose(choice, csrf)).await.unwrap();
        assert_eq!(reply.status(), expected);
    }
    assert_eq!(
        session().await.1["defaultDevice"],
        json!({ "id": first, "conflict": false })
    );
    // A display preference: no robot was opened, selected or remembered here.
    assert!(app.runtimes.read().unwrap().is_empty());
    assert!(app.visible_snapshot()["device"].is_null());
    assert!(!dir.join("device").exists());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "one sequence, each part of which starts from the state that the one before it left"
)]
async fn switches_while_previous_robot_is_busy_and_routes_coordinator_by_device() {
    use dreame_cloud::http::BoxFuture;
    use dreame_cloud::{HttpRequest, HttpResponse, HttpTransport};

    struct LocalTransport;
    impl HttpTransport for LocalTransport {
        fn send(&self, req: HttpRequest) -> BoxFuture<'_, dreame_cloud::Result<HttpResponse>> {
            Box::pin(async move {
                if !req.path().ends_with("/oauth/token") {
                    return Err(dreame_cloud::Error::Http("test transport".into()));
                }
                Ok(HttpResponse {
                    status: 200,
                    body: br#"{"access_token":"test-access","refresh_token":"test-refresh"}"#
                        .to_vec(),
                })
            })
        }
    }

    let dir = std::env::temp_dir().join(format!("dreame-switch-{}", Uuid::new_v4()));
    let mut app = Bridge::new("127.0.0.1:38731".into(), PathBuf::new(), dir.clone());
    let token = "a".repeat(64);
    Arc::get_mut(&mut app).unwrap().replica_token = Some(token.clone());
    let cfg = CloudConfig::default().with_transport(Arc::new(LocalTransport));
    let client = CloudClient::login_with(cfg, Region::Eu, "test@example.invalid", "test")
        .await
        .unwrap();
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    {
        let mut account = app.account.lock().await;
        account.client = Some(Arc::new(client));
        account.devices = vec![
            (
                first,
                DeviceInfo {
                    did: "first".into(),
                    ..Default::default()
                },
            ),
            (
                second,
                DeviceInfo {
                    did: "second".into(),
                    ..Default::default()
                },
            ),
        ];
    }
    assert_eq!(
        switch_device(&app, first).await.unwrap().0["device"]["id"],
        json!(first)
    );
    let first_runtime = app.selected_runtime().unwrap();
    let previous = first_runtime.live.read().unwrap().epoch;
    // Reproduce the original bug via the authenticated HTTP route, not
    // only the account helper which bypasses the middleware.
    let armed = exclusion_run::arm_coordinated(State(first_runtime.clone()), Path(first))
        .await
        .unwrap();
    assert_eq!(armed.0, json!({"armed": true}));
    let marker = dir.join("command-receipts").join("coordinated.lock");
    let original = std::fs::read(&marker).unwrap();
    let service = routes(app.clone());
    let stream = service
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/events")
                .header(header::HOST, app.addr.as_str())
                .header(header::COOKIE, format!("dreame_local={}", app.cookie))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stream.status(), StatusCode::OK);
    let mut stream = stream.into_body().into_data_stream();
    async fn expect_device(stream: &mut axum::body::BodyDataStream, device: Uuid) {
        use futures_util::StreamExt;
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(bytes) = stream.next().await {
                let bytes = bytes.unwrap();
                for line in String::from_utf8_lossy(&bytes).lines() {
                    if let Some(data) = line.strip_prefix("data: ")
                        && serde_json::from_str::<Value>(data)
                            .is_ok_and(|snapshot| snapshot["device"]["id"] == json!(device))
                    {
                        return;
                    }
                }
            }
            panic!("event stream ended before the expected device");
        })
        .await
        .unwrap();
    }
    expect_device(&mut stream, first).await;
    let first_generation = first_runtime.runtime_generation(previous);
    let scoped = |path: &str, id: Uuid, generation: Uuid| {
        format!("{path}?runtimeDevice={id}&runtimeGeneration={generation}")
    };
    let get = |path: String| {
        Request::builder()
            .uri(path)
            .header(header::HOST, app.addr.as_str())
            .header(header::COOKIE, format!("dreame_local={}", app.cookie))
            .body(Body::empty())
            .unwrap()
    };
    assert!(first_runtime.account.lock().await.devices.is_empty());
    let defaults_path = format!("/api/v1/devices/{first}/cleaning-defaults");
    let defaults = service
        .clone()
        .oneshot(get(defaults_path.clone()))
        .await
        .unwrap();
    assert_eq!(defaults.status(), StatusCode::OK);
    let saved = service.clone().oneshot(
        Request::builder()
            .uri(&defaults_path)
            .method(Method::POST)
            .header(header::HOST, app.addr.as_str())
            .header(header::COOKIE, format!("dreame_local={}", app.cookie))
            .header(header::ORIGIN, format!("http://{}", app.addr))
            .header("x-dreame-csrf", &app.csrf)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"revision":0,"editId":null,"value":{"mode":"sweep","passes":2,"sweepPasses":1,"mopPasses":2,"separate":false}}"#))
            .unwrap(),
    ).await.unwrap();
    assert_eq!(saved.status(), StatusCode::OK);
    let response: Value =
        serde_json::from_slice(&axum::body::to_bytes(saved.into_body(), 8192).await.unwrap())
            .unwrap();
    assert_eq!(response["value"]["passes"], 2);
    let unknown = service
        .clone()
        .oneshot(get(format!(
            "/api/v1/devices/{}/cleaning-defaults",
            Uuid::new_v4()
        )))
        .await
        .unwrap();
    assert!(!unknown.status().is_success());
    let fixed = service
        .clone()
        .oneshot(get(scoped("/api/v1/events", first, first_generation)))
        .await
        .unwrap();
    assert_eq!(fixed.status(), StatusCode::OK);
    let mut fixed = fixed.into_body().into_data_stream();
    expect_device(&mut fixed, first).await;
    let receipt = Uuid::new_v4();
    app.journal
        .reserve(
            receipt,
            &journal::Entry {
                device_id: first,
                issued_at: timestamp(),
                outcome: Some(commands::Outcome::Accepted),
                dispatched: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
    let select = |id, csrf: &str| {
        Request::builder()
            .method(Method::POST)
            .uri("/api/v1/device")
            .header(header::HOST, app.addr.as_str())
            .header(header::ORIGIN, format!("http://{}", app.addr))
            .header(header::COOKIE, format!("dreame_local={}", app.cookie))
            .header("x-dreame-csrf", csrf)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({"id":id}).to_string()))
            .unwrap()
    };
    assert_eq!(
        service
            .clone()
            .oneshot(select(second, "wrong"))
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    // Keep the first robot locked for the ENTIRE switch, as a recovery
    // or a multi-stage cleaning run would. A global gate implementation
    // cannot pass this test even if its timeout is increased.
    let gate = first_runtime.commands.clone().lock_owned().await;
    let response = tokio::time::timeout(
        Duration::from_secs(1),
        service.clone().oneshot(select(second, &app.csrf)),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let snapshot: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(snapshot["device"]["id"], json!(second));
    expect_device(&mut stream, second).await;
    assert_eq!(snapshot["coordinationArmed"], false);
    assert!(exclusion_run::coordination_bound(&dir, first));
    assert!(!exclusion_run::coordination_armed(&dir, second));
    let second_runtime = app.selected_runtime().unwrap();
    assert!(!Arc::ptr_eq(&first_runtime, &second_runtime));
    assert!(Arc::ptr_eq(&first_runtime.journal, &second_runtime.journal));
    assert!(second_runtime.commands.try_lock().is_ok());
    assert!(Arc::ptr_eq(
        &app.device_gate(first),
        &first_runtime.commands
    ));
    assert!(Arc::ptr_eq(
        &app.device_gate(second),
        &second_runtime.commands
    ));
    assert!(!first_runtime.view_active.load(Ordering::Acquire));
    assert!(second_runtime.view_active.load(Ordering::Acquire));
    assert!(matches!(
        exclusion_run::arm_coordinated(State(second_runtime.clone()), Path(second)).await,
        Err(StatusCode::CONFLICT)
    ));
    assert!(matches!(
        exclusion_run::disarm_coordinated(State(second_runtime.clone()), Path(second)).await,
        Err(StatusCode::CONFLICT)
    ));
    assert_eq!(std::fs::read(&marker).unwrap(), original);
    assert_eq!(
        std::fs::read_to_string(dir.join("device")).unwrap(),
        second.to_string()
    );
    assert!(
        first_runtime.update(previous, |live| live.snapshot["testBackground"] =
            json!(true))
    );
    expect_device(&mut fixed, first).await;
    assert_eq!(app.visible_snapshot()["device"]["id"], json!(second));
    assert!(app.visible_snapshot()["testBackground"].is_null());
    let response = service
        .clone()
        .oneshot(get(format!("/api/v1/session?homeShortcut={first}")))
        .await
        .unwrap();
    let body = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["snapshot"]["device"]["id"],
        json!(first)
    );
    let receipt_path = format!("/api/v1/commands/{receipt}");
    let result = service
        .clone()
        .oneshot(get(scoped(&receipt_path, first, first_generation)))
        .await
        .unwrap();
    assert_eq!(result.status(), StatusCode::OK);
    let body = axum::body::to_bytes(result.into_body(), 4096)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["deviceId"],
        json!(first)
    );
    assert_eq!(
        service
            .clone()
            .oneshot(get(receipt_path))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    // The Supervisor still reaches the first robot after the UI selects
    // the second; a token-less request is still rejected.
    let readiness = |candidate: &str| {
        Request::builder()
            .uri(format!("/internal/dreame/run-readiness/{first}/1"))
            .header(header::HOST, app.addr.as_str())
            .header("x-homehub-replica", candidate)
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(
        service
            .clone()
            .oneshot(readiness("wrong"))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let reply = service.clone().oneshot(readiness(&token)).await.unwrap();
    assert_eq!(reply.status(), StatusCode::OK);
    let body = axum::body::to_bytes(reply.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let ready: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        ready["engine"],
        json!(Uuid::new_v5(
            &first_runtime.run.boot,
            &previous.to_be_bytes()
        ))
    );
    assert_ne!(
        ready["engine"],
        json!(Uuid::new_v5(
            &second_runtime.run.boot,
            &second_runtime.live.read().unwrap().epoch.to_be_bytes()
        ))
    );
    let epoch = second_runtime.live.read().unwrap().epoch;
    let second_generation = second_runtime.runtime_generation(epoch);
    second_runtime.update(epoch, |live| live.snapshot["connection"] = json!("online"));
    {
        let _second_gate = second_runtime.commands.lock().await;
        for (path, device, reason) in [
            ("/api/v1/commands".to_owned(), first, "deviceMismatch"),
            (
                scoped("/api/v1/commands", second, second_generation),
                first,
                "deviceMismatch",
            ),
            (
                scoped("/api/v1/commands", first, second_generation),
                first,
                "staleGeneration",
            ),
        ] {
            let request = Request::builder().method(Method::POST).uri(path)
                    .header(header::HOST, app.addr.as_str()).header(header::ORIGIN, format!("http://{}", app.addr))
                    .header(header::COOKIE, format!("dreame_local={}", app.cookie))
                    .header("x-dreame-csrf", &app.csrf).header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(json!({"id":Uuid::new_v4(),"deviceId":device,"issuedAt":timestamp(),"command":{"kind":"stop"}}).to_string())).unwrap();
            let response =
                tokio::time::timeout(Duration::from_millis(500), service.clone().oneshot(request))
                    .await
                    .unwrap()
                    .unwrap();
            assert_eq!(response.status(), StatusCode::CONFLICT);
            let body = axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap()["reason"],
                reason
            );
        }
    }
    for command in [commands::Request::Start, commands::Request::Stop] {
        // A stale public command from the old view cannot target the new
        // runtime, nor increment either robot's Stop generation.
        let result = execute(
            &second_runtime,
            CommandRequest {
                expected_hold: None,
                id: Uuid::new_v4(),
                device_id: first,
                issued_at: timestamp(),
                interrupt: false,
                command,
            },
        )
        .await;
        assert!(matches!(result, Err(StatusCode::CONFLICT)));
    }
    assert_eq!(*first_runtime.stop.borrow(), 0);
    assert_eq!(*second_runtime.stop.borrow(), 0);
    let response = tokio::time::timeout(
        Duration::from_secs(1),
        service.oneshot(select(first, &app.csrf)),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let snapshot: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(snapshot["coordinationArmed"], true);
    assert_eq!(snapshot["testBackground"], true);
    expect_device(&mut stream, first).await;
    assert!(Arc::ptr_eq(
        &app.selected_runtime().unwrap(),
        &first_runtime
    ));
    assert_eq!(first_runtime.live.read().unwrap().epoch, previous);
    assert_eq!(std::fs::read(&marker).unwrap(), original);
    drop(gate);
    // An unreadable marker must never silently enable local dispatch.
    std::fs::write(&marker, b"invalid binding").unwrap();
    assert!(exclusion_run::coordination_armed(&dir, first));
    assert!(exclusion_run::coordination_armed(&dir, second));
    assert!(!exclusion_run::coordination_bound(&dir, first));
    app.account.lock().await.shutdown(&app).await;
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn live_map_interest_lasts_only_as_long_as_the_scoped_events_response() {
    let app = Bridge::new(
        "127.0.0.1:38731".into(),
        PathBuf::new(),
        std::env::temp_dir(),
    );
    let generation = Uuid::new_v4();
    let uri = format!("/api/v1/events?mapPose=1&runtimeGeneration={generation}")
        .parse()
        .unwrap();
    let passive = events(State(app.clone()), "/api/v1/events".parse().unwrap())
        .await
        .into_response();
    let visible = events(State(app.clone()), uri).await.into_response();
    assert_eq!(app.maps.viewers.load(Ordering::Relaxed), 1);
    drop(passive);
    assert_eq!(app.maps.viewers.load(Ordering::Relaxed), 1);
    drop(visible);
    assert_eq!(app.maps.viewers.load(Ordering::Relaxed), 0);
}
