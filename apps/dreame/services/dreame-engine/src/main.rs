#![allow(non_snake_case)]

mod account;
mod activity;
mod attention;
mod cleaning_defaults;
mod command_api;
mod commands;
mod default_device;
mod device_runtime;
mod device_settings;
mod drive;
mod drive_qualification;
mod exclusion_run;
mod fault;
mod history_api;
mod journal;
mod living_kitchen;
mod maintenance;
mod manual_control;
mod map_api;
mod maps;
mod native_shortcuts;
mod pass_presets;
mod recovery;
mod runtime_router;
mod schedules;
mod shortcut_aliases;
mod telemetry;
mod vault;
mod views;
mod voice;

use crate::fault::Intact;
use account::Account;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::sse::{Event as SseEvent, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use command_api::Recorded;
use dreame::{Robot, history};
use runtime_router::{DispatchState, RuntimeEntry};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;
use uuid::Uuid;

type App = Arc<Bridge>;
type Api<T> = Result<Json<T>, StatusCode>;
type DeviceGates = Arc<Mutex<HashMap<Uuid, Weak<tokio::sync::Mutex<()>>>>>;

struct Bridge {
    addr: String,
    data_dir: PathBuf,
    web_dir: PathBuf,
    cookie: String,
    csrf: String,
    replica_token: Option<String>,
    account: tokio::sync::Mutex<Account>,
    // Only the account/root bridge owns the registry and the view selection.
    // A device bridge has its own command gate, telemetry, leases and worker.
    runtimes: RwLock<HashMap<Uuid, RuntimeEntry>>,
    selected: watch::Sender<Option<RuntimeEntry>>,
    view_active: AtomicBool,
    device_gates: DeviceGates,
    live: RwLock<Live>,
    publish: watch::Sender<Arc<String>>,
    commands: Arc<tokio::sync::Mutex<()>>,
    dreame_run_lease: Mutex<Option<exclusion_run::LocalLease>>,
    stage_refusal: Mutex<Option<exclusion_run::RefusedStage>>,
    shortcut_control: Mutex<Option<exclusion_run::ShortcutControl>>,
    manual_control: manual_control::ManualControl,
    release_watch: Mutex<exclusion_run::ReleaseWatch>,
    dreame_boot: Uuid,
    shortcut_reads: tokio::sync::Semaphore,
    drive: drive::Drive,
    receipts: Mutex<VecDeque<Recorded>>,
    journal: Arc<journal::Journal>,
    stop: watch::Sender<u64>,
    map_updates: watch::Sender<u64>,
    map_refresh_result: watch::Sender<Option<map_api::RefreshResult>>,
    live_map_viewers: Arc<AtomicUsize>,
    map_views: Arc<Mutex<()>>,
    coordination_binding: Arc<Mutex<()>>,
    shutdown: watch::Sender<bool>,
    startup: OnceLock<StartupTimings>,
    worker_failed: AtomicBool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupTimings {
    web_assets_ms: u128,
    listener_bind_ms: u128,
    storage_lock_ms: u128,
    local_ready_ms: u128,
}

struct Live {
    shortcut_hold: Option<(Uuid, exclusion_run::ShortcutHold)>,
    epoch: u64,
    snapshot: Value,
    geometry: HashMap<i64, Value>,
    dock_observed_at: Option<Instant>,
    robot: Option<Arc<Robot>>,
    telemetry: telemetry::Telemetry,
    attention: attention::Attention,
    history: HashMap<Uuid, history::Job>,
    obstacle_photos: HashMap<Uuid, dreame_map::obstacle::PhotoRef>,
}

impl Live {
    fn selected_device(&self) -> Option<Uuid> {
        self.snapshot["device"]["id"].as_str()?.parse().ok()
    }
}

impl Bridge {
    fn new(addr: String, web_dir: PathBuf, data_dir: PathBuf) -> App {
        Arc::new(Self::unshared(addr, web_dir, data_dir))
    }

    fn unshared(addr: String, web_dir: PathBuf, data_dir: PathBuf) -> Self {
        let snapshot = empty("signedOut");
        let (publish, _) = watch::channel(Arc::new(snapshot.to_string()));
        Self {
            addr,
            journal: Arc::new(journal::Journal::new(&data_dir)),
            data_dir,
            web_dir,
            cookie: Uuid::new_v4().to_string(),
            csrf: Uuid::new_v4().to_string(),
            replica_token: std::env::var("HOMEHUB_DREAME_REPLICA_TOKEN")
                .ok()
                .filter(|value| {
                    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
                }),
            account: Default::default(),
            runtimes: Default::default(),
            selected: watch::channel(None).0,
            view_active: AtomicBool::new(true),
            device_gates: Default::default(),
            live: RwLock::new(Live {
                shortcut_hold: None,
                epoch: 0,
                snapshot,
                geometry: HashMap::new(),
                dock_observed_at: None,
                robot: None,
                telemetry: Default::default(),
                attention: Default::default(),
                history: HashMap::new(),
                obstacle_photos: HashMap::new(),
            }),
            publish,
            commands: Default::default(),
            dreame_run_lease: Default::default(),
            stage_refusal: Default::default(),
            shortcut_control: Default::default(),
            manual_control: Default::default(),
            release_watch: Default::default(),
            dreame_boot: Uuid::new_v4(),
            shortcut_reads: tokio::sync::Semaphore::new(2),
            drive: Default::default(),
            receipts: Default::default(),
            stop: watch::channel(0).0,
            map_updates: watch::channel(0).0,
            map_refresh_result: watch::channel(None).0,
            live_map_viewers: Arc::new(AtomicUsize::new(0)),
            map_views: Default::default(),
            coordination_binding: Default::default(),
            shutdown: watch::channel(false).0,
            startup: OnceLock::new(),
            worker_failed: AtomicBool::new(false),
        }
    }

    fn device_gate(&self, id: Uuid) -> Arc<tokio::sync::Mutex<()>> {
        let mut gates = self.device_gates.lock().intact();
        gates.retain(|_, gate| gate.strong_count() != 0);
        if let Some(gate) = gates.get(&id).and_then(Weak::upgrade) {
            return gate;
        }
        let gate = Arc::new(tokio::sync::Mutex::new(()));
        gates.insert(id, Arc::downgrade(&gate));
        gate
    }

    fn device_runtime(&self, id: Uuid) -> App {
        let mut bridge = Self::unshared(
            self.addr.clone(),
            self.web_dir.clone(),
            self.data_dir.clone(),
        );
        // One HTTP session and one persistent store, not separate credentials
        // or independent locks over the same disk files.
        bridge.view_active.store(false, Ordering::Release);
        bridge.device_gates = self.device_gates.clone();
        bridge.commands = self.device_gate(id);
        bridge.cookie = self.cookie.clone();
        bridge.csrf = self.csrf.clone();
        bridge.replica_token = self.replica_token.clone();
        bridge.journal = self.journal.clone();
        bridge.map_views = self.map_views.clone();
        bridge.coordination_binding = self.coordination_binding.clone();
        bridge.shutdown = self.shutdown.clone();
        Arc::new(bridge)
    }

    fn selected_runtime(&self) -> Option<App> {
        self.selected
            .borrow()
            .as_ref()
            .map(|entry| entry.bridge.clone())
    }

    fn visible_snapshot(&self) -> Value {
        let runtime = self.selected_runtime();

        runtime
            .as_deref()
            .unwrap_or(self)
            .live
            .read()
            .intact()
            .snapshot
            .clone()
    }

    fn update(&self, epoch: u64, change: impl FnOnce(&mut Live)) -> bool {
        let mut live = self.live.write().intact();
        if live.epoch != epoch {
            return false;
        }
        change(&mut live);
        let state = live.snapshot.to_string();
        self.publish.send_if_modified(|old| {
            if old.as_str() == state {
                return false;
            }
            *old = Arc::new(state);
            true
        });
        true
    }

    fn runtime_generation(&self, epoch: u64) -> Uuid {
        Uuid::new_v5(&self.dreame_boot, &epoch.to_be_bytes())
    }

    fn reset(&self, mut snapshot: Value) -> u64 {
        self.drive.revoke();
        let mut live = self.live.write().intact();
        *self.dreame_run_lease.lock().intact() = None;
        if let Some(device) = live.selected_device() {
            self.manual_control.cancel_pending(device);
        }
        live.epoch += 1;
        if snapshot["device"]["id"].is_string() {
            snapshot["runtimeGeneration"] = json!(self.runtime_generation(live.epoch));
        }
        live.geometry.clear();
        live.dock_observed_at = None;
        live.history.clear();
        live.obstacle_photos.clear();
        live.robot = None;
        live.telemetry = Default::default();
        live.attention = snapshot["device"]["id"]
            .as_str()
            .and_then(|value| value.parse().ok())
            .map_or_else(attention::Attention::default, |device| {
                attention::Attention::load(&self.data_dir, device)
            });
        snapshot["attention"] = live.attention.visible();
        self.publish.send_replace(Arc::new(snapshot.to_string()));
        live.shortcut_hold = None;
        live.snapshot = snapshot;
        live.epoch
    }
}

fn empty(connection: &str) -> Value {
    json!({
        "connection": connection, "phase": "unknown", "modes": [],
        "suctionLevels": [], "routes": [], "maps": [], "station": [], "consumables": [],
        "devices": [], "freshness": {"http": "unknown", "mqtt": "unknown"},
    })
}

fn timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(serde::Deserialize)]
struct ShortcutQuery {
    #[serde(rename = "homeShortcut")]
    id: String,
}

fn valid_shortcut_query(uri: &axum::http::Uri) -> bool {
    // Parse form-encoded query parameters independently, just like URLSearchParams
    // in the Hub. Serde rejects missing or duplicate homeShortcut fields.
    // Other fields (including shortcutParent for resize messages) never grant
    // framing permission: frame-ancestors is derived only from server configuration.
    Query::<ShortcutQuery>::try_from_uri(uri).is_ok_and(|Query(query)| {
        let id = query.id;
        !id.is_empty()
            && id.len() <= 96
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b':'))
    })
}

