use crate::{
    Api, App, Bridge, commands,
    device_runtime::{Observation, publish_status},
};
use axum::{Json, extract::State, http::StatusCode};
use dreame::Robot;
use dreame_model::commands::{REMOTE_REPEAT_MS, RemoteMove, remote_move};
use serde::Deserialize;
use serde_json::{Value, json};
use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::{OwnedMutexGuard, watch};
use tokio::time::{Duration, Instant};
use uuid::Uuid;

const HEARTBEAT: Duration = Duration::from_millis(750);
const MAX_HOLD: Duration = Duration::from_secs(30);
const MODEL: &str = "dreame.vacuum.r2253w";
const FIRMWARE: &str = "4.3.6_1639";

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) enum Direction {
    Forward,
    Left,
    Right,
    Reverse,
}

impl Direction {
    fn motion(self) -> RemoteMove {
        match self {
            Self::Forward => RemoteMove::FORWARD,
            Self::Left => RemoteMove::LEFT,
            Self::Right => RemoteMove::RIGHT,
            // Negative translation, no rotation. Qualified model/firmware only.
            Self::Reverse => RemoteMove {
                forward: -200,
                turn: 0,
            },
        }
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Request {
    Arm {
        device: Uuid,
    },
    Hold {
        lease: Uuid,
        sequence: u64,
        direction: Direction,
    },
    Stop {
        lease: Uuid,
    },
    Recover {
        device: Uuid,
        docked_and_stopped: bool,
    },
}

#[derive(Clone, Copy)]
struct Intent {
    direction: Direction,
    sequence: u64,
    updated: Instant,
}

struct Lease {
    id: Uuid,
    device: Uuid,
    epoch: u64,
    started: Instant,
    reverse_enabled: bool,
    intent: Mutex<Option<Intent>>,
    cancel: watch::Sender<bool>,
    outcome: watch::Sender<Option<&'static str>>,
}

impl Lease {
    fn hold(&self, sequence: u64, direction: Direction, now: Instant) -> bool {
        let mut intent = self.intent.lock().unwrap();
        if *self.cancel.borrow()
            || sequence == 0
            || now.saturating_duration_since(intent.map_or(self.started, |old| old.updated))
                >= HEARTBEAT
            || now.saturating_duration_since(self.started) >= MAX_HOLD
            || (direction == Direction::Reverse && !self.reverse_enabled)
            || intent.is_some_and(|last| last.sequence >= sequence)
        {
            return false;
        }
        *intent = Some(Intent {
            sequence,
            direction,
            updated: now,
        });
        true
    }
}

#[derive(Default)]
pub(super) struct Drive {
    active: Mutex<Option<Arc<Lease>>>,
    last: Mutex<Option<(Uuid, &'static str)>>,
    last_confirmed_stop: Mutex<Option<ConfirmedStop>>,
}

struct ConfirmedStop {
    device: Uuid,
    epoch: u64,
    at: Instant,
}

impl ConfirmedStop {
    fn permits_resume(&self, device: Uuid, epoch: u64, now: Instant) -> bool {
        self.device == device && self.epoch == epoch && now.duration_since(self.at) < MAX_HOLD
    }
}

pub(super) struct MotionRecord(PathBuf);

impl MotionRecord {
    fn path(data: &Path, device: Uuid) -> PathBuf {
        // This directory is already carried forward with the component's durable data.
        data.join("command-receipts")
            .join("drive-interlocks")
            .join(device.to_string())
    }

    pub(super) fn blocked(data: &Path, device: Uuid) -> bool {
        // An unreadable or malformed path is also unsafe to use for new motion.
        Self::blocked_at(&Self::path(data, device))
    }

    fn blocked_at(path: &Path) -> bool {
        !matches!(fs::symlink_metadata(path), Err(error) if error.kind() == io::ErrorKind::NotFound)
    }

    pub(super) fn begin(data: &Path, device: Uuid) -> io::Result<Self> {
        Self::begin_at(Self::path(data, device))
    }

    fn begin_at(path: PathBuf) -> io::Result<Self> {
        fs::create_dir_all(path.parent().unwrap())?;
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?
            .sync_all()?;
        Ok(Self(path))
    }

    pub(super) fn clear(self) -> io::Result<()> {
        fs::remove_file(self.0)
    }

    fn for_recovery(data: &Path, device: Uuid) -> io::Result<Self> {
        Self::for_recovery_at(Self::path(data, device))
    }

    fn for_recovery_at(path: PathBuf) -> io::Result<Self> {
        if !fs::symlink_metadata(&path)?.file_type().is_file() {
            return Err(io::Error::other("invalid drive interlock"));
        }
        Ok(Self(path))
    }
}

// Unlike the hold lease, native navigation can continue after disconnection.
// Keep this interlock until a verified stop (or supervised dock recovery).
pub(super) struct NavigationRecord;
impl NavigationRecord {
    fn path(data: &Path, device: Uuid) -> PathBuf {
        data.join("command-receipts")
            .join("navigation-interlocks")
            .join(device.to_string())
    }
    pub(super) fn blocked(data: &Path, device: Uuid) -> bool {
        MotionRecord::blocked_at(&Self::path(data, device))
    }
    pub(super) fn begin(data: &Path, device: Uuid) -> io::Result<MotionRecord> {
        MotionRecord::begin_at(Self::path(data, device))
    }
    pub(super) fn for_recovery(data: &Path, device: Uuid) -> io::Result<MotionRecord> {
        MotionRecord::for_recovery_at(Self::path(data, device))
    }
}

impl Drive {
    // Map tracking is observational and scoped to the same robot/session.
    pub(super) fn tracking_pose(&self, device: Uuid, epoch: u64) -> bool {
        if self
            .active
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|lease| lease.device == device && lease.epoch == epoch)
        {
            return true;
        }
        self.last_confirmed_stop
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|stop| {
                stop.device == device
                    && stop.epoch == epoch
                    && stop.at.elapsed() < Duration::from_secs(6)
            })
    }

    pub(super) fn revoke(&self) {
        if let Some(current) = self.active.lock().unwrap().as_ref() {
            current.cancel.send_replace(true);
        }
    }

    pub(super) async fn drain(&self) {
        let active = self.active.lock().unwrap().clone();
        if let Some(active) = active {
            active.cancel.send_replace(true);
            let _ = tokio::time::timeout(Duration::from_secs(6), wait_for_stop(&active)).await;
        }
    }
}

fn supports_drive(device: Uuid, model: &str, firmware: &str, restriction: Option<&OsStr>) -> bool {
    model == MODEL && firmware == FIRMWARE && unit_allowed(device, restriction)
}

// The qualified build defaults to enabled. Existing UUID restrictions and off remain fail-closed.
fn unit_allowed(device: Uuid, restriction: Option<&OsStr>) -> bool {
    restriction.is_none_or(|value| {
        value.to_str().and_then(|value| value.parse::<Uuid>().ok()) == Some(device)
    })
}

pub(super) fn go_to_enabled(device: Uuid, model: &str, firmware: &str) -> bool {
    supports_go_to(
        device,
        model,
        firmware,
        std::env::var_os("DREAME_MANUAL_DRIVE_TRIAL").as_deref(),
        std::env::var_os("DREAME_GO_TO_POINT_TRIAL").as_deref(),
    )
}

fn supports_go_to(
    device: Uuid,
    model: &str,
    firmware: &str,
    drive: Option<&OsStr>,
    navigation: Option<&OsStr>,
) -> bool {
    supports_drive(device, model, firmware, drive) && unit_allowed(device, navigation)
}

pub(super) async fn status(State(app): State<App>) -> Api<Value> {
    let restriction = std::env::var_os("DREAME_MANUAL_DRIVE_TRIAL");
    let (selected, available, go_to_available) = {
        let live = app.live.read().unwrap();
        let selected = live.selected_device();
        let available = selected
            .zip(live.robot.as_ref())
            .is_some_and(|(device, robot)| {
                let attached = &robot.cloud_link().device;
                supports_drive(
                    device,
                    &attached.model,
                    &attached.firmware,
                    restriction.as_deref(),
                )
            });
        let go_to_available = selected
            .zip(live.robot.as_ref())
            .is_some_and(|(device, robot)| {
                let attached = &robot.cloud_link().device;
                go_to_enabled(device, &attached.model, &attached.firmware)
            });
        (selected, available, go_to_available)
    };
    let stop_uncertain =
        selected.is_some_and(|device| MotionRecord::blocked(&app.data_dir, device));
    let active = app
        .drive
        .active
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|lease| Some(lease.device) == selected);
    let reverse_available = available
        && selected.is_some_and(|device| {
            unit_allowed(
                device,
                std::env::var_os("DREAME_MANUAL_REVERSE_TRIAL").as_deref(),
            )
        });
    let navigation_pending =
        selected.is_some_and(|device| NavigationRecord::blocked(&app.data_dir, device));
    Ok(Json(
        json!({ "available": available, "reverseAvailable": reverse_available, "stopUncertain": stop_uncertain && !active,
        "goToAvailable": go_to_available, "navigationPending": navigation_pending }),
    ))
}

