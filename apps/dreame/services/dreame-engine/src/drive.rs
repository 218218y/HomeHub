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
use tokio::sync::{Notify, OwnedMutexGuard, watch};
use tokio::time::{Duration, Instant};
use uuid::Uuid;

/// A starting counter for remote moves.
pub(super) fn nonce(id: Uuid) -> u16 {
    let [low, high, ..] = *id.as_bytes();
    u16::from_le_bytes([low, high])
}

const HEARTBEAT: Duration = Duration::from_millis(750);
// So long the same arrows may be held. Every change of them shows that a person drives.
const MAX_HOLD: Duration = Duration::from_secs(30);
// How long a released robot stays in remote control. The page ends it sooner; this is the limit
// for a page that does not.
const MAX_REST: Duration = Duration::from_secs(25);
// A robot at rest renews its lease this long before the end, so a new press finds time to move.
const RENEW_BEFORE: Duration = Duration::from_secs(4);
// A robot that moves renews it as late as it can, because it stands still for that moment.
const RENEW_MOVING: Duration = Duration::from_secs(1);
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

/// A press begins gently, so that a short touch is a small movement, and goes on at full speed.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) enum Pace {
    Gentle,
    #[default]
    Full,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) enum Side {
    Left,
    Right,
}

/// Steering during a drive forward or in reverse.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Steer {
    side: Side,
    pace: Pace,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Travel {
    Forward,
    Reverse,
}

/// What is held: a direction to drive in, a side to turn to, or both. Neither: at rest.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Heading {
    travel: Option<(Travel, Pace)>,
    turn: Option<(Side, Pace)>,
}

impl Heading {
    /// `None`: steering belongs to a drive, and a turn on the spot is none.
    fn new(direction: Direction, pace: Pace, steer: Option<Steer>) -> Option<Self> {
        let turn = steer.map(|steer| (steer.side, steer.pace));
        let driving = |travel| Some((travel, pace));
        let (travel, turn) = match (direction, turn) {
            (Direction::Forward, turn) => (driving(Travel::Forward), turn),
            (Direction::Reverse, turn) => (driving(Travel::Reverse), turn),
            (Direction::Left, None) => (None, Some((Side::Left, pace))),
            (Direction::Right, None) => (None, Some((Side::Right, pace))),
            (Direction::Left | Direction::Right, Some(_)) => return None,
        };
        Some(Self { travel, turn })
    }

    /// The gentle forward and turn, and both full ones, are steps of the joysticks of the official app.
    /// A bend is wider than a turn on the spot. As in a car, the arrow names the side to which the robot
    /// goes, so in reverse it turns the other way round.
    fn motion(self) -> RemoteMove {
        let forward = match self.travel {
            None => 0,
            Some((Travel::Forward, Pace::Gentle)) => 200,
            Some((Travel::Forward, Pace::Full)) => RemoteMove::FORWARD.forward,
            // Qualified model/firmware only.
            Some((Travel::Reverse, Pace::Gentle)) => -100,
            Some((Travel::Reverse, Pace::Full)) => -200,
        };
        let turn = self.turn.map_or(0, |(side, pace)| {
            let speed = match pace {
                Pace::Gentle => 45,
                Pace::Full if self.travel.is_some() => 75,
                Pace::Full => RemoteMove::LEFT.turn,
            };
            let left = (side == Side::Left) != (forward < 0);
            if left { speed } else { -speed }
        });
        RemoteMove { forward, turn }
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
        #[serde(default)]
        pace: Pace,
        steer: Option<Steer>,
    },
    /// Stands still without leaving remote control, so the robot can go on cleaning where it is.
    Rest {
        lease: Uuid,
        sequence: u64,
    },
    Stop {
        lease: Uuid,
    },
    Recover {
        device: Uuid,
        docked_and_stopped: bool,
    },
    LeaveDock {
        device: Uuid,
    },
}

/// One arrow of a pair that excludes each other.
#[derive(Clone, Copy)]
struct Arrow<T> {
    held: Option<(T, Pace)>,
    /// Released before its first step. That one step is still sent.
    owed: Option<(T, Pace)>,
    /// The robot was sent a step in this direction since it was pressed.
    sent: bool,
}

impl<T: Copy + PartialEq> Arrow<T> {
    const RELEASED: Self = Self {
        held: None,
        owed: None,
        sent: false,
    };

    fn set(&mut self, held: Option<(T, Pace)>) {
        match (held, self.held) {
            (Some((now, _)), Some((before, _))) if now == before => {}
            (Some(_), _) => *self = Self::RELEASED,
            (None, Some(_)) if !self.sent => self.owed = self.held,
            (None, _) => {}
        }
        self.held = held;
    }

