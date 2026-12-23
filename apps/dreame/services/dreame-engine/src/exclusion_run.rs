//! A device-owned cleaning transaction. No browser timer, no map cloning, no
//! automatic resumption of motion after a restart. The recovery record precedes
//! the first map write and remains until the original restriction group is read back.
use crate::fault::Intact;
use crate::pass_presets::{StageMode, Target};
use crate::{
    Api, App, Bridge, commands, journal,
    living_kitchen::{self, PlanMode},
    maps, robot_context, timestamp,
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use dreame::{
    Robot, history,
    mapedit::{self, Edit},
};
use dreame_cloud::{ActionId, PropId, RawValue};
use dreame_map::{
    Map,
    edit::{self, EditCommand},
    model::Rect,
};
use dreame_model::{
    Command, Feature,
    enums::{AutoEmptyStatus, CleaningMode, VacuumStatus},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path as FsPath, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot, watch};
use uuid::Uuid;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Recovery {
    floor: i64,
    plan: Uuid,
    topology: String,
    original: Value,
    added: Option<[i64; 4]>,
    phase: String,
    updated: u64,
    #[serde(default)]
    restore_customized: bool,
    // Old records and records with an unverified map/settings write must use
    // the conservative propagation delay. Only a fully observed preparation
    // can be restored immediately after a verified explicit Stop.
    #[serde(default)]
    writes_settled: bool,
    #[serde(default)]
    retry_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    progress: Option<RunProgress>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    coordinated: Option<StageLink>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    history_evidence: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    station_service_pending: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    shared_intent: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    intent_acknowledged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stage_witness: Option<StageWitness>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    dust_service: Option<DustService>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    plan_proof: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    map_only: bool,
    // Set only by a hold that was made for one native shortcut run. Such a hold
    // is removed once the robot has finished and gone quiet; see `release`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    release_after_cleaning: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    local_shortcut: Option<release::ShortcutHold>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageLink {
    run: Uuid,
    epoch: u64,
    stage: usize,
    permit: Uuid,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RecoverySnapshot {
    schema: u8,
    link: StageLink,
    floor: String,
    plan: Uuid,
    plan_proof: String,
    topology: String,
    original_proof: String,
    added: Option<[i64; 4]>,
    restore_customized: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    map_only: bool,
}

impl Recovery {
    fn local_shortcut_controls(&self) -> bool {
        matches!(self.phase.as_str(), "native" | "recovery")
            && self
                .local_shortcut
                .is_some_and(|guard| guard.admitted.is_some() && guard.stopped.is_none())
    }

    fn snapshot(&self) -> anyhow::Result<RecoverySnapshot> {
        Ok(RecoverySnapshot {
            schema: 1,
            link: self
                .coordinated
                .clone()
                .ok_or_else(|| anyhow::anyhow!("missing stage link"))?,
            floor: self.floor.to_string(),
            plan: self.plan,
            plan_proof: self
                .plan_proof
                .clone()
                .ok_or_else(|| anyhow::anyhow!("missing plan proof"))?,
            topology: self.topology.clone(),
            original_proof: snapshot_proof(&self.original)?,
            added: self.added,
            restore_customized: self.restore_customized,
            map_only: self.map_only,
        })
    }
}

fn snapshot_proof(value: &impl Serialize) -> anyhow::Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(value)?)))
}

pub(crate) struct LocalLease {
    device: Uuid,
    link: StageLink,
    wall_deadline: u64,
    monotonic_deadline: Instant,
    intent_proof: Option<String>,
}

struct ShortcutCommand {
    input: crate::command_api::CommandRequest,
    read_only: bool,
    result: oneshot::Sender<Result<commands::Outcome, StatusCode>>,
}

pub(crate) struct ShortcutControl {
    device: Uuid,
    sender: mpsc::Sender<ShortcutCommand>,
}

pub(super) async fn request_shortcut_control(
    app: &Bridge,
    input: crate::command_api::CommandRequest,
    read_only: bool,
) -> Result<commands::Outcome, StatusCode> {
    if input.interrupt
        || !matches!(
            input.command,
            commands::Request::Pause | commands::Request::Resume
        )
    {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let (result, receive) = oneshot::channel();
    {
        let control = app.shortcut_control.lock().intact();
        let control = control
            .as_ref()
            .filter(|active| active.device == input.device_id)
            .ok_or(StatusCode::CONFLICT)?;
        control
            .sender
            .try_send(ShortcutCommand {
                input,
                read_only,
                result,
            })
            .map_err(|_| StatusCode::CONFLICT)?;
    }
    tokio::time::timeout(Duration::from_secs(22), receive)
        .await
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        .map_err(|_| StatusCode::CONFLICT)?
}

struct LiveShortcutStage<'a> {
    app: &'a Bridge,
    device: Uuid,
    floor: i64,
    link: Option<StageLink>,
    target: StageTarget<'a>,
    mode: StageMode,
    controls: mpsc::Receiver<ShortcutCommand>,
}

impl<'a> LiveShortcutStage<'a> {
    fn open(
        app: &'a Bridge,
        device: Uuid,
        recovery: &Recovery,
        target: StageTarget<'a>,
        mode: StageMode,
    ) -> Self {
        let (sender, controls) = mpsc::channel(1);
        *app.shortcut_control.lock().intact() = Some(ShortcutControl { device, sender });
        let epoch = app.live.read().intact().epoch;
        app.update(epoch, |live| {
            live.snapshot["exclusionCanPause"] = json!(true)
        });
        Self {
            app,
            device,
            floor: recovery.floor,
            link: recovery.coordinated.clone(),
            target,
            mode,
            controls,
        }
    }

