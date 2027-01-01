//! Follows one robot from its selection until another is selected: reports, status reads and maps.
mod discovery_cache;
mod floors;

use super::notifications::Notifications;
use super::{Observation, publish_status, update_freshness};
use crate::fault::Intact;
use crate::{App, account::device, maps, recovery, telemetry, timestamp};
use dreame::robot::ConnectionState;
use dreame::{Event, Robot};
use dreame_cloud::{CloudClient, DeviceInfo};
use floors::{FloorRead, FrameRead};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};
use tokio::time::{Interval, MissedTickBehavior};
use uuid::Uuid;

/// A read in the background. Dropping it ends the read, so an answer about an old floor cannot arrive.
pub(super) struct ScopedJob(tokio::task::JoinHandle<()>);

impl ScopedJob {
    pub(super) fn spawn(work: impl Future<Output = ()> + Send + 'static) -> Option<Self> {
        Some(Self(tokio::spawn(work)))
    }
}

impl Drop for ScopedJob {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn idle(job: Option<&ScopedJob>) -> bool {
    job.is_none_or(|job| job.0.is_finished())
}

type Channel<T> = (mpsc::Sender<T>, mpsc::Receiver<T>);

/// Failed reads of the running shortcut's stages in one job. The page then shows no stage number.
const SHORTCUT_ATTEMPTS: u8 = 6;

struct Timers {
    // Map downloads have their own cadence, so they never block MQTT event consumption.
    maps: Interval,
    progress: Interval,
    // The manual-drive view needs position updates outside a cleaning job.
    // Read only the existing cloud frame; never send request_map while steering.
    drive_pose: Interval,
    visible_pose: Interval,
    refresh: Interval,
    freshness: Interval,
    shortcut: Interval,
}

impl Timers {
    async fn start() -> Self {
        let every = |seconds, missed| {
            let mut timer = tokio::time::interval(Duration::from_secs(seconds));
            timer.set_missed_tick_behavior(missed);
            timer
        };
        let mut refresh = every(45, MissedTickBehavior::Delay);
        refresh.tick().await;
        Self {
            maps: every(120, MissedTickBehavior::Delay),
            progress: every(20, MissedTickBehavior::Delay),
            drive_pose: every(3, MissedTickBehavior::Skip),
            visible_pose: every(1, MissedTickBehavior::Skip),
            refresh,
            freshness: every(5, MissedTickBehavior::Skip),
            shortcut: every(10, MissedTickBehavior::Skip),
        }
    }
}

/// What the robot does now, as the last report says.
#[derive(Default)]
struct Activity {
    job: bool,
    scope: Option<String>,
    moving_cleaner: bool,
    returning: bool,
    working: bool,
    charging: bool,
    paused: bool,
}

impl Activity {
    fn of(snapshot: &Value) -> Self {
        Self {
            job: snapshot["cleaningJob"].as_bool().unwrap_or(false),
            scope: snapshot["cleaningScope"].as_str().map(str::to_owned),
            // A job in a state that has no name here is followed on the map all the same.
            moving_cleaner: snapshot["phase"] == "cleaning"
                || snapshot["phase"] == "unknown" && snapshot["cleaningJob"] == true,
            returning: super::returning_to_dock(snapshot),
            working: snapshot["workActive"] == true,
            charging: snapshot["charging"] == true,
            paused: snapshot["phase"] == "paused",
        }
    }
}

struct Worker<'a> {
    app: &'a App,
    epoch: u64,
    client: Arc<CloudClient>,
    id: Uuid,
    info: DeviceInfo,
    robot: Arc<Robot>,
    events: Option<Notifications>,
    /// The last report on this connection. An open connection can also stay silent.
    heard: Option<Instant>,
    /// Somebody looks at the map.
    watched: bool,
    timers: Timers,
    activity: Activity,
    /// The last scope that was reported during this job.
    job_scope: Option<String>,
    /// The task of the robot that is followed. A program can have several, one after another.
    task: u64,
    job_generation: u64,
    /// The job whose shortcut was read, or whose reads are still to be tried.
    shortcut_reads: (u64, u8),

    version: u8,
    tracker: maps::LiveMap,
    /// The floor whose live frames are followed, and how it was recognized.
    active_id: Option<i64>,
    active_authority: Option<maps::FloorAuthority>,
    /// The rooms of that floor, to tell how much of them is cleaned.
    room_floor: Option<maps::RoomFloor>,
    floor_generation: u64,
    last_frame: Option<Instant>,
    last_floor_read: Option<Instant>,
    last_full_request: Option<Instant>,