/// An answer that proves nothing was sent to a device: it is given before any handler ran.
/// A page may say "not sent" only when the answer carries this mark. See
/// `shared/ui/react/device-client.ts`.
fn refused_before_dispatch(status: StatusCode) -> Response {
    let mut response = status.into_response();
    response.headers_mut().insert(
        axum::http::HeaderName::from_static("x-homehub-dispatch"),
        HeaderValue::from_static("none"),
    );
    response
}

/// Statuses a handler returns for a request it refused. The device-write handler this guards
/// answers only with `Ok` once it has sent anything, so any of these means nothing was sent.
async fn mark_native_write_refusals(mut response: Response) -> Response {
    if matches!(
        response.status().as_u16(),
        400 | 401 | 403 | 404 | 405 | 409 | 413 | 415 | 422 | 429
    ) {
        response.headers_mut().insert(
            axum::http::HeaderName::from_static("x-homehub-dispatch"),
            HeaderValue::from_static("none"),
        );
    }
    response
}

async fn protected(State(app): State<App>, req: Request, next: Next) -> Response {
    let headers = req.headers();
    let host = header_str(headers, header::HOST);
    let origin = header_str(headers, header::ORIGIN);
    let site = headers
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok());
    let expected_origin = format!("http://{}", app.addr);
    if host != Some(app.addr.as_str())
        || origin.is_some_and(|value| value != expected_origin)
        || site == Some("cross-site")
    {
        return refused_before_dispatch(StatusCode::FORBIDDEN);
    }
    if req.uri().path().starts_with("/internal/")
        && app.replica_token.as_deref().is_none_or(|token| {
            header_str(
                headers,
                axum::http::HeaderName::from_static("x-homehub-replica"),
            ) != Some(token)
        })
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if req.uri().path().starts_with("/api/") && req.uri().path() != "/api/v1/session" {
        let authenticated = header_str(headers, header::COOKIE).is_some_and(|cookies| {
            let expected = format!("dreame_local={}", app.cookie);
            cookies.split(';').any(|cookie| cookie.trim() == expected)
        });
        if !authenticated {
            return refused_before_dispatch(StatusCode::UNAUTHORIZED);
        }
        // Coordination is a device-write policy, not an HTTP method policy.
        // The physical-write handlers enforce it under their command gate.
        // Local selection, account recovery and receipt review are not writes
        // to a robot and must remain reachable when coordination is enabled.
        if req.method() != Method::GET
            && (origin != Some(&expected_origin)
                || headers
                    .get("x-dreame-csrf")
                    .and_then(|value| value.to_str().ok())
                    != Some(&app.csrf))
        {
            return refused_before_dispatch(StatusCode::FORBIDDEN);
        }
    }
    if let Err(rejection) = runtime_router::validate_scope(&app, &req) {
        let mut response = rejection.into_response();
        response.headers_mut().insert(
            axum::http::HeaderName::from_static("x-homehub-dispatch"),
            HeaderValue::from_static("none"),
        );
        return response;
    }
    // Only the exact local Hub can embed a dedicated shortcut navigation.
    let shortcut = req.method() == Method::GET
        && req.uri().path() == "/"
        && site == Some("same-site")
        && header_str(
            headers,
            axum::http::HeaderName::from_static("sec-fetch-dest"),
        ) == Some("iframe")
        && valid_shortcut_query(req.uri());
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if !shortcut {
        headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    }
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    let ancestor = if shortcut {
        let port = std::env::var("HOMEHUB_HOME_PORT")
            .ok()
            .and_then(|value| value.parse::<u16>().ok())
            .filter(|port| *port >= 1024)
            .unwrap_or(38732);
        format!("http://127.0.0.1:{port}")
    } else {
        "'none'".to_owned()
    };
    let policy = format!(
        "default-src 'self'; base-uri 'none'; frame-ancestors {ancestor}; form-action 'self'; object-src 'none'; style-src 'self'"
    );
    #[expect(
        clippy::expect_used,
        reason = "the only variable part is a port number"
    )]
    let policy = HeaderValue::from_str(&policy).expect("validated local frame policy");
    headers.insert(header::CONTENT_SECURITY_POLICY, policy);
    headers
        .entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    response
}