pub(super) async fn command(State(app): State<App>, Json(request): Json<Request>) -> Api<Value> {
    match request {
        Request::Arm { device } => arm(app, device).await,
        Request::Recover {
            device,
            docked_and_stopped,
        } => recover(&app, device, docked_and_stopped).await,
        Request::Hold {
            lease,
            sequence,
            direction,
        } => {
            let active = app.drive.active.lock().unwrap();
            let current = active
                .as_ref()
                .filter(|current| current.id == lease)
                .ok_or(StatusCode::CONFLICT)?;
            if !current.hold(sequence, direction, Instant::now()) {
                return Err(StatusCode::CONFLICT);
            }
            Ok(Json(json!({ "accepted": true })))
        }
        Request::Stop { lease } => {
            let active = app.drive.active.lock().unwrap().clone();
            if let Some(current) = active.filter(|current| current.id == lease) {
                current.cancel.send_replace(true);
                let result = tokio::time::timeout(Duration::from_secs(6), wait_for_stop(&current))
                    .await
                    .unwrap_or("uncertain");
                return Ok(Json(json!({ "state": result })));
            }
            let last = app.drive.last.lock().unwrap();
            let outcome = last
                .filter(|(id, _)| *id == lease)
                .map(|(_, result)| result)
                .ok_or(StatusCode::CONFLICT)?;
            Ok(Json(json!({ "state": outcome })))
        }
    }
}