    fn step(&self) -> Option<(T, Pace)> {
        self.held.or(self.owed)
    }

    /// It has a direction that the robot was not sent yet.
    fn waits(&self) -> bool {
        self.owed.is_some() || self.held.is_some() && !self.sent
    }

    fn take(&mut self) {
        self.owed = None;
        self.sent = self.held.is_some();
    }
}

#[derive(Clone, Copy)]
struct Intent {
    travel: Arrow<Travel>,
    turn: Arrow<Side>,
    sequence: u64,
    /// Since when exactly these arrows are held.
    unchanged: Instant,
    updated: Instant,
}

impl Intent {
    fn heading(&self) -> Heading {
        Heading {
            travel: self.travel.step(),
            turn: self.turn.step(),
        }
    }

    fn step(&self) -> RemoteMove {
        self.heading().motion()
    }

    fn moving(&self) -> bool {
        self.heading() != Heading::default()
    }

    /// An arrow waits for its first step, also when that step is the same as the last one.
    fn waits(&self) -> bool {
        self.travel.waits() || self.turn.waits()
    }

    /// The step to send now. What was only owed is over with it.
    fn take(&mut self) -> RemoteMove {
        let step = self.step();
        self.travel.take();
        self.turn.take();
        step
    }

    /// The arrows, however fast each one moves the robot.
    fn arrows(&self) -> (Option<Travel>, Option<Side>) {
        let travel = self.travel.held.map(|(travel, _)| travel);
        (travel, self.turn.held.map(|(side, _)| side))
    }
}

struct Lease {
    id: Uuid,
    device: Uuid,
    epoch: u64,
    started: Instant,
    reverse_enabled: bool,
    intent: Mutex<Option<Intent>>,
    /// Wakes the drive for a new wish, so that it does not wait for the next tick.
    wished: Notify,
    cancel: watch::Sender<bool>,
    outcome: watch::Sender<Option<&'static str>>,
}

impl Lease {
    fn new(device: Uuid, epoch: u64, reverse_enabled: bool) -> Self {
        Self {
            id: Uuid::new_v4(),
            device,
            epoch,
            started: Instant::now(),
            reverse_enabled,
            intent: Mutex::new(None),
            wished: Notify::new(),
            cancel: watch::channel(false).0,
            outcome: watch::channel(None).0,
        }
    }

    /// Takes what is held now. It must come before the previous request lapsed, and in its order.
    fn wish(&self, heading: Heading, sequence: u64, now: Instant) -> bool {
        let mut intent = self.intent.lock().intact();
        let last = intent.unwrap_or(Intent {
            travel: Arrow::RELEASED,
            turn: Arrow::RELEASED,
            sequence: 0,
            unchanged: now,
            updated: self.started,
        });
        let reverse = matches!(heading.travel, Some((Travel::Reverse, _)));
        if *self.cancel.borrow()
            || sequence <= last.sequence
            || now.saturating_duration_since(last.updated) >= HEARTBEAT
            || reverse && !self.reverse_enabled
        {
            return false;
        }
        let mut next = Intent {
            sequence,
            updated: now,
            ..last
        };
        next.travel.set(heading.travel);
        next.turn.set(heading.turn);
        if next.arrows() != last.arrows() {
            next.unchanged = now;
        }
        *intent = Some(next);
        self.wished.notify_one();
        true
    }

    fn rest(&self, sequence: u64, now: Instant) -> bool {
        let driven = self.intent.lock().intact().is_some();
        driven && self.wish(Heading::default(), sequence, now)
    }
}

#[derive(Default)]
pub(super) struct Drive {
    active: Mutex<Option<Arc<Lease>>>,
    last: Mutex<Option<(Uuid, &'static str)>>,
    last_confirmed_stop: Mutex<Option<ConfirmedStop>>,
    navigation: Mutex<Option<Navigation>>,
}

/// Where a robot was sent. After a restart of the engine it is no longer known.
pub(super) struct Destination {
    pub(super) map: String,
    pub(super) point: [f64; 2],
}

/// A drive to a point, from the answer of the robot until it stands again.
struct Navigation {
    id: Uuid,
    device: Uuid,
    epoch: u64,
    destination: Option<Destination>,
    since: Instant,
    started: bool,
    rests: u8,
    over: Option<(Instant, &'static str)>,
}

// The last frame of the map arrives a few seconds after the robot stopped.
const ARRIVAL_RADIUS_MM: f64 = 350.;
// A robot that did not set out by then stays where it is.
const SET_OUT: Duration = Duration::from_secs(30);

impl Navigation {
    fn new(device: Uuid, epoch: u64, destination: Option<Destination>) -> Self {
        Self {
            id: Uuid::new_v4(),
            device,
            epoch,
            destination,
            since: Instant::now(),
            started: false,
            rests: 0,
            over: None,
        }
    }

