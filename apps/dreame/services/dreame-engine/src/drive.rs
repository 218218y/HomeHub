use crate::fault::Intact;
use crate::manual_control::{Admission, DecisionResult, Denial, Permit};
use crate::{
    Api, App, Bridge,
    command_api::IssueError,
    commands,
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
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use tokio::sync::{OwnedMutexGuard, watch};
use tokio::time::{Duration, Instant};
use uuid::Uuid;

/// A starting counter for remote moves.
pub(super) fn nonce(id: Uuid) -> u16 {
    let [low, high, ..] = *id.as_bytes();
    u16::from_le_bytes([low, high])
}

const HEARTBEAT: Duration = Duration::from_millis(750);
const MAX_HOLD: Duration = Duration::from_secs(30);
// Reserve time for the last direction request (1.5 s) and its stop (3 s).
const STOP_RESERVE: Duration = Duration::from_secs(5);
const MODEL: &str = "dreame.vacuum.r2253w";
const FIRMWARE: &str = "4.3.6_1639";
// The official app undocks a robot with its first remote-control step; the step itself is not carried
// out, and the robot drives out by itself and stops in front of the dock. Qualified on this model and
// firmware: one step, then a zero step a second later.
pub(super) const LEAVE_DOCK_STEP_GAP: Duration = Duration::from_millis(1000);

pub(super) struct LeaveDockSteps {
    pub(super) first_acknowledged: bool,
    pub(super) first_reply_ms: u128,
    pub(super) stop_acknowledged: bool,
}

/// Sends the qualified leave-dock step and its stop. The stop is sent whether or not the first reply
/// arrived, since an unanswered step may still have moved the robot, and also when `interrupt`
/// completes early. Never sends anything else.
pub(super) async fn send_leave_dock_steps(
    robot: &Robot,
    prompt: bool,
    interrupt: impl std::future::Future<Output = ()>,
) -> LeaveDockSteps {
    let nonce = nonce(Uuid::new_v4());
    let started = Instant::now();
    let first = tokio::time::timeout(
        Duration::from_millis(1500),
        commands::send_once(robot, &remote_move(RemoteMove::LEFT, prompt, nonce)),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .flatten();
    let first_reply_ms = started.elapsed().as_millis();
    let _ = tokio::time::timeout(
        LEAVE_DOCK_STEP_GAP.saturating_sub(started.elapsed()),
        interrupt,
    )
    .await;
    let stop = tokio::time::timeout(
        Duration::from_secs(3),
        commands::send_once(
            robot,
            &remote_move(RemoteMove::STOP, false, nonce.wrapping_add(1)),
        ),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .flatten();
    LeaveDockSteps {
        first_acknowledged: first == Some(0),
        first_reply_ms,
        stop_acknowledged: stop == Some(0),
    }
}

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
    CompleteNavigation {
        device: Uuid,
        command: Uuid,
    },
    Recover {
        device: Uuid,
        docked_and_stopped: bool,
    },
    LeaveDock {
        device: Uuid,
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
    deadline: Instant,
    reverse_enabled: bool,
    intent: Mutex<Option<Intent>>,
    cancel: watch::Sender<bool>,
    outcome: watch::Sender<Option<&'static str>>,
}

impl Lease {
    fn hold(&self, sequence: u64, direction: Direction, now: Instant) -> bool {
        let mut intent = self.intent.lock().intact();
        if *self.cancel.borrow()
            || sequence == 0
            || now.saturating_duration_since(intent.map_or(self.started, |old| old.updated))
                >= HEARTBEAT
            || now >= self.deadline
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
    arrival: Mutex<Option<NavigationArrival>>,
}

pub(super) struct NavigationArrival {
    device: Uuid,
    epoch: u64,
    command: Uuid,
    map: String,
    revision: String,
    target: [f64; 2],
    accepted_at: u64,
    expires: Instant,
    outside: bool,
    completed: bool,
    near: Option<(u64, [f64; 2])>,
}

const ARRIVAL_RADIUS_MM: f64 = 180.;
const STATIONARY_RADIUS_MM: f64 = 45.;
const POSITION_MAX_AGE_MS: u64 = 4000;

fn distance(a: [f64; 2], b: [f64; 2]) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

fn current_position(snapshot: &Value, map: &str, revision: &str) -> Option<(u64, [f64; 2])> {
    if snapshot["navigationMap"].as_str() != Some(map)
        || snapshot["live"]["id"].as_str() != Some(map)
        || snapshot["connection"] != "online"
        || snapshot["freshness"]["robot"] != "fresh"
        || !snapshot["maps"].as_array()?.iter().any(|floor| {
            floor["id"].as_str() == Some(map) && floor["revision"].as_str() == Some(revision)
        })
    {
        return None;
    }
    let timestamp = snapshot["freshness"]["progressAt"].as_u64()?;
    (crate::timestamp().abs_diff(timestamp) <= POSITION_MAX_AGE_MS).then_some(())?;
    let pose = &snapshot["live"]["robot"];
    Some((timestamp, [pose["x"].as_f64()?, pose["y"].as_f64()?]))
}

impl NavigationArrival {
    pub(super) fn accepted(
        device: Uuid,
        epoch: u64,
        command: Uuid,
        map: String,
        revision: String,
        target: [f64; 2],
        snapshot: &Value,
    ) -> Self {
        let outside = current_position(snapshot, &map, &revision)
            .is_some_and(|(_, position)| distance(position, target) > ARRIVAL_RADIUS_MM);
        Self {
            device,
            epoch,
            command,
            map,
            revision,
            target,
            outside,
            completed: false,
            accepted_at: crate::timestamp(),
            expires: Instant::now() + Duration::from_secs(120),
            near: None,
        }
    }

    fn observe(&mut self, sample: Option<(u64, [f64; 2])>, idle: bool) -> bool {
        let Some((at, pose)) = sample.filter(|(at, _)| *at > self.accepted_at) else {
            self.near = None;
            return false;
        };
        if distance(pose, self.target) > ARRIVAL_RADIUS_MM {
            self.outside = true;
            self.near = None;
            return false;
        }
        if !idle || !self.outside {
            self.near = None;
            return false;
        }
        if let Some((previous_at, previous_pose)) = self.near
            && distance(pose, previous_pose) <= STATIONARY_RADIUS_MM
        {
            let elapsed = at.saturating_sub(previous_at);
            if elapsed <= POSITION_MAX_AGE_MS {
                return elapsed >= 600;
            }
        }
        self.near = Some((at, pose));
        false
    }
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
        if let Some(folder) = path.parent() {
            fs::create_dir_all(folder)?;
        }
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
    pub(super) fn navigation_accepted(&self, arrival: NavigationArrival) {
        *self.arrival.lock().intact() = Some(arrival);
    }

    pub(super) fn forget_navigation(&self) {
        *self.arrival.lock().intact() = None;
    }

    pub(super) fn tracking_pose(&self, device: Uuid, epoch: u64) -> bool {
        if self
            .arrival
            .lock()
            .intact()
            .as_ref()
            .is_some_and(|arrival| {
                arrival.device == device
                    && arrival.epoch == epoch
                    && !arrival.completed
                    && Instant::now() < arrival.expires
            })
        {
            return true;
        }
        if self
            .active
            .lock()
            .intact()
            .as_ref()
            .is_some_and(|lease| lease.device == device && lease.epoch == epoch)
        {
            return true;
        }
        self.last_confirmed_stop
            .lock()
            .intact()
            .as_ref()
            .is_some_and(|stop| {
                stop.device == device
                    && stop.epoch == epoch
                    && stop.at.elapsed() < Duration::from_secs(6)
            })
    }

    pub(super) fn poisoned(&self) -> bool {
        let Self {
            active,
            last,
            last_confirmed_stop,
            arrival,
        } = self;
        active.is_poisoned()
            || last.is_poisoned()
            || last_confirmed_stop.is_poisoned()
            || arrival.is_poisoned()
            || stop_path(active)
                .as_ref()
                .is_some_and(|lease| lease.intent.is_poisoned())
    }

    pub(super) fn revoke(&self) {
        if let Some(current) = stop_path(&self.active).as_ref() {
            current.cancel.send_replace(true);
        }
    }

    #[cfg(test)]
    pub(super) fn held_for_test(&self) -> watch::Receiver<bool> {
        let lease = Lease {
            id: Uuid::new_v4(),
            device: Uuid::new_v4(),
            epoch: 0,
            started: Instant::now(),
            deadline: Instant::now() + MAX_HOLD,
            reverse_enabled: false,
            intent: Mutex::new(None),
            cancel: watch::channel(false).0,
            outcome: watch::channel(None).0,
        };
        let cancelled = lease.cancel.subscribe();
        *self.active.lock().unwrap() = Some(Arc::new(lease));
        cancelled
    }

    #[cfg(test)]
    pub(super) fn damage_for_test(&self) {
        let hold = std::panic::AssertUnwindSafe(|| {
            let _held = self.active.lock().unwrap();
            panic!("active lease");
        });
        assert!(std::panic::catch_unwind(hold).is_err());
    }

    pub(super) async fn drain(&self) {
        let active = stop_path(&self.active).clone();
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
        let live = app.live.read().intact();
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
        .intact()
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
        "goToAvailable": go_to_available, "leaveDockAvailable": available, "navigationPending": navigation_pending,
        "arrivalHandoff": true, "coordinatedSteering": available }),
    ))
}

pub(super) async fn command(
    State(app): State<App>,
    Json(request): Json<Request>,
) -> Result<Json<Value>, IssueError> {
    match request {
        Request::Arm { device } => arm(app, device).await,
        Request::CompleteNavigation { device, command } => {
            complete_navigation(&app, device, command)
                .await
                .map_err(Into::into)
        }
        Request::Recover {
            device,
            docked_and_stopped,
        } => recover(&app, device, docked_and_stopped)
            .await
            .map_err(Into::into),
        Request::LeaveDock { device } => leave_dock(app, device).await,
        Request::Hold {
            lease,
            sequence,
            direction,
        } => {
            let active = app.drive.active.lock().intact();
            let current = active
                .as_ref()
                .filter(|current| current.id == lease)
                .ok_or(StatusCode::CONFLICT)?;
            if !current.hold(sequence, direction, Instant::now()) {
                return Err(StatusCode::CONFLICT.into());
            }
            Ok(Json(json!({ "accepted": true })))
        }
        Request::Stop { lease } => {
            let active = stop_path(&app.drive.active).clone();
            if let Some(current) = active.filter(|current| current.id == lease) {
                current.cancel.send_replace(true);
                let result = tokio::time::timeout(Duration::from_secs(6), wait_for_stop(&current))
                    .await
                    .unwrap_or("uncertain");
                return Ok(Json(json!({ "state": result })));
            }
            let last = stop_path(&app.drive.last);
            let outcome = last
                .filter(|(id, _)| *id == lease)
                .map(|(_, result)| result)
                .ok_or(StatusCode::CONFLICT)?;
            Ok(Json(json!({ "state": outcome })))
        }
    }
}

async fn complete_navigation(app: &Bridge, device: Uuid, command: Uuid) -> Api<Value> {
    let pending = || Ok(Json(json!({ "state": "pending" })));
    let Ok(_gate) = app.commands.try_lock() else {
        return pending();
    };
    let stop = app.stop.subscribe();
    let (robot, epoch) = crate::robot_context(app)?;
    let matches_run = |arrival: &NavigationArrival| {
        arrival.device == device
            && arrival.command == command
            && arrival.epoch == epoch
            && Instant::now() < arrival.expires
    };
    let position = {
        let live = app.live.read().intact();
        if live.epoch != epoch || live.selected_device() != Some(device) {
            return Err(StatusCode::CONFLICT);
        }
        let mut arrival = app.drive.arrival.lock().intact();
        let Some(current) = arrival.as_mut().filter(|arrival| matches_run(arrival)) else {
            return Err(StatusCode::CONFLICT);
        };
        let blocked = NavigationRecord::blocked(&app.data_dir, device);
        if current.completed && !blocked {
            // The tab might have lost the reply after the interlock was cleared.
            return Ok(Json(json!({ "state": "arrived" })));
        }
        if !blocked || current.completed {
            return Err(StatusCode::CONFLICT);
        }
        let position = current_position(&live.snapshot, &current.map, &current.revision);
        if !current.observe(
            position,
            live.snapshot["phase"] == "idle" && live.snapshot["workActive"] == false,
        ) {
            return pending();
        }
        position
    };
    let fresh = tokio::time::timeout(
        Duration::from_secs(3),
        commands::drive_qualification_status(&robot, false),
    )
    .await;
    if !matches!(fresh, Ok(Ok(Some(status))) if commands::phase(&status) == "idle") {
        return pending();
    }
    let live = app.live.read().intact();
    let mut arrival = app.drive.arrival.lock().intact();
    let Some(current) = arrival.as_mut().filter(|arrival| matches_run(arrival)) else {
        return Err(StatusCode::CONFLICT);
    };
    if stop.has_changed().unwrap_or(true)
        || live.epoch != epoch
        || live.selected_device() != Some(device)
        || live.snapshot["phase"] != "idle"
        || live.snapshot["workActive"] != false
        || !current_position(&live.snapshot, &current.map, &current.revision)
            .zip(position)
            .is_some_and(|((_, now), (_, before))| {
                distance(now, before) <= STATIONARY_RADIUS_MM
                    && distance(now, current.target) <= ARRIVAL_RADIUS_MM
            })
    {
        return pending();
    }
    NavigationRecord::for_recovery(&app.data_dir, device)
        .and_then(MotionRecord::clear)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    current.completed = true;
    Ok(Json(json!({ "state": "arrived" })))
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
    if app.live.read().intact().selected_device() != Some(device) {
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
    let live = app.live.read().intact();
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

struct DrivePermit {
    app: App,
    device: Uuid,
    request: Uuid,
    permit: Box<Permit>,
}

impl Drop for DrivePermit {
    fn drop(&mut self) {
        self.app
            .manual_control
            .finish(self.device, self.request, &self.permit);
    }
}

fn steering_deadline(started: Instant, permit_deadline: Option<Instant>) -> Instant {
    let limit = started + MAX_HOLD;
    permit_deadline.map_or(limit, |deadline| limit.min(deadline - STOP_RESERVE))
}

async fn motion_permit(
    app: &App,
    device: Uuid,
    epoch: u64,
    command: &'static str,
) -> Result<Option<DrivePermit>, IssueError> {
    if !crate::exclusion_run::coordination_armed(&app.data_dir, device) {
        return Ok(None);
    }
    let request = Uuid::new_v4();
    let decision = app
        .manual_control
        .request(
            app,
            Admission {
                epoch,
                device,
                request,
                action: None,
            },
            command,
            Duration::from_secs(5),
        )
        .await
        .map_err(|status| {
            IssueError(
                status,
                match status {
                    StatusCode::SERVICE_UNAVAILABLE => Some("coordinationUnknown"),
                    StatusCode::CONFLICT => Some("admissionBusy"),
                    _ => None,
                },
            )
        })?;
    match decision {
        DecisionResult::Manual(permit) => {
            let turn = DrivePermit {
                app: app.clone(),
                device,
                request,
                permit,
            };
            if turn.permit.hold.is_some() {
                return Err(Denial::refusal(Some(Denial::MapHoldConflict)));
            }
            Ok(Some(turn))
        }
        DecisionResult::Denied(reason) => Err(Denial::refusal(reason)),
        DecisionResult::Controlled(_) => Err(StatusCode::CONFLICT.into()),
    }
}

async fn arm(app: App, device: Uuid) -> Result<Json<Value>, IssueError> {
    let mut explicit_stop = app.stop.subscribe();
    let (robot, epoch) = crate::robot_context(&app)?;
    let attached = &robot.cloud_link().device;
    let restriction = std::env::var_os("DREAME_MANUAL_DRIVE_TRIAL");
    if app.live.read().intact().selected_device() != Some(device)
        || !supports_drive(
            device,
            &attached.model,
            &attached.firmware,
            restriction.as_deref(),
        )
    {
        return Err(StatusCode::FORBIDDEN.into());
    }
    let turn = motion_permit(&app, device, epoch, "drive").await?;
    let gate = app
        .commands
        .clone()
        .try_lock_owned()
        .map_err(|_| Denial::refusal(Some(Denial::AdmissionBusy)))?;
    if turn.is_none() && crate::exclusion_run::coordination_armed(&app.data_dir, device) {
        return Err(Denial::refusal(Some(Denial::CoordinationUnknown)));
    }
    if crate::exclusion_run::blocked(&app.data_dir, device)
        || MotionRecord::blocked(&app.data_dir, device)
        || NavigationRecord::blocked(&app.data_dir, device)
    {
        return Err(StatusCode::CONFLICT.into());
    }
    let may_resume = app
        .drive
        .last_confirmed_stop
        .lock()
        .intact()
        .as_ref()
        .is_some_and(|stop| stop.permits_resume(device, epoch, Instant::now()));
    let observed = std::time::Instant::now();
    let status = tokio::select! {
        biased;
        _ = explicit_stop.changed() => None,
        sample = tokio::time::timeout(Duration::from_secs(4), commands::drive_qualification_status(&robot, may_resume)) =>
            sample.ok().and_then(Result::ok).flatten(),
    };
    let status = status.ok_or(IssueError(StatusCode::CONFLICT, Some("driveNotReady")))?;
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
        return Err(IssueError(StatusCode::CONFLICT, Some("driveNotReady")));
    }
    let now = Instant::now();
    let deadline = steering_deadline(now, turn.as_ref().map(|turn| turn.permit.deadline().into()));
    if deadline.saturating_duration_since(now) <= HEARTBEAT {
        return Err(Denial::refusal(Some(Denial::RequestExpired)));
    }
    let lease = Arc::new(Lease {
        id: Uuid::new_v4(),
        device,
        epoch,
        started: now,
        deadline,
        reverse_enabled: unit_allowed(
            device,
            std::env::var_os("DREAME_MANUAL_REVERSE_TRIAL").as_deref(),
        ),
        intent: Mutex::new(None),
        cancel: watch::channel(false).0,
        outcome: watch::channel(None).0,
    });
    {
        let mut active = app.drive.active.lock().intact();
        // Selection can change during the network qualification. Pair this
        // check with revoke() under the same active-lease mutex so a hidden
        // view cannot arm a new manual-drive lease after leaving it.
        if !app.view_active.load(std::sync::atomic::Ordering::Acquire) {
            return Err(StatusCode::CONFLICT.into());
        }
        *active = Some(lease.clone());
    }
    let id = lease.id;
    tokio::spawn(run(app, robot, lease, gate, explicit_stop, turn));
    Ok(Json(json!({ "lease": id })))
}

/// Takes a docked, idle, charging robot off its dock with the official remote-control step. The robot
/// then drives out and stops in front of the dock by itself (about 20 s). It announces manual
/// (remote) cleaning and runs its fan while doing so; no suction-free way is known.
///
/// Like point navigation, this is one short movement and not steering. While the robot is coordinated
/// across computers it needs the same dispatch permit as any ordinary movement command, which
/// serializes it with the shared run ledger, just like a steering lease.
async fn leave_dock(app: App, device: Uuid) -> Result<Json<Value>, IssueError> {
    let (robot, epoch) = crate::robot_context(&app)?;
    let attached = &robot.cloud_link().device;
    let restriction = std::env::var_os("DREAME_MANUAL_DRIVE_TRIAL");
    if app.live.read().intact().selected_device() != Some(device)
        || !supports_drive(
            device,
            &attached.model,
            &attached.firmware,
            restriction.as_deref(),
        )
    {
        return Err(StatusCode::FORBIDDEN.into());
    }
    // A held exclusion zone refuses a movement command in the same way (see `held_access`).
    if crate::exclusion_run::blocked(&app.data_dir, device) {
        return Err(IssueError(StatusCode::CONFLICT, Some("activeRunConflict")));
    }
    if MotionRecord::blocked(&app.data_dir, device)
        || NavigationRecord::blocked(&app.data_dir, device)
    {
        return Err(StatusCode::CONFLICT.into());
    }
    let permit = motion_permit(&app, device, epoch, "leaveDock").await?;
    leave_dock_gated(
        &app,
        &robot,
        epoch,
        device,
        permit.as_ref().map(|turn| turn.permit.as_ref()),
    )
    .await
}

async fn leave_dock_gated(
    app: &App,
    robot: &Arc<Robot>,
    epoch: u64,
    device: Uuid,
    permit: Option<&crate::manual_control::Permit>,
) -> Result<Json<Value>, IssueError> {
    let gate = app
        .commands
        .clone()
        .try_lock_owned()
        .map_err(|_| IssueError(StatusCode::CONFLICT, Some("admissionBusy")))?;
    let mut explicit_stop = app.stop.subscribe();
    let mut shutdown = app.shutdown.subscribe();
    let observed = std::time::Instant::now();
    let status = tokio::select! {
        biased;
        _ = explicit_stop.changed() => None,
        sample = tokio::time::timeout(Duration::from_secs(4), commands::dock_exit_status(robot)) =>
            sample.ok().and_then(Result::ok).flatten(),
    };
    let not_ready = || IssueError(StatusCode::CONFLICT, Some("robotNotReady"));
    let status = status.ok_or_else(not_ready)?;
    publish_status(
        app,
        epoch,
        robot,
        &status,
        observed,
        Observation::Http(Vec::new()),
    );
    // As for arming: a view that is no longer shown cannot start a movement, and the selection must
    // be the one that was qualified.
    {
        let live = app.live.read().intact();
        if live.epoch != epoch
            || live.selected_device() != Some(device)
            || live.snapshot["connection"] != "online"
            || !app.view_active.load(std::sync::atomic::Ordering::Acquire)
        {
            return Err(StatusCode::CONFLICT.into());
        }
    }
    if permit.is_some_and(|permit| {
        permit
            .deadline()
            .saturating_duration_since(Instant::now().into())
            <= STOP_RESERVE
    }) {
        return Err(Denial::refusal(Some(Denial::RequestExpired)));
    }
    let record =
        MotionRecord::begin(&app.data_dir, device).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    if let Some(permit) = permit {
        permit.track_transport();
    }
    let steps = send_leave_dock_steps(robot, true, async {
        tokio::select! {
            _ = explicit_stop.changed() => {}
            _ = shutdown.changed() => {}
        }
    })
    .await;
    // A step or stop without a clear acknowledgement leaves the interlock in place for the ordinary
    // recovery, exactly as for a hold that ended without a confirmed stop.
    let confirmed = steps.first_acknowledged && steps.stop_acknowledged && record.clear().is_ok();
    if confirmed {
        if let Some(permit) = permit {
            permit.mark_settled();
        }
        *app.drive.last_confirmed_stop.lock().intact() = Some(ConfirmedStop {
            device,
            epoch,
            at: Instant::now(),
        });
    }
    drop(gate);
    Ok(Json(
        json!({ "state": if confirmed { "leaveDockAcknowledged" } else { "uncertain" } }),
    ))
}

/// A lock on the way to stopping a robot. These values are only replaced whole, so a panic
/// elsewhere cannot leave one half changed, and a stop must be sent even then. Everything that
/// permits a movement keeps refusing a damaged lock; see `fault.rs`.
fn stop_path<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(PoisonError::into_inner)
}

fn healthy(app: &Bridge, robot: &Robot, epoch: u64) -> bool {
    // Ends the hold, which sends the stop. A panic here would skip it.
    let Ok(live) = app.live.read() else {
        return false;
    };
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
    lease: Arc<Lease>,
    gate: OwnedMutexGuard<()>,
    mut explicit_stop: watch::Receiver<u64>,
    turn: Option<DrivePermit>,
) {
    let mut tick = tokio::time::interval(Duration::from_millis(80));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut shutdown = app.shutdown.subscribe();
    let mut cancel = lease.cancel.subscribe();
    let started = lease.started;
    let deadline = lease.deadline;
    let (device, epoch) = (lease.device, lease.epoch);
    let mut next = started;
    let mut nonce = nonce(lease.id);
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
            _ = tokio::time::sleep_until(deadline) => break,
            _ = tick.tick() => {
                let instant = Instant::now();
                if instant >= deadline || !healthy(&app, &robot, epoch) { break; }
                let Ok(intent) = lease.intent.lock().map(|intent| *intent) else { break; };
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
                let Ok(Some(intent)) = lease.intent.lock().map(|intent| *intent) else { break; };
                // Creating a durable record can take time. Recheck before dispatching.
                if *cancel.borrow() || *shutdown.borrow() || explicit_stop.has_changed().unwrap_or(true) ||
                    Instant::now().duration_since(intent.updated) >= HEARTBEAT ||
                    Instant::now() >= deadline || !healthy(&app, &robot, epoch) { break; }
                if Instant::now() < next && last_direction == Some(intent.direction) { continue; }
                // Repeat at the qualified cadence. A changed direction can replace the
                // previous one immediately after its acknowledgement, never concurrently.
                next = Instant::now() + Duration::from_millis(REMOTE_REPEAT_MS);
                last_direction = Some(intent.direction);
                let move_step = remote_move(intent.direction.motion(), false, nonce);
                nonce = nonce.wrapping_add(1);
                if let Some(turn) = &turn { turn.permit.track_transport(); }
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
    if outcome == "stopAcknowledged"
        && let Some(turn) = &turn
    {
        turn.permit.mark_settled();
    }
    drop(turn);
    if outcome != "noMovement" {
        *stop_path(&app.drive.last_confirmed_stop) =
            (outcome == "stopAcknowledged").then(|| ConfirmedStop {
                device,
                epoch,
                at: Instant::now(),
            });
    }
    // Publish the terminal result only once the command gate is free. A late Stop
    // must not observe a completed lease while a new Arm would still get 409.
    let mut active = stop_path(&app.drive.active);
    *stop_path(&app.drive.last) = Some((lease.id, outcome));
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

    #[test]
    fn coordinated_steering_leaves_time_for_the_final_stop() {
        let now = Instant::now();
        let permit = now + Duration::from_secs(14);
        assert_eq!(steering_deadline(now, None), now + MAX_HOLD);
        assert_eq!(
            steering_deadline(now, Some(permit)),
            now + Duration::from_secs(9)
        );
        assert!(steering_deadline(now, Some(now + Duration::from_secs(2))) < now);
    }

    #[test]
    fn navigation_arrival_needs_new_position_samples_and_an_idle_robot() {
        let mut arrival = NavigationArrival {
            device: Uuid::nil(),
            epoch: 1,
            command: Uuid::nil(),
            map: "1".into(),
            revision: "rev".into(),
            target: [0., 0.],
            accepted_at: 1000,
            expires: Instant::now() + Duration::from_secs(120),
            outside: false,
            completed: false,
            near: None,
        };
        assert!(
            !arrival.observe(Some((1500, [0., 0.])), true),
            "no observed approach"
        );
        assert!(!arrival.observe(Some((1900, [300., 0.])), false));
        assert!(!arrival.observe(Some((2000, [5., 0.])), true));
        assert!(
            !arrival.observe(Some((2000, [5., 0.])), true),
            "duplicate frame"
        );
        assert!(
            !arrival.observe(Some((2700, [4., 0.])), false),
            "still moving"
        );
        assert!(!arrival.observe(Some((3000, [3., 0.])), true));
        assert!(arrival.observe(Some((3700, [2., 0.])), true));
        assert!(
            !arrival.observe(None, true),
            "lost position invalidates earlier proof"
        );
    }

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
            deadline: Instant::now() + MAX_HOLD,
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
    fn leave_dock_is_its_own_request_without_a_point_or_a_lease() {
        let device = Uuid::new_v4();
        let request: Request =
            serde_json::from_value(json!({ "action": "leaveDock", "device": device })).unwrap();
        assert!(matches!(request, Request::LeaveDock { device: id } if id == device));
        // A destination or a direction is not part of it, and unknown fields are refused.
        for extra in [
            json!({ "point": [1, 2] }),
            json!({ "direction": "forward" }),
        ] {
            let mut body = json!({ "action": "leaveDock", "device": device });
            body.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            assert!(serde_json::from_value::<Request>(body).is_err());
        }
        assert_eq!(LEAVE_DOCK_STEP_GAP, Duration::from_millis(1000));
    }

    #[test]
    fn a_refused_leave_dock_names_why_the_shared_ledger_did_not_grant_it() {
        use crate::manual_control::Denial::*;
        for (denial, status, reason) in [
            (AdmissionBusy, StatusCode::CONFLICT, "admissionBusy"),
            (ActiveRunConflict, StatusCode::CONFLICT, "activeRunConflict"),
            (MapRestorePending, StatusCode::CONFLICT, "mapRestorePending"),
            (MapHoldConflict, StatusCode::CONFLICT, "mapHoldConflict"),
            (
                RequestExpired,
                StatusCode::REQUEST_TIMEOUT,
                "requestExpired",
            ),
            (
                CoordinationUnknown,
                StatusCode::SERVICE_UNAVAILABLE,
                "coordinationUnknown",
            ),
        ] {
            assert_eq!(
                crate::manual_control::Denial::refusal(Some(denial)),
                IssueError(status, Some(reason))
            );
        }
        // An unnamed denial is treated as another run owning the robot.
        assert_eq!(
            crate::manual_control::Denial::refusal(None),
            IssueError(StatusCode::CONFLICT, Some("activeRunConflict"))
        );
    }

    #[tokio::test]
    async fn leave_dock_is_refused_before_any_command_without_a_connected_robot() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let selected = Uuid::new_v4();
        let bridge = Bridge::new("127.0.0.1:0".into(), PathBuf::new(), root.clone());
        bridge.live.write().unwrap().snapshot["device"] = json!({ "id": selected });
        // No robot is attached, so nothing can be sent; the interlock must stay untouched.
        assert_eq!(
            leave_dock(bridge.clone(), selected).await.err(),
            Some(StatusCode::SERVICE_UNAVAILABLE.into())
        );
        assert!(!MotionRecord::blocked(&root, selected));
        // An unfinished motion record is reported as uncertain, which the web view treats as blocked.
        let _unfinished = MotionRecord::begin(&root, selected).unwrap();
        assert_eq!(
            status(State(bridge)).await.unwrap().0["stopUncertain"],
            true
        );
        fs::remove_dir_all(root).unwrap();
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
            deadline: now + MAX_HOLD,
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
            expected_hold: None,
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
