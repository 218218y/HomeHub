use super::*;
use crate::runtime_router::RuntimeEntry;
use crate::{Live, device_routes};
use axum::body::to_bytes;
use axum::http::{Request, StatusCode, header};
use serde_json::Value;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use tower::ServiceExt;
use uuid::Uuid;

fn engine() -> App {
    Bridge::new(
        "127.0.0.1:38731".into(),
        PathBuf::new(),
        std::env::temp_dir().join(Uuid::new_v4().to_string()),
    )
}

fn with_device() -> (App, App) {
    let app = engine();
    let bridge = app.device_runtime(Uuid::new_v4());
    let entry = RuntimeEntry {
        router: device_routes(bridge.clone()),
        bridge: bridge.clone(),
    };
    app.runtimes.write().unwrap().insert(Uuid::new_v4(), entry);
    (app, bridge)
}

fn damage(hold: impl FnOnce()) {
    assert!(catch_unwind(AssertUnwindSafe(hold)).is_err());
}

async fn health(app: &App) -> (StatusCode, Value) {
    let request = Request::get("/health")
        .header(header::HOST, "127.0.0.1:38731")
        .body(axum::body::Body::empty())
        .unwrap();
    let response = device_routes(app.clone()).oneshot(request).await.unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap())
}

#[tokio::test]
async fn a_healthy_engine_reports_no_fault() {
    let (app, _) = with_device();
    assert_eq!(find(&app), None);
    let (status, report) = health(&app).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(report["localReady"], true);
    assert_eq!(report["deviceConnection"], "signedOut");
    assert!(report.get("fault").is_none());
}

#[tokio::test]
async fn a_panic_under_any_lock_of_any_robot_is_a_fault_that_health_reports() {
    type Damage = fn(&Bridge);
    let cases: [Damage; 10] = [
        |app| {
            let _held = app.live.write().unwrap();
            panic!("live");
        },
        |app| {
            let _held = app.receipts.lock().unwrap();
            panic!("receipts");
        },
        |app| {
            let _held = app.dreame_run_lease.lock().unwrap();
            panic!("run lease");
        },
        |app| {
            let _held = app.stage_refusal.lock().unwrap();
            panic!("stage refusal");
        },
        |app| {
            let _held = app.shortcut_control.lock().unwrap();
            panic!("shortcut control");
        },
        |app| {
            let _held = app.release_watch.lock().unwrap();
            panic!("release watch");
        },
        |app| {
            let _held = app.device_gates.lock().unwrap();
            panic!("device gates");
        },
        |app| {
            let _held = app.map_views.lock().unwrap();
            panic!("map views");
        },
        |app| {
            let _held = app.coordination_binding.lock().unwrap();
            panic!("coordination binding");
        },
        |app| {
            let _held = app.runtimes.write().unwrap();
            panic!("runtimes");
        },
    ];
    for case in cases {
        let (app, device) = with_device();
        damage(|| case(&device));
        assert_eq!(find(&app), Some("lockPoisoned"));
        let (status, report) = health(&app).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(report["localReady"], false);
        assert_eq!(report["fault"], "lockPoisoned");
        let reason = tokio::time::timeout(Duration::from_secs(1), wait(&app)).await;
        assert_eq!(reason, Ok("lockPoisoned"));
    }
    let (app, _) = with_device();
    damage(|| {
        let _held = app.runtimes.write().unwrap();
        panic!("registry");
    });
    assert_eq!(find(&app), Some("lockPoisoned"));
}

#[tokio::test]
async fn a_panic_that_holds_no_lock_leaves_the_engine_running() {
    let (app, device) = with_device();
    let reader = device.clone();
    let failed = tokio::spawn(async move {
        // A reader cannot leave a half-changed value, so it does not damage the lock.
        let _live = reader.live.read().unwrap();
        panic!("one request");
    });
    assert!(failed.await.unwrap_err().is_panic());
    assert_eq!(find(&app), None);
    assert!(device.update(0, |live: &mut Live| live.epoch = 0));
}

#[tokio::test]
async fn only_a_worker_that_panics_is_a_fault() {
    let (app, device) = with_device();
    let watched = |task: std::pin::Pin<Box<dyn Future<Output = ()> + Send>>| {
        let watch = WorkerWatch(device.clone());
        tokio::spawn(async move {
            let _watch = watch;
            task.await;
        })
    };
    watched(Box::pin(async {})).await.unwrap();
    let cancelled = watched(Box::pin(std::future::pending()));
    tokio::task::yield_now().await;
    cancelled.abort();
    assert!(cancelled.await.unwrap_err().is_cancelled());
    assert_eq!(find(&app), None);
    let failed = watched(Box::pin(async {
        tokio::task::yield_now().await;
        panic!("worker");
    }));
    assert!(failed.await.unwrap_err().is_panic());
    assert_eq!(find(&app), Some("workerFailed"));
}

#[test]
fn a_damaged_robot_still_gets_its_stop() {
    let (app, device) = with_device();
    let cancelled = device.drive.held_for_test();
    damage(|| {
        let _held = device.live.write().unwrap();
        panic!("live");
    });
    device.drive.damage_for_test();
    assert_eq!(find(&app), Some("lockPoisoned"));
    device.drive.revoke();
    assert!(*cancelled.borrow());
}

async fn serving(
    stop_file: Option<PathBuf>,
) -> (App, App, tokio::task::JoinHandle<anyhow::Result<()>>) {
    let (app, device) = with_device();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let engine = tokio::spawn(crate::serve(app.clone(), listener, stop_file));
    (app, device, engine)
}

#[tokio::test]
async fn a_damaged_engine_stops_the_drive_and_exits_as_failed() {
    let (app, device, engine) = serving(None).await;
    tokio::time::sleep(INTERVAL * 2).await;
    assert!(!engine.is_finished());
    let mut cancelled = device.drive.held_for_test();
    damage(|| {
        let _held = device.receipts.lock().unwrap();
        panic!("receipts");
    });
    // The held drive in this test never confirms its stop, so its full drain is included.
    let outcome = tokio::time::timeout(Duration::from_secs(12), engine).await;
    let error = outcome.unwrap().unwrap().unwrap_err();
    assert_eq!(error.to_string(), "engine state damaged: lockPoisoned");
    assert!(*cancelled.borrow_and_update());
    assert!(*app.shutdown.borrow());
}

#[tokio::test]
async fn a_requested_stop_is_not_a_failure() {
    let folder = std::env::temp_dir().join(Uuid::new_v4().to_string());
    std::fs::create_dir(&folder).unwrap();
    let stop = folder.join("stop");
    let (_, _, engine) = serving(Some(stop.clone())).await;
    std::fs::write(&stop, b"stop").unwrap();
    let outcome = tokio::time::timeout(Duration::from_secs(5), engine).await;
    assert!(outcome.unwrap().unwrap().is_ok());
    std::fs::remove_dir_all(folder).unwrap();
}