fn header_str(headers: &HeaderMap, key: axum::http::HeaderName) -> Option<&str> {
    headers.get(key).and_then(|value| value.to_str().ok())
}

async fn session(State(app): State<App>, uri: axum::http::Uri) -> Response {
    let shortcut_device = Query::<ShortcutQuery>::try_from_uri(&uri)
        .ok()
        .and_then(|Query(query)| query.id.parse::<Uuid>().ok());
    let mut snapshot = if let Some(device) = shortcut_device {
        app.runtimes
            .read()
            .intact()
            .get(&device)
            .map(|entry| entry.bridge.live.read().intact().snapshot.clone())
            .unwrap_or_else(|| empty("selectDevice"))
    } else {
        app.visible_snapshot()
    };
    if let Some(device) = snapshot["device"]["id"]
        .as_str()
        .and_then(|id| id.parse::<Uuid>().ok())
    {
        exclusion_run::project_authority(&app.data_dir, device, &mut snapshot);
    }
    let mut response = Json(
        json!({ "csrf": app.csrf, "devices": snapshot["devices"], "snapshot": snapshot,
            "engineVersion": env!("CARGO_PKG_VERSION"), "apiVersion": 1, "deviceRouting": true,
            "defaultDevice": default_device::current(&app.data_dir) }),
    )
    .into_response();
    let cookie = format!(
        "dreame_local={}; HttpOnly; SameSite=Strict; Path=/api/v1",
        app.cookie
    );
    #[expect(clippy::expect_used, reason = "the only variable part is a UUID")]
    let cookie = HeaderValue::from_str(&cookie).expect("a UUID is valid in a header");
    response.headers_mut().insert(header::SET_COOKIE, cookie);
    response
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventView {
    runtime_generation: Option<Uuid>,
    map_pose: Option<u8>,
}

// The response owns the subscription. Closing the tab, losing the connection
// or switching robots releases it even when the client cannot send a close.
struct LiveMapViewer(Arc<AtomicUsize>);

impl LiveMapViewer {
    fn new(viewers: &Arc<AtomicUsize>) -> Self {
        viewers.fetch_add(1, Ordering::Relaxed);
        Self(Arc::clone(viewers))
    }
}

impl Drop for LiveMapViewer {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

async fn events(State(app): State<App>, uri: axum::http::Uri) -> impl IntoResponse {
    let viewer = Query::<EventView>::try_from_uri(&uri)
        .is_ok_and(|Query(query)| query.runtime_generation.is_some() && query.map_pose == Some(1))
        .then(|| LiveMapViewer::new(&app.live_map_viewers));
    let mut selected = app.selected.subscribe();
    let receiver = selected
        .borrow_and_update()
        .as_ref()
        .map(|entry| &entry.bridge)
        .unwrap_or(&app)
        .publish
        .subscribe();
    let shutdown = app.shutdown.subscribe();
    let mut heartbeat = tokio::time::interval(Duration::from_secs(12));
    heartbeat.reset();
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let stream = futures_util::stream::unfold(
        (app, selected, receiver, heartbeat, shutdown, viewer, true),
        |(app, mut selected, mut receiver, mut heartbeat, mut shutdown, viewer, initial)| async move {
            if *shutdown.borrow() {
                return None;
            }
            let event = if initial {
                SseEvent::default().data(receiver.borrow_and_update().as_str())
            } else {
                tokio::select! {
                    biased;
                    _ = shutdown.changed() => return None,
                    result = selected.changed() => {
                        result.ok()?;
                        // Selection changes replace the subscription, never the
                        // previous robot's worker or its active command state.
                        receiver = selected.borrow_and_update().as_ref().map(|entry| &entry.bridge).unwrap_or(&app).publish.subscribe();
                        SseEvent::default().data(receiver.borrow_and_update().as_str())
                    }
                    result = receiver.changed() => {
                        result.ok()?;
                        SseEvent::default().data(receiver.borrow_and_update().as_str())
                    }
                    _ = heartbeat.tick() => SseEvent::default().event("heartbeat").data("ok"),
                }
            };
            Some((
                Ok::<_, Infallible>(event),
                (app, selected, receiver, heartbeat, shutdown, viewer, false),
            ))
        },
    );
    Sse::new(stream)
}

// Report the published snapshot separately from the raw-property probe.
// Never export the actual schedule times or task contents here.
fn dnd_presentation(snapshot: &Value) -> Value {
    let settings = &snapshot["deviceSettings"];
    json!({
        "scheduleSource": settings["dndSchedule"]["source"].as_str(),
        "taskListAvailable": settings["dndTaskList"].is_object(),
        "emptyTaskListAvailable": settings["dndTaskEmptyRevision"].is_string(),
        "readUnavailable": settings["dndReadUnavailable"].as_bool(),
        "disableResumeAvailable": settings["dndDisableResumeCleaning"].is_boolean(),
        "disableEmptyAvailable": settings["dndDisableAutoEmpty"].is_boolean(),
        "reduceVolumeAvailable": settings["dndReduceVolume"].is_boolean(),
    })
}

async fn diagnostics(State(app): State<App>) -> Json<Value> {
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
        "routeProbe": live.robot.as_ref().map(|_| commands::route_probe(&live.telemetry.status)),
        "dndProbe": live.robot.as_ref().map(|robot| device_settings::dnd_probe(&live.telemetry.status, |id| live.telemetry.is_stale(id), device_settings::known_task_dnd(robot))),
        "dndPresentation": dnd_presentation(status),
    }))
}