    requested_maps: watch::Receiver<u64>,
    last_map_request: u64,
    map_refresh_pending: bool,
    refresh_after_transition: bool,
    map_retries: u64,

    pending_map: Option<ScopedJob>,
    pending_progress: Option<ScopedJob>,
    pending_status: Option<ScopedJob>,
    pending_discovery: Option<ScopedJob>,
    pending_shortcut: Option<ScopedJob>,
    next_discovery: Instant,
    floors: (mpsc::Sender<FloorRead>, mpsc::Receiver<FloorRead>),
    frames: (mpsc::Sender<FrameRead>, mpsc::Receiver<FrameRead>),
    discovered: (mpsc::Sender<Robot>, mpsc::Receiver<Robot>),
    shortcuts: Channel<(u64, telemetry::ShortcutPlan)>,
}

fn project_capabilities(snapshot: &mut Value, robot: &Robot, reused: bool) {
    use dreame_model::Feature;
    let freshness = &mut snapshot["freshness"];
    freshness["capabilities"] = json!(robot.capabilities().is_some());
    let Some(caps) = robot.capabilities() else {
        return;
    };
    let mut found = Vec::new();
    if caps.feature(Feature::MultiFloorMap) {
        found.push("identifiedMultiFloorMap");
    }
    if caps.feature(Feature::Shortcuts) {
        found.push("identifiedShortcuts");
    }
    if caps.feature(Feature::CarpetRecognition) {
        found.push("identifiedCarpetRecognition");
    }
    if caps.feature(Feature::AiDetection) {
        found.push("identifiedAiDetection");
    }
    if caps.feature(Feature::SelfWashBase) {
        found.push("identifiedSelfWashBase");
    }
    if caps.feature(Feature::AutoEmptyBase) {
        found.push("identifiedAutoEmptyBase");
    }
    if caps.feature(Feature::MopExtend) {
        found.push("identifiedMopExtend");
    }
    if caps.feature(Feature::Detergent) {
        found.push("identifiedDetergent");
    }
    if caps.feature(Feature::CleaningProgress) {
        found.push("identifiedCleaningProgress");
    }
    if caps.present(dreame_cloud::PropId::new(28, 28)) {
        found.push("identified28");
    }
    if caps.present(dreame_cloud::PropId::new(28, 38)) {
        found.push("identified38");
    }
    if caps.present(dreame_cloud::PropId::new(28, 48)) {
        found.push("identified48");
    }
    if caps.present(dreame_cloud::PropId::new(28, 51)) {
        found.push("identified51");
    }
    if caps.present(dreame_cloud::PropId::new(28, 60)) {
        found.push("identified60");
    }
    if caps.present(dreame_cloud::PropId::new(28, 61)) {
        found.push("identified61");
    }
    if caps.present(dreame_cloud::PropId::new(28, 95)) {
        found.push("identified95");
    }
    freshness["identified"] = json!(found);
    freshness["discovery"] = json!(if reused {
        "saved"
    } else if caps.complete() && caps.counts().2 == 0 {
        "current"
    } else {
        "partial"
    });
}

pub(crate) async fn run_worker(
    app: &App,
    epoch: u64,
    client: Arc<CloudClient>,
    id: Uuid,
    info: DeviceInfo,
) {
    let mut robot = Robot::cloud(client.clone(), info.clone());
    let remembered = discovery_cache::load(&app.data_dir, id, &robot).await;
    let reused = remembered.is_some();
    if let Some(caps) = remembered {
        robot.set_capabilities(caps);
    } else if matches!(
        tokio::time::timeout(Duration::from_secs(35), robot.discover(&Default::default())).await,
        Ok(Ok(_))
    ) {
        discovery_cache::save(&app.data_dir, id, &robot);
    }
    let robot = Arc::new(robot);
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
        crate::exclusion_run::project_local_access(&app.data_dir, id, &mut live.snapshot);
        crate::exclusion_run::project_authority(&app.data_dir, id, &mut live.snapshot);
        if live.snapshot["connection"] == "connecting" {
            live.snapshot["connection"] = json!("stale");
        }
        project_capabilities(&mut live.snapshot, &robot, reused);
    });
    if crate::drive::NavigationRecord::blocked(&app.data_dir, id) {
        crate::drive::follow_navigation(app, robot.clone(), id, epoch, None);
    }
    let version = maps::map_version(&robot);
    let mut worker = Worker {
        app,
        epoch,
        id,
        info,
        events: listen(&client, &robot),
        heard: None,
        watched: false,
        client,
        robot,
        timers: Timers::start().await,
        activity: Activity::default(),
        job_scope: None,
        task: 0,
        job_generation: 0,
        shortcut_reads: (0, SHORTCUT_ATTEMPTS),
        version,
        tracker: maps::LiveMap::new(version),
        active_id: None,
        active_authority: None,
        room_floor: None,
        floor_generation: 0,
        last_frame: None,
        last_floor_read: None,
        last_full_request: None,
        requested_maps: app.maps.updates.subscribe(),
        last_map_request: 0,
        map_refresh_pending: false,
        refresh_after_transition: false,
        map_retries: 0,
        pending_map: None,
        pending_progress: None,
        pending_status: None,
        pending_discovery: None,
        pending_shortcut: None,
        next_discovery: Instant::now() + Duration::from_secs(90),
        floors: mpsc::channel(1),
        frames: mpsc::channel(1),
        discovered: mpsc::channel(1),
        shortcuts: mpsc::channel(1),
    };
    while worker.observe_activity() && worker.step().await {}
}

