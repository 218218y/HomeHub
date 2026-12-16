#![allow(non_snake_case)]

mod account;
mod command_api;
mod commands;
mod device_runtime;
mod device_settings;
mod drive;
mod drive_qualification;
mod exclusion_run;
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
mod telemetry;
mod vault;
mod views;
mod voice;

use account::Account;
use axum::body::Body;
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
use std::sync::atomic::{AtomicBool, Ordering};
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
    shortcut_control: Mutex<Option<exclusion_run::ShortcutControl>>,
    manual_control: manual_control::ManualControl,
    dreame_boot: Uuid,
    shortcut_reads: tokio::sync::Semaphore,
    drive: drive::Drive,
    receipts: Mutex<VecDeque<Recorded>>,
    voice_attempt: Mutex<HashMap<Uuid, Instant>>,
    journal: Arc<journal::Journal>,
    stop: watch::Sender<u64>,
    map_updates: watch::Sender<u64>,
    map_views: Arc<Mutex<()>>,
    coordination_binding: Arc<Mutex<()>>,
    shutdown: watch::Sender<bool>,
    startup: OnceLock<StartupTimings>,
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
    epoch: u64,
    snapshot: Value,
    geometry: HashMap<i64, Value>,
    robot: Option<Arc<Robot>>,
    telemetry: telemetry::Telemetry,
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
        let snapshot = empty("signedOut");
        let (publish, _) = watch::channel(Arc::new(snapshot.to_string()));
        Arc::new(Self {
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
                epoch: 0,
                snapshot,
                geometry: HashMap::new(),
                robot: None,
                telemetry: Default::default(),
                history: HashMap::new(),
                obstacle_photos: HashMap::new(),
            }),
            publish,
            commands: Default::default(),
            dreame_run_lease: Default::default(),
            shortcut_control: Default::default(),
            manual_control: Default::default(),
            dreame_boot: Uuid::new_v4(),
            shortcut_reads: tokio::sync::Semaphore::new(2),
            drive: Default::default(),
            receipts: Default::default(),
            voice_attempt: Default::default(),
            stop: watch::channel(0).0,
            map_updates: watch::channel(0).0,
            map_views: Default::default(),
            coordination_binding: Default::default(),
            shutdown: watch::channel(false).0,
            startup: OnceLock::new(),
        })
    }

    fn device_gate(&self, id: Uuid) -> Arc<tokio::sync::Mutex<()>> {
        let mut gates = self.device_gates.lock().unwrap();
        gates.retain(|_, gate| gate.strong_count() != 0);
        if let Some(gate) = gates.get(&id).and_then(Weak::upgrade) {
            return gate;
        }
        let gate = Arc::new(tokio::sync::Mutex::new(()));
        gates.insert(id, Arc::downgrade(&gate));
        gate
    }

    fn device_runtime(&self, id: Uuid) -> App {
        let mut runtime = Self::new(
            self.addr.clone(),
            self.web_dir.clone(),
            self.data_dir.clone(),
        );
        let bridge = Arc::get_mut(&mut runtime).expect("new device runtime is not shared");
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
        runtime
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
            .unwrap()
            .snapshot
            .clone()
    }

    fn update(&self, epoch: u64, change: impl FnOnce(&mut Live)) -> bool {
        let mut live = self.live.write().unwrap();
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
        let mut live = self.live.write().unwrap();
        *self.dreame_run_lease.lock().unwrap() = None;
        if let Some(device) = live.selected_device() {
            self.manual_control.cancel_pending(device);
        }
        live.epoch += 1;
        if snapshot["device"]["id"].is_string() {
            snapshot["runtimeGeneration"] = json!(self.runtime_generation(live.epoch));
        }
        live.geometry.clear();
        live.history.clear();
        live.obstacle_photos.clear();
        live.robot = None;
        live.telemetry = Default::default();
        self.publish.send_replace(Arc::new(snapshot.to_string()));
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
        return StatusCode::FORBIDDEN.into_response();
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
            return StatusCode::UNAUTHORIZED.into_response();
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
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    if let Err(rejection) = runtime_router::validate_scope(&app, &req) {
        return rejection.into_response();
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
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_str(&policy).expect("validated local frame policy"),
    );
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
            .unwrap()
            .get(&device)
            .map(|entry| entry.bridge.live.read().unwrap().snapshot.clone())
            .unwrap_or_else(|| empty("selectDevice"))
    } else {
        app.visible_snapshot()
    };
    snapshot["coordinationArmed"] = json!(
        snapshot["device"]["id"]
            .as_str()
            .and_then(|id| id.parse::<Uuid>().ok())
            .is_some_and(|device| exclusion_run::coordination_armed(&app.data_dir, device))
    );
    let mut response = Json(
        json!({ "csrf": app.csrf, "devices": snapshot["devices"], "snapshot": snapshot,
            "engineVersion": env!("CARGO_PKG_VERSION"), "apiVersion": 1, "deviceRouting": true }),
    )
    .into_response();
    let cookie = format!(
        "dreame_local={}; HttpOnly; SameSite=Strict; Path=/api/v1",
        app.cookie
    );
    response
        .headers_mut()
        .insert(header::SET_COOKIE, HeaderValue::from_str(&cookie).unwrap());
    response
}