    /// Takes one report of the robot. `true`: it stands, and the drive is over. A robot that stands
    /// sends no new position, so only what it says about its work can tell. At rest before it was
    /// seen under way, it may still be about to set out.
    fn observe(&mut self, at_rest: bool, now: Instant) -> bool {
        self.started |= !at_rest;
        let counts = at_rest && (self.started || now.duration_since(self.since) >= SET_OUT);
        self.rests = if counts { self.rests + 1 } else { 0 };
        self.rests >= 2
    }

    fn outcome(&self, live: &Value) -> &'static str {
        let near = self.destination.as_ref().is_some_and(|destination| {
            let pose = &live["robot"];
            live["id"].as_str() == Some(&destination.map)
                && pose["x"]
                    .as_f64()
                    .zip(pose["y"].as_f64())
                    .is_some_and(|(x, y)| {
                        let [to_x, to_y] = destination.point;
                        (x - to_x).hypot(y - to_y) <= ARRIVAL_RADIUS_MM
                    })
        });
        if near { "arrived" } else { "ended" }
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
    pub(super) fn forget_navigation(&self) {
        *self.navigation.lock().intact() = None;
    }

    /// The robot is driven by hand now, also while it rests between two arrows.
    pub(super) fn steered(&self, device: Uuid, epoch: u64) -> bool {
        self.active
            .lock()
            .intact()
            .as_ref()
            .is_some_and(|lease| lease.device == device && lease.epoch == epoch)
    }

    /// The robot moves outside a cleaning, or has just stopped: its position is read often.
    pub(super) fn tracking_pose(&self, device: Uuid, epoch: u64) -> bool {
        const LAST_FRAMES: Duration = Duration::from_secs(6);
        let navigation = self
            .navigation
            .lock()
            .intact()
            .as_ref()
            .is_some_and(|navigation| {
                navigation.device == device
                    && navigation.epoch == epoch
                    && navigation
                        .over
                        .is_none_or(|(at, _)| at.elapsed() < LAST_FRAMES)
            });
        if navigation || self.steered(device, epoch) {
            return true;
        }
        self.last_confirmed_stop
            .lock()
            .intact()
            .as_ref()
            .is_some_and(|stop| {
                stop.device == device && stop.epoch == epoch && stop.at.elapsed() < LAST_FRAMES
            })
    }

