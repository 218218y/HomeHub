#![allow(non_snake_case)]

mod access;
mod account;
mod activity;
mod attention;
mod bridge;
mod camera;
mod cleaning_defaults;
mod command_api;
mod commands;
mod default_device;
mod device_runtime;
mod device_settings;
mod diagnostics;
mod drive;
mod drive_qualification;
mod exclusion_run;
mod fault;
mod history_api;
mod journal;
mod live_events;
mod living_kitchen;
mod maintenance;
mod manual_control;
mod map_api;
mod maps;
mod mqtt;
mod native_shortcuts;
mod obstacle_photos;
mod pass_presets;
mod recovery;
mod runtime_router;
mod schedules;
mod shortcut_aliases;
mod telemetry;
mod vault;
mod views;
mod voice;
mod web;

use crate::fault::Intact;
use access::{mark_native_write_refusals, protected};
use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::routing::{get, post};
use axum::{Json, Router};
use bridge::{Bridge, Live, StartupTimings, empty};
use diagnostics::{camera_diagnostics, diagnostics, hardware_probe, health};
use dreame::Robot;
use live_events::{events, session};
use obstacle_photos::{get_obstacle_photo, get_obstacle_photos};
use runtime_router::{DispatchState, RuntimeEntry};
use serde_json::json;
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use web::{validate_web, web};

type App = Arc<Bridge>;

type Api<T> = Result<Json<T>, StatusCode>;

