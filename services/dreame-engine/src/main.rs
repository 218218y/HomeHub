#![allow(non_snake_case)]

mod commands;
mod device_settings;
mod journal;
mod maintenance;
mod maps;
mod recovery;
mod schedules;
mod vault;
mod views;

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use dreame::robot::ConnectionState;
use dreame::{Event, Robot, history};
use dreame_cloud::{CloudClient, CloudConfig, DeviceInfo, Region, TokenStore};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;
use uuid::Uuid;
use vault::Vault;

type App = Arc<Bridge>;
type Api<T> = Result<Json<T>, StatusCode>;

struct Bridge {
    addr: String,
    data_dir: PathBuf,
    web_dir: PathBuf,
    cookie: String,
    csrf: String,
    account: tokio::sync::Mutex<Account>,
    live: RwLock<Live>,
    publish: watch::Sender<Arc<String>>,
    commands: tokio::sync::Mutex<()>,
    receipts: Mutex<VecDeque<Recorded>>,
    journal: journal::Journal,
    stop: watch::Sender<u64>,
    map_updates: watch::Sender<u64>,
}

#[derive(Default)]
struct Account {
    vault: Option<Arc<Vault>>,
    client: Option<Arc<CloudClient>>,
    devices: Vec<(Uuid, DeviceInfo)>,
    worker: Option<tokio::task::JoinHandle<()>>,
    last_login: Option<Instant>,
}

struct Live {
    epoch: u64,
    snapshot: Value,
    geometry: HashMap<i64, Value>,
    robot: Option<Arc<Robot>>,
    history: HashMap<Uuid, history::Job>,
    obstacle_photos: HashMap<Uuid, dreame_map::obstacle::PhotoRef>,
}

impl Live {
    fn selected_device(&self) -> Option<Uuid> {
        self.snapshot["device"]["id"].as_str()?.parse().ok()
    }
}

#[derive(Clone, Copy, Serialize)]
struct Receipt {
    id: Uuid,
    status: commands::Outcome,
}

struct Recorded {
    id: Uuid,
    device_id: Uuid,
    interrupt: bool,
    command: commands::Request,
    receipt: Option<Result<Receipt, StatusCode>>,
    time: Instant,
}

struct ScopedJob(tokio::task::JoinHandle<()>);

