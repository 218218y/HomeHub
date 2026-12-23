use crate::{
    App, Bridge, Live, account::device, commands, device_settings, maps, recovery, telemetry,
    timestamp,
};
use dreame::robot::ConnectionState;
use dreame::{Event, Robot};
use dreame_cloud::{CachedProp, CloudClient, DeviceInfo, PropId};
use dreame_map::model::WorldPose;
use dreame_model::enums::ChargingStatus;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, atomic::Ordering};
use std::time::{Duration, Instant};
use uuid::Uuid;

// A fast read normally fetches the latest frame already reported to the cloud.
// If a cleaning robot stops publishing, a bounded full-map request can resync it.
fn visible_pose_read(
    cleaning: bool,
    moving: bool,
    steering: bool,
    frame_age: Option<Duration>,
    request_age: Option<Duration>,
) -> Option<bool> {
    if !(cleaning || moving) || frame_age.is_some_and(|age| age < Duration::from_secs(2)) {
        return None;
    }
    Some(
        cleaning
            && !steering
            && frame_age.is_none_or(|age| age >= Duration::from_secs(8))
            && request_age.is_none_or(|age| age >= Duration::from_secs(12)),
    )
}

struct ScopedJob(tokio::task::JoinHandle<()>);

impl Drop for ScopedJob {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(super) async fn run_worker(
    app: &App,
    epoch: u64,
    client: Arc<CloudClient>,
    id: Uuid,
    info: DeviceInfo,
) {
    let mut robot = Robot::cloud(client.clone(), info.clone());
    let _ =
        tokio::time::timeout(Duration::from_secs(35), robot.discover(&Default::default())).await;
    let mut robot = Arc::new(robot);
    let started = Instant::now();
    if let Ok(Ok((status, cache))) =
        tokio::time::timeout(Duration::from_secs(12), telemetry::read(&robot)).await
    {
        publish_status(
            app,
            epoch,
            &robot,
            &status,
            started,
            Observation::Http(cache),
        );
    }
    app.update(epoch, |live| {
        live.robot = Some(robot.clone());
        live.snapshot["device"] = device(id, &robot.cloud_link().device);
        live.snapshot["exclusionBusy"] =
            json!(crate::exclusion_run::controls_locked(&app.data_dir, id));
        crate::exclusion_run::project_authority(&app.data_dir, id, &mut live.snapshot);
        if live.snapshot["connection"] == "connecting" {
            live.snapshot["connection"] = json!("stale");
        }
        live.snapshot["freshness"]["capabilities"] = json!(robot.capabilities().is_some());
    });
    // Map downloads have their own cadence, so they never block MQTT event consumption.
    let (floor_sender, mut floor_receiver) = tokio::sync::mpsc::channel(1);
    let (progress_sender, mut progress_receiver) = tokio::sync::mpsc::channel(1);
    let mut maps_tick = tokio::time::interval(Duration::from_secs(120));
    maps_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut progress_tick = tokio::time::interval(Duration::from_secs(20));
    progress_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // The manual-drive view needs position updates outside a cleaning job.
    // Read only the existing cloud frame; never send request_map while steering.
    let mut drive_pose_tick = tokio::time::interval(Duration::from_secs(3));
    drive_pose_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut visible_pose_tick = tokio::time::interval(Duration::from_secs(2));
    visible_pose_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut last_full_request: Option<Instant> = None;
    let mut refresh_tick = tokio::time::interval(Duration::from_secs(45));
    refresh_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    refresh_tick.tick().await;
    let mut freshness_tick = tokio::time::interval(Duration::from_secs(5));
    freshness_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut version = maps::map_version(&robot);
    let mut tracker = maps::LiveMap::new(version);
    let mut active_id = None;
    let mut active_authority = None;
    let mut floor_generation = 0;
    let mut last_frame: Option<Instant> = None;
    let mut cleaning_job = false;
    let mut was_working = false;
    let mut was_charging = false;
    let mut was_paused = false;
    let mut job_scope: Option<String> = None;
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
    let mut last_map_request = 0;
    let mut refresh_after_transition = false;
    let mut map_retries = 0;
    let mut events = robot.events().ok();
    loop {
        let (current_job, current_scope, moving_cleaner, returning, working, charging, paused) = {
            let live = app.live.read().unwrap();
            if live.epoch != epoch || live.snapshot["connection"] == "reauthRequired" {
                break;
            }
            (
                live.snapshot["cleaningJob"].as_bool().unwrap_or(false),
                live.snapshot["cleaningScope"].as_str().map(str::to_owned),
                live.snapshot["phase"] == "cleaning",
                returning_to_dock(&live.snapshot),
                live.snapshot["workActive"] == true,
                live.snapshot["charging"] == true,
                live.snapshot["phase"] == "paused",
            )
        };
        if was_working && !working || !was_charging && charging || !was_paused && paused {
            map_retries = 0;
            refresh_after_transition = true;
            maps_tick.reset_immediately();
        }
        was_working = working;
        was_charging = charging;
        was_paused = paused;
        let changed_scope = current_scope
            .as_ref()
            .zip(job_scope.as_ref())
            .is_some_and(|(a, b)| a != b);
        if current_job && (!cleaning_job || changed_scope) {
            job_generation += 1;
            tracker = maps::LiveMap::new(version);
            last_frame = None;
            pending_progress = None;
            app.update(epoch, |live| {
                if let Some(overlay) = live.snapshot["live"].as_object_mut() {
                    overlay.remove("path");
                    overlay.remove("coverage");
                    overlay.remove("activity");
                    overlay.insert("activeRooms".into(), json!([]));
                    overlay.remove("activeZones");
                }
                live.snapshot["freshness"]["progressAt"] = Value::Null;
            });
            progress_tick.reset_immediately();
        }
        if !current_job || current_scope.is_some() {
            job_scope = current_scope;
        }
        cleaning_job = current_job;
        tokio::select! {
            _ = freshness_tick.tick() => {
                app.update(epoch, |live| {
                    update_freshness(live);
                    live.snapshot["exclusionBusy"] = json!(crate::exclusion_run::controls_locked(&app.data_dir, id));
                    crate::exclusion_run::project_authority(&app.data_dir, id, &mut live.snapshot);
                });
                crate::exclusion_run::recover_if_needed(app, id, epoch, &robot);
                crate::exclusion_run::release_if_finished(app, id, epoch, &robot);
            }
            Ok(()) = requested_maps.changed() => {
                map_refresh_pending = true;
                map_retries = 0;
                maps_tick.reset_immediately();
                refresh_tick.reset_immediately();
            }
            _ = maps_tick.tick() => {
                if pending_map.as_ref().is_none_or(|job| job.0.is_finished()) {
                    let request = *requested_maps.borrow();
                    let force = request > last_map_request || refresh_after_transition || last_floor_read.is_none();
                    map_refresh_pending = false;
                    refresh_after_transition = false;
                    last_floor_read = Some(Instant::now());
                    let robot = Arc::clone(&robot);
                    let send = floor_sender.clone();
                    let generation = floor_generation;
                    let steering = app.drive.tracking_pose(id, epoch)
                        || crate::drive::NavigationRecord::blocked(&app.data_dir, id);
                    let full = !steering && (force || last_full_request.is_none_or(|time| time.elapsed() >= Duration::from_secs(12)));
                    if full && (force || active_id.is_none()) {
                        last_full_request = Some(Instant::now());
                    }
                    pending_map = Some(ScopedJob(tokio::spawn(async move {
                        let floors = tokio::time::timeout(Duration::from_secs(20), maps::read_floors_with_refresh(&robot, full, full && force))
                            .await.ok().and_then(Result::ok);
                        let _ = send.send((generation, request, floors)).await;
                    })));
                } else if map_refresh_pending || refresh_after_transition {
                    maps_tick.reset_after(Duration::from_secs(1));
                }
            }
            _ = drive_pose_tick.tick() => {
                if let Some(floor) = active_id.filter(|_| (!cleaning_job && (returning || app.drive.tracking_pose(id, epoch)))
                    || crate::drive::NavigationRecord::blocked(&app.data_dir, id))
                    && pending_progress.as_ref().is_none_or(|job| job.0.is_finished())
                    && last_frame.is_none_or(|time| time.elapsed() >= Duration::from_secs(3))
                {
                    let robot = Arc::clone(&robot);
                    let send = progress_sender.clone();
                    let generation = (job_generation, floor_generation);
                    pending_progress = Some(ScopedJob(tokio::spawn(async move {
                        if let Ok(Ok(frame)) = tokio::time::timeout(Duration::from_secs(4), maps::live_frame(&robot)).await {
                            let _ = send.send((floor, generation, maps::LiveFrame::cached(frame))).await;
                        }
                    })));
                }
            }
            _ = visible_pose_tick.tick() => {
                if app.live_map_viewers.load(Ordering::Relaxed) == 0
                    || pending_progress.as_ref().is_some_and(|job| !job.0.is_finished())
                {
                    continue;
                }
                let steering = app.drive.tracking_pose(id, epoch)
                    || crate::drive::NavigationRecord::blocked(&app.data_dir, id);
                if let Some(floor) = active_id
                    && let Some(full) = visible_pose_read(moving_cleaner, returning || steering, steering,
                        last_frame.map(|at| at.elapsed()), last_full_request.map(|at| at.elapsed()))
                {
                    if full {
                        last_full_request = Some(Instant::now());
                        progress_tick.reset_after(Duration::from_secs(20));
                    }
                    let robot = Arc::clone(&robot);
                    let send = progress_sender.clone();
                    let generation = (job_generation, floor_generation);
                    pending_progress = Some(ScopedJob(tokio::spawn(async move {
                        let frame = if full {
                            tokio::time::timeout(Duration::from_secs(8), maps::refresh_live_frame(&robot)).await
                        } else {
                            tokio::time::timeout(Duration::from_secs(4), async { maps::live_frame(&robot).await.map(maps::LiveFrame::cached) }).await
                        };
                        if let Ok(Ok(frame)) = frame {
                            let _ = send.send((floor, generation, frame)).await;
                        }
                    })));
                }
            }
            _ = progress_tick.tick() => {
                if let Some(floor) = active_id.filter(|_| moving_cleaner || returning)
                    && pending_progress.as_ref().is_none_or(|job| job.0.is_finished())
                    && (tracker.needs_full_frame() || last_frame.is_none_or(|time| time.elapsed() > Duration::from_secs(45)))
                {
                    last_full_request = Some(Instant::now());
                    let robot = Arc::clone(&robot);
                    let send = progress_sender.clone();
                    let generation = (job_generation, floor_generation);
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
                        let started = Instant::now();
                        match tokio::time::timeout(Duration::from_secs(12), telemetry::read(&robot)).await
                            .unwrap_or_else(|error| Err(error.into()))
                        {
                            Ok((status, cache)) => publish_status(&app, epoch, &robot, &status, started, Observation::Http(cache)),
                            Err(error) => {
                                app.update(epoch, |live| {
                                    let failure = error.downcast_ref::<dreame_cloud::Error>().map(recovery::failure);
                                    let no_ack = matches!(error.downcast_ref::<dreame_cloud::Error>(), Some(dreame_cloud::Error::NoAck));
                                    live.snapshot["freshness"]["http"] = json!(if no_ack { "online" } else { failure.unwrap_or("cloud") });
                                    if no_ack { live.snapshot["freshness"]["httpAt"] = json!(timestamp()); }
                                    if failure == Some("authorization") {
                                        live.snapshot["connection"] = json!("reauthRequired");
                                    }
                                    update_freshness(live);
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
                        floor_generation += 1;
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
            Some((generation, request, floors)) = floor_receiver.recv() => {
                if generation != floor_generation {
                    continue;
                }
                last_map_request = request;
                if floors.as_ref().is_some_and(|floors| floors.active.is_some()) {
                    map_retries = 0;
                } else if !map_refresh_pending && map_retries < 2 {
                    // Firmware can publish the map catalogue before the active floor again.
                    // Recover quickly without guessing its ID or polling indefinitely.
                    map_retries += 1;
                    maps_tick.reset_after(Duration::from_secs(2 * map_retries));
                }
                let Some(floors) = floors else {
                    app.map_refresh_result.send_replace(Some(crate::map_api::RefreshResult {
                        epoch, request, status: "unavailable",
                    }));
                    continue
                };
                // Track live pose against the resolved navigation floor even
                // when the firmware omits curid. Keep activeMap explicit for
                // cleaning, map editing and room settings.
                let tracking_floor = floors.active.or(floors.navigation);
                let changed_floor = active_id != tracking_floor || active_authority != floors.authority;
                if changed_floor {
                    floor_generation += 1;
                    tracker = maps::LiveMap::new(version);
                    last_frame = None;
                    pending_progress = None;
                    progress_tick.reset_immediately();
                }
                active_id = tracking_floor;
                active_authority = floors.authority;
                let confirmed = floors.active;
                let authority = floors.authority;
                let navigation = floors.navigation;
                let listing = maps::listing(&floors);
                let dock = floors.current.as_ref().and_then(|read| {
                    Some((confirmed?, read.requested_at?, maps::dock_pose(&read.frame)?))
                });
                let applied = active_id.zip(floors.current).is_some_and(|(id, read)| !maps::temporary_map(&read.frame) && tracker.push(id, read.frame, true));
                if applied { last_frame = Some(Instant::now()); }
                let current = active_id.and_then(|id| tracker.view(id));
                let mut changed = HashMap::new();
                let mut changed_dock_context = changed_floor;
                {
                    let live = app.live.read().unwrap();
                    for (floor, item) in floors.entries.into_iter().zip(&listing) {
                        if let Some(saved) = live.geometry.get(&floor.id).filter(|saved| {
                            saved["revision"] == item["revision"] && saved["name"] == item["name"] && saved["rotation"] == floor.map.rotation
                        }) {
                            changed.insert(floor.id, saved.clone());
                        } else {
                            changed_dock_context |= confirmed == Some(floor.id);
                            changed.insert(floor.id, maps::geometry(floor));
                        }
                    }
                }
                if changed_dock_context && !changed_floor {
                    floor_generation += 1;
                    pending_progress = None;
                }
                if !app.update(epoch, |live| {
                    live.geometry = changed;
                    live.snapshot["maps"] = json!(listing);
                    live.snapshot["freshness"]["geometryAt"] = json!(timestamp());
                    let id = confirmed.map(|n| n.to_string());
                    if changed_floor || applied {
                        live.snapshot["live"] = json!(current);
                        live.snapshot["freshness"]["progressAt"] = if applied { json!(timestamp()) } else { Value::Null };
                    }
                    live.snapshot["activeMap"] = json!(id);
                    live.snapshot["activeMapSource"] = json!(authority);
                    live.snapshot["navigationMap"] = json!(navigation.map(|n| n.to_string()));
                    if changed_dock_context || confirmed.is_none() {
                        live.snapshot["liveDock"] = Value::Null;
                        live.dock_observed_at = None;
                    }
                    if let Some((floor, at, dock)) = dock {
                        project_dock(live, floor, at, dock);
                    }
                }) { break }
                app.map_refresh_result.send_replace(Some(crate::map_api::RefreshResult {
                    epoch, request, status: if confirmed.is_some() { "confirmed" } else { "unconfirmed" },
                }));
            }
            Some((floor, generation, read)) = progress_receiver.recv() => {
                if generation != (job_generation, floor_generation) || active_id != Some(floor) || maps::temporary_map(&read.frame) {
                    continue;
                }
                if active_authority == Some(maps::FloorAuthority::SavedCatalogue)
                    && read.frame.trailer.curid.as_ref().is_none_or(|id| id.value != floor)
                {
                    continue;
                }
                let dock = read.requested_at.zip(maps::dock_pose(&read.frame)).filter(|_| {
                    read.frame.trailer.curid.as_ref().is_some_and(|id| id.value == floor)
                });
                let applied = tracker.push(floor, read.frame, true);
                if applied { last_frame = Some(Instant::now()); }
                app.update(epoch, |live| {
                    if applied {
                        live.snapshot["live"] = json!(tracker.view(floor));
                        live.snapshot["freshness"]["progressAt"] = json!(timestamp());
                    }
                    if let Some((at, dock)) = dock {
                        project_dock(live, floor, at, dock);
                    }
                });
            }
            event = next_event(&mut events) => match event {
                Some(Event::Status { status, changed }) => {
                    publish_status(app, epoch, &robot, &status, Instant::now(), Observation::Mqtt(&changed));
                },
                Some(Event::MapFrame(frame)) => {
                    if frame.trailer.iscleanlog == Some(true) { continue; }
                    let temporary = maps::temporary_map(&frame);
                    if active_id.is_some() && (temporary || frame.trailer.curid.as_ref().is_some_and(|id| Some(id.value) != active_id))
                    {
                        active_id = None;
                        active_authority = None;
                        floor_generation += 1;
                        tracker = maps::LiveMap::new(version);
                        last_frame = None;
                        pending_map = None;
                        pending_progress = None;
                        maps_tick.reset_immediately();
                        app.update(epoch, |live| {
                            live.snapshot["activeMap"] = Value::Null;
                            live.snapshot["activeMapSource"] = Value::Null;
                            live.snapshot["navigationMap"] = Value::Null;
                            live.snapshot["live"] = Value::Null;
                            live.snapshot["liveDock"] = Value::Null;
                            live.dock_observed_at = None;
                            live.snapshot["freshness"]["progressAt"] = Value::Null;
                        });
                    }
                    if temporary { continue; }
                    if active_authority == Some(maps::FloorAuthority::SavedCatalogue)
                        && frame.trailer.curid.as_ref().is_none_or(|id| Some(id.value) != active_id)
                    {
                        continue;
                    }
                    if active_id.is_none() && frame.trailer.curid.is_some()
                        && (pending_map.is_none() || last_floor_read.is_none_or(|time| time.elapsed() > Duration::from_secs(12)))
                    {
                        maps_tick.reset_immediately();
                    }
                    let dock = maps::dock_pose(&frame);
                    if let Some(id) = active_id && tracker.push(id, *frame, false) {
                        last_frame = Some(Instant::now());
                        app.update(epoch, |live| {
                            live.snapshot["live"] = json!(tracker.view(id));
                            live.snapshot["freshness"]["progressAt"] = json!(timestamp());
                            if let Some(dock) = dock {
                                project_dock(live, id, Instant::now(), dock);
                            }
                        });
                    }
                }
                Some(Event::Connection(ConnectionState::Connected)) => {
                    app.update(epoch, |live| {
                        live.telemetry.notifications(true);
                        live.snapshot["freshness"]["mqtt"] = json!("online");
                    });
                    refresh_tick.reset_immediately();
                }
                Some(Event::Connection(ConnectionState::Waiting { .. } | ConnectionState::Stopped)) => {
                    app.update(epoch, |live| {
                        live.telemetry.notifications(false);
                        live.snapshot["freshness"]["mqtt"] = json!("reconnecting");
                    });
                }
                None => {
                    events = None;
                    app.update(epoch, |live| {
                        live.telemetry.notifications(false);
                        live.snapshot["freshness"]["mqtt"] = json!("offline");
                    });
                }
                _ => {}
            },
        }
    }
}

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

async fn next_event(events: &mut Option<dreame::Events>) -> Option<Event> {
    match events {
        Some(events) => events.next().await,
        None => std::future::pending().await,
    }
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
    live.snapshot["cleaningTask"] = if !stale && live.snapshot["connection"] == "online" {
        let path = live.snapshot["live"]["activity"].as_str();
        live.telemetry.cleaning_task(path)
    } else {
        Value::Null
    };
    if let Some(settings) = live.snapshot.get_mut("deviceSettings") {
        let telemetry = &live.telemetry;
        device_settings::retain_fresh_dnd(settings, |id| telemetry.is_stale(id));
        device_settings::retain_fresh_station(settings, &telemetry.status, |id| {
            telemetry.is_stale(id)
        });
    }
    live.snapshot["dryingProgress"] = if stale
        || live.telemetry.is_stale(commands::DRYING_PROGRESS)
        || live.telemetry.is_stale(PropId::new(4, 25))
    {
        Value::Null
    } else {
        json!(commands::drying_progress(&live.telemetry.status))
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

#[cfg(test)]
mod visible_pose_tests {
    use super::*;

    #[test]
    fn visible_map_uses_new_reports_and_bounds_full_requests_during_cleaning() {
        let age = |seconds| Some(Duration::from_secs(seconds));
        assert_eq!(visible_pose_read(false, false, false, None, None), None);
        assert_eq!(visible_pose_read(true, false, false, age(1), None), None);
        assert_eq!(
            visible_pose_read(true, false, false, age(2), None),
            Some(false)
        );
        assert_eq!(
            visible_pose_read(true, false, false, age(8), age(11)),
            Some(false)
        );
        assert_eq!(
            visible_pose_read(true, false, false, age(8), age(12)),
            Some(true)
        );
        assert_eq!(visible_pose_read(true, true, true, None, None), Some(false));
        assert_eq!(
            visible_pose_read(false, true, false, None, None),
            Some(false)
        );
    }
}