fn timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn robot_context(app: &Bridge) -> Result<(Arc<Robot>, u64), StatusCode> {
    let live = app.live.read().intact();
    if live.snapshot["connection"] != "online" {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    Ok((
        live.robot.clone().ok_or(StatusCode::SERVICE_UNAVAILABLE)?,
        live.epoch,
    ))
}

fn routes(app: App) -> Router {
    let root_router = device_routes(app.clone());
    Router::new()
        .fallback(runtime_router::dispatch)
        .layer(middleware::from_fn(activity::observe))
        .with_state(DispatchState {
            root: app,
            root_router,
        })
}

fn device_routes(app: App) -> Router {
    let router = Router::new()
        .route("/health", get(health))
        .route("/api/v1/session", get(session))
        .route("/api/v1/events", get(events))
        .route("/api/v1/login", post(account::login))
        .route("/api/v1/logout", post(account::logout))
        .route("/api/v1/device", post(account::select_device))
        .route("/api/v1/default-device", post(default_device::change))
        .route("/api/v1/history", get(history_api::get_history))
        .route(
            "/api/v1/cleaning-totals",
            get(history_api::get_cleaning_totals),
        )
        .route(
            "/api/v1/history/{id}/map",
            get(history_api::get_history_map),
        )
        .route(
            "/api/v1/diagnostics/handoff-history",
            get(history_api::handoff_history),
        )
        .route(
            "/api/v1/schedules",
            get(schedules::get_schedules).post(|| async { StatusCode::PRECONDITION_REQUIRED }),
        )
        .route("/api/v1/obstacles", get(get_obstacle_photos))
        .route("/api/v1/obstacles/{id}/photo", get(get_obstacle_photo))
        .route("/api/v1/camera", post(camera::command))
        .route("/api/v1/camera/photos", get(camera::album))
        .route("/api/v1/camera/video/{id}", get(camera::video::watch))
        .route("/api/v1/camera/talk/{id}", post(camera::video::speak))
        .route("/api/v1/camera/photos/{id}", get(camera::picture))
        .route("/api/v1/diagnostics", get(diagnostics))
        .route("/api/v1/diagnostics/camera", get(camera_diagnostics))
        .route("/api/v1/diagnostics/hardware", get(hardware_probe))
        .route("/api/v1/drive", get(drive::status).post(drive::command))
        .route(
            "/api/v1/commands",
            get(command_api::recent_receipts).post(command_api::issue),
        )
        .route(
            "/api/v1/commands/{id}",
            get(command_api::command_receipt).post(command_api::review_receipt),
        );
    coordination_routes(robot_routes(router))
        .fallback(web)
        .layer(DefaultBodyLimit::max(8192))
        .layer(middleware::from_fn_with_state(app.clone(), protected))
        .with_state(app)
}

/// The maps, shortcuts, runs and voice of one robot.
fn robot_routes(router: Router<App>) -> Router<App> {
    router
        .route(
            "/api/v1/devices/{device}/cleaning-defaults",
            get(cleaning_defaults::get).post(cleaning_defaults::change),
        )
        .route("/api/v1/maps/{id}", get(map_api::get_map))
        .route(
            "/api/v1/maps/{id}/profiles",
            get(map_api::get_room_profiles),
        )
        .route(
            "/api/v1/devices/{device}/map-refresh",
            post(map_api::refresh_map),
        )
        .route(
            "/api/v1/devices/{device}/attention/{notice}/acknowledge",
            post(attention::acknowledge),
        )
        .route(
            "/api/v1/devices/{device}/maps/{id}/view",
            get(map_api::get_view).post(map_api::save_view),
        )
        .route(
            "/api/v1/devices/{device}/maps/{id}/shortcuts",
            get(map_api::get_shortcuts).post(map_api::save_shortcuts),
        )
        .route(
            "/api/v1/devices/{device}/maps/{id}/exclusion-plans",
            get(living_kitchen::get).post(living_kitchen::change),
        )
        .route(
            "/api/v1/devices/{device}/maps/{id}/pass-presets",
            get(pass_presets::list).post(pass_presets::change),
        )
        .route(
            "/api/v1/devices/{device}/maps/{id}/exclusion-run",
            get(exclusion_run::status).post(exclusion_run::start),
        )
        .route(
            "/api/v1/devices/{device}/native-shortcuts",
            get(native_shortcuts::list)
                .post(native_shortcuts::editor::save)
                .layer(DefaultBodyLimit::max(64 * 1024))
                .layer(middleware::map_response(mark_native_write_refusals)),
        )
        .route(
            "/api/v1/devices/{device}/native-shortcuts/{id}",
            get(native_shortcuts::detail),
        )
        .route(
            "/api/v1/devices/{device}/shortcut-aliases",
            get(shortcut_aliases::list)
                .post(shortcut_aliases::change)
                .layer(DefaultBodyLimit::max(4 * 1024)),
        )
        .route("/api/v1/devices/{device}/voice", get(voice::status))
        .route(
            "/api/v1/devices/{device}/voice/official",
            post(voice::official),
        )
        .route(
            "/api/v1/devices/{device}/voice/custom",
            post(voice::custom).layer(DefaultBodyLimit::max(voice::MAX_UPLOAD)),
        )
}

/// What the HomeHub service on this computer asks of the engine. The page never calls these.
fn coordination_routes(router: Router<App>) -> Router<App> {
    router
        .route(
            "/internal/dreame/replica/{device}/{id}",
            get(living_kitchen::replica_get)
                .put(living_kitchen::replica_replace)
                .layer(DefaultBodyLimit::max(128 * 1024)),
        )
        .route(
            "/internal/dreame/pass-presets/{device}/{id}",
            get(pass_presets::replica_get)
                .put(pass_presets::replica_put)
                .layer(DefaultBodyLimit::max(128 * 1024)),
        )
        .route(
            "/internal/dreame/run-arm/{device}",
            post(exclusion_run::arm_coordinated),
        )
        .route(
            "/internal/dreame/run-disarm/{device}",
            post(exclusion_run::disarm_coordinated),
        )
        .route(
            "/internal/dreame/run-authority/{device}",
            post(exclusion_run::set_execution_authority),
        )
        .route(
            "/internal/dreame/run-lease/{device}",
            post(exclusion_run::grant_coordinated),
        )
        .route(
            "/internal/dreame/run-stage/{device}/{id}",
            get(exclusion_run::read_coordinated)
                .post(exclusion_run::start_coordinated)
                .layer(DefaultBodyLimit::max(32 * 1024)),
        )
        .route(
            "/internal/dreame/run-refusal/{device}",
            get(exclusion_run::read_refusal),
        )
        .route(
            "/internal/dreame/run-commit/{device}/{id}",
            post(exclusion_run::commit_coordinated).layer(DefaultBodyLimit::max(32 * 1024)),
        )
        .route(
            "/internal/dreame/run-readiness/{device}/{id}",
            get(exclusion_run::readiness),
        )
        .route(
            "/internal/dreame/run-manual/{device}",
            get(manual_control::pending).post(manual_control::decide),
        )
        .route(
            "/internal/dreame/run-manual-wait/{device}",
            get(manual_control::wait_pending),
        )
        .route(
            "/internal/dreame/run-manual-completion/{device}",
            get(manual_control::completed).post(manual_control::acknowledge),
        )
        .route(
            "/internal/dreame/run-control/{device}/{id}",
            post(exclusion_run::remote_control),
        )
        .route(
            "/internal/dreame/run-classify/{device}/{id}",
            post(exclusion_run::classify_coordinated).layer(DefaultBodyLimit::max(32 * 1024)),
        )
        .route(
            "/internal/dreame/run-cleanup/{device}/{id}",
            post(exclusion_run::cleanup_coordinated).layer(DefaultBodyLimit::max(32 * 1024)),
        )
        .route(
            "/internal/dreame/run-reconcile-closed/{device}/{id}",
            post(exclusion_run::reconcile_closed_run),
        )
        .route(
            "/internal/dreame/run-proof/{device}/{run}/{proof}",
            get(exclusion_run::verify_coordinated),
        )
        .route(
            "/internal/dreame/run-observe-stage/{device}/{id}",
            post(exclusion_run::observe_coordinated_stage).layer(DefaultBodyLimit::max(32 * 1024)),
        )
        .route(
            "/internal/dreame/run-identity/{device}/{run}",
            get(exclusion_run::coordinated_identity),
        )
        .route(
            "/internal/dreame/run-projection/{device}",
            post(exclusion_run::project_run),
        )
        .route(
            "/internal/dreame/run-stop/{device}/{id}/{run}/{stage}",
            post(exclusion_run::stop_coordinated),
        )
        .route(
            "/internal/dreame/run-backup-stop/{device}/{id}",
            post(exclusion_run::backup_stop).layer(DefaultBodyLimit::max(32 * 1024)),
        )
}

fn lock_data_store(data_dir: &std::path::Path) -> anyhow::Result<std::fs::File> {
    std::fs::create_dir_all(data_dir)?;
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(data_dir.join("bridge.lock"))?;
    lock.try_lock()
        .map_err(|_| anyhow::anyhow!("the Dreame data directory is already in use"))?;
    Ok(lock)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let started = Instant::now();
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("--drive-qualification") {
        return drive_qualification::run_from_command_line().await;
    }
    let port = std::env::var("DREAME_PORT")
        .unwrap_or_else(|_| "38731".into())
        .parse::<u16>()?;
    anyhow::ensure!(port != 0, "DREAME_PORT must be nonzero");
    let exe_dir = std::env::current_exe()?
        .parent()
        .ok_or_else(|| anyhow::anyhow!("the program has no folder"))?
        .to_path_buf();
    let web_dir = std::env::var_os("DREAME_WEB_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let beside = exe_dir.join("dist");
            if beside.is_dir() {
                beside
            } else {
                PathBuf::from("dist")
            }
        });
    let web_validation = Instant::now();
    validate_web(&web_dir)?;
    let web_assets_ms = web_validation.elapsed().as_millis();
    let data_dir = std::env::var_os("DREAME_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(std::env::temp_dir)
                .join("DreameWebControl")
        });
    let binding = Instant::now();
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    let listener_bind_ms = binding.elapsed().as_millis();
    let storage = Instant::now();
    let _instance_lock = lock_data_store(&data_dir)?;
    let storage_lock_ms = storage.elapsed().as_millis();
    let app = Bridge::new(listener.local_addr()?.to_string(), web_dir, data_dir);
    let timings = || StartupTimings {
        web_assets_ms,
        listener_bind_ms,
        storage_lock_ms,
        local_ready_ms: started.elapsed().as_millis(),
    };
    let stop_file = std::env::var_os("HOMEHUB_STOP_FILE").map(PathBuf::from);
    if std::env::var("HOMEHUB_PREFLIGHT").as_deref() == Ok("1") {
        let _ = app.startup.set(timings());
        let preflight = Router::new().route("/health", get(|State(app): State<App>| async move {
            Json(json!({
                "service": "dreame-bridge", "version": env!("CARGO_PKG_VERSION"),
                "processId": std::process::id(), "preflight": true, "localReady": true, "startup": app.startup.get()
            }))
        })).with_state(app);
        axum::serve(listener, preflight)
            .with_graceful_shutdown(stop_requested(stop_file))
            .await?;
        return Ok(());
    }
    app.journal.prune();
    let _ = app.startup.set(timings());
    println!("Dreame Web Control available at http://{}", app.addr);
    serve(app, listener, stop_file).await
}