impl Worker<'_> {
    /// Waits for the next report, answer or timer, and handles it. `false`: another robot was selected.
    async fn step(&mut self) -> bool {
        tokio::select! {
            _ = self.timers.freshness.tick() => self.check_freshness(),
            Ok(()) = self.requested_maps.changed() => {
                self.map_refresh_pending = true;
                self.map_retries = 0;
                self.timers.maps.reset_immediately();
                self.timers.refresh.reset_immediately();
            }
            _ = self.timers.maps.tick() => self.read_floors(),
            _ = self.timers.drive_pose.tick() => self.follow_drive(),
            _ = self.timers.visible_pose.tick() => self.follow_for_viewers(),
            _ = self.timers.progress.tick() => self.follow_job(),
            _ = self.timers.refresh.tick() => self.refresh(),
            _ = self.timers.shortcut.tick() => self.read_shortcut(),
            Some((job, plan)) = self.shortcuts.1.recv() => self.shortcut_read(job, plan),
            Some(robot) = self.discovered.1.recv() => self.replace_robot(robot),
            Some(read) = self.floors.1.recv() => return self.floors_read(read),
            Some(read) = self.frames.1.recv() => self.frame_read(read),
            event = next_event(&mut self.events) => self.event(event),
        }
        true
    }

    /// Notices a job that began, ended or paused since the last step.
    fn observe_activity(&mut self) -> bool {
        let now = {
            let live = self.app.live.read().intact();
            if live.epoch != self.epoch || live.snapshot["connection"] == "reauthRequired" {
                return false;
            }
            Activity::of(&live.snapshot)
        };
        let before = &self.activity;
        if before.working && !now.working
            || !before.charging && now.charging
            || !before.paused && now.paused
        {
            self.map_retries = 0;
            self.refresh_after_transition = true;
            self.timers.maps.reset_immediately();
        }
        let changed_scope = now
            .scope
            .as_ref()
            .zip(self.job_scope.as_ref())
            .is_some_and(|(now, before)| now != before);
        let task = self.app.live.read().intact().telemetry.task_number();
        let next_task = task != self.task;
        if next_task {
            self.task = task;
            self.tracker.next_task();
        }
        if now.job && (!before.job || changed_scope || next_task) {
            self.begin_job();
        }
        if !now.job || now.scope.is_some() {
            self.job_scope.clone_from(&now.scope);
        }
        self.activity = now;
        true
    }

    fn begin_job(&mut self) {
        self.job_generation += 1;
        self.shortcut_reads = (self.job_generation, 0);
        self.forget_frames();
        self.app.update(self.epoch, |live| {
            // The next stage begins with a wash in the station. What the stage before it cleaned stays on
            // the map until the robot has something of its own to draw.
            let next_stage = live.snapshot["cleaningTask"]["stage"]
                .as_u64()
                .is_some_and(|stage| stage > 1);
            if let Some(overlay) = live.snapshot["live"].as_object_mut() {
                overlay.remove("activity");
                if !next_stage {
                    overlay.remove("path");
                    overlay.remove("coverage");
                    overlay.insert("activeRooms".into(), json!([]));
                    overlay.remove("activeZones");
                }
            }
            live.snapshot["freshness"]["progressAt"] = Value::Null;
            live.covered = None;
        });
        self.timers.progress.reset_immediately();
    }

    /// Reads the stages of the shortcut once in every job of it.
    fn read_shortcut(&mut self) {
        let (job, attempts) = self.shortcut_reads;
        if !self.activity.job
            || attempts >= SHORTCUT_ATTEMPTS
            || !idle(self.pending_shortcut.as_ref())
            || !crate::native_shortcuts::known_model(&self.robot)
            || !self.app.live.read().intact().telemetry.runs_shortcut()
        {
            return;
        }
        self.shortcut_reads.1 += 1;
        let robot = Arc::clone(&self.robot);
        let send = self.shortcuts.0.clone();
        self.pending_shortcut = ScopedJob::spawn(async move {
            let read = crate::native_shortcuts::running_plan(&robot);
            if let Ok(Ok(plan)) = tokio::time::timeout(Duration::from_secs(15), read).await {
                let _ = send.send((job, plan)).await;
            }
        });
    }

    fn shortcut_read(&mut self, job: u64, plan: telemetry::ShortcutPlan) {
        if job != self.job_generation || !self.activity.job {
            return;
        }
        self.shortcut_reads.1 = SHORTCUT_ATTEMPTS;
        self.app.update(self.epoch, |live| {
            live.telemetry.learn_shortcut(plan);
            update_freshness(live);
        });
    }

    fn check_freshness(&self) {
        let Self {
            app,
            id,
            epoch,
            robot,
            ..
        } = self;
        app.update(*epoch, |live| {
            update_freshness(live);
            crate::exclusion_run::project_local_access(&app.data_dir, *id, &mut live.snapshot);
            crate::exclusion_run::project_authority(&app.data_dir, *id, &mut live.snapshot);
        });
        crate::exclusion_run::recover_if_needed(app, *id, *epoch, robot);
        crate::exclusion_run::release_if_finished(app, *id, *epoch, robot);
    }

    fn refresh(&mut self) {
        let last_state = self.app.live.read().intact().snapshot["freshness"]["robotAt"].as_u64();
        let heard = self.heard.map(|at| at.elapsed());
        self.timers.refresh.reset_after(status_pause(
            self.activity.job,
            reports_arrive(self.activity.job, heard),
            self.watched,
        ));
        if self.events.is_none() {
            self.events = listen(&self.client, &self.robot);
        }
        if self.robot.capabilities().is_none()
            && Instant::now() >= self.next_discovery
            && last_state.is_some_and(|seen| timestamp().saturating_sub(seen) < 90_000)
            && idle(self.pending_discovery.as_ref())
        {
            self.discover();
        }
        if idle(self.pending_status.as_ref()) {
            self.read_status();
        }
    }

    /// Asks again what the robot can do, when it did not answer at the start.
    fn discover(&mut self) {
        self.next_discovery = Instant::now() + Duration::from_secs(180);
        let mut candidate = Robot::cloud(self.client.clone(), self.info.clone());
        let send = self.discovered.0.clone();
        self.pending_discovery = ScopedJob::spawn(async move {
            if matches!(
                tokio::time::timeout(
                    Duration::from_secs(35),
                    candidate.discover(&Default::default())
                )
                .await,
                Ok(Ok(_))
            ) {
                let _ = send.send(candidate).await;
            }
        });
    }

    fn replace_robot(&mut self, candidate: Robot) {
        // A command holds the present robot; the next discovery tries again.
        let Ok(_gate) = self.app.commands.try_lock() else {
            return;
        };
        discovery_cache::save(&self.app.data_dir, self.id, &candidate);
        let candidate = Arc::new(candidate);
        let detected = maps::map_version(&candidate);
        if detected != self.version {
            self.version = detected;
            self.leave_floor();
            self.pending_map = None;
            self.timers.maps.reset_immediately();
        }
        self.pending_status = None;
        self.events = listen(&self.client, &candidate);
        self.heard = None;
        self.robot = candidate;
        self.app.update(self.epoch, |live| {
            live.robot = Some(self.robot.clone());
            project_capabilities(&mut live.snapshot, &self.robot, false);
            live.snapshot["freshness"]["mqtt"] = json!("unknown");
        });
        self.timers.refresh.reset_immediately();
    }

    fn read_status(&mut self) {
        let robot = Arc::clone(&self.robot);
        let app = Arc::clone(self.app);
        let epoch = self.epoch;
        self.pending_status = ScopedJob::spawn(async move {
            let started = Instant::now();
            match tokio::time::timeout(Duration::from_secs(12), telemetry::read(&robot))
                .await
                .unwrap_or_else(|error| Err(error.into()))
            {
                Ok((status, cache)) => publish_status(
                    &app,
                    epoch,
                    &robot,
                    &status,
                    started,
                    Observation::Http(cache),
                ),
                Err(error) => read_failed(&app, epoch, &error),
            }
        });
    }

    fn event(&mut self, event: Option<Event>) {
        if matches!(
            event,
            Some(Event::Status { .. } | Event::MapFrame(_) | Event::RobotEvent { .. })
        ) {
            self.heard = Some(Instant::now());
        }
        match event {
            Some(Event::Status { status, changed }) => publish_status(
                self.app,
                self.epoch,
                &self.robot,
                &status,
                Instant::now(),
                Observation::Mqtt(&changed),
            ),
            Some(Event::MapFrame(frame)) => self.frame_reported(*frame),
            Some(Event::Connection(ConnectionState::Connected)) => {
                self.notifications(true, "online");
                self.timers.refresh.reset_immediately();
            }
            Some(Event::Connection(ConnectionState::Waiting { .. } | ConnectionState::Stopped)) => {
                self.notifications(false, "reconnecting");
            }
            None => {
                self.events = None;
                self.notifications(false, "offline");
            }
            _ => {}
        }
    }

    fn notifications(&mut self, on: bool, state: &str) {
        self.heard = None;
        self.app.update(self.epoch, |live| {
            live.telemetry.notifications(on);
            live.snapshot["freshness"]["mqtt"] = json!(state);
        });
    }
}