async fn camera_diagnostics(State(app): State<App>) -> Api<Value> {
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

async fn hardware_probe(State(app): State<App>) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    let mut stop = app.stop.subscribe();
    let start = Instant::now();
    let mut probe = tokio::select! {
        biased;
        _ = stop.changed() => return Err(StatusCode::CONFLICT),
        read = tokio::time::timeout(Duration::from_secs(8), commands::read_hardware_probe(&robot)) => {
            read.map_err(|_| StatusCode::GATEWAY_TIMEOUT)?.map_err(|_| StatusCode::BAD_GATEWAY)?
        }
    };
    if app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    let device = &robot.cloud_link().device;
    probe["model"] = json!(device.model);
    probe["firmware"] = json!(device.firmware);
    probe["engineVersion"] = json!(env!("CARGO_PKG_VERSION"));
    probe["observedAt"] = json!(timestamp());
    probe["readMillis"] = json!(start.elapsed().as_millis());
    Ok(Json(probe))
}

fn camera_diagnostic_summary(reply: &Value, cached_vendor: Option<&Value>) -> Value {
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

async fn get_obstacle_photos(State(app): State<App>) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    let obstacles = robot
        .obstacles()
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let mut live = app.live.write().intact();
    if live.epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    // The account cookie is shared by all runtimes; photo IDs must not be.
    let namespace = Uuid::new_v5(&app.dreame_boot, &epoch.to_be_bytes());
    live.obstacle_photos.clear();
    let items: Vec<_> = obstacles
        .into_iter()
        .filter_map(|obstacle| {
            let kind = obstacle.kind;
            let photo = obstacle
                .photo
                .filter(|p| !p.upload_failed() && p.upload_status != Some(1))?;
            let id = Uuid::new_v5(&namespace, photo.object().as_bytes());
            live.obstacle_photos
                .insert(id, photo)
                .is_none()
                .then(|| json!({"id": id, "pet": kind == dreame_map::obstacle::PET}))
        })
        .take(100)
        .collect();
    Ok(Json(json!(items)))
}