async fn recover(app: &Bridge, device: Uuid, docked_and_stopped: bool) -> Api<Value> {
    if !docked_and_stopped {
        return Err(StatusCode::BAD_REQUEST);
    }
    let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    // Recovery only reads the robot and clears its verified local journal.
    // It must remain available even when coordination is enabled; otherwise
    // a stale motion record could keep both readiness and recovery blocked.
    let mut stop = app.stop.subscribe();
    let (robot, epoch) = crate::robot_context(app)?;
    if app.live.read().unwrap().selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    let mut records = Vec::new();
    if MotionRecord::blocked(&app.data_dir, device) {
        records.push(
            MotionRecord::for_recovery(&app.data_dir, device).map_err(|_| StatusCode::CONFLICT)?,
        );
    }
    if NavigationRecord::blocked(&app.data_dir, device) {
        records.push(
            NavigationRecord::for_recovery(&app.data_dir, device)
                .map_err(|_| StatusCode::CONFLICT)?,
        );
    }
    if records.is_empty() {
        return Err(StatusCode::CONFLICT);
    }
    let ready = tokio::select! {
        biased;
        _ = stop.changed() => return Err(StatusCode::CONFLICT),
        reply = tokio::time::timeout(Duration::from_secs(4), commands::drive_recovery_ready(&robot)) => {
            reply.map_err(|_| StatusCode::GATEWAY_TIMEOUT)?.map_err(|_| StatusCode::BAD_GATEWAY)?
        }
    };
    let live = app.live.read().unwrap();
    if !ready
        || live.epoch != epoch
        || live.selected_device() != Some(device)
        || live.snapshot["connection"] != "online"
        || !live
            .robot
            .as_ref()
            .is_some_and(|attached| Arc::ptr_eq(attached, &robot))
        || stop.has_changed().unwrap_or(true)
    {
        return Err(StatusCode::CONFLICT);
    }
    for record in records {
        record
            .clear()
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    }
    Ok(Json(json!({ "state": "recovered" })))
}