async fn stop_requested(stop_file: Option<PathBuf>) {
    let Some(path) = stop_file else {
        return std::future::pending().await;
    };
    while !path.is_file() {
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
}

/// Serves until a stop is requested or the engine's own state is damaged. Both end the same
/// way: robots that are being driven get their stop before the workers are released.
async fn serve(
    app: App,
    listener: tokio::net::TcpListener,
    stop_file: Option<PathBuf>,
) -> anyhow::Result<()> {
    let maintenance_app = Arc::clone(&app);
    let maintenance = tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(86_400));
        interval.reset();
        loop {
            interval.tick().await;
            let app = Arc::clone(&maintenance_app);
            let _ = tokio::task::spawn_blocking(move || app.journal.prune()).await;
        }
    });
    let restore = tokio::spawn(account::restore(Arc::clone(&app)));
    let deadline = Arc::new(OnceLock::new());
    let shutdown = {
        let (app, deadline) = (Arc::clone(&app), Arc::clone(&deadline));
        async move {
            tokio::select! {
                () = stop_requested(stop_file) => {}
                reason = fault::wait(&app) => {
                    activity::record(activity::Level::Error, "engine-state", reason, None);
                    let _ = deadline.set(fault::Deadline::start());
                }
            }
            app.shutdown.send_replace(true);
        }
    };
    let outcome = axum::serve(listener, routes(Arc::clone(&app)))
        .with_graceful_shutdown(shutdown)
        .await;
    app.drive.drain().await;
    app.camera.video.drain().await;
    restore.abort();
    maintenance.abort();
    let _ = tokio::join!(restore, maintenance);
    app.account.lock().await.shutdown(&app).await;
    outcome?;
    // A nonzero exit is what tells the supervisor that this was not a requested stop.
    if let Some(reason) = fault::find(&app) {
        anyhow::bail!("engine state damaged: {reason}");
    }
    Ok(())
}

#[cfg(test)]
mod contract;
#[cfg(test)]
mod tests;