impl Drop for ScopedJob {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl Bridge {
    fn new(addr: String, web_dir: PathBuf, data_dir: PathBuf) -> App {
        let snapshot = empty("signedOut");
        let (publish, _) = watch::channel(Arc::new(snapshot.to_string()));
        Arc::new(Self {
            addr,
            journal: journal::Journal::new(&data_dir),
            data_dir,
            web_dir,
            cookie: Uuid::new_v4().to_string(),
            csrf: Uuid::new_v4().to_string(),
            account: Default::default(),
            live: RwLock::new(Live {
                epoch: 0,
                snapshot,
                geometry: HashMap::new(),
                robot: None,
                history: HashMap::new(),
                obstacle_photos: HashMap::new(),
            }),
            publish,
            commands: Default::default(),
            receipts: Default::default(),
            stop: watch::channel(0).0,
            map_updates: watch::channel(0).0,
        })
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

    fn reset(&self, snapshot: Value) -> u64 {
        let mut live = self.live.write().unwrap();
        live.epoch += 1;
        live.geometry.clear();
        live.history.clear();
        live.obstacle_photos.clear();
        live.robot = None;
        self.publish.send_replace(Arc::new(snapshot.to_string()));
        live.snapshot = snapshot;
        live.epoch
    }

    fn vault(&self) -> Arc<Vault> {
        Arc::new(Vault::new(self.data_dir.join("session.dpapi")))
    }
}

fn empty(connection: &str) -> Value {
    json!({
        "connection": connection, "phase": "unknown", "modes": [],
        "suctionLevels": [], "routes": [], "maps": [], "station": [], "consumables": [],
        "devices": [], "freshness": {"http": "unknown", "mqtt": "unknown"},
    })
}

fn device(id: Uuid, d: &DeviceInfo) -> Value {
    json!({ "id": id, "name": d.name, "model": d.model, "firmware": d.firmware })
}

fn devices(account: &Account) -> Vec<Value> {
    account
        .devices
        .iter()
        .map(|(id, info)| device(*id, info))
        .collect()
}

fn account_snapshot(connection: &str, account: &Account) -> Value {
    let mut snapshot = empty(connection);
    snapshot["devices"] = json!(devices(account));
    snapshot
}

fn register(
    account: &mut Account,
    client: Arc<CloudClient>,
    found: Vec<DeviceInfo>,
    vault: Arc<Vault>,
) {
    account.client = Some(client);
    account.vault = Some(vault);
    let namespace = Uuid::from_u128(0xf9312d98_8988_43da_a394_ec51e2870251);
    account.devices = found
        .into_iter()
        .filter(DeviceInfo::is_vacuum)
        .map(|d| (Uuid::new_v5(&namespace, d.did.as_bytes()), d))
        .collect();
}

async fn begin_worker(app: &App, account: &mut Account, id: Uuid, info: DeviceInfo) {
    let mut snapshot = account_snapshot("connecting", account);
    snapshot["device"] = device(id, &info);
    let epoch = app.reset(snapshot);
    if let Some(worker) = account.worker.take() {
        worker.abort();
        let _ = worker.await;
    }
    let app = Arc::clone(app);
    let client = account.client.clone().expect("worker requires an account");
    account.worker = Some(tokio::spawn(async move {
        run_worker(&app, epoch, client, id, info).await
    }));
}

async fn restore(app: App) {
    let vault = app.vault();
    if vault.load().is_none() {
        return;
    }
    let epoch = {
        let account = app.account.lock().await;
        if account.client.is_some() || account.last_login.is_some() {
            return;
        }
        app.reset(empty("connecting"))
    };
    let mut attempt = 0_u32;
    let mut resumed_client = None;
    loop {
        let mut account = app.account.lock().await;
        if app.live.read().unwrap().epoch != epoch || account.client.is_some() {
            return;
        }
        let attempt_restore = async {
            if resumed_client.is_none() {
                resumed_client = Some(Arc::new(
                    CloudClient::from_store(config(vault.clone())).await?,
                ));
            }
            let client = resumed_client.as_ref().unwrap();
            Ok::<_, dreame_cloud::Error>((client.clone(), client.list_devices().await?))
        };
        let (client, found) =
            match tokio::time::timeout(Duration::from_secs(25), attempt_restore).await {
                Ok(Ok(found)) => found,
                failure => {
                    let reason = match failure {
                        Ok(Err(error)) => recovery::failure(&error),
                        _ => "network",
                    };
                    if reason == "authorization" {
                        app.update(epoch, |live| {
                            live.snapshot["connection"] = json!("reauthRequired")
                        });
                        return;
                    }
                    let entropy = Uuid::new_v4().as_u128() as u16;
                    let delay = recovery::delay(attempt, entropy);
                    attempt = attempt.saturating_add(1);
                    app.update(epoch, |live| {
                    live.snapshot["connection"] = json!("reconnecting");
                    live.snapshot["recovery"] = json!({
                        "reason": reason, "nextAttemptAt": timestamp() + delay.as_millis() as u64
                    });
                });
                    drop(account);
                    tokio::time::sleep(delay).await;
                    continue;
                }
            };
        register(&mut account, client, found, vault.clone());
        let previous = std::fs::read_to_string(app.data_dir.join("device"))
            .ok()
            .and_then(|id| id.parse::<Uuid>().ok());
        if let Some((id, info)) = account
            .devices
            .iter()
            .find(|(id, _)| previous == Some(*id))
            .cloned()
        {
            begin_worker(&app, &mut account, id, info).await;
        } else {
            app.reset(account_snapshot("selectDevice", &account));
        }
        return;
    }
}

fn config(vault: Arc<Vault>) -> CloudConfig {
    CloudConfig {
        timeout: Duration::from_secs(8),
        ..CloudConfig::default()
    }
    .with_token_store(vault)
}

async fn run_worker(app: &App, epoch: u64, client: Arc<CloudClient>, id: Uuid, info: DeviceInfo) {
    let mut robot = Robot::cloud(client.clone(), info.clone());
    let discovery =
        tokio::time::timeout(Duration::from_secs(35), robot.discover(&Default::default())).await;
    let mut reachable = matches!(discovery, Ok(Ok(_)));
    let mut robot = Arc::new(robot);
    if let Ok(status) = refresh_robot(&robot).await {
        reachable = status.state.is_some();
        publish_status(app, epoch, &robot, &status, Some("http"));
    }
    app.update(epoch, |live| {
        live.robot = Some(robot.clone());
        live.snapshot["device"] = device(id, &robot.cloud_link().device);
        live.snapshot["connection"] = json!(if reachable { "online" } else { "stale" });
        live.snapshot["freshness"]["capabilities"] = json!(robot.capabilities().is_some());
    });
    // Map downloads have their own cadence, so they never block MQTT event consumption.
    let (floor_sender, mut floor_receiver) = tokio::sync::mpsc::channel(1);
    let (progress_sender, mut progress_receiver) = tokio::sync::mpsc::channel(1);
    let mut maps_tick = tokio::time::interval(Duration::from_secs(120));
    maps_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut progress_tick = tokio::time::interval(Duration::from_secs(20));
    progress_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut refresh_tick = tokio::time::interval(Duration::from_secs(45));
    refresh_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    refresh_tick.tick().await;
    let mut version = maps::map_version(&robot);
    let mut tracker = maps::LiveMap::new(version);
    let mut active_id = None;
    let mut last_frame: Option<Instant> = None;
    let mut cleaning_job = false;
    let mut job_generation = 0;
    let mut pending_map: Option<ScopedJob> = None;
    let mut pending_progress: Option<ScopedJob> = None;
    let mut pending_status: Option<ScopedJob> = None;
    let mut pending_discovery: Option<ScopedJob> = None;
    let (discovery_tx, mut discovery_rx) = tokio::sync::mpsc::channel(1);
    let mut next_discovery = Instant::now() + Duration::from_secs(90);
    let mut last_floor_read: Option<Instant> = None;
    let mut requested_maps = app.map_updates.subscribe();
    let mut map_refresh_pending = false;
    let mut events = robot.events().ok();
    loop {
        let current_job = {
            let live = app.live.read().unwrap();
            if live.epoch != epoch || live.snapshot["connection"] == "reauthRequired" {
                break;
            }
            live.snapshot["cleaningJob"].as_bool().unwrap_or(false)
        };
        if current_job && !cleaning_job {
            job_generation += 1;
            tracker = maps::LiveMap::new(version);
            last_frame = None;
            pending_progress = None;
            app.update(epoch, |live| {
                if let Some(overlay) = live.snapshot["live"].as_object_mut() {
                    overlay.remove("path");
                    overlay.remove("coverage");
                    overlay.insert("activeRooms".into(), json!([]));
                }
            });
            progress_tick.reset_immediately();
        }
        cleaning_job = current_job;
        tokio::select! {
            Ok(()) = requested_maps.changed() => {
                map_refresh_pending = true;
                maps_tick.reset_immediately();
            }
            _ = maps_tick.tick() => {
                if pending_map.as_ref().is_none_or(|job| job.0.is_finished()) {
                    map_refresh_pending = false;
                    last_floor_read = Some(Instant::now());
                    let robot = Arc::clone(&robot);
                    let send = floor_sender.clone();
                    pending_map = Some(ScopedJob(tokio::spawn(async move {
                        if let Ok(floors) = maps::read_floors(&robot).await {
                            let _ = send.send(floors).await;
                        }
                    })));
                } else if map_refresh_pending {
                    maps_tick.reset_after(Duration::from_secs(1));
                }
            }
            _ = progress_tick.tick() => {
                if let Some(floor) = active_id.filter(|_| cleaning_job)
                    && pending_progress.as_ref().is_none_or(|job| job.0.is_finished())
                    && (tracker.needs_full_frame() || last_frame.is_none_or(|time| time.elapsed() > Duration::from_secs(45)))
                {
                    let robot = Arc::clone(&robot);
                    let send = progress_sender.clone();
                    let generation = job_generation;
                    pending_progress = Some(ScopedJob(tokio::spawn(async move {
                        if let Ok(Ok(frame)) = tokio::time::timeout(Duration::from_secs(14), maps::refresh_live_frame(&robot)).await {
                            let _ = send.send((floor, generation, frame)).await;
                        }
                    })));
                }
            }
            _ = refresh_tick.tick() => {
                let (mqtt, last_state) = {
                    let live = app.live.read().unwrap();
                    (live.snapshot["freshness"]["mqtt"] == "online",
                     live.snapshot["freshness"]["robotAt"].as_u64())
                };
                let seconds = match (cleaning_job, mqtt) {
                    (true, false) => 15,
                    (true, true) => 30,
                    (false, false) => 35,
                    (false, true) => 65,
                };
                refresh_tick.reset_after(Duration::from_secs(seconds));
                if events.is_none() { events = robot.events().ok(); }
                if robot.capabilities().is_none() && Instant::now() >= next_discovery
                    && last_state.is_some_and(|seen| timestamp().saturating_sub(seen) < 90_000)
                    && pending_discovery.as_ref().is_none_or(|job| job.0.is_finished())
                {
                    next_discovery = Instant::now() + Duration::from_secs(180);
                    let mut candidate = Robot::cloud(client.clone(), info.clone());
                    let send = discovery_tx.clone();
                    pending_discovery = Some(ScopedJob(tokio::spawn(async move {
                        if matches!(tokio::time::timeout(Duration::from_secs(35), candidate.discover(&Default::default())).await, Ok(Ok(_))) {
                            let _ = send.send(candidate).await;
                        }
                    })));
                }
                if pending_status.as_ref().is_none_or(|job| job.0.is_finished()) {
                    let robot = Arc::clone(&robot);
                    let app = Arc::clone(app);
                    pending_status = Some(ScopedJob(tokio::spawn(async move {
                        match refresh_robot(&robot).await {
                            Ok(status) => publish_status(&app, epoch, &robot, &status, Some("http")),
                            Err(error) => {
                                app.update(epoch, |live| {
                                    let failure = error.downcast_ref::<dreame_cloud::Error>().map(recovery::failure);
                                    let no_ack = matches!(error.downcast_ref::<dreame_cloud::Error>(), Some(dreame_cloud::Error::NoAck));
                                    live.snapshot["freshness"]["http"] = json!(if no_ack { "online" } else { failure.unwrap_or("cloud") });
                                    if no_ack { live.snapshot["freshness"]["httpAt"] = json!(timestamp()); }
                                    if failure == Some("authorization") {
                                        live.snapshot["connection"] = json!("reauthRequired");
                                    } else if live.snapshot["freshness"]["robotAt"].as_u64()
                                        .is_none_or(|seen| timestamp().saturating_sub(seen) > 90_000)
                                    {
                                        live.snapshot["connection"] = json!("stale");
                                    }
                                });
                            }
                        }
                    })));
                }
            }
            Some(candidate) = discovery_rx.recv() => {
                if let Ok(_gate) = app.commands.try_lock() {
                    let candidate = Arc::new(candidate);
                    let detected = maps::map_version(&candidate);
                    if detected != version {
                        version = detected;
                        tracker = maps::LiveMap::new(version);
                        last_frame = None;
                        pending_progress = None;
                        pending_map = None;
                        maps_tick.reset_immediately();
                    }
                    pending_status = None;
                    events = candidate.events().ok();
                    robot = candidate;
                    app.update(epoch, |live| {
                        live.robot = Some(robot.clone());
                        live.snapshot["freshness"]["capabilities"] = json!(true);
                        live.snapshot["freshness"]["mqtt"] = json!("unknown");
                    });
                    refresh_tick.reset_immediately();
                }
            }
            Some(floors) = floor_receiver.recv() => {
                let changed_floor = active_id != floors.active;
                if changed_floor {
                    tracker = maps::LiveMap::new(version);
                    last_frame = None;
                    pending_progress = None;
                    progress_tick.reset_immediately();
                }
                active_id = floors.active;
                let listing = maps::listing(&floors);
                let applied = active_id.zip(floors.current).is_some_and(|(id, frame)| tracker.push(id, frame, true));
                if applied { last_frame = Some(Instant::now()); }
                let current = active_id.and_then(|id| tracker.view(id));
                let mut changed = HashMap::new();
                {
                    let live = app.live.read().unwrap();
                    for (floor, item) in floors.entries.into_iter().zip(&listing) {
                        if let Some(saved) = live.geometry.get(&floor.id).filter(|saved| {
                            saved["revision"] == item["revision"] && saved["name"] == item["name"] && saved["rotation"] == floor.map.rotation
                        }) {
                            changed.insert(floor.id, saved.clone());
                        } else {
                            changed.insert(floor.id, maps::geometry(floor));
                        }
                    }
                }
                if !app.update(epoch, |live| {
                    live.geometry = changed;
                    live.snapshot["maps"] = json!(listing);
                    live.snapshot["freshness"]["geometryAt"] = json!(timestamp());
                    let id = active_id.map(|n| n.to_string());
                    if changed_floor || applied {
                        live.snapshot["live"] = json!(current);
                        live.snapshot["freshness"]["progressAt"] = if applied { json!(timestamp()) } else { Value::Null };
                    }
                    live.snapshot["activeMap"] = json!(id);
                }) { break }
            }
            Some((floor, generation, frame)) = progress_receiver.recv() => {
                if generation == job_generation && active_id == Some(floor) && tracker.push(floor, frame, true) {
                    last_frame = Some(Instant::now());
                    app.update(epoch, |live| {
                        live.snapshot["live"] = json!(tracker.view(floor));
                        live.snapshot["freshness"]["progressAt"] = json!(timestamp());
                    });
                }
            }
            event = next_event(&mut events) => match event {
                Some(Event::Status { status, .. }) => publish_status(app, epoch, &robot, &status, Some("mqtt")),
                Some(Event::MapFrame(frame)) => {
                    if frame.trailer.curid.as_ref().is_some_and(|id| Some(id.value) != active_id)
                        && last_floor_read.is_none_or(|time| time.elapsed() > Duration::from_secs(12))
                    {
                        maps_tick.reset_immediately();
                    }
                    if let Some(id) = active_id && tracker.push(id, *frame, false) {
                        last_frame = Some(Instant::now());
                        app.update(epoch, |live| {
                            live.snapshot["live"] = json!(tracker.view(id));
                            live.snapshot["freshness"]["progressAt"] = json!(timestamp());
                        });
                    }
                }
                Some(Event::Connection(ConnectionState::Connected)) => {
                    app.update(epoch, |live| live.snapshot["freshness"]["mqtt"] = json!("online"));
                    refresh_tick.reset_immediately();
                }
                Some(Event::Connection(ConnectionState::Waiting { .. } | ConnectionState::Stopped)) => {
                    app.update(epoch, |live| live.snapshot["freshness"]["mqtt"] = json!("reconnecting"));
                }
                None => {
                    events = None;
                    app.update(epoch, |live| live.snapshot["freshness"]["mqtt"] = json!("offline"));
                }
                _ => {}
            },
        }
    }
}

async fn refresh_robot(robot: &Robot) -> anyhow::Result<dreame_model::Status> {
    let status = robot.refresh().await?;
    if device_settings::auto_empty_frequency(&status).is_none()
        && robot.has(dreame_model::Feature::AutoEmptyBase) == Some(true)
        && let Ok(Ok(updated)) = tokio::time::timeout(
            Duration::from_secs(2),
            robot.read(&[device_settings::AUTO_EMPTY_FREQUENCY]),
        )
        .await
    {
        return Ok(updated);
    }
    Ok(status)
}

async fn next_event(events: &mut Option<dreame::Events>) -> Option<Event> {
    match events {
        Some(events) => events.next().await,
        None => std::future::pending().await,
    }
}

fn publish_status(
    app: &Bridge,
    epoch: u64,
    robot: &Robot,
    status: &dreame_model::Status,
    source: Option<&'static str>,
) {
    let fields = commands::snapshot(robot, status);
    app.update(epoch, |live| {
        if let (Some(target), Value::Object(fields)) = (live.snapshot.as_object_mut(), fields) {
            target.extend(fields);
        }
        if let Some(source) = source {
            live.snapshot["freshness"][source] = json!("online");
            let seen = if source == "http" { "httpAt" } else { "mqttAt" };
            live.snapshot["freshness"][seen] = json!(timestamp());
            if status.state.is_some() && live.snapshot["connection"] != "reauthRequired" {
                live.snapshot["freshness"]["robotAt"] = json!(timestamp());
                live.snapshot["connection"] = json!("online");
            }
        }
    });
}

fn timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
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
    if req.uri().path().starts_with("/api/") && req.uri().path() != "/api/v1/session" {
        let authenticated = header_str(headers, header::COOKIE).is_some_and(|cookies| {
            let expected = format!("dreame_local={}", app.cookie);
            cookies.split(';').any(|cookie| cookie.trim() == expected)
        });
        if !authenticated {
            return StatusCode::UNAUTHORIZED.into_response();
        }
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
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(
        "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'; style-src 'self'",
    ));
    headers
        .entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    response
}

fn header_str(headers: &HeaderMap, key: axum::http::HeaderName) -> Option<&str> {
    headers.get(key).and_then(|value| value.to_str().ok())
}

async fn session(State(app): State<App>) -> Response {
    let snapshot = app.live.read().unwrap().snapshot.clone();
    let mut response = Json(
        json!({ "csrf": app.csrf, "devices": snapshot["devices"], "snapshot": snapshot,
            "engineVersion": env!("CARGO_PKG_VERSION"), "apiVersion": 1 }),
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
    let receiver = app.publish.subscribe();
    let stream =
        futures_util::stream::unfold((receiver, true), |(mut receiver, initial)| async move {
            if !initial && receiver.changed().await.is_err() {
                return None;
            }
            let data = receiver.borrow_and_update().clone();
            Some((
                Ok::<_, Infallible>(SseEvent::default().data(data.as_str())),
                (receiver, false),
            ))
        });
    Sse::new(stream).keep_alive(KeepAlive::default().interval(Duration::from_secs(12)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Credentials {
    email: String,
    password: String,
    region: String,
}

async fn login(State(app): State<App>, Json(input): Json<Credentials>) -> Api<Vec<Value>> {
    let email = input.email.trim();
    if email.is_empty()
        || email.len() > 254
        || !email.contains('@')
        || input.password.is_empty()
        || input.password.len() > 256
        || !["", "eu", "us", "sg", "cn", "ru", "kr", "by"].contains(&input.region.as_str())
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut account = app.account.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    if account.client.is_some()
        && app.live.read().unwrap().snapshot["connection"] != "reauthRequired"
    {
        return Err(StatusCode::CONFLICT);
    }
    if account
        .last_login
        .is_some_and(|last| last.elapsed() < Duration::from_secs(4))
    {
        return Err(StatusCode::TOO_MANY_REQUESTS);
    }
    account.last_login = Some(Instant::now());
    let vault = app.vault();
    let regions: Vec<_> = (!input.region.is_empty())
        .then(|| Region::parse(&input.region))
        .into_iter()
        .collect();
    let client = Arc::new(
        CloudClient::login_any_with(config(vault.clone()), &regions, email, &input.password)
            .await
            .map_err(|_| StatusCode::UNAUTHORIZED)?,
    );
    match client.list_devices().await {
        Ok(found) => {
            register(&mut account, client, found, vault);
            if account.devices.is_empty() {
                account.client = None;
                if let Some(vault) = account.vault.take() {
                    let _ = vault.disable();
                }
                app.reset(empty("signedOut"));
            } else {
                app.reset(account_snapshot("selectDevice", &account));
            }
            Ok(Json(devices(&account)))
        }
        Err(_) => {
            let _ = vault.disable();
            Err(StatusCode::BAD_GATEWAY)
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    id: Uuid,
}

async fn select_device(State(app): State<App>, Json(selection): Json<Selection>) -> Api<Value> {
    tokio::spawn(async move { switch_device(&app, selection.id).await })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
}

async fn switch_device(app: &App, target: Uuid) -> Api<Value> {
    let mut account = app.account.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let _command = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let (id, info) = account
        .devices
        .iter()
        .find(|(id, _)| *id == target)
        .cloned()
        .ok_or(StatusCode::NOT_FOUND)?;
    if account
        .worker
        .as_ref()
        .is_some_and(|job| !job.is_finished())
    {
        let live = app.live.read().unwrap();
        if live.selected_device() == Some(id) {
            return Ok(Json(live.snapshot.clone()));
        }
    }
    persist_device(&app.data_dir, id).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    begin_worker(app, &mut account, id, info).await;
    Ok(Json(app.live.read().unwrap().snapshot.clone()))
}

fn persist_device(dir: &std::path::Path, id: Uuid) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let draft = dir.join(format!("device-{}.pending", Uuid::new_v4()));
    let result = std::fs::write(&draft, id.to_string())
        .and_then(|()| std::fs::rename(&draft, dir.join("device")));
    if result.is_err() {
        let _ = std::fs::remove_file(draft);
    }
    result
}

async fn logout(State(app): State<App>) -> Api<Value> {
    let mut account = app.account.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let _command = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    account
        .vault
        .as_ref()
        .cloned()
        .unwrap_or_else(|| app.vault())
        .disable()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if let Some(worker) = account.worker.take() {
        worker.abort();
    }
    *account = Account::default();
    let _ = std::fs::remove_file(app.data_dir.join("device"));
    app.receipts.lock().unwrap().clear();
    app.reset(empty("signedOut"));
    Ok(Json(json!({ "disconnected": true })))
}

async fn get_map(State(app): State<App>, Path(id): Path<i64>) -> Api<Value> {
    app.live
        .read()
        .unwrap()
        .geometry
        .get(&id)
        .cloned()
        .map(Json)
        .ok_or(StatusCode::NOT_FOUND)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfileQuery {
    device_id: Uuid,
    revision: String,
}

async fn get_room_profiles(
    State(app): State<App>,
    Path(id): Path<i64>,
    Query(query): Query<ProfileQuery>,
) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    {
        let live = app.live.read().unwrap();
        if live.epoch != epoch
            || live.selected_device() != Some(query.device_id)
            || live.snapshot["activeMap"].as_str() != Some(id.to_string().as_str())
            || live
                .geometry
                .get(&id)
                .and_then(|map| map["revision"].as_str())
                != Some(&query.revision)
        {
            return Err(StatusCode::CONFLICT);
        }
    }
    let profiles = tokio::time::timeout(
        Duration::from_secs(12),
        maps::room_profiles(&robot, id, &query.revision),
    )
    .await
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
    .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().unwrap().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    Ok(Json(profiles))
}

fn known_view(app: &App, device: Uuid, id: i64) -> Result<(), StatusCode> {
    let live = app.live.read().unwrap();
    if live.selected_device() != Some(device) || !live.geometry.contains_key(&id) {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(())
}

async fn get_view(
    State(app): State<App>,
    Path((device, id)): Path<(Uuid, i64)>,
) -> Api<Option<views::View>> {
    known_view(&app, device, id)?;
    views::read(&app.data_dir, device, id)
        .map(Json)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

async fn save_view(
    State(app): State<App>,
    Path((device, id)): Path<(Uuid, i64)>,
    Json(view): Json<views::View>,
) -> Api<views::View> {
    known_view(&app, device, id)?;
    if !view.valid() {
        return Err(StatusCode::BAD_REQUEST);
    }
    views::save(&app.data_dir, device, id, &view).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(view))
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
        "rawCleanTank": live.robot.as_ref().and_then(|robot| robot.status().station.clean_water_tank.map(|value| value.code())),
        "rawFaultCode": live.robot.as_ref().and_then(|robot| robot.status().error.map(|code| code.code())),
        "faults": status["faults"],
        "routeProbe": live.robot.as_ref().map(|robot| commands::route_probe(&robot.status())),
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
    let cached = cached
        .ok()
        .and_then(Result::ok)
        .and_then(|values| {
            values
                .into_iter()
                .find(|property| property.id == vendor_property)
        })
        .map(|property| property.value.to_json());
    let reply = match reply {
        Ok(Ok(reply)) => reply,
        _ if cached.is_some() => Value::Null,
        Ok(Err(_)) => return Err(StatusCode::BAD_GATEWAY),
        Err(_) => return Err(StatusCode::GATEWAY_TIMEOUT),
    };
    let mut summary = camera_diagnostic_summary(&reply, cached.as_ref());
    summary["model"] = json!(link.device.model);
    summary["firmware"] = json!(link.device.firmware);
    if summary["provider"].is_null() && link.device.model == "dreame.vacuum.r2253w" {
        summary["candidateProvider"] = json!("alibaba");
    }
    Ok(Json(summary))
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
    })
}

async fn get_history(State(app): State<App>) -> Api<Vec<Value>> {
    let (robot, epoch) = {
        let live = app.live.read().unwrap();
        (live.robot.clone().ok_or(StatusCode::CONFLICT)?, live.epoch)
    };
    let jobs = history::jobs(robot.cloud_link(), 40)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let mut live = app.live.write().unwrap();
    if live.epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    let mut latest = HashMap::new();
    let records = jobs.into_iter().map(|job| {
        let id = live.history.iter().find(|(id, other)| !latest.contains_key(*id) && *other == &job)
            .map_or_else(Uuid::new_v4, |(id, _)| *id);
        let outcome = match history::outcome(&job.record) {
            "completed" => "complete",
            "failed" => "error",
            _ => "interrupted",
        };
        let record = json!({ "id": id, "started": job.started(), "minutes": job.record.cleaning_time_min,
            "area": job.record.cleaned_area_m2, "outcome": outcome });
        latest.insert(id, job);
        record
    }).collect();
    // Keep an older list usable in another open tab when a new job finishes.
    if live.history.len() + latest.len() > 160 {
        live.history.retain(|id, _| latest.contains_key(id));
    }
    live.history.extend(latest);
    Ok(Json(records))
}

async fn get_history_map(State(app): State<App>, Path(id): Path<Uuid>) -> Api<Value> {
    let (robot, job, epoch) = {
        let live = app.live.read().unwrap();
        (
            live.robot.clone().ok_or(StatusCode::CONFLICT)?,
            live.history
                .get(&id)
                .cloned()
                .ok_or(StatusCode::NOT_FOUND)?,
            live.epoch,
        )
    };
    let name = job.started().map(history::utc).unwrap_or_default();
    let map = maps::historical_map(&robot, &job)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().unwrap().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    Ok(Json(map.map_or(Value::Null, |map| {
        let path = maps::path_svg(&map.path);
        let coverage = maps::coverage(&map.path);
        let floor = maps::Floor {
            id: i64::from(map.map_id),
            name,
            map,
        };
        json!({ "map": maps::geometry(floor), "path": path, "coverage": coverage })
    })))
}

async fn get_schedules(State(app): State<App>) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    let items = schedules::read(&robot)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().unwrap().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    Ok(Json(items.map_or_else(
        || json!({"supported": false, "items": []}),
        |list| {
            let mut value = list.value();
            value["supported"] = json!(true);
            value
        },
    )))
}

fn robot_context(app: &App) -> Result<(Arc<Robot>, u64), StatusCode> {
    let live = app.live.read().unwrap();
    if live.snapshot["connection"] != "online" {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    Ok((
        live.robot.clone().ok_or(StatusCode::SERVICE_UNAVAILABLE)?,
        live.epoch,
    ))
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum ScheduleChange {
    Add {
        device_id: Uuid,
        draft: schedules::Draft,
    },
    Toggle {
        device_id: Uuid,
        id: i64,
        enabled: bool,
    },
    Delete {
        device_id: Uuid,
        id: i64,
    },
}

async fn change_schedule(State(app): State<App>, Json(change): Json<ScheduleChange>) -> Api<Value> {
    tokio::spawn(async move {
        let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
        let (robot, epoch) = robot_context(&app)?;
        let id = match &change {
            ScheduleChange::Add { device_id, .. }
            | ScheduleChange::Toggle { device_id, .. }
            | ScheduleChange::Delete { device_id, .. } => *device_id,
        };
        if app.live.read().unwrap().selected_device() != Some(id) {
            return Err(StatusCode::CONFLICT);
        }
        let schedules = schedules::read(&robot)
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?
            .ok_or(StatusCode::UNPROCESSABLE_ENTITY)?;
        let invalid = StatusCode::UNPROCESSABLE_ENTITY;
        let mut added = None;
        let wire = match &change {
            ScheduleChange::Add { draft, .. } => {
                let live = app.live.read().unwrap();
                // The room format in 8.2 on wetness-level firmware addresses
                // segment ids on the current map.
                if !live.snapshot["wetness"].is_number()
                    || live.snapshot["activeMap"].as_str() != Some(&draft.floor)
                {
                    return Err(invalid);
                }
                let room_id = draft.floor.parse().map_err(|_| invalid)?;
                let rooms = live
                    .geometry
                    .get(&room_id)
                    .and_then(|map| map["rooms"].as_array())
                    .ok_or(invalid)?;
                let mut seen = std::collections::HashSet::new();
                if !draft.rooms.iter().all(|&id| {
                    seen.insert(id)
                        && rooms
                            .iter()
                            .any(|room| room["id"].as_u64() == Some(id.into()))
                }) {
                    return Err(invalid);
                }
                let slot = draft
                    .slot(schedules.next_id().ok_or(invalid)?)
                    .map_err(|_| invalid)?;
                let command = schedules.add(&slot);
                added = Some(slot);
                command
            }
            ScheduleChange::Toggle { id, enabled, .. } if schedules.has(*id) => {
                schedules.toggle(*id, *enabled)
            }
            ScheduleChange::Delete { id, .. } if schedules.has(*id) => schedules::delete(*id),
            _ => return Err(StatusCode::NOT_FOUND),
        };
        let sent = commands::send_once(&robot, &wire).await;
        if matches!(sent, Ok(Some(code)) if code != 0) {
            return Err(invalid);
        }
        for delay in [400, 1000, 1800] {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            if let Ok(Some(after)) = schedules::read(&robot).await {
                let verified = match &change {
                    ScheduleChange::Add { .. } => {
                        added.as_ref().is_some_and(|slot| after.matches(slot))
                    }
                    ScheduleChange::Toggle { id, enabled, .. } => {
                        after.enabled(*id) == Some(*enabled)
                    }
                    ScheduleChange::Delete { id, .. } => !after.has(*id),
                };
                if verified && app.live.read().unwrap().epoch == epoch {
                    return Ok(Json(after.value()));
                }
            }
        }
        Err(StatusCode::BAD_GATEWAY)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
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
    let namespace = Uuid::parse_str(&app.cookie).unwrap().as_u128() ^ u128::from(epoch);
    let namespace = Uuid::from_u128(namespace);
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
struct CommandRequest {
    id: Uuid,
    device_id: Uuid,
    issued_at: u64,
    #[serde(default)]
    interrupt: bool,
    command: commands::Request,
}

async fn issue(State(app): State<App>, Json(input): Json<CommandRequest>) -> Api<Receipt> {
    {
        let receipts = app.receipts.lock().unwrap();
        if let Some(entry) = receipts.iter().find(|item| item.id == input.id) {
            if entry.device_id != input.device_id
                || entry.command != input.command
                || entry.interrupt != input.interrupt
            {
                return Err(StatusCode::CONFLICT);
            }
            return entry.receipt.unwrap_or(Err(StatusCode::CONFLICT)).map(Json);
        }
    }
    if app
        .journal
        .get(input.id)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .is_some()
    {
        return Err(StatusCode::CONFLICT);
    }
    let guard = Arc::clone(&app);
    // Keep processing even if the initiating tab closed after the request was dispatched.
    tokio::spawn(async move { execute(&guard, input).await })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
}

async fn command_receipt(State(app): State<App>, Path(id): Path<Uuid>) -> Api<Value> {
    let device = app.live.read().unwrap().selected_device();
    let entry = app
        .journal
        .get(id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .filter(|entry| Some(entry.device_id) == device)
        .ok_or(StatusCode::NOT_FOUND)?;
    let status = if let Some(outcome) = entry.outcome {
        json!(outcome)
    } else if entry.rejected {
        json!("rejected")
    } else {
        let pending = app
            .receipts
            .lock()
            .unwrap()
            .iter()
            .any(|item| item.id == id && item.receipt.is_none());
        json!(if pending { "pending" } else { "unknown" })
    };
    Ok(Json(json!({ "id": id, "status": status })))
}

async fn execute(app: &App, input: CommandRequest) -> Api<Receipt> {
    if timestamp().abs_diff(input.issued_at) > 15_000 {
        return Err(StatusCode::REQUEST_TIMEOUT);
    }
    let stop = matches!(input.command, commands::Request::Stop);
    let stop_signal = app.stop.subscribe();
    let _gate = if stop {
        {
            let live = app.live.read().unwrap();
            if live.selected_device() != Some(input.device_id) {
                return Err(StatusCode::CONFLICT);
            }
            app.stop.send_modify(|count| *count += 1);
        }
        tokio::time::timeout(Duration::from_secs(13), app.commands.lock())
            .await
            .map_err(|_| StatusCode::CONFLICT)?
    } else {
        app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?
    };
    if timestamp().abs_diff(input.issued_at) > 15_000 {
        return Err(StatusCode::REQUEST_TIMEOUT);
    }
    let (robot, epoch) = {
        let live = app.live.read().unwrap();
        if live.snapshot["connection"] != "online" {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        if live.selected_device() != Some(input.device_id) {
            return Err(StatusCode::CONFLICT);
        }
        (
            live.robot.clone().ok_or(StatusCode::SERVICE_UNAVAILABLE)?,
            live.epoch,
        )
    };
    {
        let mut receipts = app.receipts.lock().unwrap();
        while receipts
            .front()
            .is_some_and(|item| item.time.elapsed() >= Duration::from_secs(120))
        {
            receipts.pop_front();
        }
        if let Some(entry) = receipts.iter().find(|item| item.id == input.id) {
            if entry.device_id != input.device_id
                || entry.command != input.command
                || entry.interrupt != input.interrupt
            {
                return Err(StatusCode::CONFLICT);
            }
            return entry.receipt.unwrap_or(Err(StatusCode::CONFLICT)).map(Json);
        }
        if receipts.len() >= 800 {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        if receipts
            .back()
            .is_some_and(|item| item.time.elapsed() < Duration::from_millis(400))
            && !stop
        {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        if receipts
            .iter()
            .rev()
            .take_while(|item| item.time.elapsed() < Duration::from_secs(7))
            .any(|item| {
                item.device_id == input.device_id
                    && item.command == input.command
                    && item.interrupt == input.interrupt
                    && item.receipt.is_some_and(|result| {
                        result.is_ok_and(|receipt| {
                            !matches!(receipt.status, commands::Outcome::StopUnconfirmed)
                        })
                    })
            })
        {
            return Err(StatusCode::CONFLICT);
        }
        app.journal
            .reserve(
                input.id,
                &journal::Entry {
                    device_id: input.device_id,
                    outcome: None,
                    rejected: false,
                },
            )
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::AlreadyExists {
                    StatusCode::CONFLICT
                } else {
                    StatusCode::SERVICE_UNAVAILABLE
                }
            })?;
        receipts.push_back(Recorded {
            id: input.id,
            device_id: input.device_id,
            interrupt: input.interrupt,
            command: input.command.clone(),
            receipt: None,
            time: Instant::now(),
        });
    }
    let receipt = commands::execute(&robot, &input.command, input.interrupt, stop_signal)
        .await
        .map(|status| Receipt {
            id: input.id,
            status,
        })
        .map_err(|_| StatusCode::UNPROCESSABLE_ENTITY);
    if app
        .journal
        .finish(
            input.id,
            &journal::Entry {
                device_id: input.device_id,
                outcome: receipt.ok().map(|receipt| receipt.status),
                rejected: receipt.is_err(),
            },
        )
        .is_err()
    {
        eprintln!("Could not update the command receipt");
    }
    if receipt.is_ok() && matches!(input.command, commands::Request::EditMap { .. }) {
        app.map_updates.send_modify(|n| *n += 1);
    }
    if let Some(entry) = app.receipts.lock().unwrap().back_mut() {
        entry.receipt = Some(receipt);
    }
    let updated_properties = match &input.command {
        commands::Request::Wetness { .. } => vec![commands::WETNESS],
        commands::Request::Mode { .. } | commands::Request::CleanGenius { .. } => {
            vec![commands::MODE, commands::ROUTE]
        }
        commands::Request::CleanGeniusMode { .. } => vec![commands::GENIUS_MODE, commands::ROUTE],
        commands::Request::Setting { setting } => vec![setting.property()],
        commands::Request::ResetConsumable { id } => {
            dreame_model::codec::consumables::Consumable::from_siid(*id)
                .map_or_else(Vec::new, |part| vec![part.percent_prop(), part.time_prop()])
        }
        _ => Vec::new(),
    };
    drop(_gate);
    let app = Arc::clone(app);
    tokio::spawn(async move {
        let read_after = async {
            if updated_properties.is_empty() {
                robot.refresh().await
            } else {
                robot.read(&updated_properties).await
            }
        };
        if let Ok(Ok(status)) = tokio::time::timeout(Duration::from_secs(3), read_after).await {
            publish_status(&app, epoch, &robot, &status, None);
        }
    });
    receipt.map(Json)
}

async fn web(State(app): State<App>, req: Request) -> Response {
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let path = req.uri().path();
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
            "public, max-age=31536000, immutable",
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

fn routes(app: App) -> Router {
    Router::new()
        .route("/health", get(|| async { Json(json!({
            "service": "dreame-bridge", "version": env!("CARGO_PKG_VERSION"), "apiVersion": 1
        })) }))
        .route("/api/v1/session", get(session))
        .route("/api/v1/events", get(events))
        .route("/api/v1/login", post(login))
        .route("/api/v1/logout", post(logout))
        .route("/api/v1/device", post(select_device))
        .route("/api/v1/maps/{id}", get(get_map))
        .route("/api/v1/maps/{id}/profiles", get(get_room_profiles))
        .route("/api/v1/devices/{device}/maps/{id}/view", get(get_view).post(save_view))
        .route("/api/v1/history", get(get_history))
        .route("/api/v1/history/{id}/map", get(get_history_map))
        .route(
            "/api/v1/schedules",
            get(get_schedules).post(change_schedule),
        )
        .route("/api/v1/obstacles", get(get_obstacle_photos))
        .route("/api/v1/obstacles/{id}/photo", get(get_obstacle_photo))
        .route("/api/v1/diagnostics", get(diagnostics))
        .route("/api/v1/diagnostics/camera", get(camera_diagnostics))
        .route("/api/v1/commands", post(issue))
        .route("/api/v1/commands/{id}", get(command_receipt))
        .fallback(web)
        .layer(DefaultBodyLimit::max(8192))
        .layer(middleware::from_fn_with_state(app.clone(), protected))
        .with_state(app)
}

#[cfg(test)]
mod tests {
    use super::*;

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
            })
        );
    }
    use tower::ServiceExt;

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
    async fn switches_saved_device_and_rejects_commands_for_the_previous_device() {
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
        let app = Bridge::new("127.0.0.1:38731".into(), PathBuf::new(), dir.clone());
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
        let previous = app.live.read().unwrap().epoch;
        assert_eq!(
            switch_device(&app, second).await.unwrap().0["device"]["id"],
            json!(second)
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("device")).unwrap(),
            second.to_string()
        );
        assert!(!app.update(previous, |_| panic!("old worker continued publishing")));
        let epoch = app.live.read().unwrap().epoch;
        app.update(epoch, |live| live.snapshot["connection"] = json!("online"));
        for command in [commands::Request::Start, commands::Request::Stop] {
            let result = execute(
                &app,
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
        assert_eq!(*app.stop.borrow(), 0);
        if let Some(worker) = app.account.lock().await.worker.take() {
            worker.abort();
            let _ = worker.await;
        }
        std::fs::remove_file(dir.join("device")).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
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
    anyhow::ensure!(
        web_dir.join("index.html").is_file(),
        "web assets are missing; run npm run build or specify DREAME_WEB_DIR"
    );
    let data_dir = std::env::var_os("DREAME_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(std::env::temp_dir)
                .join("DreameWebControl")
        });
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    let app = Bridge::new(listener.local_addr()?.to_string(), web_dir, data_dir);
    app.journal.prune();
    tokio::spawn(restore(Arc::clone(&app)));
    println!("Dreame Web Control available at http://{}", app.addr);
    axum::serve(listener, routes(app)).await?;
    Ok(())
}