async fn arm(app: App, device: Uuid) -> Api<Value> {
    let gate = app
        .commands
        .clone()
        .try_lock_owned()
        .map_err(|_| StatusCode::CONFLICT)?;
    if crate::exclusion_run::coordination_armed(&app.data_dir, device) {
        return Err(StatusCode::CONFLICT);
    }
    let (robot, epoch) = crate::robot_context(&app)?;
    let attached = &robot.cloud_link().device;
    let restriction = std::env::var_os("DREAME_MANUAL_DRIVE_TRIAL");
    if app.live.read().unwrap().selected_device() != Some(device)
        || !supports_drive(
            device,
            &attached.model,
            &attached.firmware,
            restriction.as_deref(),
        )
    {
        return Err(StatusCode::FORBIDDEN);
    }
    if crate::exclusion_run::blocked(&app.data_dir, device)
        || MotionRecord::blocked(&app.data_dir, device)
        || NavigationRecord::blocked(&app.data_dir, device)
    {
        return Err(StatusCode::CONFLICT);
    }
    let may_resume = app
        .drive
        .last_confirmed_stop
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|stop| stop.permits_resume(device, epoch, Instant::now()));
    let mut explicit_stop = app.stop.subscribe();
    let observed = std::time::Instant::now();
    let status = tokio::select! {
        biased;
        _ = explicit_stop.changed() => None,
        sample = tokio::time::timeout(Duration::from_secs(4), commands::drive_qualification_status(&robot, may_resume)) =>
            sample.ok().and_then(Result::ok).flatten(),
    };
    let status = status.ok_or(StatusCode::CONFLICT)?;
    // Use the direct readiness check to refresh the safety data before the first movement.
    publish_status(
        &app,
        epoch,
        &robot,
        &status,
        observed,
        Observation::Http(Vec::new()),
    );
    if !healthy(&app, &robot, epoch) {
        return Err(StatusCode::CONFLICT);
    }
    let lease = Arc::new(Lease {
        id: Uuid::new_v4(),
        device,
        epoch,
        started: Instant::now(),
        reverse_enabled: unit_allowed(
            device,
            std::env::var_os("DREAME_MANUAL_REVERSE_TRIAL").as_deref(),
        ),
        intent: Mutex::new(None),
        cancel: watch::channel(false).0,
        outcome: watch::channel(None).0,
    });
    {
        let mut active = app.drive.active.lock().unwrap();
        // Selection can change during the network qualification. Pair this
        // check with revoke() under the same active-lease mutex so a hidden
        // view cannot arm a new manual-drive lease after leaving it.
        if !app.view_active.load(std::sync::atomic::Ordering::Acquire) {
            return Err(StatusCode::CONFLICT);
        }
        *active = Some(lease.clone());
    }
    let id = lease.id;
    tokio::spawn(run(app, robot, epoch, device, lease, gate, explicit_stop));
    Ok(Json(json!({ "lease": id })))
}

fn healthy(app: &Bridge, robot: &Robot, epoch: u64) -> bool {
    let live = app.live.read().unwrap();
    live.epoch == epoch
        && live.snapshot["connection"] == "online"
        && live
            .telemetry
            .robot_at
            .is_some_and(|at| at.elapsed() < Duration::from_secs(20))
        && commands::drive_status_safe(robot, &live.telemetry.status, true)
}

