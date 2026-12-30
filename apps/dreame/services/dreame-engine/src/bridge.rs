//! The state of one robot that every request and worker shares, and its published snapshot.
use crate::command_api::Recorded;
use crate::fault::Intact;
use crate::runtime_router::RuntimeEntry;
use crate::{
    App, account::Account, attention, camera, drive, exclusion_run, journal, manual_control,
    map_api, telemetry,
};
use dreame::{Robot, history};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock, Weak};
use std::time::Instant;
use tokio::sync::watch;
use uuid::Uuid;

pub(super) type DeviceGates = Arc<Mutex<HashMap<Uuid, Weak<tokio::sync::Mutex<()>>>>>;

pub(super) struct Bridge {
    pub(super) addr: String,
    pub(super) data_dir: PathBuf,
    pub(super) web_dir: PathBuf,
    pub(super) cookie: String,
    pub(super) csrf: String,
    pub(super) replica_token: Option<String>,
    pub(super) account: tokio::sync::Mutex<Account>,
    // Only the account/root bridge owns the registry and the view selection.
    // A device bridge has its own command gate, telemetry, leases and worker.
    pub(super) runtimes: RwLock<HashMap<Uuid, RuntimeEntry>>,
    pub(super) selected: watch::Sender<Option<RuntimeEntry>>,
    pub(super) view_active: AtomicBool,
    pub(super) device_gates: DeviceGates,
    pub(super) live: RwLock<Live>,
    pub(super) publish: watch::Sender<Arc<String>>,
    pub(super) commands: Arc<tokio::sync::Mutex<()>>,
    /// One at a time for the settings that do not wait for a running job, which holds `commands`.
    pub(super) settings: tokio::sync::Mutex<()>,
    pub(super) run: SharedRun,
    pub(super) maps: MapSignals,
    pub(super) manual_control: manual_control::ManualControl,
    pub(super) shortcut_reads: tokio::sync::Semaphore,
    pub(super) drive: drive::Drive,
    pub(super) camera: camera::Camera,
    pub(super) receipts: Mutex<VecDeque<Recorded>>,
    pub(super) journal: Arc<journal::Journal>,
    pub(super) stop: watch::Sender<u64>,
    pub(super) shutdown: watch::Sender<bool>,
    pub(super) startup: OnceLock<StartupTimings>,
    pub(super) worker_failed: AtomicBool,
}

/// What this process holds of a run that the computers of the home share.
pub(super) struct SharedRun {
    pub(super) lease: Mutex<Option<exclusion_run::LocalLease>>,
    pub(super) refusal: Mutex<Option<exclusion_run::RefusedStage>>,
    /// Pause and resume of the stage that runs now.
    pub(super) controls: Mutex<Option<exclusion_run::ShortcutControl>>,
    pub(super) release_watch: Mutex<exclusion_run::ReleaseWatch>,
    /// Names this process, so a proof of an earlier one is not accepted.
    pub(super) boot: Uuid,
    pub(super) binding: Arc<Mutex<()>>,
}

impl SharedRun {
    fn new() -> Self {
        Self {
            lease: Default::default(),
            refusal: Default::default(),
            controls: Default::default(),
            release_watch: Default::default(),
            boot: Uuid::new_v4(),
            binding: Default::default(),
        }
    }

    pub(super) fn poisoned(&self) -> bool {
        // Without `..`, a new field does not compile until its lock is considered here.
        let Self {
            lease,
            refusal,
            controls,
            release_watch,
            boot: _,
            binding,
        } = self;
        lease.is_poisoned()
            || refusal.is_poisoned()
            || controls.is_poisoned()
            || release_watch.is_poisoned()
            || binding.is_poisoned()
    }
}

/// Requests for a new reading of the maps, and who waits for it.
pub(super) struct MapSignals {
    pub(super) updates: watch::Sender<u64>,
    pub(super) refresh_result: watch::Sender<Option<map_api::RefreshResult>>,
    /// Pages that show the live map now.
    pub(super) viewers: Arc<AtomicUsize>,
    /// Guards the files of saved views and zones, which all robots share.
    pub(super) definitions: Arc<Mutex<()>>,
}

impl MapSignals {
    fn new() -> Self {
        Self {
            updates: watch::channel(0).0,
            refresh_result: watch::channel(None).0,
            viewers: Default::default(),
            definitions: Default::default(),
        }
    }