async fn get_obstacle_photo(
    State(app): State<App>,
    Path(id): Path<Uuid>,
) -> Result<Response, StatusCode> {
    let (robot, epoch) = robot_context(&app)?;
    let photo = {
        let live = app.live.read().intact();
        if live.epoch != epoch {
            return Err(StatusCode::CONFLICT);
        }
        live.obstacle_photos
            .get(&id)
            .cloned()
            .ok_or(StatusCode::NOT_FOUND)?
    };
    let bytes = robot
        .obstacle_photo(&photo)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    if !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Err(StatusCode::BAD_GATEWAY);
    }
    Ok((
        [
            (header::CONTENT_TYPE, "image/jpeg"),
            (header::CACHE_CONTROL, "private, no-store"),
        ],
        bytes,
    )
        .into_response())
}

fn asset_cache_control(asset: &str) -> &'static str {
    match asset {
        "presentation.css" | "presentation.js" => "no-store",
        _ => "public, max-age=31536000, immutable",
    }
}

async fn web(State(app): State<App>, req: Request) -> Response {
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let path = req.uri().path();
    if path == "/home" {
        let port = std::env::var("HOMEHUB_HOME_PORT")
            .ok()
            .and_then(|value| value.parse::<u16>().ok())
            .filter(|port| *port >= 1024)
            .unwrap_or(38732);
        return (
            StatusCode::FOUND,
            [(header::LOCATION, format!("http://127.0.0.1:{port}/"))],
        )
            .into_response();
    }
    let (file, media, cache) = if path == "/" || path == "/index.html" {
        (
            app.web_dir.join("index.html"),
            "text/html; charset=utf-8",
            "no-store",
        )
    } else if path == "/favicon.svg" {
        (app.web_dir.join("favicon.svg"), "image/svg+xml", "no-store")
    } else {
        let Some(asset) = path.strip_prefix("/assets/").filter(|s| {
            s.chars()
                .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
        }) else {
            return StatusCode::NOT_FOUND.into_response();
        };
        let Some(extension) = asset.rsplit('.').next() else {
            return StatusCode::NOT_FOUND.into_response();
        };
        let media = match extension {
            "js" => "application/javascript",
            "css" => "text/css",
            "woff2" => "font/woff2",
            "svg" => "image/svg+xml",
            _ => return StatusCode::NOT_FOUND.into_response(),
        };
        (
            app.web_dir.join("assets").join(asset),
            media,
            // These shared bootstrap files have stable filenames, unlike Vite's
            // content-hashed bundles. Never let a stale controller/palette survive
            // an application update (including direct requests without a version).
            asset_cache_control(asset),
        )
    };
    match tokio::task::spawn_blocking(move || std::fs::read(file)).await {
        Ok(Ok(bytes)) => (
            [
                (header::CONTENT_TYPE, media),
                (header::CACHE_CONTROL, cache),
            ],
            bytes,
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

fn supervised(app: &Bridge) -> bool {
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

async fn health(State(app): State<App>) -> Response {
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
    Router::new()
        .route("/health", get(health))
        .route("/api/v1/session", get(session))
        .route("/api/v1/events", get(events))
        .route("/api/v1/login", post(account::login))
        .route("/api/v1/logout", post(account::logout))
        .route("/api/v1/device", post(account::select_device))
        .route("/api/v1/default-device", post(default_device::change))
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
        .route("/api/v1/history", get(history_api::get_history))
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
        .fallback(web)
        .layer(DefaultBodyLimit::max(8192))
        .layer(middleware::from_fn_with_state(app.clone(), protected))
        .with_state(app)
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

fn validate_web(dir: &std::path::Path) -> anyhow::Result<()> {
    let bytes = std::fs::read(dir.join("version.json"))
        .map_err(|_| anyhow::anyhow!("web assets are missing; run npm run build"))?;
    let manifest: Value = serde_json::from_slice(&bytes)?;
    anyhow::ensure!(
        manifest["version"] == env!("CARGO_PKG_VERSION") && manifest["apiVersion"] == 1,
        "web and bridge versions do not match"
    );
    let assets = manifest["files"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("invalid web manifest"))?;
    anyhow::ensure!(
        dir.join("index.html").is_file()
            && !assets.is_empty()
            && assets.iter().all(|asset| {
                asset.as_str().is_some_and(|file| {
                    !file.is_empty()
                        && !file.contains(['\\', ':'])
                        && file.split('/').all(|part| !matches!(part, "" | "." | ".."))
                        && dir.join(file).is_file()
                })
            }),
        "the web release is incomplete"
    );
    Ok(())
}

#[cfg(test)]
mod contract;
#[cfg(test)]
mod tests;