async fn run(
    app: App,
    robot: Arc<Robot>,
    epoch: u64,
    device: Uuid,
    lease: Arc<Lease>,
    gate: OwnedMutexGuard<()>,
    mut explicit_stop: watch::Receiver<u64>,
) {
    let mut tick = tokio::time::interval(Duration::from_millis(80));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut shutdown = app.shutdown.subscribe();
    let mut cancel = lease.cancel.subscribe();
    let started = lease.started;
    let mut next = started;
    let mut nonce = u16::from_le_bytes(lease.id.as_bytes()[..2].try_into().unwrap());
    let mut last_direction = None;
    let mut record = None;
    let mut storage_uncertain = false;
    let mut motion_uncertain = false;
    loop {
        if *cancel.borrow() || *shutdown.borrow() {
            break;
        }
        tokio::select! {
            biased;
            _ = explicit_stop.changed() => break,
            _ = cancel.changed() => break,
            _ = shutdown.changed() => break,
            _ = tick.tick() => {
                let instant = Instant::now();
                if instant.duration_since(started) >= MAX_HOLD || !healthy(&app, &robot, epoch) { break; }
                let intent = *lease.intent.lock().unwrap();
                let Some(intent) = intent else {
                    if instant.duration_since(started) >= HEARTBEAT { break; }
                    continue;
                };
                if instant.duration_since(intent.updated) >= HEARTBEAT { break; }
                if instant < next && last_direction == Some(intent.direction) { continue; }
                if record.is_none() {
                    match MotionRecord::begin(&app.data_dir, device) {
                        Ok(entry) => record = Some(entry),
                        Err(_) => { storage_uncertain = true; break; }
                    }
                }
                // Creating a durable record can take time. Re-read the newest intent so a
                // direction superseded during the disk write is not sent to the robot.
                let Some(intent) = *lease.intent.lock().unwrap() else { break; };
                // Creating a durable record can take time. Recheck before dispatching.
                if *cancel.borrow() || *shutdown.borrow() || explicit_stop.has_changed().unwrap_or(true) ||
                    Instant::now().duration_since(intent.updated) >= HEARTBEAT ||
                    Instant::now().duration_since(started) >= MAX_HOLD || !healthy(&app, &robot, epoch) { break; }
                if Instant::now() < next && last_direction == Some(intent.direction) { continue; }
                // Repeat at the qualified cadence. A changed direction can replace the
                // previous one immediately after its acknowledgement, never concurrently.
                next = Instant::now() + Duration::from_millis(REMOTE_REPEAT_MS);
                last_direction = Some(intent.direction);
                let move_step = remote_move(intent.direction.motion(), false, nonce);
                nonce = nonce.wrapping_add(1);
                let acknowledged = tokio::time::timeout(Duration::from_millis(1500), commands::send_once(&robot, &move_step))
                    .await.ok().and_then(Result::ok).flatten() == Some(0);
                if !acknowledged { motion_uncertain = true; break; }
            }
        }
    }
    lease.cancel.send_replace(true);
    let mut outcome = if last_direction.is_some() {
        let stop = remote_move(RemoteMove::STOP, false, nonce);
        if tokio::time::timeout(Duration::from_secs(3), commands::send_once(&robot, &stop))
            .await
            .ok()
            .and_then(Result::ok)
            .flatten()
            == Some(0)
            && !motion_uncertain
        {
            "stopAcknowledged"
        } else {
            "uncertain"
        }
    } else if storage_uncertain {
        "uncertain"
    } else {
        "noMovement"
    };
    if outcome != "uncertain" && record.is_some_and(|entry| entry.clear().is_err()) {
        outcome = "uncertain";
    }
    if outcome != "noMovement" {
        *app.drive.last_confirmed_stop.lock().unwrap() =
            (outcome == "stopAcknowledged").then(|| ConfirmedStop {
                device,
                epoch,
                at: Instant::now(),
            });
    }
    // Publish the terminal result only once the command gate is free. A late Stop
    // must not observe a completed lease while a new Arm would still get 409.
    let mut active = app.drive.active.lock().unwrap();
    *app.drive.last.lock().unwrap() = Some((lease.id, outcome));
    drop(gate);
    *active = None;
    lease.outcome.send_replace(Some(outcome));
}