    pub(super) fn poisoned(&self) -> bool {
        let Self {
            active,
            last,
            last_confirmed_stop,
            navigation,
        } = self;
        active.is_poisoned()
            || last.is_poisoned()
            || last_confirmed_stop.is_poisoned()
            || navigation.is_poisoned()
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
        let lease = Lease::new(Uuid::new_v4(), 0, false);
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
    let navigation = app
        .drive
        .navigation
        .lock()
        .intact()
        .as_ref()
        .filter(|navigation| Some(navigation.device) == selected)
        .map(|navigation| navigation.over.map_or("moving", |(_, outcome)| outcome));
    Ok(Json(
        json!({ "available": available, "reverseAvailable": reverse_available, "stopUncertain": stop_uncertain && !active,
        "goToAvailable": go_to_available, "leaveDockAvailable": available, "navigationPending": navigation_pending,
        "navigation": navigation, "coordinatedSteering": available }),
    ))
}

pub(super) async fn command(
    State(app): State<App>,
    Json(request): Json<Request>,
) -> Result<Json<Value>, IssueError> {
    match request {
        Request::Arm { device } => arm(app, device).await,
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
            pace,
            steer: side,
        } => steer(&app, lease, |current| {
            Heading::new(direction, pace, side)
                .is_some_and(|heading| current.wish(heading, sequence, Instant::now()))
        }),
        Request::Rest { lease, sequence } => steer(&app, lease, |current| {
            current.rest(sequence, Instant::now())
        }),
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

fn steer(
    app: &Bridge,
    lease: Uuid,
    renew: impl FnOnce(&Lease) -> bool,
) -> Result<Json<Value>, IssueError> {
    let active = app.drive.active.lock().intact();
    if let Some(current) = active.as_ref().filter(|current| current.id == lease) {
        return Ok(Json(json!({ "accepted": renew(current) })));
    }
    // The page can send this just before it learns that the drive is over. That is no conflict.
    let ended = stop_path(&app.drive.last).is_some_and(|(id, _)| id == lease);
    if ended {
        Ok(Json(json!({ "accepted": false })))
    } else {
        Err(StatusCode::CONFLICT.into())
    }
}

/// Follows a robot that was sent to a point until it says that it stands, and then lets other movements
/// begin. The robot is asked directly: a report that was lost must not keep a standing robot blocked.
/// Without a destination it was sent before this engine started, or before the robot was selected again.
pub(super) fn follow_navigation(
    app: &App,
    robot: Arc<Robot>,
    device: Uuid,
    epoch: u64,
    destination: Option<Destination>,
) {
    let navigation = Navigation::new(device, epoch, destination);
    let (id, since) = (navigation.id, navigation.since);
    *app.drive.navigation.lock().intact() = Some(navigation);
    let app = app.clone();
    tokio::spawn(async move {
        let mut shutdown = app.shutdown.subscribe();
        let mut resting = false;
        loop {
            let pause = match since.elapsed() {
                _ if resting => Duration::from_millis(700),
                age if age < Duration::from_secs(300) => Duration::from_secs(2),
                _ => Duration::from_secs(15),
            };
            tokio::select! {
                _ = shutdown.changed() => return,
                _ = tokio::time::sleep(pause) => {}
            }
            if !followed(&app, id, epoch) {
                return;
            }
            let stop = app.stop.subscribe();
            let Some((_, at_rest)) = read_work(&app, &robot, epoch).await else {
                resting = false;
                continue;
            };
            resting = at_rest;
            let over = {
                let mut navigation = app.drive.navigation.lock().intact();
                let Some(current) = navigation.as_mut().filter(|current| current.id == id) else {
                    return;
                };
                current.observe(at_rest, Instant::now())
            };
            if over && navigation_over(&app, id, device, epoch, &stop) {
                return;
            }
        }
    });
}

fn followed(app: &Bridge, id: Uuid, epoch: u64) -> bool {
    app.live.read().intact().epoch == epoch
        && app
            .drive
            .navigation
            .lock()
            .intact()
            .as_ref()
            .is_some_and(|navigation| navigation.id == id)
}

/// Clears the interlock of a robot that stands. `false`: a command is under way, and may change that.
fn navigation_over(
    app: &Bridge,
    id: Uuid,
    device: Uuid,
    epoch: u64,
    stop: &watch::Receiver<u64>,
) -> bool {
    let Ok(_gate) = app.commands.try_lock() else {
        return false;
    };
    let live = app.live.read().intact();
    if live.epoch != epoch || stop.has_changed().unwrap_or(true) {
        return false;
    }
    let mut navigation = app.drive.navigation.lock().intact();
    let Some(current) = navigation.as_mut().filter(|current| current.id == id) else {
        return false;
    };
    let cleared = !NavigationRecord::blocked(&app.data_dir, device)
        || NavigationRecord::for_recovery(&app.data_dir, device)
            .and_then(MotionRecord::clear)
            .is_ok();
    if cleared {
        current.over = Some((Instant::now(), current.outcome(&live.snapshot["live"])));
    }
    cleared
}

/// Asks the robot what it does and shows it. Whether it stands and has no work; `None`: no answer.
async fn read_work(app: &Bridge, robot: &Robot, epoch: u64) -> Option<(&'static str, bool)> {
    let observed = std::time::Instant::now();
    let read = commands::navigation_status(robot);
    let (status, at_rest) = tokio::time::timeout(Duration::from_secs(4), read)
        .await
        .ok()?
        .ok()?;
    let source = Observation::Http(Vec::new());
    publish_status(app, epoch, robot, &status, observed, source);
    Some((commands::phase(&status), at_rest))
}

/// The robot leaves remote control by itself, some seconds after its last step. Other work has to wait for
/// that, so it is asked about it instead of waiting for its next report.
fn follow_release(app: App, robot: Arc<Robot>, device: Uuid, epoch: u64) {
    tokio::spawn(async move {
        let limit = Instant::now() + MAX_REST;
        while Instant::now() < limit
            && app.live.read().intact().epoch == epoch
            && !app.drive.steered(device, epoch)
        {
            let work = read_work(&app, &robot, epoch).await;
            if work.is_some_and(|(phase, _)| phase != "unknown") {
                return;
            }
            tokio::time::sleep(Duration::from_millis(1200)).await;
        }
    });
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
    app.drive.forget_navigation();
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
    let reverse_enabled = unit_allowed(
        device,
        std::env::var_os("DREAME_MANUAL_REVERSE_TRIAL").as_deref(),
    );
    let lease = Arc::new(Lease::new(device, epoch, reverse_enabled));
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
    tokio::spawn(run(
        app,
        robot,
        lease,
        gate,
        explicit_stop,
        SteeringTime { deadline, turn },
    ));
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

/// How long a lease may still send steps, and the permit of a robot that several computers share.
struct SteeringTime {
    deadline: Instant,
    turn: Option<DrivePermit>,
}

impl SteeringTime {
    fn left(&self, now: Instant) -> Duration {
        self.deadline.saturating_duration_since(now)
    }

    /// At rest there is time to renew early. A robot whose first step waits for a rest has nothing to renew.
    fn renewal_due(&self, moving: bool, stands: bool, now: Instant) -> bool {
        let before = if moving { RENEW_MOVING } else { RENEW_BEFORE };
        (moving || stands) && self.left(now) <= before
    }

    /// Sends one step. `false`: the robot did not acknowledge it.
    async fn send(&self, robot: &Robot, step: RemoteMove, nonce: &mut u16) -> bool {
        let step = remote_move(step, false, *nonce);
        *nonce = nonce.wrapping_add(1);
        if let Some(turn) = &self.turn {
            turn.permit.track_transport();
        }
        let sent = commands::send_once(robot, &step);
        tokio::time::timeout(Duration::from_millis(1500), sent)
            .await
            .ok()
            .and_then(Result::ok)
            .flatten()
            == Some(0)
    }

    /// Only for a robot that acknowledged its stop: nothing of the old permit is still under way, so
    /// it is given back before the next one is asked for. `false`: another computer has the robot.
    async fn renew(&mut self, app: &App, lease: &Lease) -> bool {
        if let Some(turn) = self.turn.take() {
            turn.permit.mark_settled();
        }
        let permit = motion_permit(app, lease.device, lease.epoch, "drive");
        let Ok(Ok(turn)) = tokio::time::timeout(Duration::from_secs(3), permit).await else {
            return false;
        };
        let now = Instant::now();
        self.deadline =
            steering_deadline(now, turn.as_ref().map(|turn| turn.permit.deadline().into()));
        self.turn = turn;
        self.left(now) > RENEW_BEFORE
    }
}

async fn run(
    app: App,
    robot: Arc<Robot>,
    lease: Arc<Lease>,
    gate: OwnedMutexGuard<()>,
    mut explicit_stop: watch::Receiver<u64>,
    mut time: SteeringTime,
) {
    let mut tick = tokio::time::interval(Duration::from_millis(80));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut shutdown = app.shutdown.subscribe();
    let mut cancel = lease.cancel.subscribe();
    let started = lease.started;
    let (device, epoch) = (lease.device, lease.epoch);
    let mut next = started;
    let mut nonce = nonce(lease.id);
    let mut last_step = None;
    let mut stepped = false;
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
            _ = tokio::time::sleep_until(time.deadline) => break,
            _ = async { tokio::select! { _ = tick.tick() => {}, _ = lease.wished.notified() => {} } } => {
                let instant = Instant::now();
                if instant >= time.deadline || !healthy(&app, &robot, epoch) { break; }
                let Ok(intent) = lease.intent.lock().map(|intent| *intent) else { break; };
                let Some(intent) = intent else {
                    if instant.duration_since(started) >= HEARTBEAT { break; }
                    continue;
                };
                if instant.duration_since(intent.updated) >= HEARTBEAT { break; }
                let moving = intent.moving();
                let limit = if moving { MAX_HOLD } else { MAX_REST };
                if instant.saturating_duration_since(intent.unchanged) >= limit { break; }
                let stands = last_step.is_none_or(|step| step == RemoteMove::STOP);
                if time.renewal_due(moving, stands, instant) {
                    // The permit of a robot that moves ends too. It stands still until it has the next
                    // one, and goes on when the arrow is still held.
                    if !stands {
                        last_step = Some(RemoteMove::STOP);
                        if !time.send(&robot, RemoteMove::STOP, &mut nonce).await {
                            motion_uncertain = true;
                            break;
                        }
                    }
                    let renewed = tokio::select! {
                        biased;
                        _ = explicit_stop.changed() => break,
                        _ = cancel.changed() => break,
                        _ = shutdown.changed() => break,
                        renewed = time.renew(&app, &lease) => renewed,
                    };
                    if !renewed { break; }
                    stepped = false; // A long drive is read again, so that its safety data stays recent.
                    continue;
                }
                // Repeat at the qualified cadence. A changed step, or a new touch, replaces the
                // previous one immediately after its acknowledgement, never concurrently.
                let repeats =
                    |intent: &Intent| last_step == Some(intent.step()) && !intent.waits();
                if instant < next && repeats(&intent) { continue; }
                if record.is_none() {
                    match MotionRecord::begin(&app.data_dir, device) {
                        Ok(entry) => record = Some(entry),
                        Err(_) => { storage_uncertain = true; break; }
                    }
                }
                // Creating a durable record can take time. Re-read the newest intent so a
                // direction superseded during the disk write is not sent to the robot.
                if *cancel.borrow() || *shutdown.borrow() || explicit_stop.has_changed().unwrap_or(true) ||
                    Instant::now() >= time.deadline || !healthy(&app, &robot, epoch) { break; }
                let step = {
                    let Ok(mut intent) = lease.intent.lock() else { break; };
                    let Some(intent) = intent.as_mut() else { break; };
                    if intent.updated.elapsed() >= HEARTBEAT { break; }
                    if Instant::now() < next && repeats(intent) { continue; }
                    intent.take()
                };
                next = Instant::now() + Duration::from_millis(REMOTE_REPEAT_MS);
                last_step = Some(step);
                let first = !std::mem::replace(&mut stepped, true);
                if !time.send(&robot, step, &mut nonce).await { motion_uncertain = true; break; }
                if first {
                    // Now the robot is in remote control, also for a page that waits for it to be free.
                    let (app, robot) = (app.clone(), robot.clone());
                    tokio::spawn(async move { read_work(&app, &robot, epoch).await });
                }
            }
        }
    }
    lease.cancel.send_replace(true);
    let mut outcome = if last_step == Some(RemoteMove::STOP) && !motion_uncertain {
        // At rest: the robot already acknowledged that it stands still.
        "stopAcknowledged"
    } else if last_step.is_some() {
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
        && let Some(turn) = &time.turn
    {
        turn.permit.mark_settled();
    }
    drop(time);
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
    drop(active);
    if outcome == "stopAcknowledged" {
        follow_release(app.clone(), robot, device, epoch);
    }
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
mod simulated_tests;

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
    fn a_robot_that_moves_renews_its_permit_late_and_one_at_rest_early() {
        let now = Instant::now();
        let time = |seconds| SteeringTime {
            deadline: now + Duration::from_secs(seconds),
            turn: None,
        };
        assert!(!time(3).renewal_due(true, false, now));
        assert!(time(1).renewal_due(true, false, now));
        assert!(time(3).renewal_due(false, true, now));
        assert!(!time(5).renewal_due(false, true, now));
        // Released, but its stop was not sent yet.
        assert!(!time(3).renewal_due(false, false, now));
    }

    #[test]
    fn a_navigation_is_over_when_the_robot_says_twice_that_it_stands() {
        let destination = || Destination {
            map: "1".into(),
            point: [1000., 0.],
        };
        let mut navigation = Navigation::new(Uuid::nil(), 1, Some(destination()));
        let now = navigation.since;
        // It answered, and did not set out yet.
        assert!(!navigation.observe(true, now));
        assert!(!navigation.observe(true, now));
        assert!(!navigation.observe(false, now));
        assert!(!navigation.observe(true, now));
        assert!(!navigation.observe(false, now), "it went on");
        assert!(!navigation.observe(true, now));
        assert!(navigation.observe(true, now));

        // One that never set out stays where it is.
        let mut stayed = Navigation::new(Uuid::nil(), 1, None);
        let later = stayed.since + SET_OUT;
        assert!(!stayed.observe(true, later));
        assert!(stayed.observe(true, later));

        let live = |id: &str, x: f64| json!({ "id": id, "robot": { "x": x, "y": 0. } });
        assert_eq!(navigation.outcome(&live("1", 900.)), "arrived");
        for elsewhere in [live("1", 100.), live("2", 1000.), Value::Null] {
            assert_eq!(navigation.outcome(&elsewhere), "ended");
        }
        assert_eq!(stayed.outcome(&live("1", 1000.)), "ended");
    }

    #[tokio::test]
    async fn the_end_of_a_navigation_frees_the_robot_unless_a_stop_is_under_way() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let app = Bridge::new("127.0.0.1:0".into(), PathBuf::new(), root.clone());
        let device = Uuid::new_v4();
        let epoch = app.reset(json!({ "device": { "id": device } }));
        let _pending = NavigationRecord::begin(&root, device).unwrap();
        let navigation = Navigation::new(device, epoch, None);
        let id = navigation.id;
        *app.drive.navigation.lock().unwrap() = Some(navigation);
        let shown = async || status(State(app.clone())).await.unwrap().0;
        assert_eq!(shown().await["navigation"], "moving");
        assert!(followed(&app, id, epoch));
        assert!(!followed(&app, id, epoch + 1));

        let stop = app.stop.subscribe();
        app.stop.send_modify(|count| *count += 1);
        assert!(!navigation_over(&app, id, device, epoch, &stop));
        let stop = app.stop.subscribe();
        let busy = app.commands.lock().await;
        assert!(!navigation_over(&app, id, device, epoch, &stop));
        drop(busy);
        assert_eq!(shown().await["navigationPending"], true);

        assert!(navigation_over(&app, id, device, epoch, &stop));
        assert_eq!(shown().await["navigationPending"], false);
        assert_eq!(shown().await["navigation"], "ended");
        app.drive.forget_navigation();
        assert_eq!(shown().await["navigation"], Value::Null);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn a_step_for_a_drive_that_just_ended_is_answered_and_is_no_conflict() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let app = Bridge::new("127.0.0.1:0".into(), PathBuf::new(), root.clone());
        let lease = Uuid::new_v4();
        let rest = || {
            command(
                State(app.clone()),
                Json(Request::Rest { lease, sequence: 2 }),
            )
        };
        assert_eq!(rest().await.err(), Some(StatusCode::CONFLICT.into()));
        *app.drive.last.lock().unwrap() = Some((lease, "stopAcknowledged"));
        assert_eq!(rest().await.unwrap().0, json!({ "accepted": false }));
        let _ = fs::remove_dir_all(root);
    }

    use crate::timestamp;

    #[test]
    fn pose_tracking_is_limited_to_the_active_or_just_stopped_robot_session() {
        let drive = Drive::default();
        let device = Uuid::new_v4();
        let epoch = 7;
        assert!(!drive.tracking_pose(device, epoch));
        *drive.active.lock().unwrap() = Some(Arc::new(Lease::new(device, epoch, false)));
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
        let Request::Hold {
            direction, pace, ..
        } = serde_json::from_value(json!({
            "action": "hold", "lease": Uuid::nil(), "sequence": 1, "direction": "reverse"
        }))
        .unwrap()
        else {
            panic!("expected hold")
        };
        // A page of an earlier version names no pace.
        assert_eq!(
            only(direction, pace).motion(),
            RemoteMove {
                forward: -200,
                turn: 0
            }
        );
        let dreame_model::commands::Command::SetProperty { value, .. } =
            remote_move(only(direction, pace).motion(), false, 1)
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

    fn only(direction: Direction, pace: Pace) -> Heading {
        Heading::new(direction, pace, None).unwrap()
    }

    fn steered(direction: Direction, side: Side, pace: Pace) -> Heading {
        Heading::new(direction, Pace::Full, Some(Steer { side, pace })).unwrap()
    }

    #[test]
    fn lease_accepts_latest_direction_but_rejects_stale_or_cancelled_inputs() {
        let mut lease = Lease::new(Uuid::nil(), 0, false);
        let now = lease.started;
        let hold = |lease: &Lease, sequence, direction, at| {
            lease.wish(only(direction, Pace::Full), sequence, at)
        };
        assert!(!lease.rest(1, now), "nothing to rest from");
        assert!(!hold(&lease, 0, Direction::Left, now));
        assert!(hold(&lease, 1, Direction::Left, now));
        assert!(!hold(&lease, 1, Direction::Forward, now));
        assert!(hold(&lease, 2, Direction::Right, now));
        assert!(!hold(&lease, 1, Direction::Left, now));
        assert!(!lease.rest(2, now));
        assert!(!hold(&lease, 3, Direction::Reverse, now));
        assert_eq!(
            lease.intent.lock().unwrap().unwrap().step(),
            RemoteMove::RIGHT
        );
        lease.reverse_enabled = true;
        assert!(hold(&lease, 3, Direction::Reverse, now));
        assert!(!hold(&lease, 4, Direction::Left, now + HEARTBEAT));
        assert!(!lease.rest(4, now + HEARTBEAT));
        lease.cancel.send_replace(true);
        assert!(!hold(&lease, 4, Direction::Left, now));
        assert!(!lease.rest(4, now));
    }

    #[test]
    fn a_touch_moves_once_and_a_release_rests_without_ending_the_lease() {
        let lease = Lease::new(Uuid::nil(), 0, true);
        let now = lease.started;
        let take = || lease.intent.lock().unwrap().as_mut().unwrap().take();
        let gentle = only(Direction::Left, Pace::Gentle).motion();
        assert_eq!((gentle.forward, gentle.turn), (0, 45));

        // Released before the first step was sent: one gentle step, then rest.
        assert!(lease.wish(only(Direction::Left, Pace::Gentle), 1, now));
        assert!(lease.rest(2, now));
        assert!(lease.rest(3, now));
        assert_eq!(take(), gentle);
        assert_eq!(take(), RemoteMove::STOP);

        // A long press goes on at full speed, and its release adds no further step.
        assert!(lease.wish(only(Direction::Left, Pace::Gentle), 4, now));
        assert_eq!(take(), gentle);
        assert!(lease.wish(only(Direction::Left, Pace::Full), 5, now));
        assert!(lease.rest(6, now));
        assert_eq!(take(), RemoteMove::STOP);

        // Another direction is a new press, also when the first is still held.
        assert!(lease.wish(only(Direction::Left, Pace::Full), 7, now));
        assert_eq!(take(), RemoteMove::LEFT);
        assert!(lease.wish(only(Direction::Forward, Pace::Gentle), 8, now));
        assert!(lease.rest(9, now));
        assert_eq!(take(), only(Direction::Forward, Pace::Gentle).motion());
        assert_eq!(take(), RemoteMove::STOP);

        // A second touch during the wait for the first replaces it and is not lost.
        assert!(lease.wish(only(Direction::Reverse, Pace::Gentle), 10, now));
        assert!(lease.rest(11, now));
        assert!(lease.wish(only(Direction::Reverse, Pace::Gentle), 12, now));
        assert_eq!(take(), only(Direction::Reverse, Pace::Gentle).motion());
        // What is still held stays the wish until it is released.
        assert_eq!(take(), only(Direction::Reverse, Pace::Gentle).motion());
    }

    #[test]
    fn steering_bends_the_way_and_the_drive_goes_on_after_it() {
        let lease = Lease::new(Uuid::nil(), 0, true);
        let now = lease.started;
        let intent = || lease.intent.lock().unwrap().unwrap();
        let take = || {
            let step = lease.intent.lock().unwrap().as_mut().unwrap().take();
            (step.forward, step.turn)
        };
        let straight = only(Direction::Forward, Pace::Full);
        let left = |pace| steered(Direction::Forward, Side::Left, pace);
        assert!(lease.wish(straight, 1, now));
        assert_eq!(take(), (300, 0));

        // A touch of the arrow to the side that is over before its step was sent: one bent step, then on.
        assert!(lease.wish(left(Pace::Gentle), 2, now));
        assert!(lease.wish(straight, 3, now));
        assert!(intent().waits());
        assert_eq!((take(), take()), ((300, 45), (300, 0)));
        assert!(!intent().waits());

        // Held, it bends more, and less than a turn on the spot. The side can change without a stop.
        assert!(lease.wish(left(Pace::Gentle), 4, now));
        assert_eq!(take(), (300, 45));
        assert!(lease.wish(left(Pace::Full), 5, now));
        assert_eq!(take(), (300, 75));
        let right = steered(Direction::Forward, Side::Right, Pace::Gentle);
        assert!(lease.wish(right, 6, now));
        assert_eq!(take(), (300, -45));
        assert!(lease.wish(straight, 7, now));
        assert_eq!((take(), take()), ((300, 0), (300, 0)));

        // Backwards the arrow still names the side to which the robot goes.
        let back = |side| steered(Direction::Reverse, side, Pace::Gentle).motion();
        assert_eq!(
            (back(Side::Left).forward, back(Side::Left).turn),
            (-200, -45)
        );
        assert_eq!(back(Side::Right).turn, 45);
        // Letting go of forward leaves the turn, now on the spot.
        assert!(lease.wish(right, 8, now));
        assert_eq!(take(), (300, -45));
        assert!(lease.wish(only(Direction::Right, Pace::Gentle), 9, now));
        assert_eq!(take(), (0, -45));
    }

    #[test]
    fn only_arrows_that_nobody_touches_run_out_of_time() {
        let lease = Lease::new(Uuid::nil(), 0, true);
        let unchanged = || lease.intent.lock().unwrap().unwrap().unchanged;
        let at = |tenths: u64| lease.started + Duration::from_millis(tenths * 100);
        let straight = |pace| only(Direction::Forward, pace);
        assert!(lease.wish(straight(Pace::Gentle), 1, at(1)));
        assert!(lease.wish(straight(Pace::Full), 2, at(6)));
        assert_eq!(unchanged(), at(1));
        let bend = steered(Direction::Forward, Side::Left, Pace::Gentle);
        assert!(lease.wish(bend, 3, at(8)));
        assert_eq!(unchanged(), at(8));
        assert!(lease.wish(straight(Pace::Full), 4, at(9)));
        assert_eq!(unchanged(), at(9));
    }

    #[test]
    fn rest_is_its_own_request_and_takes_no_direction() {
        let body = json!({ "action": "rest", "lease": Uuid::nil(), "sequence": 2 });
        assert!(matches!(
            serde_json::from_value(body),
            Ok(Request::Rest { sequence: 2, .. })
        ));
        for body in [
            json!({ "action": "rest", "lease": Uuid::nil(), "sequence": 2, "direction": "left" }),
            json!({ "action": "hold", "lease": Uuid::nil(), "sequence": 2, "direction": "left", "pace": "fast" }),
            json!({ "action": "hold", "lease": Uuid::nil(), "sequence": 2, "direction": "forward", "steer": { "side": "reverse", "pace": "full" } }),
        ] {
            assert!(serde_json::from_value::<Request>(body).is_err());
        }
        let side = Steer {
            side: Side::Left,
            pace: Pace::Full,
        };
        assert_eq!(Heading::new(Direction::Right, Pace::Full, Some(side)), None);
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