    pub(super) fn poisoned(&self) -> bool {
        let Self {
            updates: _,
            refresh_result: _,
            viewers: _,
            definitions,
        } = self;
        definitions.is_poisoned()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StartupTimings {
    pub(super) web_assets_ms: u128,
    pub(super) listener_bind_ms: u128,
    pub(super) storage_lock_ms: u128,
    pub(super) local_ready_ms: u128,
}

pub(super) struct Live {
    pub(super) shortcut_hold: Option<(Uuid, exclusion_run::ShortcutHold)>,
    pub(super) epoch: u64,
    pub(super) snapshot: Value,
    pub(super) geometry: HashMap<i64, Value>,
    /// Percent of the floor of the running task that the live map shows as cleaned.
    pub(super) covered: Option<u8>,
    pub(super) dock_observed_at: Option<Instant>,
    pub(super) robot: Option<Arc<Robot>>,
    pub(super) telemetry: telemetry::Telemetry,
    pub(super) attention: attention::Attention,
    pub(super) history: HashMap<Uuid, history::Job>,
    pub(super) obstacle_photos: HashMap<Uuid, dreame_map::obstacle::PhotoRef>,
    pub(super) camera_photos: HashMap<Uuid, camera::Photo>,
}

impl Live {
    pub(super) fn selected_device(&self) -> Option<Uuid> {
        self.snapshot["device"]["id"].as_str()?.parse().ok()
    }
}

impl Bridge {
    pub(super) fn new(addr: String, web_dir: PathBuf, data_dir: PathBuf) -> App {
        Arc::new(Self::unshared(addr, web_dir, data_dir))
    }

    pub(super) fn unshared(addr: String, web_dir: PathBuf, data_dir: PathBuf) -> Self {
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
                covered: None,
                dock_observed_at: None,
                robot: None,
                telemetry: Default::default(),
                attention: Default::default(),
                history: HashMap::new(),
                obstacle_photos: HashMap::new(),
                camera_photos: HashMap::new(),
            }),
            publish,
            commands: Default::default(),
            settings: Default::default(),
            run: SharedRun::new(),
            maps: MapSignals::new(),
            manual_control: Default::default(),
            shortcut_reads: tokio::sync::Semaphore::new(2),
            drive: Default::default(),
            camera: Default::default(),
            receipts: Default::default(),
            stop: watch::channel(0).0,
            shutdown: watch::channel(false).0,
            startup: OnceLock::new(),
            worker_failed: AtomicBool::new(false),
        }
    }

    pub(super) fn device_gate(&self, id: Uuid) -> Arc<tokio::sync::Mutex<()>> {
        let mut gates = self.device_gates.lock().intact();
        gates.retain(|_, gate| gate.strong_count() != 0);
        if let Some(gate) = gates.get(&id).and_then(Weak::upgrade) {
            return gate;
        }
        let gate = Arc::new(tokio::sync::Mutex::new(()));
        gates.insert(id, Arc::downgrade(&gate));
        gate
    }

    pub(super) fn device_runtime(&self, id: Uuid) -> App {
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
        bridge.maps.definitions = self.maps.definitions.clone();
        bridge.run.binding = self.run.binding.clone();
        bridge.shutdown = self.shutdown.clone();
        Arc::new(bridge)
    }

    pub(super) fn selected_runtime(&self) -> Option<App> {
        self.selected
            .borrow()
            .as_ref()
            .map(|entry| entry.bridge.clone())
    }

    pub(super) fn visible_snapshot(&self) -> Value {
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

    pub(super) fn update(&self, epoch: u64, change: impl FnOnce(&mut Live)) -> bool {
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

    pub(super) fn runtime_generation(&self, epoch: u64) -> Uuid {
        Uuid::new_v5(&self.run.boot, &epoch.to_be_bytes())
    }

    pub(super) fn reset(&self, mut snapshot: Value) -> u64 {
        self.drive.revoke();
        let mut live = self.live.write().intact();
        *self.run.lease.lock().intact() = None;
        if let Some(device) = live.selected_device() {
            self.manual_control.cancel_pending(device);
        }
        live.epoch += 1;
        if snapshot["device"]["id"].is_string() {
            snapshot["runtimeGeneration"] = json!(self.runtime_generation(live.epoch));
        }
        live.geometry.clear();
        live.dock_observed_at = None;
        live.covered = None;
        live.history.clear();
        live.obstacle_photos.clear();
        live.camera_photos.clear();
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

pub(super) fn empty(connection: &str) -> Value {
    json!({
        "connection": connection, "phase": "unknown", "modes": [],
        "suctionLevels": [], "routes": [], "maps": [], "station": [], "consumables": [],
        "devices": [], "freshness": {"http": "unknown", "mqtt": "unknown"},
    })
}