async fn wait_for_stop(lease: &Lease) -> &'static str {
    let mut outcome = lease.outcome.subscribe();
    outcome
        .wait_for(|state| state.is_some())
        .await
        .ok()
        .and_then(|state| *state)
        .unwrap_or("uncertain")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::timestamp;

    #[test]
    fn pose_tracking_is_limited_to_the_active_or_just_stopped_robot_session() {
        let drive = Drive::default();
        let device = Uuid::new_v4();
        let epoch = 7;
        assert!(!drive.tracking_pose(device, epoch));
        *drive.active.lock().unwrap() = Some(Arc::new(Lease {
            id: Uuid::new_v4(),
            device,
            epoch,
            started: Instant::now(),
            reverse_enabled: false,
            intent: Mutex::new(None),
            cancel: watch::channel(false).0,
            outcome: watch::channel(None).0,
        }));
        assert!(drive.tracking_pose(device, epoch));
        assert!(!drive.tracking_pose(device, epoch + 1));
        assert!(!drive.tracking_pose(Uuid::nil(), epoch));
        *drive.active.lock().unwrap() = None;
        *drive.last_confirmed_stop.lock().unwrap() = Some(ConfirmedStop {
            device,
            epoch,
            at: Instant::now(),
        });
        assert!(drive.tracking_pose(device, epoch));
        *drive.last_confirmed_stop.lock().unwrap() = Some(ConfirmedStop {
            device,
            epoch,
            at: Instant::now() - Duration::from_secs(7),
        });
        assert!(!drive.tracking_pose(device, epoch));
    }

    #[test]
    fn only_a_recent_stop_for_the_same_robot_session_allows_immediate_resume() {
        let now = Instant::now();
        let device = Uuid::new_v4();
        let stop = ConfirmedStop {
            device,
            epoch: 1,
            at: now,
        };
        assert!(stop.permits_resume(device, 1, now));
        assert!(!stop.permits_resume(device, 2, now));
        assert!(!stop.permits_resume(Uuid::nil(), 1, now));
        assert!(!stop.permits_resume(device, 1, now + MAX_HOLD));
    }

    #[test]
    fn release_enables_the_supported_firmware_and_honors_the_existing_unit_restriction() {
        let device = Uuid::new_v4();
        let allowed = device.to_string();
        let different = Uuid::new_v4().to_string();
        assert!(supports_drive(device, MODEL, FIRMWARE, None));
        assert!(!supports_drive(device, MODEL, "4.3.6_1640", None));
        assert!(!supports_drive(
            device,
            "dreame.vacuum.r2253",
            FIRMWARE,
            None
        ));
        assert!(supports_drive(
            device,
            MODEL,
            FIRMWARE,
            Some(OsStr::new(&allowed))
        ));
        assert!(!supports_drive(
            device,
            MODEL,
            FIRMWARE,
            Some(OsStr::new(&different))
        ));
        assert!(!supports_drive(
            device,
            MODEL,
            FIRMWARE,
            Some(OsStr::new("off"))
        ));
    }

    #[test]
    fn point_navigation_defaults_to_enabled_only_on_qualified_firmware() {
        let device = Uuid::new_v4();
        let unit = device.to_string();
        let trial = Some(OsStr::new(&unit));
        assert!(supports_go_to(device, MODEL, FIRMWARE, None, None));
        assert!(!supports_go_to(
            device,
            MODEL,
            FIRMWARE,
            None,
            Some(OsStr::new("off"))
        ));
        assert!(!supports_go_to(device, MODEL, "other", None, None));
        assert!(!supports_go_to(device, "other", FIRMWARE, None, None));
        assert!(!supports_go_to(
            device,
            MODEL,
            FIRMWARE,
            None,
            Some(OsStr::new("1"))
        ));
        assert!(!supports_go_to(Uuid::nil(), MODEL, FIRMWARE, None, trial));
        assert!(!supports_go_to(device, MODEL, "other", None, trial));
        assert!(!supports_go_to(device, "other", FIRMWARE, None, trial));
        assert!(!supports_go_to(
            device,
            MODEL,
            FIRMWARE,
            Some(OsStr::new("off")),
            trial
        ));
        assert!(supports_go_to(device, MODEL, FIRMWARE, None, trial));
        let root = std::env::temp_dir().join(format!("dreame-navigation-{device}"));
        let _pending = NavigationRecord::begin(&root, device).unwrap();
        assert!(NavigationRecord::blocked(&root, device));
        assert!(!MotionRecord::blocked(&root, device));
        assert!(!NavigationRecord::blocked(&root, Uuid::nil()));
        assert!(NavigationRecord::begin(&root, device).is_err());
        NavigationRecord::for_recovery(&root, device)
            .unwrap()
            .clear()
            .unwrap();
        assert!(!NavigationRecord::blocked(&root, device));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reverse_is_signed_translation_and_honors_optional_unit_restriction() {
        let device = Uuid::new_v4();
        let unit = device.to_string();
        assert!(unit_allowed(device, None));
        assert!(!unit_allowed(device, Some(OsStr::new("off"))));
        assert!(!unit_allowed(device, Some(OsStr::new("1"))));
        assert!(!unit_allowed(Uuid::nil(), Some(OsStr::new(&unit))));
        assert!(unit_allowed(device, Some(OsStr::new(&unit))));
        let Request::Hold { direction, .. } = serde_json::from_value(json!({
            "action": "hold", "lease": Uuid::nil(), "sequence": 1, "direction": "reverse"
        }))
        .unwrap() else {
            panic!("expected hold")
        };
        assert_eq!(
            direction.motion(),
            RemoteMove {
                forward: -200,
                turn: 0
            }
        );
        let dreame_model::commands::Command::SetProperty { value, .. } =
            remote_move(direction.motion(), false, 1)
        else {
            panic!("expected property")
        };
        let dreame_cloud::RawValue::Str(payload) = value else {
            panic!("expected JSON string")
        };
        let payload: Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(payload["spdv"], -200);
        assert_eq!(payload["spdw"], 0);
        assert!(
            serde_json::from_value::<Request>(json!({
                "action": "hold", "lease": Uuid::nil(), "sequence": 1, "direction": "turnAround"
            }))
            .is_err()
        );
    }

    #[test]
    fn lease_accepts_latest_direction_but_rejects_stale_or_cancelled_inputs() {
        let now = Instant::now();
        let mut lease = Lease {
            id: Uuid::nil(),
            device: Uuid::nil(),
            epoch: 0,
            started: now,
            reverse_enabled: false,
            intent: Mutex::new(None),
            cancel: watch::channel(false).0,
            outcome: watch::channel(None).0,
        };
        assert!(lease.hold(1, Direction::Left, now));
        assert!(!lease.hold(1, Direction::Forward, now));
        assert!(lease.hold(2, Direction::Right, now));
        assert!(!lease.hold(1, Direction::Left, now));
        assert!(!lease.hold(3, Direction::Reverse, now));
        assert_eq!(
            lease.intent.lock().unwrap().unwrap().direction,
            Direction::Right
        );
        lease.reverse_enabled = true;
        assert!(lease.hold(3, Direction::Reverse, now));
        assert!(!lease.hold(4, Direction::Left, now + HEARTBEAT));
        lease.cancel.send_replace(true);
        assert!(!lease.hold(4, Direction::Left, now));
    }

    #[test]
    fn unfinished_motion_survives_process_state_and_blocks_only_its_device() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        assert!(!MotionRecord::blocked(&root, first));
        {
            let _crashed_worker = MotionRecord::begin(&root, first).unwrap();
        }
        assert!(MotionRecord::blocked(&root, first));
        assert_eq!(
            MotionRecord::begin(&root, first).err().unwrap().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert!(!MotionRecord::blocked(&root, second));
        MotionRecord::begin(&root, second).unwrap().clear().unwrap();
        assert!(!MotionRecord::blocked(&root, second));
        assert!(MotionRecord::blocked(&root, first));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn restarted_bridge_refuses_motion_but_still_accepts_stop_for_dispatch() {
        use crate::command_api::{CommandRequest, execute};
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let selected = Uuid::new_v4();
        let before = Bridge::new("127.0.0.1:0".into(), PathBuf::new(), root.clone());
        let _unfinished = MotionRecord::begin(&before.data_dir, selected).unwrap();
        drop(before);
        let restarted = Bridge::new("127.0.0.1:0".into(), PathBuf::new(), root.clone());
        restarted.live.write().unwrap().snapshot["device"] = json!({ "id": selected });
        let input = |command| CommandRequest {
            id: Uuid::new_v4(),
            device_id: selected,
            issued_at: timestamp(),
            interrupt: false,
            command,
        };
        assert_eq!(
            status(State(restarted.clone())).await.unwrap().0["stopUncertain"],
            true
        );
        assert_eq!(
            execute(&restarted, input(commands::Request::Start))
                .await
                .err(),
            Some(StatusCode::CONFLICT)
        );
        // Without a fake robot the usual dispatcher gives 503, proving Stop reached it.
        assert_eq!(
            execute(&restarted, input(commands::Request::Stop))
                .await
                .err(),
            Some(StatusCode::SERVICE_UNAVAILABLE)
        );
        assert!(MotionRecord::blocked(&root, selected));
        fs::remove_dir_all(root).unwrap();
    }
}