    async fn control(&self, robot: &Robot, stop: &watch::Receiver<u64>, message: ShortcutCommand) {
        let ShortcutCommand {
            input,
            read_only,
            result,
        } = message;
        let now = timestamp();
        let ttl = input.command.ttl().as_millis() as u64;
        let outcome = if input.issued_at > now.saturating_add(3000)
            || now.saturating_sub(input.issued_at) >= ttl
        {
            Err(StatusCode::REQUEST_TIMEOUT)
        } else {
            let selection = tokio::time::timeout(
                Duration::from_secs(10),
                observed_stage(robot, self.floor, self.target, self.mode),
            );
            if matches!(interruptible_read(stop, selection).await, Ok(Ok(Ok(true))))
                && timestamp().saturating_sub(input.issued_at) < ttl
            {
                let authorize = || {
                    anyhow::ensure!(
                        timestamp().saturating_sub(input.issued_at) < ttl,
                        "Dreame pause or resume expired"
                    );
                    check_lease(self.app, self.device, self.link.as_ref())
                };
                let wanted = if matches!(input.command, commands::Request::Pause) {
                    "paused"
                } else {
                    "cleaning"
                };
                let already = tokio::time::timeout(
                    Duration::from_secs(3),
                    commands::sequence_observation(robot, false),
                );
                match interruptible_read(stop, already).await {
                    Ok(Ok(Ok(observed)))
                        if observed.phase == wanted
                            && observed.scope == Some(self.target.scope()) =>
                    {
                        authorize()
                            .map(|()| commands::Outcome::Verified)
                            .map_err(|_| StatusCode::CONFLICT)
                    }
                    Ok(_) if read_only => Ok(commands::Outcome::Unknown),
                    Ok(_) => authorized_step(
                        self.app,
                        self.device,
                        robot,
                        input.id,
                        input.command,
                        stop,
                        &authorize,
                    )
                    .await
                    .map_err(|_| StatusCode::CONFLICT),
                    Err(_) => Err(StatusCode::CONFLICT),
                }
            } else {
                Err(StatusCode::CONFLICT)
            }
        };
        let _ = result.send(outcome);
    }
}

impl Drop for LiveShortcutStage<'_> {
    fn drop(&mut self) {
        *self.app.shortcut_control.lock().intact() = None;
        let epoch = self.app.live.read().intact().epoch;
        self.app.update(epoch, |live| {
            live.snapshot["exclusionCanPause"] = json!(false)
        });
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StageIntent {
    command_id: Uuid,
    sent_at_secs: i64,
    history_before: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageWitness {
    intent_proof: String,
    seen_at_secs: i64,
    station_required: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunProgress {
    run_id: Uuid,
    stages: Vec<(StageMode, u8)>,
    intent: Option<StageIntent>,
    completed: Vec<String>,
}

impl RunProgress {
    fn begin(&mut self, intent: StageIntent) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.intent.is_none() && self.completed.len() < self.stages.len(),
            "previous stage is unresolved"
        );
        self.intent = Some(intent);
        Ok(())
    }

    fn settle(&mut self, id: Uuid, proof: String) -> anyhow::Result<()> {
        let intent = self
            .intent
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("missing stage intent"))?;
        anyhow::ensure!(
            intent.command_id == id
                && !intent.history_before.contains(&proof)
                && !self.completed.contains(&proof)
                && self.completed.len() < self.stages.len(),
            "cleaning evidence does not match stage"
        );
        self.completed.push(proof);
        self.intent = None;
        Ok(())
    }

    fn running(&self) -> Option<Value> {
        let (stage, total) = (self.completed.len(), self.stages.len());
        let kinds: Vec<_> = self.stages.iter().map(|(mode, _)| mode.key()).collect();
        let first = *kinds.first()?;
        let program = if kinds.iter().all(|kind| *kind == first) {
            Some(first)
        } else if kinds.is_sorted_by_key(|kind| *kind == "mop") && !kinds.contains(&"both") {
            Some("sweepThenMop")
        } else {
            None
        };
        (stage < total).then(|| json!({"stage": stage, "total": total, "program": program}))
    }

    fn view(&self) -> Value {
        json!({"runId": self.run_id, "completedStages": self.completed.len(), "totalStages": self.stages.len(),
            "awaitingEvidence": self.intent.is_some()})
    }
}

fn dir(data: &FsPath) -> PathBuf {
    data.join("command-receipts").join("exclusion-runs")
}
fn path(data: &FsPath, device: Uuid) -> PathBuf {
    dir(data).join(format!("{device}.json"))
}