async fn events(State(app): State<App>) -> impl IntoResponse {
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
        (app, selected, receiver, heartbeat, shutdown, true),
        |(app, mut selected, mut receiver, mut heartbeat, mut shutdown, initial)| async move {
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
                (app, selected, receiver, heartbeat, shutdown, false),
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
    let live = app.live.read().unwrap();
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
    if app.live.read().unwrap().epoch != epoch {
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
    if app.live.read().unwrap().epoch != epoch {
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
    let live = app.live.read().unwrap();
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
    let mut live = app.live.write().unwrap();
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
        let live = app.live.read().unwrap();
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
    if app.live.read().unwrap().epoch != epoch {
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
        Ok(Ok(bytes)) => Response::builder()
            .header(header::CONTENT_TYPE, media)
            .header(header::CACHE_CONTROL, cache)
            .body(Body::from(bytes))
            .unwrap(),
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

fn routes(app: App) -> Router {
    let root_router = device_routes(app.clone());
    Router::new()
        .fallback(runtime_router::dispatch)
        .with_state(DispatchState {
            root: app,
            root_router,
        })
}

fn device_routes(app: App) -> Router {
    Router::new()
        .route("/health", get(|State(app): State<App>| async move { Json(json!({
            "service": "dreame-bridge", "version": env!("CARGO_PKG_VERSION"), "apiVersion": 1,
            "processId": std::process::id(), "supervised": supervised(&app),
            "localReady": true, "deviceConnection": app.visible_snapshot()["connection"],
            "startup": app.startup.get()
        })) }))
        .route("/api/v1/session", get(session))
        .route("/api/v1/events", get(events))
        .route("/api/v1/login", post(account::login))
        .route("/api/v1/logout", post(account::logout))
        .route("/api/v1/device", post(account::select_device))
        .route("/api/v1/maps/{id}", get(map_api::get_map))
        .route("/api/v1/maps/{id}/profiles", get(map_api::get_room_profiles))
        .route("/api/v1/devices/{device}/maps/{id}/view", get(map_api::get_view).post(map_api::save_view))
        .route("/api/v1/devices/{device}/maps/{id}/shortcuts", get(map_api::get_shortcuts).post(map_api::save_shortcuts))
        .route("/api/v1/devices/{device}/maps/{id}/exclusion-plans", get(living_kitchen::get).post(living_kitchen::change))
        .route("/internal/dreame/replica/{device}/{id}", get(living_kitchen::replica_get)
            .put(living_kitchen::replica_replace).layer(DefaultBodyLimit::max(128 * 1024)))
        .route("/internal/dreame/pass-presets/{device}/{id}", get(pass_presets::replica_get)
            .put(pass_presets::replica_put).layer(DefaultBodyLimit::max(128 * 1024)))
        .route("/internal/dreame/run-arm/{device}", post(exclusion_run::arm_coordinated))
        .route("/internal/dreame/run-disarm/{device}", post(exclusion_run::disarm_coordinated))
        .route("/internal/dreame/run-lease/{device}", post(exclusion_run::grant_coordinated))
        .route("/internal/dreame/run-stage/{device}/{id}", get(exclusion_run::read_coordinated)
            .post(exclusion_run::start_coordinated).layer(DefaultBodyLimit::max(32 * 1024)))
        .route("/internal/dreame/run-commit/{device}/{id}", post(exclusion_run::commit_coordinated).layer(DefaultBodyLimit::max(32 * 1024)))
        .route("/internal/dreame/run-readiness/{device}/{id}", get(exclusion_run::readiness))
        .route("/internal/dreame/run-manual/{device}", get(manual_control::pending).post(manual_control::decide))
        .route("/internal/dreame/run-manual-wait/{device}", get(manual_control::wait_pending))
        .route("/internal/dreame/run-manual-completion/{device}", get(manual_control::completed).post(manual_control::acknowledge))
        .route("/internal/dreame/run-control/{device}/{id}", post(exclusion_run::remote_control))
        .route("/internal/dreame/run-classify/{device}/{id}", post(exclusion_run::classify_coordinated).layer(DefaultBodyLimit::max(32 * 1024)))
        .route("/internal/dreame/run-cleanup/{device}/{id}", post(exclusion_run::cleanup_coordinated).layer(DefaultBodyLimit::max(32 * 1024)))
        .route("/internal/dreame/run-reconcile-closed/{device}/{id}", post(exclusion_run::reconcile_closed_run))
        .route("/internal/dreame/run-proof/{device}/{run}/{proof}", get(exclusion_run::verify_coordinated))
        .route("/internal/dreame/run-observe-stage/{device}/{id}", post(exclusion_run::observe_coordinated_stage).layer(DefaultBodyLimit::max(32 * 1024)))
        .route("/internal/dreame/run-identity/{device}/{run}", get(exclusion_run::coordinated_identity))
        .route("/internal/dreame/run-projection/{device}", post(exclusion_run::project_run))
        .route("/internal/dreame/run-stop/{device}/{id}/{run}/{stage}", post(exclusion_run::stop_coordinated))
        .route("/internal/dreame/run-backup-stop/{device}/{id}", post(exclusion_run::backup_stop).layer(DefaultBodyLimit::max(32 * 1024)))
        .route("/api/v1/devices/{device}/maps/{id}/pass-presets", get(pass_presets::list).post(pass_presets::change))
        .route("/api/v1/devices/{device}/maps/{id}/exclusion-run", get(exclusion_run::status).post(exclusion_run::start))
        .route("/api/v1/devices/{device}/native-shortcuts", get(native_shortcuts::list).post(native_shortcuts::editor::save).layer(DefaultBodyLimit::max(64 * 1024)))
        .route("/api/v1/devices/{device}/native-shortcuts/{id}", get(native_shortcuts::detail))
        .route("/api/v1/history", get(history_api::get_history))
        .route("/api/v1/history/{id}/map", get(history_api::get_history_map))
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
        .route("/api/v1/commands", get(command_api::recent_receipts).post(command_api::issue))
        .route("/api/v1/commands/{id}", get(command_api::command_receipt).post(command_api::review_receipt))
        .route("/api/v1/devices/{device}/voice", get(voice::status))
        .route("/api/v1/devices/{device}/voice/official", post(voice::official))
        .route("/api/v1/devices/{device}/voice/custom", post(voice::custom).layer(DefaultBodyLimit::max(voice::MAX_UPLOAD)))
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
    let exe_dir = std::env::current_exe()?.parent().unwrap().to_path_buf();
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
    let shutdown = {
        let app = Arc::clone(&app);
        async move {
            if let Some(path) = std::env::var_os("HOMEHUB_STOP_FILE").map(PathBuf::from) {
                while !path.is_file() {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                }
                app.shutdown.send_replace(true);
            } else {
                std::future::pending::<()>().await;
            }
        }
    };
    if std::env::var("HOMEHUB_PREFLIGHT").as_deref() == Ok("1") {
        let _ = app.startup.set(timings());
        let preflight = Router::new().route("/health", get(|State(app): State<App>| async move {
            Json(json!({
                "service": "dreame-bridge", "version": env!("CARGO_PKG_VERSION"),
                "processId": std::process::id(), "preflight": true, "localReady": true, "startup": app.startup.get()
            }))
        })).with_state(app);
        axum::serve(listener, preflight)
            .with_graceful_shutdown(shutdown)
            .await?;
        return Ok(());
    }
    app.journal.prune();
    let _ = app.startup.set(timings());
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
    println!("Dreame Web Control available at http://{}", app.addr);
    let outcome = axum::serve(listener, routes(Arc::clone(&app)))
        .with_graceful_shutdown(shutdown)
        .await;
    app.drive.drain().await;
    restore.abort();
    maintenance.abort();
    let _ = tokio::join!(restore, maintenance);
    app.account.lock().await.shutdown(&app).await;
    outcome?;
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
mod tests {
    use super::*;
    use crate::account::switch_device;
    use crate::command_api::{CommandRequest, execute};
    use crate::device_runtime::update_freshness;
    use dreame_cloud::{CloudClient, CloudConfig, DeviceInfo, Region};
    use tower::ServiceExt;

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
        let empty =
            dnd_presentation(&json!({"deviceSettings":{"dndTaskEmptyRevision":"revision"}}));
        assert_eq!(empty["emptyTaskListAvailable"], true);
    }

    #[test]
    fn shared_presentation_assets_are_never_immutable() {
        assert_eq!(asset_cache_control("presentation.js"), "no-store");
        assert_eq!(asset_cache_control("presentation.css"), "no-store");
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
        let overrides = serde_json::from_value(json!({"passes":1,"wetness":22,"route":"quick","sweepPasses":2,"sweepRoute":"standard"})).unwrap();
        let snapshot =
            exclusion_run::coordinated_shortcut(&app, device, 1, "map", &saved, &overrides)
                .unwrap();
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
                    json!({"action":"rename","id":id,"expected":saved,"name":"Renamed"})
                        .to_string(),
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
        let dir =
            std::env::temp_dir().join(format!("dreame-exclusion-capability-{}", Uuid::new_v4()));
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
                &first_runtime.dreame_boot,
                &previous.to_be_bytes()
            ))
        );
        assert_ne!(
            ready["engine"],
            json!(Uuid::new_v5(
                &second_runtime.dreame_boot,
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
                let response = tokio::time::timeout(
                    Duration::from_millis(500),
                    service.clone().oneshot(request),
                )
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
}