fn read_failed(app: &App, epoch: u64, error: &anyhow::Error) {
    let cloud = error.downcast_ref::<dreame_cloud::Error>();
    let failure = cloud.map(recovery::failure);
    // The robot did not answer, but the cloud did.
    let no_ack = matches!(cloud, Some(dreame_cloud::Error::NoAck));
    app.update(epoch, |live| {
        live.snapshot["freshness"]["http"] = json!(if no_ack {
            "online"
        } else {
            failure.unwrap_or("cloud")
        });
        if no_ack {
            live.snapshot["freshness"]["httpAt"] = json!(timestamp());
        }
        if failure == Some("authorization") {
            live.snapshot["connection"] = json!("reauthRequired");
        }
        update_freshness(live);
    });
}

fn listen(client: &Arc<CloudClient>, robot: &Robot) -> Option<Notifications> {
    Notifications::listen(
        Arc::clone(client),
        &robot.cloud_link().device,
        robot.status(),
    )
    .ok()
}

/// Whether the robot reports by itself. While it works it does so every few seconds. At rest it can be
/// silent for hours, so there one report since the connection opened is enough.
fn reports_arrive(job: bool, heard: Option<Duration>) -> bool {
    heard.is_some_and(|age| !job || age < Duration::from_secs(60))
}