fn arm_file(data: &FsPath) -> PathBuf {
    data.join("command-receipts").join("coordinated.lock")
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CoordinationBinding {
    device: Uuid,
    #[serde(default)]
    local: bool,
    #[serde(default)]
    owner: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CoordinationState {
    Unarmed,
    Bound(Uuid),
    Local(Uuid),
    Unreadable,
}

fn local_owner() -> Option<String> {
    let sid = std::env::var("HOMEHUB_WINDOWS_SID").ok()?;
    let machine = std::env::var("COMPUTERNAME").ok()?;
    if !sid.starts_with("S-1-") || machine.is_empty() {
        return None;
    }
    Some(format!(
        "{:x}",
        Sha256::digest(format!("{sid}\n{}", machine.to_ascii_uppercase()))
    ))
}

fn coordination_state(data: &FsPath) -> CoordinationState {
    let marker = arm_file(data);
    // A dangling symlink, directory or oversized marker is not evidence of
    // an unbound robot. Preserve the fail-closed behavior of the old marker.
    match fs::symlink_metadata(&marker) {
        Ok(meta) if meta.is_file() && meta.len() <= 4096 => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return CoordinationState::Unarmed;
        }
        _ => return CoordinationState::Unreadable,
    }
    match fs::read(marker) {
        Ok(bytes) if bytes.len() <= 4096 => {
            match serde_json::from_slice::<CoordinationBinding>(&bytes) {
                Ok(binding) if !binding.device.is_nil() => {
                    if binding.local && binding.owner.is_some() && binding.owner == local_owner() {
                        CoordinationState::Local(binding.device)
                    } else if binding.local || binding.owner.is_some() {
                        CoordinationState::Unreadable
                    } else {
                        CoordinationState::Bound(binding.device)
                    }
                }
                _ => CoordinationState::Unreadable,
            }
        }
        _ => CoordinationState::Unreadable,
    }
}

// The existing durable marker already records the supervisor's local device.
// Selecting another robot must not transfer this authority or delete the marker.
// Unknown/corrupt ownership never grants permission to dispatch a local write.
pub(crate) fn coordination_armed(data: &FsPath, device: Uuid) -> bool {
    match coordination_state(data) {
        CoordinationState::Unarmed | CoordinationState::Local(_) => false,
        CoordinationState::Bound(bound) => bound == device,
        CoordinationState::Unreadable => true,
    }
}

pub(crate) fn coordination_bound(data: &FsPath, device: Uuid) -> bool {
    coordination_state(data) == CoordinationState::Bound(device)
}

pub(crate) fn local_execution(data: &FsPath, device: Uuid) -> bool {
    coordination_state(data) == CoordinationState::Local(device)
}

pub(crate) fn project_authority(data: &FsPath, device: Uuid, snapshot: &mut Value) {
    let state = coordination_state(data);
    snapshot["coordinationArmed"] =
        json!(state == CoordinationState::Bound(device) || state == CoordinationState::Unreadable);
    snapshot["localExecution"] = json!(state == CoordinationState::Local(device));
    snapshot["localNativeActive"] = json!(
        state == CoordinationState::Local(device)
            && load(data, device)
                .ok()
                .flatten()
                .is_some_and(|record| record.local_shortcut_controls())
    );
    // Stages this computer runs by itself, without the shared run ledger.
    snapshot["localRun"] = load(data, device)
        .ok()
        .flatten()
        .filter(|record| record.coordinated.is_none())
        .and_then(|record| record.progress?.running())
        .unwrap_or(Value::Null);
}

fn check_lease(app: &Bridge, device: Uuid, link: Option<&StageLink>) -> anyhow::Result<()> {
    if let Some(link) = link {
        let state = app.dreame_run_lease.lock().intact();
        anyhow::ensure!(
            state.as_ref().is_some_and(|lease| lease.device == device
                && &lease.link == link
                && timestamp() < lease.wall_deadline
                && Instant::now() < lease.monotonic_deadline),
            "coordinated stage lease expired"
        );
    }
    Ok(())
}

async fn await_shared_intent(
    app: &Bridge,
    device: Uuid,
    link: &StageLink,
    digest: &str,
    stop: &watch::Receiver<u64>,
) -> anyhow::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(22);
    loop {
        stopped(stop)?;
        check_lease(app, device, Some(link))?;
        anyhow::ensure!(
            Instant::now() < deadline,
            "shared cleaning intent was not acknowledged"
        );
        if app
            .dreame_run_lease
            .lock()
            .intact()
            .as_ref()
            .is_some_and(|lease| {
                lease.device == device
                    && &lease.link == link
                    && lease.intent_proof.as_deref() == Some(digest)
            })
        {
            return Ok(());
        }
        interruptible_read(stop, tokio::time::sleep(Duration::from_millis(200))).await?;
    }
}
pub(crate) fn blocked(data: &FsPath, device: Uuid) -> bool {
    !matches!(fs::symlink_metadata(path(data, device)), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
}
fn load(data: &FsPath, device: Uuid) -> anyhow::Result<Option<Recovery>> {
    match fs::read(path(data, device)) {
        Ok(bytes) if bytes.len() <= 256 * 1024 => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        _ => anyhow::bail!("invalid exclusion recovery record"),
    }
}
// Manual holds reserve ownership of a map edit, not the whole robot. The
// caller holds the command gate throughout authorization and dispatch. Other
// phases (including uncertain recovery) retain the original exclusive lock.
#[derive(Debug, PartialEq, Eq)]
enum HeldAccess {
    Allow,
    VerifyMap,
    Deny,
}
fn held_access(request: &commands::Request) -> HeldAccess {
    use commands::Request::*;
    match request {
        Start | Resume | Rooms { .. } | Zone { .. } | StartNativeShortcut { .. } => {
            HeldAccess::VerifyMap
        }
        EditMap { .. }
        | Schedule { .. }
        | GoTo { .. }
        | ExclusionClean { .. }
        | StartAllStage { .. }
        | CoordinatedClean { .. }
        | CoordinatedShortcut { .. }
        | CoordinatedPause { .. }
        | CoordinatedResume { .. }
        | CoordinatedStop { .. }
        | RemoveMapHold { .. }
        | DrainRobotWater
        | CleanStation => HeldAccess::Deny,
        Pause
        | Stop
        | Dock
        | Locate { .. }
        | Wash
        | Dry
        | Empty
        | StopWash
        | StopDry
        | Mode { .. }
        | Route { .. }
        | Suction { .. }
        | Water { .. }
        | Wetness { .. }
        | CleanGenius { .. }
        | CleanGeniusMode { .. }
        | Setting { .. }
        | ResetConsumable { .. } => HeldAccess::Allow,
    }
}
pub(crate) async fn authorize_command(
    data: &FsPath,
    device: Uuid,
    robot: &Robot,
    request: &commands::Request,
) -> anyhow::Result<()> {
    if !blocked(data, device) {
        return Ok(());
    }
    let record = load(data, device)?.ok_or_else(|| anyhow::anyhow!("missing recovery record"))?;
    if record.local_shortcut_controls() && local_execution(data, device) {
        if matches!(request, commands::Request::Pause) {
            return Ok(());
        }
        if matches!(request, commands::Request::Resume) {
            let (_, position) = observe(robot, &record).await?;
            anyhow::ensure!(
                position
                    == if record.added.is_some() {
                        Position::Temporary
                    } else {
                        Position::Original
                    },
                "local shortcut restrictions changed"
            );
            return Ok(());
        }
    }
    if record.map_only && matches!(request, commands::Request::StopDry) {
        return Ok(());
    }
    anyhow::ensure!(
        record.phase == "held" && !record.map_only,
        "coordinated transaction owns the command gate"
    );
    match held_access(request) {
        HeldAccess::Allow => Ok(()),
        HeldAccess::Deny => anyhow::bail!("command would conflict with manual exclusion ownership"),
        HeldAccess::VerifyMap => {
            use commands::Request::*;
            if let Rooms { map_id, .. } | Zone { map_id, .. } | StartNativeShortcut { map_id, .. } =
                request
            {
                anyhow::ensure!(
                    map_id.0 == record.floor,
                    "manual exclusion belongs to another floor"
                );
            }
            let (_, position) = observe(robot, &record).await?;
            anyhow::ensure!(
                position == Position::Temporary,
                "manual exclusion not verified"
            );
            Ok(())
        }
    }
}
// The durable record, not a browser timer or a robot phase, owns this lock.
// A manually held restriction deliberately permits ordinary cleaning.
pub(crate) fn controls_locked(data: &FsPath, device: Uuid) -> bool {
    match load(data, device) {
        Ok(None) => false,
        Ok(Some(record)) => record.phase != "held" || record.map_only,
        Err(_) => true,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct HoldAuthority {
    snapshot: RecoverySnapshot,
    device_proof: String,
    // The coordinator read it from the sealed plan: the hold was made for one
    // native shortcut run and ends with it.
    #[serde(default)]
    release: bool,
    #[serde(default)]
    native: Option<ShortcutIntent>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ShortcutIntent {
    request: Uuid,
    engine: Uuid,
    shortcut_id: u32,
    stages: usize,
    revision: String,
    base_revision: String,
    expires: u64,
}

impl HoldAuthority {
    pub(super) fn guarded_shortcut(&self) -> bool {
        self.release && self.native.is_some()
    }

    pub(super) fn targets_guarded_shortcut(&self, run: Uuid) -> bool {
        self.guarded_shortcut() && self.snapshot.link.run == run
    }

    pub(super) fn consent(
        &self,
        run: Option<Uuid>,
        request: Uuid,
        engine: Uuid,
        selection: (u32, Option<usize>),
        revision: &str,
        map_revision: &str,
    ) -> Option<Duration> {
        let Some(intent) = self.native.as_ref() else {
            // A zone the person added on its own carries no shortcut. Naming that exact
            // hold is the consent to clean around it, and nothing ends the hold afterwards.
            // The caller still verifies the shortcut, the map and the live restriction.
            return (!self.release && run == Some(self.snapshot.link.run))
                .then_some(Duration::from_millis(150_000));
        };
        let remaining = intent.expires.saturating_sub(timestamp());
        (self.release
            && run == Some(self.snapshot.link.run)
            && request == intent.request
            && engine == intent.engine
            && selection == (intent.shortcut_id, Some(intent.stages))
            && revision == intent.revision
            && map_revision != intent.base_revision
            && (1..=150_000).contains(&remaining))
        .then(|| Duration::from_millis(remaining))
    }
}

pub(super) async fn authorize_held_native(
    data: &FsPath,
    device: Uuid,
    robot: &Robot,
    request: &commands::Request,
    interrupt: bool,
    hold: &HoldAuthority,
) -> anyhow::Result<()> {
    use commands::Request::*;
    let snapshot = &hold.snapshot;
    anyhow::ensure!(
        !interrupt
            && snapshot.schema == 1
            && snapshot.map_only
            && snapshot.added.is_some()
            && snapshot.link.stage == 0
            && crate::history_api::device_proof(robot, snapshot.link.run) == hold.device_proof,
        "held restriction authority does not match the device"
    );
    if let Some(local) = load(data, device)? {
        anyhow::ensure!(
            local.map_only && local.coordinated.as_ref() == Some(&snapshot.link),
            "another local recovery owns the robot"
        );
    }
    match request {
        Stop
        | Pause
        | StopWash
        | Mode { .. }
        | Suction { .. }
        | Water { .. }
        | Wetness { .. }
        | Route { .. } => Ok(()),
        // The cloud shortcut cleans on the map the hold changed, so it is
        // checked like any other cleaning that starts under the hold. Only a
        // hold made for it (`release`) ends with that cleaning; `consent`
        // decides which shortcut may start under which hold.
        Start | Resume | Rooms { .. } | Zone { .. } | StartNativeShortcut { .. } | Dock => {
            let floor = snapshot.floor.parse::<i64>()?;
            if let Rooms { map_id, .. } | Zone { map_id, .. } | StartNativeShortcut { map_id, .. } =
                request
            {
                anyhow::ensure!(
                    map_id.0 == floor,
                    "held restriction belongs to another floor"
                );
            }
            let map = current(robot, floor).await?;
            // An ordinary cleaning pass can refresh the occupancy grid. The
            // active floor and exact restriction group remain the authority.
            anyhow::ensure!(
                recovery_position(&map, floor, snapshot)? == Position::Temporary,
                "temporary restriction is no longer verified"
            );
            Ok(())
        }
        _ => anyhow::bail!("command would conflict with shared restriction ownership"),
    }
}
fn publish_lock(app: &Bridge, device: Uuid) {
    let epoch = app.live.read().intact().epoch;
    app.update(epoch, |live| {
        if live.selected_device() == Some(device) {
            live.snapshot["exclusionBusy"] = json!(controls_locked(&app.data_dir, device));
        }
    });
}
fn persist(app: &Bridge, device: Uuid, record: &Recovery) -> anyhow::Result<()> {
    let directory = dir(&app.data_dir);
    fs::create_dir_all(&directory)?;
    durable_json(&directory, &format!("{device}.json"), record)?;
    publish_lock(app, device);
    Ok(())
}
pub(crate) fn durable_json(
    directory: &FsPath,
    name: &str,
    value: &impl Serialize,
) -> anyhow::Result<()> {
    let draft = directory.join(format!("{}.pending", Uuid::new_v4()));
    let bytes = serde_json::to_vec(value)?;
    anyhow::ensure!(bytes.len() <= 256 * 1024, "exclusion record too large");
    let result = (|| -> std::io::Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&draft)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&draft, directory.join(name))
    })();
    if result.is_err() {
        let _ = fs::remove_file(draft);
    }
    Ok(result?)
}
fn phase(app: &Bridge, device: Uuid, record: &mut Recovery, phase: &str) -> anyhow::Result<()> {
    record.phase = phase.into();
    record.updated = timestamp();
    record.retry_at = None;
    persist(app, device, record)
}
mod coordinated;
pub(crate) use coordinated::*;
mod release;
pub(crate) use release::*;
mod map_restriction;
pub(crate) use map_restriction::*;
mod observation;
pub(crate) use observation::*;
mod refusal;
pub(crate) use refusal::*;
mod stage_execution;
pub(crate) use stage_execution::*;
mod local;
pub(crate) use local::*;
mod stopping;
pub(crate) use stopping::*;

async fn run(
    app: &App,
    device: Uuid,
    robot: &Robot,
    record: &mut Recovery,
    plan: ExecutionPlan,
    stop: &watch::Receiver<u64>,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        !matches!(&plan, ExecutionPlan::MapHold(_)),
        "map hold cannot enter the cleaning engine"
    );
    stopped(stop)?;
    let stages = record
        .progress
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("missing cleaning run record"))?
        .stages
        .clone();
    interruptible_read(stop, ensure_no_schedules(robot)).await??;
    if let ExecutionPlan::Exclusion(plan) = &plan
        && let Some(route) = plan
            .settings
            .sweep_route
            .as_deref()
            .filter(|_| stages.iter().any(|(mode, _)| *mode == StageMode::Sweep))
    {
        let status = interruptible_read(
            stop,
            tokio::time::timeout(
                Duration::from_secs(8),
                commands::fresh(robot, &[commands::MODE, commands::ROUTE]),
            ),
        )
        .await???;
        anyhow::ensure!(
            commands::vacuum_routes(&status).contains(&route),
            "vacuum route support unavailable"
        );
    }
    // Global settings must take precedence over room-specific profiles. Use
    // the normal typed setting command and require its readback, not a UI toggle.
    let custom_enabled = interruptible_read(stop, customized_cleaning(robot)).await??;
    if let ExecutionPlan::Regular(_) = &plan {
        anyhow::ensure!(
            !custom_enabled,
            "disable customized cleaning before using coordinated room passes"
        );
        let (_, position) = interruptible_read(stop, observe(robot, record)).await??;
        anyhow::ensure!(
            position == Position::Original,
            "room plan map changed before execution"
        );
    }
    if record.coordinated.is_some() {
        anyhow::ensure!(
            custom_enabled == record.restore_customized,
            "customized cleaning changed after checkpoint"
        );
    }
    if custom_enabled {
        record.restore_customized = true;
        persist(app, device, record)?; // durable before the first settings write
    }
    apply_exclusion(app, device, robot, record, stop).await?;
    if custom_enabled {
        setting(
            app,
            device,
            robot,
            commands::Request::Setting {
                setting: crate::device_settings::DeviceSetting::CustomizedCleaning { value: false },
            },
            stop,
            record.coordinated.as_ref(),
        )
        .await?;
    }
    // Map restriction and temporary room-profile settings are now verified.
    // A later confirmed Stop can bypass the crash/uncertain-write grace period.
    record.writes_settled = true;
    persist(app, device, record)?;
    for (mode, count) in stages {
        stopped(stop)?;
        interruptible_read(stop, ensure_no_schedules(robot)).await??;
        stopped(stop)?;
        let label = if mode == StageMode::Sweep {
            "sweeping"
        } else {
            "mopping"
        };
        phase(app, device, record, label)?;
        let settings = match &plan {
            ExecutionPlan::Exclusion(plan) => stage_settings(exclusion_mode(mode)?, &plan.settings),
            ExecutionPlan::Regular(_) => vec![commands::Request::Mode {
                value: mode.key().into(),
            }],
            ExecutionPlan::MapHold(_) => anyhow::bail!("map hold cannot change cleaning settings"),
        };
        for request in settings {
            setting(
                app,
                device,
                robot,
                request,
                stop,
                record.coordinated.as_ref(),
            )
            .await?;
        }
        let (map, position) = interruptible_read(stop, observe(robot, record)).await??;
        anyhow::ensure!(
            position
                == if record.added.is_some() {
                    Position::Temporary
                } else {
                    Position::Original
                },
            "exclusion not verified"
        );
        let history = interruptible_read(stop, history_jobs(robot)).await??;
        let before: Vec<_> = history.iter().map(history_fingerprint).collect();
        let sent = (timestamp() / 1000) as i64;
        let command_id = record
            .coordinated
            .as_ref()
            .map(|link| link.permit)
            .unwrap_or_else(Uuid::new_v4);
        let target = plan.target();
        record
            .progress
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("missing cleaning progress"))?
            .begin(StageIntent {
                command_id,
                sent_at_secs: sent,
                history_before: before.clone(),
            })?;
        record.updated = timestamp();
        persist(app, device, record)?;
        if record.shared_intent {
            let link = record
                .coordinated
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("shared intent has no stage"))?;
            let intent = record
                .progress
                .as_ref()
                .and_then(|progress| progress.intent.as_ref())
                .ok_or_else(|| anyhow::anyhow!("no stage intent to acknowledge"))?;
            await_shared_intent(app, device, link, &snapshot_proof(intent)?, stop).await?;
            record.intent_acknowledged = true;
            persist(app, device, record)?;
        }
        let result = step(
            app,
            device,
            robot,
            command_id,
            plan.stage_command(record.floor, &map, mode, count)?,
            stop,
            record.coordinated.as_ref(),
        )
        .await?;
        anyhow::ensure!(
            matches!(
                result,
                commands::Outcome::Verified | commands::Outcome::Accepted
            ),
            "cleaning start not confirmed"
        );
        let follows_with_mop = if let Some(link) = &record.coordinated {
            plan.coordinated_stages()
                .and_then(|items| items.get(link.stage + 1).copied())
                .is_some_and(|(next, _)| matches!(next, StageMode::Mop | StageMode::Both))
        } else if let ExecutionPlan::Regular(preset) = &plan {
            preset
                .execution_stages()
                .and_then(|stages| {
                    let completed = record.progress.as_ref()?.completed.len();
                    stages.get(completed + 1).copied()
                })
                .is_some_and(|(next, _)| matches!(next, StageMode::Mop | StageMode::Both))
        } else {
            matches!(&plan, ExecutionPlan::Exclusion(plan) if plan.sweep_passes.is_some())
        };
        let needs_empty = mode == StageMode::Sweep
            && follows_with_mop
            && robot.has(Feature::AutoEmptyBase) == Some(true);
        let stage = LiveShortcutStage::open(app, device, record, target, mode);
        let (proof, dust) =
            wait_completed(robot, &before, sent, stop, record, needs_empty, stage).await?;
        let mut event = None;
        if let Some(link) = &record.coordinated {
            let matched = interruptible_read(
                stop,
                crate::history_api::completion_proofs(robot, link.run, |job| {
                    history_fingerprint(job) == proof
                }),
            )
            .await??;
            anyhow::ensure!(matched.len() == 1, "no unique cloud completion event");
            event = matched.into_iter().next();
        }
        record
            .progress
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("missing cleaning progress"))?
            .settle(command_id, proof)?;
        record.history_evidence = event;
        record.station_service_pending = needs_empty;
        record.dust_service = needs_empty.then_some(dust);
        record.updated = timestamp();
        persist(app, device, record)?;
        if needs_empty {
            empty_after_sweep(app, device, robot, record, command_id, dust, stop).await?;
            record.station_service_pending = false;
            record.updated = timestamp();
            persist(app, device, record)?;
        }
    }
    Ok(())
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Operation {
    #[default]
    Start,
    Apply,
    Remove,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Start {
    id: Uuid,
    passes: Option<u8>,
    suction: Option<String>,
    route: Option<String>,
    #[serde(default)]
    sweep_route: Option<String>,
    water: Option<String>,
    wetness: Option<u8>,
    sweep_passes: Option<u8>,
    expected: Option<living_kitchen::Saved>,
    #[serde(default)]
    action: Operation,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShortcutOverrides {
    passes: Option<u8>,
    suction: Option<String>,
    route: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sweep_route: Option<String>,
    water: Option<String>,
    wetness: Option<u8>,
    // Preserve the payload proof of already-submitted legacy requests.
    #[serde(skip_serializing_if = "Option::is_none")]
    sweep_passes: Option<u8>,
}

pub(super) fn coordinated_shortcut(
    app: &App,
    device: Uuid,
    floor: i64,
    revision: &str,
    expected: &living_kitchen::Saved,
    levels: &ShortcutOverrides,
) -> Result<living_kitchen::Saved, StatusCode> {
    let _definitions = app.map_views.lock().intact();
    living_kitchen::active(
        &app.live.read().intact(),
        device,
        floor,
        Some(revision),
        None,
    )?;
    if blocked(&app.data_dir, device) {
        return Err(StatusCode::CONFLICT);
    }
    let mut plan = living_kitchen::saved(app, device, floor)?
        .into_iter()
        .find(|plan| plan == expected)
        .ok_or(StatusCode::CONFLICT)?;
    if !living_kitchen::valid_replica_plan(&plan) {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let input = Start {
        id: plan.id,
        action: Operation::Start,
        passes: levels.passes,
        suction: levels.suction.clone(),
        route: levels.route.clone(),
        sweep_route: levels.sweep_route.clone(),
        water: levels.water.clone(),
        wetness: levels.wetness,
        sweep_passes: levels.sweep_passes,
        expected: None,
    };
    plan.settings = effective_settings(plan.mode, plan.sweep_passes, &plan.settings, &input)?;
    plan.sweep_passes = input.sweep_passes.or(plan.sweep_passes);
    if let Some(passes) = levels.passes {
        plan.calibration.mop_passes = passes;
    }
    plan.calibration.revision = revision.to_owned();
    Ok(plan)
}

pub(super) fn held_definition(
    data: &FsPath,
    device: Uuid,
    floor: i64,
) -> Result<Option<Uuid>, StatusCode> {
    load(data, device)
        .map(|record| {
            record
                .filter(|record| {
                    record.floor == floor
                        && record.coordinated.is_none()
                        && (record.phase == "held"
                            || record.phase == "preparing"
                                && record.progress.is_none()
                                && record.coordinated.is_none())
                })
                .map(|record| record.plan)
        })
        .map_err(|_| StatusCode::CONFLICT)
}

// Apply overrides to the in-memory execution plan only, never to saved plans.
fn effective_settings(
    mode: PlanMode,
    sweep: Option<u8>,
    saved: &living_kitchen::PlanSettings,
    input: &Start,
) -> Result<living_kitchen::PlanSettings, StatusCode> {
    let moisture = input.water.is_some() || input.wetness.is_some();
    if input.action != Operation::Start
        && (input.passes.is_some()
            || input.suction.is_some()
            || input.route.is_some()
            || input.sweep_route.is_some()
            || moisture
            || input.sweep_passes.is_some())
        || input.passes.is_some_and(|n| !matches!(n, 1 | 2))
        || (input.suction.is_some() || input.sweep_route.is_some())
            && mode != PlanMode::Sweep
            && sweep.is_none()
        || (input.route.is_some() || moisture) && mode != PlanMode::Mop
        || input.water.is_some() && input.wetness.is_some()
        || input
            .sweep_passes
            .is_some_and(|n| mode != PlanMode::Mop || sweep.is_none() || !matches!(n, 1 | 2))
    {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let mut settings = saved.clone();
    if let Some(value) = &input.suction {
        settings.suction = Some(value.clone());
    }
    if let Some(value) = &input.route {
        settings.route = Some(value.clone());
    }
    if let Some(value) = &input.sweep_route {
        settings.sweep_route = Some(value.clone());
    }
    if let Some(value) = &input.water {
        settings.water = Some(value.clone());
        settings.wetness = None;
    }
    if let Some(value) = input.wetness {
        settings.wetness = Some(value);
        settings.water = None;
    }
    if !settings.valid_for(mode, sweep) {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    Ok(settings)
}

fn record_view(record: &Recovery, restriction: &str) -> Value {
    let phase = if record.phase == "checkpoint" {
        "preparing"
    } else {
        &record.phase
    };
    let mut view = json!({"phase": phase, "floor": record.floor.to_string(), "plan": record.plan, "restriction": restriction, "levelOverrides": true, "shortcutRunOverrides": true, "shortcutSweepRoute": true});
    if let Some(progress) = &record.progress {
        view["progress"] = progress.view();
    }
    if let Some(dust) = record.dust_service {
        view["dustService"] = json!(dust);
    }
    view
}
pub(super) async fn status(
    State(app): State<App>,
    Path((device, _floor)): Path<(Uuid, i64)>,
) -> Api<Value> {
    if app.live.read().intact().selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    match load(&app.data_dir, device) {
        Ok(Some(record)) => {
            // A manually held restriction can outlive a browser session. Verify
            // it against the current map rather than treating a journal as truth.
            let restriction = if record.phase == "held" {
                // Read-only observation must not take the command gate: that
                // would make polling race with a click on Start or Remove.
                if let Ok((robot, epoch)) = robot_context(&app) {
                    let observation = observe(&robot, &record).await;
                    let still_held = load(&app.data_dir, device).ok().flatten().is_some_and(|r| {
                        r.phase == "held" && r.updated == record.updated && r.plan == record.plan
                    });
                    if !still_held || app.live.read().intact().epoch != epoch {
                        "unknown"
                    } else {
                        match observation {
                            Ok((_, Position::Temporary)) => "active",
                            Ok((_, Position::Original)) => "inactive",
                            _ => "unknown",
                        }
                    }
                } else {
                    "unknown"
                }
            } else if matches!(record.phase.as_str(), "sweeping" | "mopping") {
                if record.added.is_some() {
                    "active"
                } else {
                    "permanent"
                }
            } else {
                "unknown"
            };
            Ok(Json(record_view(&record, restriction)))
        }
        Ok(None) => {
            let last = fs::read(dir(&app.data_dir).join(format!("{device}.last.json")))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
            let mut value = last.unwrap_or_else(|| json!({"phase":"idle"}));
            match value["phase"].as_str() {
                Some("restored") => value["phase"] = json!("idle"),
                Some("cancelled") => value["phase"] = json!("interrupted"),
                _ => {}
            }
            value["restriction"] = json!("inactive");
            value["levelOverrides"] = json!(true);
            value["shortcutRunOverrides"] = json!(true);
            value["shortcutSweepRoute"] = json!(true);
            Ok(Json(value))
        }
        Err(_) => Ok(Json(
            json!({"phase":"recovery", "restriction":"unknown", "levelOverrides":true, "shortcutRunOverrides":true, "shortcutSweepRoute":true}),
        )),
    }
}

async fn prepare_record(
    robot: &Robot,
    floor: i64,
    plan: &living_kitchen::Saved,
    recovered_map: Option<&str>,
) -> anyhow::Result<Recovery> {
    anyhow::ensure!(
        commands::sequence_status(robot).await?.0,
        StageRefusal::RobotBusy
    );
    ensure_no_schedules(robot).await?;
    let map = current(robot, floor).await?;
    let current_signature = signature(&map)?;
    let saved_map = plan.base_signature.as_ref().map_or_else(
        || maps::map_revision(&map) == plan.calibration.revision,
        |base| &current_signature == base,
    );
    anyhow::ensure!(
        saved_map || recovered_map == Some(current_signature.as_str()),
        StageRefusal::MapChanged
    );
    let report =
        living_kitchen::preview(&map, &plan.calibration).ok_or(StageRefusal::InvalidZone)?;
    anyhow::ensure!(
        (plan.mode != PlanMode::Mop || report.mop.all_rooms)
            && (plan.mode != PlanMode::Sweep && plan.sweep_passes.is_none()
                || report.sweep.all_rooms),
        StageRefusal::RoomUnavailable
    );
    let [a, b, c, d] = report.exclusion;
    let added = if report.native_rooms {
        None
    } else {
        let rect = Rect::new(a.floor(), b.floor(), c.ceil(), d.ceil());
        anyhow::ensure!(
            rect.width() >= 100. && rect.height() >= 100. && map.bounds().contains_rect(&rect),
            StageRefusal::InvalidZone
        );
        mapedit::build(&map, &Edit::AddNoGo(rect)).map_err(|_| StageRefusal::InvalidZone)?;
        Some(rect.to_quad())
    };
    recovery_record(floor, plan.id, &map, added)
}

async fn prepare_map_hold(
    robot: &Robot,
    floor: i64,
    plan: &living_kitchen::Saved,
) -> anyhow::Result<Recovery> {
    anyhow::ensure!(
        commands::sequence_status(robot).await?.0,
        StageRefusal::RobotBusy
    );
    ensure_no_schedules(robot).await?;
    let map = current(robot, floor).await?;
    // A new map revision may reflect a cleaning trace or a room edit. Revalidate
    // the actual rectangle on the active saved floor instead of relying on a
    // signature of the old room layout. The recovery snapshot is still captured
    // from this exact map before any restriction is written.
    let rect =
        living_kitchen::zone_rect(&map, &plan.calibration).ok_or(StageRefusal::InvalidZone)?;
    anyhow::ensure!(
        living_kitchen::zone_rooms(&map, &plan.calibration).is_some(),
        StageRefusal::InvalidZone
    );
    anyhow::ensure!(
        !map.restrictions
            .no_go
            .iter()
            .any(|existing| existing.contains_rect(&rect)),
        StageRefusal::ZoneCovered
    );
    mapedit::build(&map, &Edit::AddNoGo(rect)).map_err(|_| StageRefusal::InvalidZone)?;
    recovery_record(floor, plan.id, &map, Some(rect.to_quad()))
}

pub(crate) enum Preflight<'a> {
    Shortcut {
        plan: &'a living_kitchen::Saved,
        map_only: bool,
    },
    Regular(&'a crate::pass_presets::Preset),
}

/// The read-only checks the executing computer makes before it changes the
/// map or sends a stage, made on the computer where the person asked. A start
/// that cannot happen is refused with its reason before a shared run exists.
/// Only a definite refusal blocks: a failed or slow read leaves the decision
/// to the executor, which checks again before any write.
pub(crate) async fn preflight_coordinated(
    app: &Bridge,
    floor: i64,
    plan: Preflight<'_>,
) -> Option<&'static str> {
    let (robot, _) = robot_context(app).ok()?;
    let check = async {
        match plan {
            Preflight::Shortcut { plan, map_only } => {
                if map_only {
                    prepare_map_hold(&robot, floor, plan).await?;
                } else {
                    prepare_record(&robot, floor, plan, None).await?;
                }
            }
            Preflight::Regular(preset) => {
                ExecutionPlan::Regular(preset.clone())
                    .prepare(&robot, floor, None)
                    .await?;
                anyhow::ensure!(
                    !customized_cleaning(&robot).await?,
                    StageRefusal::CustomizedCleaning
                );
            }
        }
        anyhow::Ok(())
    };
    match tokio::time::timeout(Duration::from_secs(20), check).await {
        Ok(Err(error)) => StageRefusal::of(&error).map(StageRefusal::reason),
        _ => None,
    }
}

fn recovery_record(
    floor: i64,
    plan: Uuid,
    map: &Map,
    added: Option<[i64; 4]>,
) -> anyhow::Result<Recovery> {
    Ok(Recovery {
        floor,
        plan,
        topology: topology(map),
        original: group(map)?,
        added,
        phase: "preparing".into(),
        updated: timestamp(),
        restore_customized: false,
        writes_settled: false,
        retry_at: None,
        progress: None,
        coordinated: None,
        history_evidence: None,
        station_service_pending: false,
        shared_intent: false,
        intent_acknowledged: false,
        stage_witness: None,
        dust_service: None,
        plan_proof: None,
        map_only: false,
        release_after_cleaning: false,
        local_shortcut: None,
    })
}

pub(super) async fn start(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(input): Json<Start>,
) -> Api<Value> {
    let gate = app
        .commands
        .clone()
        .try_lock_owned()
        .map_err(|_| StatusCode::CONFLICT)?;
    if coordination_armed(&app.data_dir, device) {
        return Err(StatusCode::CONFLICT);
    }
    if crate::drive::MotionRecord::blocked(&app.data_dir, device)
        || crate::drive::NavigationRecord::blocked(&app.data_dir, device)
    {
        return Err(StatusCode::CONFLICT);
    }
    let (robot, epoch) = robot_context(&app)?;
    if app.live.read().intact().selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    let existing = load(&app.data_dir, device).map_err(|_| StatusCode::CONFLICT)?;
    if existing
        .as_ref()
        .is_some_and(|r| r.phase != "held" || r.floor != floor || r.plan != input.id)
    {
        return Err(StatusCode::CONFLICT);
    }
    if input.action == Operation::Remove && existing.is_none()
        || input.action == Operation::Apply && existing.is_some()
    {
        return Err(StatusCode::CONFLICT);
    }
    let original = living_kitchen::saved(&app, device, floor)?
        .into_iter()
        .find(|p| p.id == input.id)
        .ok_or(StatusCode::NOT_FOUND)?;
    // A new client must identify the exact definition it reviewed. Legacy
    // clients retain their original API but still get the preflight race check.
    if (input.water.is_some()
        || input.wetness.is_some()
        || input.sweep_passes.is_some()
        || input.sweep_route.is_some()
        || (input.action != Operation::Remove && original.settings.sweep_route.is_some()))
        && input.expected.is_none()
    {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    if input
        .expected
        .as_ref()
        .is_some_and(|expected| expected != &original)
    {
        return Err(StatusCode::CONFLICT);
    }
    let mut plan = original.clone();
    if plan.format != 2
        || !plan.settings.valid_for(plan.mode, plan.sweep_passes)
        || !matches!(plan.calibration.mop_passes, 1 | 2)
        || plan
            .sweep_passes
            .is_some_and(|n| !matches!(n, 1 | 2) || plan.mode != PlanMode::Mop)
    {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    plan.settings = effective_settings(plan.mode, plan.sweep_passes, &plan.settings, &input)?;
    plan.sweep_passes = input.sweep_passes.or(plan.sweep_passes);
    let stop = app.stop.subscribe();
    let preflight = async {
        if let Some(record) = existing {
            anyhow::ensure!(commands::sequence_status(&robot).await?.0, "robot busy");
            if input.action == Operation::Start {
                ensure_no_schedules(&robot).await?;
            }
            let (_, position) = observe(&robot, &record).await?;
            anyhow::ensure!(
                position != Position::Conflict,
                "map changed outside the shortcut"
            );
            Ok(record)
        } else if input.action == Operation::Apply {
            prepare_map_hold(&robot, floor, &plan).await
        } else {
            prepare_record(&robot, floor, &plan, None).await
        }
    };
    let mut record = interruptible_read(
        &stop,
        tokio::time::timeout(Duration::from_secs(35), preflight),
    )
    .await
    .map_err(|_| StatusCode::CONFLICT)?
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
    .map_err(|_| StatusCode::UNPROCESSABLE_ENTITY)?;
    // A permanent restriction may already cover the selection. Never claim
    // ownership of it or make a manual Remove capable of deleting it.
    if input.action == Operation::Apply && record.added.is_none() {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    if app.live.read().intact().epoch != epoch || stopped(&stop).is_err() {
        return Err(StatusCode::CONFLICT);
    }
    record.phase = if input.action == Operation::Remove {
        "restoring"
    } else {
        "preparing"
    }
    .into();
    record.updated = timestamp();
    record.writes_settled = false;
    record.retry_at = None;
    record.progress = (input.action == Operation::Start).then(|| RunProgress {
        run_id: Uuid::new_v4(),
        stages: stages(
            plan.mode,
            plan.sweep_passes,
            plan.calibration.mop_passes,
            input.passes,
        ),
        intent: None,
        completed: Vec::new(),
    });
    {
        let _definitions = app.map_views.lock().intact();
        // Sync/edit may change the definition during the network preflight.
        // Compare the original, not the temporary settings, under the same
        // lock used for definition mutations. Removal restores the held map.
        if input.action != Operation::Remove
            && !living_kitchen::saved(&app, device, floor)?.contains(&original)
        {
            return Err(StatusCode::CONFLICT);
        }
        persist(&app, device, &record).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    }
    let response = record_view(&record, "unknown");
    tokio::spawn(async move {
        let _gate = gate;
        match input.action {
            Operation::Apply => {
                if apply_exclusion(&app, device, &robot, &record, &stop)
                    .await
                    .is_ok()
                    && stopped(&stop).is_ok()
                    && phase(&app, device, &mut record, "held").is_ok()
                {
                    return;
                }
            }
            Operation::Remove => {
                if restore(&app, device, &robot, &mut record, "idle", &stop)
                    .await
                    .is_ok()
                {
                    return;
                }
            }
            Operation::Start => {
                let result = run(
                    &app,
                    device,
                    &robot,
                    &mut record,
                    ExecutionPlan::Exclusion(plan),
                    &stop,
                )
                .await;
                if result.is_ok()
                    && stopped(&stop).is_ok()
                    && restore(&app, device, &robot, &mut record, "completed", &stop)
                        .await
                        .is_ok()
                {
                    return;
                }
            }
        }
        let _ = phase(&app, device, &mut record, "recovery");
    });
    Ok(Json(response))
}

// Called by the device worker, not by the web page. After a restart or an
// uncertain write, wait for cloud propagation and recover only when idle.
pub(crate) fn recover_if_needed(app: &App, device: Uuid, epoch: u64, robot: &Arc<Robot>) {
    if !blocked(&app.data_dir, device) {
        return;
    }
    let Ok(gate) = app.commands.clone().try_lock_owned() else {
        return;
    };
    let Ok(Some(mut record)) = load(&app.data_dir, device) else {
        return;
    };
    if record.coordinated.is_some() {
        return;
    }
    if record.local_shortcut.is_some()
        && release::Activity::of(&app.live.read().intact().snapshot) != release::Activity::Quiet
    {
        return;
    }
    if !recovery_due(&record, timestamp()) {
        return;
    }
    let app = app.clone();
    let robot = robot.clone();
    tokio::spawn(async move {
        let _gate = gate;
        if app.live.read().intact().epoch != epoch {
            return;
        }
        let stop = app.stop.subscribe();
        let expedited = record.retry_at.is_some();
        if tokio::time::timeout(
            Duration::from_secs(280),
            restore(&app, device, &robot, &mut record, "interrupted", &stop),
        )
        .await
        .is_ok_and(|r| r.is_ok())
        {
            return;
        }
        // Read-only failures after a verified Stop can retry promptly. Once
        // restoration attempted a write, preserve the propagation grace period.
        record.phase = "recovery".into();
        record.updated = timestamp();
        record.retry_at =
            (expedited && record.writes_settled).then(|| record.updated.saturating_add(5_000));
        let _ = persist(&app, device, &record);
    });
}

fn recovery_due(record: &Recovery, now: u64) -> bool {
    record.phase != "held"
        && now
            >= record
                .retry_at
                .filter(|_| record.writes_settled)
                .unwrap_or_else(|| record.updated.saturating_add(60_000))
}

#[cfg(test)]
mod tests;