/// Between two reads of the state. They stand in for the reports of the robot when these do not arrive.
fn status_pause(job: bool, reports: bool, watched: bool) -> Duration {
    Duration::from_secs(match (job, reports, watched) {
        (true, true, _) => 30,
        (true, false, true) => 6,
        (true, false, false) => 15,
        (false, true, _) => 65,
        (false, false, true) => 12,
        (false, false, false) => 35,
    })
}

async fn next_event(events: &mut Option<Notifications>) -> Option<Event> {
    match events {
        Some(events) => events.next().await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_job_without_a_named_state_is_followed_on_the_map() {
        let moving = |phase, job| {
            Activity::of(&json!({ "phase": phase, "cleaningJob": job })).moving_cleaner
        };
        assert!(moving("cleaning", true));
        assert!(moving("unknown", true));
        for phase in ["paused", "returning", "stationBusy", "docked", "error"] {
            assert!(!moving(phase, true), "{phase}");
        }
        assert!(!moving("unknown", false));
    }

    #[test]
    fn a_silent_connection_does_not_slow_the_reads_of_the_state() {
        let age = |seconds| Some(Duration::from_secs(seconds));
        assert!(!reports_arrive(true, None));
        assert!(!reports_arrive(false, None));
        assert!(reports_arrive(true, age(30)));
        assert!(!reports_arrive(true, age(60)));
        assert!(reports_arrive(false, age(9000)));

        let pause = |job, reports, watched| status_pause(job, reports, watched).as_secs();
        for job in [true, false] {
            assert!(pause(job, false, true) < pause(job, false, false));
            assert!(pause(job, false, false) < pause(job, true, false));
            assert_eq!(pause(job, true, true), pause(job, true, false));
        }
    }
}
