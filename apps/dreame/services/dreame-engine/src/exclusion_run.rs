//! A device-owned cleaning transaction. No browser timer, no map cloning, no
//! automatic resumption of motion after a restart. The recovery record precedes
//! the first map write and remains until the original restriction group is read back.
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
        let control = app.shortcut_control.lock().unwrap();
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
        *app.shortcut_control.lock().unwrap() = Some(ShortcutControl { device, sender });
        let epoch = app.live.read().unwrap().epoch;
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
        *self.app.shortcut_control.lock().unwrap() = None;
        let epoch = self.app.live.read().unwrap().epoch;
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CoordinationState {
    Unarmed,
    Bound(Uuid),
    Unreadable,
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
                Ok(binding) if !binding.device.is_nil() => CoordinationState::Bound(binding.device),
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
        CoordinationState::Unarmed => false,
        CoordinationState::Bound(bound) => bound == device,
        CoordinationState::Unreadable => true,
    }
}

pub(crate) fn coordination_bound(data: &FsPath, device: Uuid) -> bool {
    coordination_state(data) == CoordinationState::Bound(device)
}

fn check_lease(app: &Bridge, device: Uuid, link: Option<&StageLink>) -> anyhow::Result<()> {
    if let Some(link) = link {
        let state = app.dreame_run_lease.lock().unwrap();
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
            .unwrap()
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
        Start | Resume | Rooms { .. } | Zone { .. } => HeldAccess::VerifyMap,
        EditMap { .. }
        | Schedule { .. }
        | GoTo { .. }
        | ExclusionClean { .. }
        | StartNativeShortcut { .. }
        | StartAllStage { .. }
        | CoordinatedClean { .. }
        | CoordinatedShortcut { .. }
        | CoordinatedPause { .. }
        | CoordinatedResume { .. }
        | CoordinatedStop { .. }
        | RemoveMapHold { .. } => HeldAccess::Deny,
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
            if let Rooms { map_id, .. } | Zone { map_id, .. } = request {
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
        Start | Resume | Rooms { .. } | Zone { .. } | Dock => {
            let floor = snapshot.floor.parse::<i64>()?;
            if let Rooms { map_id, .. } | Zone { map_id, .. } = request {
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
    let epoch = app.live.read().unwrap().epoch;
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
fn group(map: &Map) -> anyhow::Result<Value> {
    Ok(edit::restrictions(map)?.value()["vw"].clone())
}
fn topology(map: &Map) -> String {
    let mut base = map.clone();
    base.restrictions.no_go.clear();
    base.stored_vw = None;
    maps::map_revision(&base)
}
pub(crate) fn signature(map: &Map) -> anyhow::Result<String> {
    Ok(Uuid::new_v5(
        &Uuid::NAMESPACE_OID,
        serde_json::to_string(&(topology(map), group(map)?))?.as_bytes(),
    )
    .to_string())
}

// Only the one newly added rectangle may differ. Never overwrite concurrent
// map edits, even when the added rectangle itself is still present.
#[derive(Debug, PartialEq, Eq)]
enum Position {
    Original,
    Temporary,
    Conflict,
}
fn classify(actual: &Value, original: &Value, added: Option<[i64; 4]>) -> Position {
    if actual == original {
        return Position::Original;
    }
    if added.and_then(|quad| without_added(actual, quad)).as_ref() == Some(original) {
        Position::Temporary
    } else {
        Position::Conflict
    }
}

fn without_added(actual: &Value, quad: [i64; 4]) -> Option<Value> {
    let mut copy = actual.clone();
    let rects = copy.get_mut("rect")?.as_array_mut()?;
    let matches: Vec<_> = rects
        .iter()
        .enumerate()
        .filter(|(_, r)| {
            r.as_array().is_some_and(|v| {
                v.len() >= 4 && v[..4].iter().zip(quad).all(|(n, q)| n.as_i64() == Some(q))
            })
        })
        .map(|(i, _)| i)
        .collect();
    if matches.len() != 1 {
        return None;
    }
    rects.remove(matches[0]);
    Some(copy)
}

fn classify_snapshot(
    actual: &Value,
    original_proof: &str,
    added: Option<[i64; 4]>,
) -> anyhow::Result<Position> {
    if snapshot_proof(actual)? == original_proof {
        return Ok(Position::Original);
    }
    if let Some(candidate) = added.and_then(|quad| without_added(actual, quad))
        && snapshot_proof(&candidate)? == original_proof
    {
        return Ok(Position::Temporary);
    }
    Ok(Position::Conflict)
}

fn recovery_position(
    map: &Map,
    floor: i64,
    snapshot: &RecoverySnapshot,
) -> anyhow::Result<Position> {
    anyhow::ensure!(
        i64::from(map.map_id) == floor,
        "Dreame recovery floor changed"
    );
    // Cleaning can refresh the occupancy grid. The exact recorded rectangle
    // and original restriction digest identify the edit on the verified floor.
    // Requiring an unchanged grid here can strand an otherwise provable edit.
    classify_snapshot(&group(map)?, &snapshot.original_proof, snapshot.added)
}
async fn current(robot: &Robot, floor: i64) -> anyhow::Result<Map> {
    let (map, live) = tokio::time::timeout(
        Duration::from_secs(10),
        maps::read_active_current(robot, floor),
    )
    .await??;
    anyhow::ensure!(
        live.trailer
            .vw
            .as_ref()
            .is_none_or(|v| map.stored_vw.as_ref() == Some(v)),
        "live restrictions differ from saved map"
    );
    Ok(map)
}
async fn observe(robot: &Robot, record: &Recovery) -> anyhow::Result<(Map, Position)> {
    let map = current(robot, record.floor).await?;
    let position = if topology(&map) == record.topology {
        classify(&group(&map)?, &record.original, record.added)
    } else {
        Position::Conflict
    };
    Ok((map, position))
}
async fn write_group(robot: &Robot, group: Value) -> anyhow::Result<()> {
    let payload = EditCommand(json!({"vw": group}));
    let command = Command::Action {
        id: ActionId::new(6, 2),
        input: vec![payload.action_in()],
    };
    let code = tokio::time::timeout(
        Duration::from_secs(10),
        commands::send_once(robot, &command),
    )
    .await??;
    anyhow::ensure!(code == Some(0), "map write not acknowledged");
    Ok(())
}
async fn wait_position(
    robot: &Robot,
    record: &Recovery,
    wanted: Position,
    stop: &watch::Receiver<u64>,
) -> anyhow::Result<Map> {
    for _ in 0..20 {
        stopped(stop)?;
        if let Ok(Ok((map, actual))) = interruptible_read(
            stop,
            tokio::time::timeout(Duration::from_secs(10), observe(robot, record)),
        )
        .await?
        {
            if actual == wanted {
                return Ok(map);
            }
            anyhow::ensure!(
                actual != Position::Conflict,
                "map changed outside the shortcut"
            );
        }
        let mut signal = stop.clone();
        tokio::select! { _ = signal.changed() => anyhow::bail!("shortcut cancelled"), _ = tokio::time::sleep(Duration::from_secs(3)) => {} }
    }
    anyhow::bail!("map update not verified")
}
fn stopped(stop: &watch::Receiver<u64>) -> anyhow::Result<()> {
    anyhow::ensure!(!stop.has_changed().unwrap_or(true), "shortcut cancelled");
    Ok(())
}
// Only use this for read-only work. Never drop an in-flight map or robot
// write on cancellation: its outcome may still need durable recovery.
async fn interruptible_read<T>(
    stop: &watch::Receiver<u64>,
    read: impl std::future::Future<Output = T>,
) -> anyhow::Result<T> {
    let mut signal = stop.clone();
    tokio::select! {
        biased;
        _ = signal.changed() => anyhow::bail!("shortcut cancelled"),
        result = read => Ok(result),
    }
}
async fn step(
    app: &Bridge,
    device: Uuid,
    robot: &Robot,
    id: Uuid,
    request: commands::Request,
    stop: &watch::Receiver<u64>,
    link: Option<&StageLink>,
) -> anyhow::Result<commands::Outcome> {
    let authorize = || check_lease(app, device, link);
    authorized_step(app, device, robot, id, request, stop, &authorize).await
}

async fn authorized_step(
    app: &Bridge,
    device: Uuid,
    robot: &Robot,
    id: Uuid,
    request: commands::Request,
    stop: &watch::Receiver<u64>,
    authorize: &(dyn Fn() -> anyhow::Result<()> + Sync),
) -> anyhow::Result<commands::Outcome> {
    stopped(stop)?;
    authorize()?;
    let mut entry = journal::Entry {
        device_id: device,
        kind: Some(request.kind().into()),
        issued_at: timestamp(),
        dispatched: Some(false),
        ..Default::default()
    };
    app.journal.reserve(id, &entry)?;
    let mut dispatch = commands::Dispatch {
        id,
        deadline: tokio::time::Instant::now() + Duration::from_secs(45),
        journal: &app.journal,
        entry: &mut entry,
        authorize: Some(authorize),
    };
    let result =
        commands::execute(robot, &request, false, false, stop.clone(), &mut dispatch).await;
    entry.outcome = result.as_ref().ok().copied();
    entry.rejected = result.is_err();
    app.journal.finish(id, &entry)?;
    result
}
async fn setting(
    app: &Bridge,
    device: Uuid,
    robot: &Robot,
    request: commands::Request,
    stop: &watch::Receiver<u64>,
    link: Option<&StageLink>,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        matches!(
            step(app, device, robot, Uuid::new_v4(), request, stop, link).await?,
            commands::Outcome::Verified
        ),
        "cleaning setting not verified"
    );
    Ok(())
}
async fn ensure_no_schedules(robot: &Robot) -> anyhow::Result<()> {
    let schedules = tokio::time::timeout(Duration::from_secs(8), crate::schedules::read(robot))
        .await??
        .ok_or_else(|| anyhow::anyhow!("schedules unavailable"))?;
    anyhow::ensure!(
        !schedules.has_enabled(),
        "disable scheduled cleaning during the shortcut"
    );
    Ok(())
}
async fn history_jobs(robot: &Robot) -> anyhow::Result<Vec<history::Job>> {
    tokio::time::timeout(
        Duration::from_secs(10),
        history::jobs(robot.cloud_link(), 20),
    )
    .await?
}
// The local worker observed the command and the reported room-cleaning period
// directly. This hash deduplicates history entries and carries no vendor IDs.
// It is not a device-provided dispatch ID and does not authorize remote resume.
fn history_fingerprint(job: &history::Job) -> String {
    let record = &job.record;
    let value = json!([
        record.start_time,
        record.cleaning_time_min,
        record.cleaned_area_m2,
        record.log_object.as_ref().map(|object| &object.object)
    ]);
    format!("{:x}", Sha256::digest(value.to_string()))
}

fn recovery_history_match(
    jobs: &[history::Job],
    intent: &StageIntent,
    witness: &StageWitness,
    expected_status: VacuumStatus,
    now_secs: i64,
) -> Option<usize> {
    let mut retained_baseline = intent.history_before.is_empty();
    let mut candidate = None;
    for (index, job) in jobs.iter().enumerate() {
        if intent.history_before.contains(&history_fingerprint(job)) {
            retained_baseline = true;
            continue;
        }
        let started = job.record.start_time?;
        if started < intent.sent_at_secs - 2 {
            continue;
        }
        if candidate.is_some()
            || started > witness.seen_at_secs + 5
            || job
                .stored_at
                .is_none_or(|stored| stored < witness.seen_at_secs - 5 || stored > now_secs + 5)
            || job.record.status.and_then(|value| value.known()) != Some(expected_status)
            || history::outcome(&job.record) != "completed"
        {
            return None;
        }
        candidate = Some(index);
    }
    retained_baseline.then_some(candidate).flatten()
}
// A return to the dock alone also happens after cancellations. Require a new
// successful history record, linked to a freshly observed room-cleaning job.
fn same_rooms(active: &[Vec<i64>], expected: &[u32]) -> bool {
    let active = active
        .iter()
        .map(|room| room.first().and_then(|id| u32::try_from(*id).ok()))
        .collect::<Option<std::collections::BTreeSet<_>>>();
    active.is_some_and(|ids| ids == expected.iter().copied().collect())
}

#[derive(Clone, Copy)]
enum StageTarget<'a> {
    All,
    Rooms(&'a [u32]),
    Zone(&'a [[f64; 4]]),
}

impl StageTarget<'_> {
    fn scope(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Rooms(_) => "rooms",
            Self::Zone(_) => "zone",
        }
    }

    fn history_status(self) -> VacuumStatus {
        match self {
            Self::All => VacuumStatus::Cleaning,
            Self::Rooms(_) => VacuumStatus::SegmentCleaning,
            Self::Zone(_) => VacuumStatus::ZoneCleaning,
        }
    }
}

impl From<PlanMode> for StageMode {
    fn from(mode: PlanMode) -> Self {
        match mode {
            PlanMode::Sweep => Self::Sweep,
            PlanMode::Mop => Self::Mop,
        }
    }
}

async fn observed_stage(
    robot: &Robot,
    floor: i64,
    scope: StageTarget<'_>,
    mode: StageMode,
) -> anyhow::Result<bool> {
    let (_, frame) = maps::read_active_current(robot, floor).await?;
    let mode = match mode {
        StageMode::Sweep => CleaningMode::Sweeping,
        StageMode::Mop => CleaningMode::Mopping,
        StageMode::Both => CleaningMode::SweepingAndMopping,
    };
    let status = commands::fresh(robot, &[commands::MODE, dreame_cloud::PropId::new(4, 7)]).await?;
    let targets_match = match scope {
        StageTarget::Rooms(rooms) => frame
            .trailer
            .sa
            .as_ref()
            .is_some_and(|reported| same_rooms(reported, rooms)),
        StageTarget::Zone(zones) => frame
            .trailer
            .extra
            .get("da2")
            .is_some_and(|reported| same_zones(reported, zones)),
        StageTarget::All => true,
    };
    Ok(targets_match
        && commands::cleaning_scope(&status) == Some(scope.scope())
        && status
            .logical_cleaning_mode()
            .and_then(|value| value.known())
            == Some(mode))
}

fn same_zones(reported: &Value, expected: &[[f64; 4]]) -> bool {
    if reported["areas"]
        .as_array()
        .is_none_or(|areas| areas.len() != expected.len())
    {
        return false;
    }
    let actual = maps::active_zones(reported);
    actual.len() == expected.len()
        && expected.iter().all(|&[l, b, r, t]| {
            let wire = Rect::new(l, b, r, t).to_quad().map(|v| v as f64);
            actual.contains(&wire)
        })
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum DustService {
    #[default]
    Waiting,
    Emptying,
    Complete,
}

impl DustService {
    fn observe(self, status: Option<AutoEmptyStatus>) -> Self {
        match (self, status) {
            (_, Some(AutoEmptyStatus::Active)) => Self::Emptying,
            (Self::Emptying, Some(AutoEmptyStatus::Idle)) => Self::Complete,
            (Self::Emptying, Some(AutoEmptyStatus::NotPerformed)) => Self::Waiting,
            _ => self,
        }
    }
}

async fn wait_completed(
    robot: &Robot,
    before: &[String],
    sent: i64,
    stop: &watch::Receiver<u64>,
    record: &mut Recovery,
    observe_dust: bool,
    mut stage: LiveShortcutStage<'_>,
) -> anyhow::Result<(String, DustService)> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4 * 3600);
    let mut seen = false;
    let mut latest_start = sent + 120;
    let mut idle_since = None;
    let mut dust = DustService::Waiting;
    loop {
        stopped(stop)?;
        anyhow::ensure!(
            tokio::time::Instant::now() < deadline,
            "cleaning completion timed out"
        );
        if let Ok(Ok(observation)) = interruptible_read(
            stop,
            tokio::time::timeout(
                Duration::from_secs(10),
                commands::sequence_observation(robot, observe_dust),
            ),
        )
        .await?
        {
            let commands::SequenceObservation {
                idle,
                scope,
                phase,
                dust: empty,
            } = observation;
            let expected = stage.target.scope();
            if scope == Some(expected) && !seen {
                seen = if stage.link.is_some() {
                    matches!(
                        interruptible_read(
                            stop,
                            tokio::time::timeout(
                                Duration::from_secs(10),
                                observed_stage(robot, stage.floor, stage.target, stage.mode)
                            )
                        )
                        .await?,
                        Ok(Ok(true))
                    )
                } else {
                    true
                };
                if seen {
                    let seen_at_secs = (timestamp() / 1000) as i64;
                    latest_start = seen_at_secs + 5;
                    if record.intent_acknowledged
                        && phase == "cleaning"
                        && (0..=50).contains(&(seen_at_secs - sent))
                        && let Some(intent) = record
                            .progress
                            .as_ref()
                            .and_then(|progress| progress.intent.as_ref())
                    {
                        record.stage_witness = Some(StageWitness {
                            intent_proof: snapshot_proof(intent)?,
                            seen_at_secs,
                            station_required: observe_dust,
                        });
                        record.updated = timestamp();
                        persist(stage.app, stage.device, record)?;
                    }
                }
            }
            anyhow::ensure!(
                scope.is_none_or(|s| s == expected),
                "another cleaning job intervened"
            );
            if phase == "cleaning" {
                dust = DustService::Waiting;
            }
            if seen && matches!(phase, "docked" | "returning") {
                dust = dust.observe(empty);
            }
            if idle {
                let since = *idle_since.get_or_insert_with(tokio::time::Instant::now);
                if let Ok(jobs) = interruptible_read(stop, history_jobs(robot)).await? {
                    let new: Vec<_> = jobs
                        .iter()
                        .filter(|job| {
                            job.record
                                .start_time
                                .is_some_and(|t| t >= sent - 2 && t <= latest_start)
                        })
                        .filter_map(|job| {
                            let proof = history_fingerprint(job);
                            (!before.contains(&proof)).then_some((job, proof))
                        })
                        .collect();
                    match new.as_slice() {
                        [(job, proof)]
                            if seen
                                && job.record.status.and_then(|v| v.known())
                                    == Some(stage.target.history_status())
                                && history::outcome(&job.record) == "completed" =>
                        {
                            return Ok((proof.clone(), dust));
                        }
                        [] => {}
                        _ => {
                            anyhow::bail!("cleaning completion not attributable or not successful")
                        }
                    }
                }
                anyhow::ensure!(
                    since.elapsed() < Duration::from_secs(180),
                    "no confirmed cleaning completion"
                );
            } else {
                idle_since = None;
            }
        }
        let mut signal = stop.clone();
        tokio::select! {
            biased;
            _ = signal.changed() => anyhow::bail!("shortcut cancelled"),
            Some(command) = stage.controls.recv() => stage.control(robot, stop, command).await,
            _ = tokio::time::sleep(Duration::from_secs(5)) => {}
        }
    }
}

async fn empty_after_sweep(
    app: &Bridge,
    device: Uuid,
    robot: &Robot,
    record: &mut Recovery,
    command_id: Uuid,
    mut dust: DustService,
    stop: &watch::Receiver<u64>,
) -> anyhow::Result<()> {
    record.dust_service = Some(dust);
    persist(app, device, record)?;
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut docked_since = None;
    let mut dispatched = false;
    while Instant::now() < deadline {
        stopped(stop)?;
        check_lease(app, device, record.coordinated.as_ref())?;
        if let Ok(Ok(observation)) = interruptible_read(
            stop,
            tokio::time::timeout(
                Duration::from_secs(6),
                commands::sequence_observation(robot, true),
            ),
        )
        .await?
        {
            let previous = dust;
            dust = dust.observe(observation.dust);
            if previous != dust {
                record.dust_service = Some(dust);
                persist(app, device, record)?;
            }
            if observation.phase == "docked" && observation.idle {
                if dust == DustService::Complete {
                    return Ok(());
                }
                let waiting_at_dock = dust == DustService::Waiting
                    && matches!(
                        observation.dust,
                        Some(AutoEmptyStatus::Idle | AutoEmptyStatus::NotPerformed)
                    );
                if waiting_at_dock && !dispatched {
                    let since = *docked_since.get_or_insert_with(Instant::now);
                    if since.elapsed() >= Duration::from_secs(6) {
                        dispatched = true;
                        let id = Uuid::new_v5(&command_id, b"empty-after-sweep");
                        let receipt = step(
                            app,
                            device,
                            robot,
                            id,
                            commands::Request::Empty,
                            stop,
                            record.coordinated.as_ref(),
                        )
                        .await?;
                        anyhow::ensure!(
                            matches!(
                                receipt,
                                commands::Outcome::Verified
                                    | commands::Outcome::Accepted
                                    | commands::Outcome::Unknown
                            ),
                            "dust emptying was rejected"
                        );
                    }
                } else {
                    docked_since = None;
                }
            } else {
                docked_since = None;
            }
        }
        let mut signal = stop.clone();
        tokio::select! { _ = signal.changed() => anyhow::bail!("shortcut cancelled"), _ = tokio::time::sleep(Duration::from_secs(2)) => {} }
    }
    anyhow::bail!("dust emptying was not confirmed")
}

async fn confirm_idle(app: &Bridge, robot: &Robot) -> anyhow::Result<()> {
    let epoch = app.live.read().unwrap().epoch;
    let observed = std::time::Instant::now();
    let status =
        tokio::time::timeout(Duration::from_secs(8), commands::idle_observation(robot)).await??;
    crate::device_runtime::publish_status(
        app,
        epoch,
        robot,
        &status,
        observed,
        crate::device_runtime::Observation::Command,
    );
    Ok(())
}
async fn restore(
    app: &Bridge,
    device: Uuid,
    robot: &Robot,
    record: &mut Recovery,
    final_phase: &str,
    stop: &watch::Receiver<u64>,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        final_phase != "completed" || !record.station_service_pending,
        "station service is still pending"
    );
    let restore_link = record
        .coordinated
        .clone()
        .filter(|_| final_phase != "cancelled");
    stopped(stop)?;
    interruptible_read(stop, confirm_idle(app, robot)).await??;
    let (_, position) = interruptible_read(stop, observe(robot, record)).await??;
    match position {
        Position::Conflict => anyhow::bail!("original map changed; manual review required"),
        Position::Temporary => {
            // Write the entire saved group, not a removal by an unstable index.
            interruptible_read(stop, confirm_idle(app, robot)).await??;
            stopped(stop)?;
            record.writes_settled = false;
            phase(app, device, record, "restoring")?;
            check_lease(app, device, restore_link.as_ref())?;
            write_group(robot, record.original.clone()).await?;
            wait_position(robot, record, Position::Original, stop).await?;
            app.map_updates.send_modify(|n| *n += 1);
        }
        Position::Original => {}
    }
    // A shortcut may temporarily disable room-specific profiles. Restore the
    // original enabled state only after the map is back, while still idle.
    if record.restore_customized {
        let custom = PropId::new(4, 26);
        let status = interruptible_read(
            stop,
            tokio::time::timeout(Duration::from_secs(8), commands::fresh(robot, &[custom])),
        )
        .await???;
        match status.raw.get(&custom).and_then(RawValue::as_i64) {
            Some(1) => {}
            Some(0) => {
                record.writes_settled = false;
                phase(app, device, record, "restoring")?;
                setting(
                    app,
                    device,
                    robot,
                    commands::Request::Setting {
                        setting: crate::device_settings::DeviceSetting::CustomizedCleaning {
                            value: true,
                        },
                    },
                    stop,
                    restore_link.as_ref(),
                )
                .await?;
            }
            _ => anyhow::bail!("customized cleaning restoration unavailable"),
        }
    }
    let mut receipt = json!({
        "phase": final_phase, "floor":record.floor.to_string(), "plan":record.plan
    });
    if let Some(progress) = &record.progress {
        receipt["progress"] = progress.view();
    }
    if let Some(link) = &record.coordinated {
        check_lease(app, device, restore_link.as_ref())?;
        receipt["link"] = json!(link);
        receipt["evidence"] = json!(record.history_evidence);
        add_station_receipt(record, &mut receipt);
    }
    durable_json(
        &dir(&app.data_dir),
        &format!("{device}.last.json"),
        &receipt,
    )?;
    fs::remove_file(path(&app.data_dir, device))?;
    publish_lock(app, device);
    app.map_updates.send_modify(|n| *n += 1);
    Ok(())
}

async fn apply_exclusion(
    app: &Bridge,
    device: Uuid,
    robot: &Robot,
    record: &Recovery,
    stop: &watch::Receiver<u64>,
) -> anyhow::Result<()> {
    stopped(stop)?;
    if let Some(quad) = record.added {
        let (map, position) = interruptible_read(stop, observe(robot, record)).await??;
        if position == Position::Temporary {
            return Ok(());
        }
        anyhow::ensure!(
            position == Position::Original,
            "map changed before shortcut"
        );
        let [a, b, c, d] = quad.map(|n| n as f64);
        let payload = mapedit::build(&map, &Edit::AddNoGo(Rect::new(a, b, c, d)))?;
        anyhow::ensure!(
            interruptible_read(
                stop,
                tokio::time::timeout(Duration::from_secs(8), commands::sequence_status(robot))
            )
            .await???
            .0,
            "robot no longer idle"
        );
        stopped(stop)?;
        check_lease(app, device, record.coordinated.as_ref())?;
        write_group(robot, payload.value()["vw"].clone()).await?;
        wait_position(robot, record, Position::Temporary, stop).await?;
        app.map_updates.send_modify(|n| *n += 1);
    } else {
        anyhow::ensure!(
            interruptible_read(stop, observe(robot, record)).await??.1 == Position::Original,
            "map changed before shortcut"
        );
    }
    Ok(())
}

fn stages(
    mode: PlanMode,
    sweep: Option<u8>,
    final_count: u8,
    override_count: Option<u8>,
) -> Vec<(StageMode, u8)> {
    let mut stages = Vec::new();
    if let Some(n) = sweep {
        stages.push((StageMode::Sweep, n));
    }
    stages.push((mode.into(), override_count.unwrap_or(final_count)));
    stages
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MapHoldPlan {
    format: u8,
    shortcut: living_kitchen::Saved,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub(super) enum ExecutionPlan {
    MapHold(MapHoldPlan),
    Exclusion(living_kitchen::Saved),
    Regular(crate::pass_presets::Preset),
}

impl ExecutionPlan {
    fn map_only(&self) -> bool {
        matches!(self, Self::MapHold(plan) if plan.format == 4 && plan.shortcut.format == 2)
    }

    fn coordinated_stages(&self) -> Option<Vec<(StageMode, u8)>> {
        match self {
            Self::Exclusion(plan)
                if plan.format == 2
                    && plan.settings.valid_for(plan.mode, plan.sweep_passes)
                    && matches!(plan.calibration.mop_passes, 1 | 2)
                    && plan
                        .sweep_passes
                        .is_none_or(|n| matches!(n, 1 | 2) && plan.mode == PlanMode::Mop) =>
            {
                Some(stages(
                    plan.mode,
                    plan.sweep_passes,
                    plan.calibration.mop_passes,
                    None,
                ))
            }
            Self::Regular(plan) => plan.execution_stages(),
            _ => None,
        }
    }

    fn target(&self) -> StageTarget<'_> {
        match self {
            Self::MapHold(plan) => StageTarget::Rooms(&plan.shortcut.calibration.room_ids),
            Self::Exclusion(plan) => StageTarget::Rooms(&plan.calibration.room_ids),
            Self::Regular(plan) => match plan.target() {
                Target::All => StageTarget::All,
                Target::Rooms { rooms } => StageTarget::Rooms(rooms),
                Target::Zone { zones } => StageTarget::Zone(zones),
            },
        }
    }

    fn stage_command(
        &self,
        floor: i64,
        map: &Map,
        mode: StageMode,
        count: u8,
    ) -> anyhow::Result<commands::Request> {
        let map_id = commands::MapId(floor);
        let revision = maps::map_revision(map);
        let request = match self {
            Self::MapHold(_) => anyhow::bail!("map hold cannot dispatch cleaning"),
            Self::Exclusion(plan) => {
                let mut calibration = plan.calibration.clone();
                calibration.revision = revision;
                calibration.mop_passes = count;
                commands::Request::ExclusionClean {
                    map_id,
                    calibration,
                    mode: exclusion_mode(mode)?,
                    native_only: true,
                    settings: plan.settings.clone(),
                }
            }
            Self::Regular(plan) => match plan.target() {
                Target::All => {
                    anyhow::ensure!(count == 1, "whole-home stages have one native pass");
                    commands::Request::StartAllStage {
                        map_id,
                        revision,
                        expected_mode: mode.key().into(),
                    }
                }
                Target::Rooms { rooms } => commands::Request::Rooms {
                    map_id,
                    revision,
                    rooms: rooms.clone(),
                    passes: Some(u32::from(count)),
                    expected_mode: Some(mode.key().into()),
                },
                Target::Zone { zones } => commands::Request::Zone {
                    map_id,
                    revision,
                    zone: None,
                    zones: Some(zones.clone()),
                    passes: Some(u32::from(count)),
                    expected_mode: Some(mode.key().into()),
                },
            },
        };
        Ok(request)
    }

    async fn prepare(
        &self,
        robot: &Robot,
        floor: i64,
        recovered_map: Option<&str>,
    ) -> anyhow::Result<Recovery> {
        match self {
            Self::MapHold(plan) => {
                let mut record = prepare_record(robot, floor, &plan.shortcut, None).await?;
                anyhow::ensure!(
                    record.added.is_some(),
                    "temporary restriction is already covered"
                );
                record.map_only = true;
                Ok(record)
            }
            Self::Exclusion(plan) => prepare_record(robot, floor, plan, recovered_map).await,
            Self::Regular(plan) => {
                anyhow::ensure!(commands::sequence_status(robot).await?.0, "robot busy");
                ensure_no_schedules(robot).await?;
                let map = current(robot, floor).await?;
                anyhow::ensure!(
                    maps::map_revision(&map) == plan.map_revision(),
                    "map changed; review room plan"
                );
                match plan.target() {
                    Target::Rooms { rooms } => anyhow::ensure!(
                        rooms.iter().all(|room| map
                            .rooms
                            .get(room)
                            .and_then(|room| room.settings.as_ref())
                            .is_some_and(|values| values.len() >= 3)),
                        "room settings unavailable"
                    ),
                    Target::Zone { zones } => commands::check_cleaning_zones(&map, zones)?,
                    Target::All => {}
                }
                recovery_record(floor, plan.id(), &map, None)
            }
        }
    }
}

fn exclusion_mode(mode: StageMode) -> anyhow::Result<PlanMode> {
    match mode {
        StageMode::Sweep => Ok(PlanMode::Sweep),
        StageMode::Mop => Ok(PlanMode::Mop),
        StageMode::Both => anyhow::bail!("combined mode is not an exclusion shortcut stage"),
    }
}

fn stage_settings(
    mode: PlanMode,
    settings: &living_kitchen::PlanSettings,
) -> Vec<commands::Request> {
    use commands::Request;
    let mut requests = vec![Request::Mode {
        value: StageMode::from(mode).key().into(),
    }];
    if mode == PlanMode::Sweep {
        if let Some(value) = &settings.suction {
            requests.push(Request::Suction {
                value: value.clone(),
            });
        }
        if let Some(value) = &settings.sweep_route {
            requests.push(Request::Route {
                value: value.clone(),
                expected_mode: Some(PlanMode::Sweep),
            });
        }
    } else {
        requests.push(Request::Route {
            value: settings.route().into(),
            expected_mode: Some(PlanMode::Mop),
        });
        if let Some(value) = &settings.water {
            requests.push(Request::Water {
                value: value.clone(),
            });
        }
        if let Some(value) = settings.wetness {
            requests.push(Request::Wetness { value });
        }
    }
    requests
}

async fn customized_cleaning(robot: &Robot) -> anyhow::Result<bool> {
    let prop = PropId::new(4, 26);
    let fresh =
        tokio::time::timeout(Duration::from_secs(8), commands::fresh(robot, &[prop])).await??;
    match fresh.raw.get(&prop).and_then(RawValue::as_i64) {
        Some(0) => Ok(false),
        Some(1) => Ok(true),
        _ => anyhow::bail!("customized cleaning state unavailable"),
    }
}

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
    if let ExecutionPlan::Regular(preset) = &plan {
        anyhow::ensure!(
            !custom_enabled,
            "disable customized cleaning before using coordinated room passes"
        );
        let map = interruptible_read(stop, current(robot, record.floor)).await??;
        anyhow::ensure!(
            maps::map_revision(&map) == preset.map_revision(),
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
    let _definitions = app.map_views.lock().unwrap();
    living_kitchen::active(
        &app.live.read().unwrap(),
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
    if app.live.read().unwrap().selected_device() != Some(device) {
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
                    if !still_held || app.live.read().unwrap().epoch != epoch {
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
    anyhow::ensure!(commands::sequence_status(robot).await?.0, "robot busy");
    ensure_no_schedules(robot).await?;
    let map = current(robot, floor).await?;
    let current_signature = signature(&map)?;
    let saved_map = plan.base_signature.as_ref().map_or_else(
        || maps::map_revision(&map) == plan.calibration.revision,
        |base| &current_signature == base,
    );
    anyhow::ensure!(
        saved_map || recovered_map == Some(current_signature.as_str()),
        "map changed; review shortcut"
    );
    let report = living_kitchen::preview(&map, &plan.calibration)
        .ok_or_else(|| anyhow::anyhow!("invalid exclusion"))?;
    anyhow::ensure!(
        (plan.mode != PlanMode::Mop || report.mop.all_rooms)
            && (plan.mode != PlanMode::Sweep && plan.sweep_passes.is_none()
                || report.sweep.all_rooms),
        "selected room cannot be cleaned"
    );
    let [a, b, c, d] = report.exclusion;
    let added = if report.native_rooms {
        None
    } else {
        let rect = Rect::new(a.floor(), b.floor(), c.ceil(), d.ceil());
        anyhow::ensure!(
            rect.width() >= 100. && rect.height() >= 100. && map.bounds().contains_rect(&rect),
            "invalid temporary restriction"
        );
        mapedit::build(&map, &Edit::AddNoGo(rect))?;
        Some(rect.to_quad())
    };
    recovery_record(floor, plan.id, &map, added)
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
    if app.live.read().unwrap().selected_device() != Some(device) {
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
    if app.live.read().unwrap().epoch != epoch || stopped(&stop).is_err() {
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
        let _definitions = app.map_views.lock().unwrap();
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
    if !recovery_due(&record, timestamp()) {
        return;
    }
    let app = app.clone();
    let robot = robot.clone();
    tokio::spawn(async move {
        let _gate = gate;
        if app.live.read().unwrap().epoch != epoch {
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

pub(super) async fn arm_coordinated(
    State(app): State<App>,
    Path(device): Path<Uuid>,
) -> Api<Value> {
    let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let _binding = app.coordination_binding.lock().unwrap();
    if app.live.read().unwrap().selected_device() != Some(device)
        || blocked(&app.data_dir, device)
        || crate::drive::MotionRecord::blocked(&app.data_dir, device)
        || crate::drive::NavigationRecord::blocked(&app.data_dir, device)
    {
        return Err(StatusCode::CONFLICT);
    }
    match coordination_state(&app.data_dir) {
        CoordinationState::Unarmed => {}
        CoordinationState::Bound(bound) if bound == device => {}
        _ => return Err(StatusCode::CONFLICT),
    }
    let receipts = app.data_dir.join("command-receipts");
    fs::create_dir_all(&receipts).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let epoch = {
        // The write guard is deliberate although nothing in `live` changes here:
        // manual registration and lease grants check the durable binding under a
        // read guard, so arming must exclude them until the lock file exists.
        #[allow(clippy::readonly_write_lock)]
        let live = app.live.write().unwrap();
        durable_json(&receipts, "coordinated.lock", &json!({"device": device}))
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        live.epoch
    };
    app.update(epoch, |live| {
        live.snapshot["coordinationArmed"] = json!(true)
    });
    Ok(Json(json!({"armed": true})))
}

pub(super) async fn disarm_coordinated(
    State(app): State<App>,
    Path(device): Path<Uuid>,
) -> Api<Value> {
    let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let _binding = app.coordination_binding.lock().unwrap();
    if app.live.read().unwrap().selected_device() != Some(device) || blocked(&app.data_dir, device)
    {
        return Err(StatusCode::CONFLICT);
    }
    match coordination_state(&app.data_dir) {
        CoordinationState::Unarmed => {}
        CoordinationState::Bound(bound) if bound == device => {}
        _ => return Err(StatusCode::CONFLICT),
    }
    let epoch = {
        // Serialize disarming with manual registration and lease grants. Both
        // acquire a live read guard before checking the durable binding.
        #[allow(clippy::readonly_write_lock)]
        let live = app.live.write().unwrap();
        match fs::remove_file(arm_file(&app.data_dir)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(StatusCode::SERVICE_UNAVAILABLE),
        }
        *app.dreame_run_lease.lock().unwrap() = None;
        app.manual_control.cancel_pending(device);
        live.epoch
    };
    app.update(epoch, |live| {
        live.snapshot["coordinationArmed"] = json!(false);
        live.snapshot["sharedRun"] = Value::Null;
        live.snapshot["coordinatedPlansAvailable"] = Value::Null;
        live.snapshot["coordinatedPlansReady"] = Value::Null;
        live.snapshot["mapHoldReady"] = Value::Null;
        live.snapshot["coordinationUnknown"] = Value::Null;
        live.snapshot["coordinationUpdatedAt"] = Value::Null;
    });
    Ok(Json(json!({"armed": false})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Grant {
    link: StageLink,
    expires: u64,
    intent_proof: Option<String>,
}

pub(super) async fn grant_coordinated(
    State(app): State<App>,
    Path(device): Path<Uuid>,
    Json(grant): Json<Option<Grant>>,
) -> Api<Value> {
    let live = app.live.read().unwrap();
    if !coordination_bound(&app.data_dir, device) || live.selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    let mut current = app.dreame_run_lease.lock().unwrap();
    let Some(grant) = grant else {
        *current = None;
        return Ok(Json(json!({"granted": false})));
    };
    let now = timestamp();
    let remaining = grant.expires.saturating_sub(now);
    if remaining == 0
        || remaining > 6_000
        || grant.link.stage >= 8
        || grant.link.epoch == 0
        || grant.intent_proof.as_ref().is_some_and(|proof| {
            proof.len() != 64 || !proof.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
        || current.as_ref().is_some_and(|old| {
            old.link.run == grant.link.run
                && (old.link.epoch, old.link.stage) > (grant.link.epoch, grant.link.stage)
        })
    {
        return Err(StatusCode::CONFLICT);
    }
    let intent_proof = grant.intent_proof.or_else(|| {
        current
            .as_ref()
            .filter(|old| old.device == device && old.link == grant.link)
            .and_then(|old| old.intent_proof.clone())
    });
    *current = Some(LocalLease {
        device,
        link: grant.link,
        wall_deadline: grant.expires,
        monotonic_deadline: Instant::now() + Duration::from_millis(remaining),
        intent_proof,
    });
    Ok(Json(json!({"granted": true})))
}

fn add_station_receipt(record: &Recovery, result: &mut Value) {
    if let (Some(event), Some(dust)) = (&record.history_evidence, record.dust_service) {
        result["stationCleaningEnd"] = json!(event);
        result["stationVerified"] = json!(dust == DustService::Complete);
    }
}

fn coordinated_receipt(app: &Bridge, device: Uuid, floor: i64) -> anyhow::Result<Value> {
    if let Some(record) = load(&app.data_dir, device)? {
        if record.floor == floor && record.coordinated.is_some() {
            let observed_end = record
                .history_evidence
                .as_deref()
                .filter(|_| !record.station_service_pending);
            let mut result = json!({"phase": record.phase, "link": record.coordinated,
                "observedEnd": observed_end, "stationServicePending": record.station_service_pending, "updated": record.updated});
            add_station_receipt(&record, &mut result);
            if let Some(witness) = &record.stage_witness {
                result["stageWitness"] = json!(witness);
            }
            if record.shared_intent
                && !record.intent_acknowledged
                && record.phase != "recovery"
                && let Some(intent) = record
                    .progress
                    .as_ref()
                    .and_then(|progress| progress.intent.as_ref())
            {
                result["stageIntentProof"] = json!(snapshot_proof(intent)?);
                result["stageIntent"] = json!(intent);
            }
            if record.phase == "checkpoint" {
                let snapshot = record.snapshot()?;
                result["snapshotProof"] = json!(snapshot_proof(&snapshot)?);
                result["snapshot"] = json!(snapshot);
            }
            return Ok(result);
        }
        return Ok(Value::Null);
    }
    let file = dir(&app.data_dir).join(format!("{device}.last.json"));
    let bytes = match fs::read(file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(error) => return Err(error.into()),
    };
    let receipt: Value = serde_json::from_slice(&bytes)?;
    Ok(
        if receipt["floor"] == floor && receipt.get("link").is_some() {
            receipt
        } else {
            Value::Null
        },
    )
}

pub(super) async fn read_coordinated(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
) -> Api<Value> {
    if app.live.read().unwrap().selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    coordinated_receipt(&app, device, floor)
        .map(Json)
        .map_err(|_| StatusCode::CONFLICT)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ClosedRun {
    run: Uuid,
    epoch: u64,
    stage: usize,
    state: ClosedRunState,
    device_proof: String,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum ClosedRunState {
    Complete,
    Cancelled,
}

impl ClosedRun {
    fn covers(&self, link: &StageLink) -> bool {
        self.run == link.run
            && self.epoch >= link.epoch
            && match self.state {
                ClosedRunState::Complete => self.stage > link.stage,
                ClosedRunState::Cancelled => self.stage >= link.stage,
            }
    }
}

/// Clear only the local lock after an authoritative terminal ledger read
/// and independent physical verification. This endpoint sends no writes.
pub(super) async fn reconcile_closed_run(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(closed): Json<ClosedRun>,
) -> Api<Value> {
    let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let (robot, epoch) = robot_context(&app)?;
    if !coordination_bound(&app.data_dir, device)
        || app.live.read().unwrap().selected_device() != Some(device)
        || crate::history_api::device_proof(&robot, closed.run) != closed.device_proof
    {
        return Err(StatusCode::CONFLICT);
    }
    let Some(record) = load(&app.data_dir, device).map_err(|_| StatusCode::CONFLICT)? else {
        return Ok(Json(json!({"state": "clear"})));
    };
    let Some(link) = record
        .coordinated
        .as_ref()
        .filter(|link| record.floor == floor && closed.covers(link))
    else {
        return Err(StatusCode::CONFLICT);
    };
    let snapshot = record.snapshot().map_err(|_| StatusCode::CONFLICT)?;
    let map = current(&robot, floor)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if recovery_position(&map, floor, &snapshot).map_err(|_| StatusCode::BAD_GATEWAY)?
        != Position::Original
    {
        return Ok(Json(json!({"state": "mapConflict"})));
    }
    if !snapshot.map_only
        && customized_cleaning(&robot)
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?
            != snapshot.restore_customized
    {
        return Ok(Json(json!({"state": "settingsConflict"})));
    }
    if !matches!(
        tokio::time::timeout(
            Duration::from_secs(5),
            commands::recovered_map_observation(&robot)
        )
        .await,
        Ok(Ok(_))
    ) {
        return Ok(Json(json!({"state": "idleUnconfirmed"})));
    }
    let live = app.live.read().unwrap();
    if live.epoch != epoch || live.selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    durable_json(
        &dir(&app.data_dir),
        &format!("{device}.last.json"),
        &json!({"phase":"reconciled", "floor":floor.to_string(), "link":link}),
    )
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    fs::remove_file(path(&app.data_dir, device)).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    drop(live);
    publish_lock(&app, device);
    app.map_updates.send_modify(|n| *n += 1);
    Ok(Json(json!({"state": "clear"})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RemoteControl {
    request: Uuid,
    run: Uuid,
    stage: usize,
    epoch: u64,
    action: String,
    expires: u64,
    #[serde(default, rename = "readOnly")]
    read_only: bool,
}

pub(super) async fn remote_control(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(input): Json<RemoteControl>,
) -> Api<Value> {
    let remaining = input.expires.saturating_sub(timestamp());
    if !(1000..=24_000).contains(&remaining) {
        return Err(StatusCode::REQUEST_TIMEOUT);
    }
    let command = match input.action.as_str() {
        "pause" => commands::Request::Pause,
        "resume" => commands::Request::Resume,
        _ => return Err(StatusCode::UNPROCESSABLE_ENTITY),
    };
    let record = load(&app.data_dir, device)
        .map_err(|_| StatusCode::CONFLICT)?
        .ok_or(StatusCode::CONFLICT)?;
    let link = record.coordinated.as_ref().ok_or(StatusCode::CONFLICT)?;
    if record.map_only
        || record.floor != floor
        || link.run != input.run
        || link.stage != input.stage
        || link.epoch != input.epoch
    {
        return Err(StatusCode::CONFLICT);
    }
    check_lease(&app, device, Some(link)).map_err(|_| StatusCode::CONFLICT)?;
    let now = timestamp();
    let ttl = command.ttl().as_millis() as u64;
    let issued_at = now.saturating_sub(ttl.saturating_sub(remaining));
    let status = request_shortcut_control(
        &app,
        crate::command_api::CommandRequest {
            id: input.request,
            device_id: device,
            issued_at,
            interrupt: false,
            command,
        },
        input.read_only,
    )
    .await?;
    Ok(Json(json!({"status":status})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct CoordinatedStart {
    link: StageLink,
    plan: ExecutionPlan,
}

fn replaceable_checkpoint(record: &Recovery, floor: i64, next: &StageLink) -> bool {
    record.floor == floor
        && record.phase == "checkpoint"
        && record.coordinated.as_ref().is_some_and(|old| {
            old.run != next.run
                || old.stage < next.stage
                || (old.stage == next.stage && old.epoch < next.epoch)
        })
}

fn recovered_map_for_stage(prior: &Value, floor: i64, next: &StageLink) -> Option<String> {
    if prior["phase"] != "restored" || prior["floor"] != floor {
        return None;
    }
    let restored: StageLink = serde_json::from_value(prior.get("link")?.clone()).ok()?;
    if restored.run != next.run || restored.stage.checked_add(1) != Some(next.stage) {
        return None;
    }
    let signature = Uuid::parse_str(prior["nextMapSignature"].as_str()?).ok()?;
    Some(signature.to_string())
}

pub(super) async fn start_coordinated(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(input): Json<CoordinatedStart>,
) -> Api<Value> {
    let gate = app
        .commands
        .clone()
        .try_lock_owned()
        .map_err(|_| StatusCode::CONFLICT)?;
    let (robot, epoch) = robot_context(&app)?;
    let local = load(&app.data_dir, device).map_err(|_| StatusCode::CONFLICT)?;
    let replacing = local
        .as_ref()
        .is_some_and(|record| replaceable_checkpoint(record, floor, &input.link));
    if !coordination_bound(&app.data_dir, device)
        || app.live.read().unwrap().selected_device() != Some(device)
        || (blocked(&app.data_dir, device) && !replacing)
        || crate::drive::MotionRecord::blocked(&app.data_dir, device)
        || crate::drive::NavigationRecord::blocked(&app.data_dir, device)
        || check_lease(&app, device, Some(&input.link)).is_err()
    {
        return Err(StatusCode::CONFLICT);
    }
    let prior = coordinated_receipt(&app, device, floor).map_err(|_| StatusCode::CONFLICT)?;
    let recovered_map = recovered_map_for_stage(&prior, floor, &input.link);
    if !replacing
        && prior
            .get("link")
            .cloned()
            .and_then(|value| serde_json::from_value::<StageLink>(value).ok())
            .is_some_and(|old| old.run == input.link.run && old.stage >= input.link.stage)
    {
        return Err(StatusCode::CONFLICT);
    }
    let plan = input.plan;
    if !(plan.map_only() && input.link.stage == 0)
        && plan
            .coordinated_stages()
            .and_then(|stages| stages.get(input.link.stage).copied())
            .is_none()
    {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let stop = app.stop.subscribe();
    tokio::spawn(async move {
        let _gate = gate;
        let preparation = async {
            if plan.map_only() {
                return Ok((
                    plan.prepare(&robot, floor, None).await?,
                    false,
                    snapshot_proof(&plan)?,
                ));
            }
            let (record, custom) = tokio::try_join!(
                plan.prepare(&robot, floor, recovered_map.as_deref()),
                customized_cleaning(&robot)
            )?;
            anyhow::ensure!(
                !custom || !matches!(&plan, ExecutionPlan::Regular(_)),
                "customized room cleaning is enabled"
            );
            Ok::<_, anyhow::Error>((record, custom, snapshot_proof(&plan)?))
        };
        let Ok(Ok(Ok((mut record, custom, plan_proof)))) = interruptible_read(
            &stop,
            tokio::time::timeout(Duration::from_secs(35), preparation),
        )
        .await
        else {
            return;
        };
        if app.live.read().unwrap().epoch != epoch
            || check_lease(&app, device, Some(&input.link)).is_err()
        {
            return;
        }
        record.phase = "checkpoint".into();
        record.restore_customized = custom;
        record.plan_proof = Some(plan_proof);
        record.coordinated = Some(input.link);
        let _ = persist(&app, device, &record);
    });
    Ok(Json(json!({"accepted": true})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Commit {
    link: StageLink,
    plan: ExecutionPlan,
    snapshot_proof: String,
    #[serde(default)]
    shared_intent: bool,
}

pub(super) async fn commit_coordinated(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(input): Json<Commit>,
) -> Api<Value> {
    let gate = app
        .commands
        .clone()
        .try_lock_owned()
        .map_err(|_| StatusCode::CONFLICT)?;
    let (robot, epoch) = robot_context(&app)?;
    if !coordination_bound(&app.data_dir, device)
        || app.live.read().unwrap().selected_device() != Some(device)
        || check_lease(&app, device, Some(&input.link)).is_err()
    {
        return Err(StatusCode::CONFLICT);
    }
    let mut record = load(&app.data_dir, device)
        .ok()
        .flatten()
        .ok_or(StatusCode::CONFLICT)?;
    let expected = record
        .snapshot()
        .and_then(|snapshot| snapshot_proof(&snapshot))
        .ok();
    let plan_hash = snapshot_proof(&input.plan).map_err(|_| StatusCode::BAD_REQUEST)?;
    if record.phase != "checkpoint"
        || record.floor != floor
        || record.coordinated.as_ref() != Some(&input.link)
        || expected.as_deref() != Some(input.snapshot_proof.as_str())
        || record.plan_proof.as_deref() != Some(plan_hash.as_str())
    {
        return Err(StatusCode::CONFLICT);
    }
    let plan = input.plan;
    if record.map_only != plan.map_only() {
        return Err(StatusCode::CONFLICT);
    }
    if !record.map_only {
        let selected = plan
            .coordinated_stages()
            .and_then(|stages| stages.get(input.link.stage).copied())
            .ok_or(StatusCode::UNPROCESSABLE_ENTITY)?;
        record.progress = Some(RunProgress {
            run_id: input.link.run,
            stages: vec![selected],
            intent: None,
            completed: Vec::new(),
        });
        record.shared_intent = input.shared_intent;
    }
    // Advancing the local record before spawning makes a lost commit reply
    // harmless. No retry can dispatch the same attempt a second time.
    phase(&app, device, &mut record, "preparing").map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let stop = app.stop.subscribe();
    tokio::spawn(async move {
        let _gate = gate;
        if app.live.read().unwrap().epoch != epoch {
            return;
        }
        if record.map_only {
            if apply_exclusion(&app, device, &robot, &record, &stop)
                .await
                .is_ok()
            {
                record.writes_settled = true;
                if phase(&app, device, &mut record, "held").is_ok() {
                    return;
                }
            }
        } else if run(&app, device, &robot, &mut record, plan, &stop)
            .await
            .is_ok()
            && restore(&app, device, &robot, &mut record, "completed", &stop)
                .await
                .is_ok()
        {
            return;
        }
        let _ = phase(&app, device, &mut record, "recovery");
    });
    Ok(Json(json!({"accepted": true})))
}

pub(super) async fn classify_coordinated(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(snapshot): Json<RecoverySnapshot>,
) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    if snapshot.schema != 1
        || snapshot.floor != floor.to_string()
        || app.live.read().unwrap().selected_device() != Some(device)
    {
        return Err(StatusCode::CONFLICT);
    }
    let map = current(&robot, floor)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().unwrap().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    let position =
        recovery_position(&map, floor, &snapshot).map_err(|_| StatusCode::BAD_GATEWAY)?;
    let name = match position {
        Position::Original => "original",
        Position::Temporary => "temporary",
        Position::Conflict => "conflict",
    };
    Ok(Json(json!({"position": name})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Cleanup {
    snapshot: RecoverySnapshot,
    permit: Uuid,
    expires: u64,
}

pub(super) async fn cleanup_coordinated(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(input): Json<Cleanup>,
) -> Api<Value> {
    let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let (robot, epoch) = robot_context(&app)?;
    let snapshot = input.snapshot;
    let remaining = input.expires.saturating_sub(timestamp());
    if input.permit.is_nil()
        || remaining == 0
        || remaining > 9_000
        || snapshot.schema != 1
        || snapshot.floor != floor.to_string()
        || !coordination_bound(&app.data_dir, device)
        || app.live.read().unwrap().selected_device() != Some(device)
        || crate::drive::MotionRecord::blocked(&app.data_dir, device)
        || crate::drive::NavigationRecord::blocked(&app.data_dir, device)
    {
        return Err(StatusCode::CONFLICT);
    }
    let local = load(&app.data_dir, device).map_err(|_| StatusCode::CONFLICT)?;
    if local
        .as_ref()
        .is_some_and(|record| record.coordinated.as_ref() != Some(&snapshot.link))
    {
        return Err(StatusCode::CONFLICT);
    }
    let deadline = Instant::now() + Duration::from_millis(remaining);
    let stop = app.stop.subscribe();
    let authorize = || -> anyhow::Result<()> {
        anyhow::ensure!(
            Instant::now() < deadline
                && timestamp() < input.expires
                && app.live.read().unwrap().epoch == epoch,
            "Dreame cleanup authority expired"
        );
        stopped(&stop)
    };
    let idle = || async {
        interruptible_read(
            &stop,
            tokio::time::timeout(
                Duration::from_secs(6),
                commands::recovered_map_observation(&robot),
            ),
        )
        .await
        .map_err(|_| StatusCode::CONFLICT)?
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        .map_err(|_| StatusCode::CONFLICT)
    };
    let read_map = || async {
        interruptible_read(&stop, current(&robot, floor))
            .await
            .map_err(|_| StatusCode::CONFLICT)?
            .map_err(|_| StatusCode::BAD_GATEWAY)
    };
    // Check the idle state and the exact restriction group together under
    // the command gate. The permit only covers the imminent device write.
    let (idle_status, map) = tokio::join!(idle(), read_map());
    if idle_status.is_err() {
        return Ok(Json(json!({"state": "idleUnconfirmed"})));
    }
    let Ok(map) = map else {
        return Ok(Json(json!({"state": "mapReadPending"})));
    };
    let verified_map = match recovery_position(&map, floor, &snapshot)
        .map_err(|_| StatusCode::BAD_GATEWAY)?
    {
        Position::Conflict => return Ok(Json(json!({"state": "conflict"}))),
        Position::Original => map,
        Position::Temporary => {
            let actual = group(&map).map_err(|_| StatusCode::BAD_GATEWAY)?;
            let original = snapshot
                .added
                .and_then(|quad| without_added(&actual, quad))
                .ok_or(StatusCode::CONFLICT)?;
            if authorize().is_err() {
                return Ok(Json(json!({"state": "permitExpired"})));
            }
            if write_group(&robot, original).await.is_err() {
                return Ok(Json(json!({"state": "writeUnconfirmed"})));
            }
            let Ok(latest) = read_map().await else {
                return Ok(Json(json!({"state": "mapReadPending"})));
            };
            if recovery_position(&latest, floor, &snapshot).map_err(|_| StatusCode::BAD_GATEWAY)?
                != Position::Original
            {
                return Ok(Json(json!({"state": "pending"})));
            }
            latest
        }
    };
    if !snapshot.map_only
        && customized_cleaning(&robot)
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?
            != snapshot.restore_customized
    {
        if !snapshot.restore_customized {
            return Ok(Json(json!({"state": "settingsPending"})));
        }
        idle().await?;
        let result = authorized_step(
            &app,
            device,
            &robot,
            Uuid::new_v5(&input.permit, b"restore-customized"),
            commands::Request::Setting {
                setting: crate::device_settings::DeviceSetting::CustomizedCleaning { value: true },
            },
            &stop,
            &authorize,
        )
        .await
        .map_err(|_| StatusCode::CONFLICT)?;
        if !matches!(result, commands::Outcome::Verified) {
            return Ok(Json(json!({"state": "settingsPending"})));
        }
    }
    if app.live.read().unwrap().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    let next_signature = signature(&verified_map).map_err(|_| StatusCode::BAD_GATEWAY)?;
    let directory = dir(&app.data_dir);
    fs::create_dir_all(&directory).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    durable_json(&directory, &format!("{device}.last.json"), &json!({
        "phase": "restored", "floor": floor.to_string(), "link": snapshot.link, "nextMapSignature": next_signature,
    })).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    if local.is_some() {
        fs::remove_file(path(&app.data_dir, device))
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        publish_lock(&app, device);
    }
    app.map_updates.send_modify(|n| *n += 1);
    Ok(Json(json!({"state": "restored"})))
}

pub(super) async fn readiness(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
) -> Api<Value> {
    let live = app.live.read().unwrap();
    let selected = live.snapshot["activeMap"]
        .as_str()
        .is_some_and(|id| id == floor.to_string())
        || live.snapshot["activeMap"].as_i64() == Some(floor);
    let local = load(&app.data_dir, device).map_err(|_| StatusCode::CONFLICT)?;
    let station_drying = live.snapshot["stationStatus"] == "stationDrying"
        && live.snapshot["charging"] == true
        && live.snapshot["cleaningJob"] == false;
    let available = local.as_ref().map_or_else(
        || live.snapshot["workActive"] == false,
        |record| {
            record.floor == floor
                && record.coordinated.is_some()
                && (record.phase != "recovery"
                    || live.snapshot["workActive"] == false
                    || station_drying)
        },
    );
    let binding =
        coordination_bound(&app.data_dir, device) && live.selected_device() == Some(device);
    let fresh = live.robot.is_some()
        && live.snapshot["connection"] == "online"
        && live.snapshot["freshness"]["robot"] == "fresh";
    let reason = if !binding {
        Some("bindingUnavailable")
    } else if !fresh {
        Some("robotUnavailable")
    } else if !selected {
        Some("wrongFloor")
    } else if crate::drive::MotionRecord::blocked(&app.data_dir, device)
        || crate::drive::NavigationRecord::blocked(&app.data_dir, device)
    {
        Some("motionRecoveryPending")
    } else if !available {
        Some("robotBusyOrMapRecovery")
    } else {
        None
    };
    let ready = reason.is_none();
    let backup_stop = selected
        && local.is_none()
        && live.selected_device() == Some(device)
        && live.robot.is_some()
        && coordination_bound(&app.data_dir, device)
        && live.snapshot["connection"] == "online"
        && live.snapshot["freshness"]["robot"] == "fresh"
        && matches!(
            live.snapshot["cleaningScope"].as_str(),
            Some("all" | "rooms" | "zone")
        )
        && matches!(live.snapshot["phase"].as_str(), Some("cleaning" | "paused"));
    let stop_dispatch = coordination_bound(&app.data_dir, device)
        && selected
        && live.selected_device() == Some(device)
        && live.robot.is_some()
        && live.snapshot["connection"] == "online"
        && live.snapshot["freshness"]["robot"] == "fresh";
    Ok(Json(
        json!({"ready": ready, "reason": reason, "backupStop": backup_stop, "regularRooms": true, "regularPlans": true,
        "stopDispatch": if stop_dispatch { Some(2) } else { None },
        "stageIntentProtocol": 1, "mapHoldProtocol": 1,
        "engine": Uuid::new_v5(&app.dreame_boot, &live.epoch.to_be_bytes())}),
    ))
}

pub(super) async fn verify_coordinated(
    State(app): State<App>,
    Path((device, run, proof)): Path<(Uuid, Uuid, String)>,
) -> Api<Value> {
    if proof.len() != 64
        || !proof.bytes().all(|byte| byte.is_ascii_hexdigit())
        || app.live.read().unwrap().selected_device() != Some(device)
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let (robot, epoch) = robot_context(&app)?;
    let events = crate::history_api::completion_proofs(&robot, run, |_| true)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().unwrap().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    Ok(Json(json!({"verified": events.contains(&proof)})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ObserveStage {
    snapshot: RecoverySnapshot,
    snapshot_proof: String,
    plan: ExecutionPlan,
    device_proof: String,
    intent: StageIntent,
    witness: StageWitness,
}

fn observed_dust_cycle(
    state: DustService,
    observation: &commands::SequenceObservation,
) -> Option<DustService> {
    if observation.scope.is_some() || !matches!(observation.phase, "docked" | "stationBusy") {
        return None;
    }
    match observation.dust {
        Some(AutoEmptyStatus::Active) => Some(DustService::Emptying),
        Some(AutoEmptyStatus::Idle) if observation.phase == "docked" && observation.idle => {
            Some(state.observe(observation.dust))
        }
        _ => None,
    }
}

async fn observe_station_cycle(
    robot: &Robot,
    mut observation: commands::SequenceObservation,
) -> bool {
    // A reader may witness a cycle in progress. A gap, missing telemetry, or a
    // post-restart Idle report cannot establish that the dust bin was emptied.
    let mut state = DustService::Waiting;
    if observation.dust != Some(AutoEmptyStatus::Active) {
        return false;
    }
    tokio::time::timeout(Duration::from_secs(12), async {
        loop {
            match observed_dust_cycle(state, &observation) {
                Some(DustService::Complete) => return true,
                Some(DustService::Emptying) => state = DustService::Emptying,
                _ => return false,
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
            match tokio::time::timeout(
                Duration::from_secs(3),
                commands::sequence_observation(robot, true),
            )
            .await
            {
                Ok(Ok(next)) => observation = next,
                _ => return false,
            }
        }
    })
    .await
    .unwrap_or(false)
}

/// A successor never needs a motion or map-write permit to make this observation.
pub(super) async fn observe_coordinated_stage(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(input): Json<ObserveStage>,
) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    let same_device = || {
        let live = app.live.read().unwrap();
        live.epoch == epoch && live.selected_device() == Some(device)
    };
    let link = &input.snapshot.link;
    let stages = input
        .plan
        .coordinated_stages()
        .ok_or(StatusCode::UNPROCESSABLE_ENTITY)?;
    let &(mode, _) = stages
        .get(link.stage)
        .ok_or(StatusCode::UNPROCESSABLE_ENTITY)?;
    let now_secs = (timestamp() / 1000) as i64;
    let intent = &input.intent;
    let witness = &input.witness;
    if !coordination_bound(&app.data_dir, device)
        || !same_device()
        || input.snapshot.schema != 1
        || input.snapshot.floor != floor.to_string()
        || intent.command_id != link.permit
        || !(now_secs.saturating_sub(4 * 3600)..=now_secs + 5).contains(&intent.sent_at_secs)
        || !(intent.sent_at_secs..=intent.sent_at_secs + 50).contains(&witness.seen_at_secs)
        || intent.history_before.len() > 20
        || crate::history_api::device_proof(&robot, link.run) != input.device_proof
        || snapshot_proof(&input.snapshot).map_err(|_| StatusCode::BAD_REQUEST)?
            != input.snapshot_proof
        || snapshot_proof(&input.plan).map_err(|_| StatusCode::BAD_REQUEST)?
            != input.snapshot.plan_proof
        || snapshot_proof(intent).map_err(|_| StatusCode::BAD_REQUEST)? != witness.intent_proof
    {
        return Err(StatusCode::CONFLICT);
    }
    let scope = input.plan.target();
    let needs_station = mode == StageMode::Sweep
        && stages
            .get(link.stage + 1)
            .is_some_and(|(next, _)| matches!(next, StageMode::Mop | StageMode::Both))
        && robot.has(Feature::AutoEmptyBase) != Some(false);
    let map = current(&robot, floor)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let expected = if input.snapshot.added.is_some() {
        Position::Temporary
    } else {
        Position::Original
    };
    if recovery_position(&map, floor, &input.snapshot).map_err(|_| StatusCode::BAD_GATEWAY)?
        != expected
    {
        return Ok(Json(json!({"state":"mapConflict"})));
    }
    let telemetry = tokio::time::timeout(
        Duration::from_secs(3),
        commands::sequence_observation(&robot, witness.station_required),
    )
    .await
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
    .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if matches!(telemetry.phase, "cleaning" | "paused") && telemetry.scope == Some(scope.scope()) {
        let matches = tokio::time::timeout(
            Duration::from_secs(8),
            observed_stage(&robot, floor, scope, mode),
        )
        .await
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
        if !same_device() {
            return Err(StatusCode::CONFLICT);
        }
        return Ok(Json(
            json!({"state": if matches { "active" } else { "unconfirmed" }}),
        ));
    }
    if !witness.station_required && needs_station {
        // The initiating engine did not attest to a known auto-empty station.
        return Ok(Json(json!({"state":"stationRequired"})));
    }
    if !matches!(telemetry.phase, "idle" | "docked" | "stationBusy") || telemetry.scope.is_some() {
        return Ok(Json(json!({"state":"unconfirmed"})));
    }
    let station_verified =
        witness.station_required && observe_station_cycle(&robot, telemetry).await;
    if !witness.station_required
        && !matches!(
            tokio::time::timeout(
                Duration::from_secs(5),
                commands::recovered_map_observation(&robot)
            )
            .await,
            Ok(Ok(_))
        )
    {
        return Ok(Json(json!({"state":"unconfirmed"})));
    }
    let event = crate::history_api::recovery_completion_proof(&robot, link.run, |jobs| {
        recovery_history_match(
            jobs,
            intent,
            witness,
            scope.history_status(),
            (timestamp() / 1000) as i64,
        )
    })
    .await
    .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if !same_device() {
        return Err(StatusCode::CONFLICT);
    }
    Ok(Json(match event {
        Some(event) if witness.station_required => {
            json!({"state":"stationRequired","event":event,"stationVerified":station_verified})
        }
        Some(event) => json!({"state":"completed","event":event}),
        None => json!({"state":"unconfirmed"}),
    }))
}

pub(super) async fn coordinated_identity(
    State(app): State<App>,
    Path((device, run)): Path<(Uuid, Uuid)>,
) -> Api<Value> {
    if app.live.read().unwrap().selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    let (robot, _) = robot_context(&app)?;
    Ok(Json(
        json!({"deviceProof": crate::history_api::device_proof(&robot, run)}),
    ))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SharedRun {
    id: Uuid,
    state: String,
    stage: u8,
    total: u8,
    control_paused: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    stop_verified: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    stop_unconfirmed: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    start_unconfirmed: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    station_pending: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    durable_control: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    control_intent: Option<ControlIntent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    map_hold: Option<MapHoldState>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    native_hold_control: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    map_held: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum MapHoldState {
    Applying,
    Held,
    Review,
    Removing,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ControlIntent {
    revision: u64,
    action: ControlAction,
    status: ControlStatus,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum ControlAction {
    Pause,
    Resume,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum ControlStatus {
    Pending,
    Applying,
    Verified,
    Unknown,
    Cancelled,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RunProjection {
    run: Option<SharedRun>,
    #[serde(default)]
    regular_plans_available: bool,
    #[serde(default)]
    regular_plans_ready: bool,
    #[serde(default)]
    map_hold_ready: bool,
    #[serde(default)]
    unavailable: bool,
}

pub(super) async fn project_run(
    State(app): State<App>,
    Path(device): Path<Uuid>,
    Json(view): Json<RunProjection>,
) -> Result<StatusCode, StatusCode> {
    let RunProjection {
        run,
        regular_plans_available,
        regular_plans_ready,
        map_hold_ready,
        unavailable,
    } = view;
    if !coordination_bound(&app.data_dir, device)
        || run.as_ref().is_some_and(|run| {
            run.id.is_nil()
                || !(1..=8).contains(&run.total)
                || run.stage >= run.total
                || !matches!(
                    run.state.as_str(),
                    "ready" | "dispatching" | "review" | "cancel_review"
                )
        })
    {
        return Err(StatusCode::CONFLICT);
    }
    if unavailable {
        let epoch = {
            let live = app.live.read().unwrap();
            if live.selected_device() != Some(device) {
                return Err(StatusCode::CONFLICT);
            }
            if live.snapshot["coordinationUnknown"] == true {
                return Ok(StatusCode::NO_CONTENT);
            }
            live.epoch
        };
        return if app.update(epoch, |live| {
            live.snapshot["coordinationUnknown"] = json!(true);
        }) {
            Ok(StatusCode::NO_CONTENT)
        } else {
            Err(StatusCode::CONFLICT)
        };
    }
    let snapshot = json!(run);
    let updated_at = timestamp();
    let epoch = {
        let live = app.live.read().unwrap();
        if live.selected_device() != Some(device) {
            return Err(StatusCode::CONFLICT);
        }
        if live.snapshot["sharedRun"] == snapshot
            && live.snapshot["coordinatedPlansAvailable"] == regular_plans_available
            && live.snapshot["coordinationUnknown"] != true
            && live.snapshot["coordinatedPlansReady"] == regular_plans_ready
            && live.snapshot["mapHoldReady"] == map_hold_ready
            && live.snapshot["coordinationUpdatedAt"]
                .as_u64()
                .is_some_and(|previous| updated_at >= previous && updated_at - previous < 5_000)
        {
            return Ok(StatusCode::NO_CONTENT);
        }
        live.epoch
    };
    if !app.update(epoch, |live| {
        live.snapshot["sharedRun"] = snapshot;
        live.snapshot["coordinatedPlansAvailable"] = json!(regular_plans_available);
        live.snapshot["coordinatedPlansReady"] = json!(regular_plans_ready);
        live.snapshot["mapHoldReady"] = json!(map_hold_ready);
        live.snapshot["coordinationUnknown"] = json!(false);
        live.snapshot["coordinationUpdatedAt"] = json!(updated_at);
    }) {
        return Err(StatusCode::CONFLICT);
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct BackupStop {
    snapshot: RecoverySnapshot,
    plan: ExecutionPlan,
    device_proof: String,
    generation: Uuid,
    authority: Option<StopAuthority>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StopAuthority {
    permit: Uuid,
    expires: u64,
}

pub(super) async fn backup_stop(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(input): Json<BackupStop>,
) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    let snapshot = input.snapshot;
    let stage = input
        .plan
        .coordinated_stages()
        .and_then(|stages| stages.get(snapshot.link.stage).copied())
        .ok_or(StatusCode::UNPROCESSABLE_ENTITY)?;
    let same_device = || {
        let live = app.live.read().unwrap();
        live.epoch == epoch && live.selected_device() == Some(device)
    };
    let matching_local = || -> Result<bool, StatusCode> {
        let local = load(&app.data_dir, device).map_err(|_| StatusCode::CONFLICT)?;
        if let Some(record) = local {
            if record.floor != floor || record.coordinated.as_ref() != Some(&snapshot.link) {
                return Err(StatusCode::CONFLICT);
            }
            return Ok(true);
        }
        Ok(false)
    };
    if !coordination_bound(&app.data_dir, device)
        || !same_device()
        || snapshot.schema != 1
        || snapshot.floor != floor.to_string()
        || input.generation != Uuid::new_v5(&app.dreame_boot, &epoch.to_be_bytes())
        || snapshot_proof(&input.plan).map_err(|_| StatusCode::BAD_REQUEST)? != snapshot.plan_proof
        || crate::history_api::device_proof(&robot, snapshot.link.run) != input.device_proof
        || crate::drive::MotionRecord::blocked(&app.data_dir, device)
        || crate::drive::NavigationRecord::blocked(&app.data_dir, device)
    {
        return Err(StatusCode::CONFLICT);
    }
    let local_stage = matching_local()?;
    let expiry = match &input.authority {
        Some(authority) => {
            let remaining = authority.expires.saturating_sub(timestamp());
            if authority.permit.is_nil() || !(1500..=24_000).contains(&remaining) {
                return Err(StatusCode::REQUEST_TIMEOUT);
            }
            Some(Instant::now() + Duration::from_millis(remaining))
        }
        None => None,
    };
    let _gate = if let Some(deadline) = expiry {
        if local_stage {
            let live = app.live.read().unwrap();
            if live.epoch != epoch || live.selected_device() != Some(device) {
                return Err(StatusCode::CONFLICT);
            }
            let mut lease = app.dreame_run_lease.lock().unwrap();
            if lease.as_ref().is_some_and(|lease| {
                lease.device != device
                    || lease.link.run != snapshot.link.run
                    || lease.link.stage != snapshot.link.stage
            }) {
                return Err(StatusCode::CONFLICT);
            }
            *lease = None;
            app.stop.send_modify(|generation| *generation += 1);
        }
        let gate = tokio::time::timeout_at(deadline.into(), app.commands.lock())
            .await
            .map_err(|_| StatusCode::REQUEST_TIMEOUT)?;
        matching_local()?;
        Some(gate)
    } else {
        None
    };
    if !same_device() || !coordination_bound(&app.data_dir, device) {
        return Err(StatusCode::CONFLICT);
    }

    let scope = input.plan.target();
    let target = async {
        let (map, telemetry) = tokio::try_join!(
            current(&robot, floor),
            commands::sequence_observation(&robot, false)
        )?;
        let position = recovery_position(&map, floor, &snapshot)?;
        if position != Position::Conflict
            && matches!(telemetry.phase, "idle" | "docked" | "stationBusy")
            && commands::recovered_map_observation(&robot).await.is_ok()
        {
            tokio::time::sleep(Duration::from_millis(500)).await;
            commands::recovered_map_observation(&robot).await?;
            return Ok::<_, anyhow::Error>("idle");
        }
        let expected = if snapshot.added.is_some() {
            Position::Temporary
        } else {
            Position::Original
        };
        if position == expected
            && telemetry.scope == Some(scope.scope())
            && matches!(telemetry.phase, "cleaning" | "paused")
            && observed_stage(&robot, floor, scope, stage.0).await?
        {
            return Ok("eligible");
        }
        Ok("targetUnconfirmed")
    };
    let read_until = expiry.map_or_else(
        || Instant::now() + Duration::from_secs(9),
        |deadline| deadline.min(Instant::now() + Duration::from_secs(9)),
    );
    let observed = tokio::time::timeout_at(read_until.into(), target).await;
    if !same_device() {
        return Ok(Json(json!({"state":"targetUnconfirmed"})));
    }
    let state = observed
        .ok()
        .and_then(Result::ok)
        .unwrap_or("targetUnconfirmed");
    if state != "eligible" {
        return Ok(Json(json!({"state": state})));
    }
    let (Some(authority), Some(deadline)) = (input.authority, expiry) else {
        return Ok(Json(json!({"state":"eligible"})));
    };
    let mut entry = journal::Entry {
        device_id: device,
        kind: Some("stop".into()),
        issued_at: timestamp(),
        dispatched: Some(false),
        ..Default::default()
    };
    app.journal
        .reserve(authority.permit, &entry)
        .map_err(|_| StatusCode::CONFLICT)?;
    let authorize = || {
        anyhow::ensure!(
            same_device() && Instant::now() < deadline && timestamp() < authority.expires,
            "backup stop expired"
        );
        Ok(())
    };
    let mut dispatch = commands::Dispatch {
        id: authority.permit,
        deadline: deadline.into(),
        journal: &app.journal,
        entry: &mut entry,
        authorize: Some(&authorize),
    };
    dispatch
        .before_send(None)
        .map_err(|_| StatusCode::CONFLICT)?;
    // This path only stops the matched cleaning task. The generic station
    // cancellation path can also stop pad drying and is inappropriate here.
    let _ = tokio::time::timeout_at(
        deadline.min(Instant::now() + Duration::from_secs(7)).into(),
        commands::send_once(&robot, &dreame_model::commands::stop()),
    )
    .await;
    let verified = tokio::time::timeout_at(deadline.into(), async {
        let mut idle_reads = 0;
        while same_device() {
            if commands::recovered_map_observation(&robot).await.is_ok() {
                idle_reads += 1;
                if idle_reads == 2 {
                    return true;
                }
            } else {
                idle_reads = 0;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        false
    })
    .await
    .unwrap_or(false)
        && same_device();
    entry.outcome = Some(if verified {
        commands::Outcome::Verified
    } else {
        commands::Outcome::StopUnconfirmed
    });
    app.journal
        .finish(authority.permit, &entry)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(Json(
        json!({"state": if verified { "verified" } else { "unconfirmed" }}),
    ))
}

pub(super) async fn stop_coordinated(
    State(app): State<App>,
    Path((device, floor, run_id, stage)): Path<(Uuid, i64, Uuid, usize)>,
) -> Api<Value> {
    if app.live.read().unwrap().selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    let last = coordinated_receipt(&app, device, floor).map_err(|_| StatusCode::CONFLICT)?;
    if last["link"]["run"] != run_id.to_string()
        || last["link"]["stage"].as_u64() != Some(stage as u64)
    {
        return Err(StatusCode::CONFLICT);
    }
    if matches!(last["phase"].as_str(), Some("completed" | "cancelled")) {
        return Ok(Json(json!({"resolved": true})));
    }
    {
        let live = app.live.read().unwrap();
        if live.selected_device() != Some(device) || !coordination_bound(&app.data_dir, device) {
            return Err(StatusCode::CONFLICT);
        }
        let mut lease = app.dreame_run_lease.lock().unwrap();
        if lease.as_ref().is_some_and(|lease| {
            lease.device != device || lease.link.run != run_id || lease.link.stage != stage
        }) {
            return Err(StatusCode::CONFLICT);
        }
        *lease = None;
    }
    if last["phase"] == "checkpoint" {
        let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
        let Some(record) = load(&app.data_dir, device).map_err(|_| StatusCode::CONFLICT)? else {
            return Err(StatusCode::CONFLICT);
        };
        if record.phase != "checkpoint"
            || record.floor != floor
            || record
                .coordinated
                .as_ref()
                .is_none_or(|link| link.run != run_id || link.stage != stage)
        {
            return Err(StatusCode::CONFLICT);
        }
        durable_json(
            &dir(&app.data_dir),
            &format!("{device}.last.json"),
            &json!({"phase": "cancelled", "floor": floor.to_string(), "link": record.coordinated}),
        )
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        fs::remove_file(path(&app.data_dir, device))
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        publish_lock(&app, device);
        return Ok(Json(json!({"resolved": true})));
    }
    let drying = {
        let live = app.live.read().unwrap();
        live.snapshot["stationStatus"] == "stationDrying"
            && live.snapshot["charging"] == true
            && live.snapshot["cleaningJob"] == false
    };
    if drying {
        // The recovery-only permit will verify that the robot is parked and
        // restore the restriction without stopping the dock's drying cycle.
        return Ok(Json(json!({"resolved": false})));
    }
    let _ = crate::command_api::execute(
        &app,
        crate::command_api::CommandRequest {
            id: Uuid::new_v5(
                &run_id,
                format!("homehub-coordinated-stop-v2-{stage}").as_bytes(),
            ),
            device_id: device,
            issued_at: timestamp(),
            interrupt: false,
            command: commands::Request::Stop,
        },
    )
    .await?;
    let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let (robot, _) = robot_context(&app)?;
    let Some(mut record) = load(&app.data_dir, device).map_err(|_| StatusCode::CONFLICT)? else {
        return Err(StatusCode::CONFLICT);
    };
    if record.floor != floor
        || record
            .coordinated
            .as_ref()
            .is_none_or(|link| link.run != run_id || link.stage != stage)
    {
        return Err(StatusCode::CONFLICT);
    }
    let stop = app.stop.subscribe();
    restore(&app, device, &robot, &mut record, "cancelled", &stop)
        .await
        .map_err(|_| StatusCode::CONFLICT)?;
    Ok(Json(json!({"resolved": true})))
}

// Called under the same command gate as the verified Stop. The cancelled
// worker has already exited, so it cannot dispatch another cleaning stage.
// Do not accelerate old records or unverified map/profile writes.
pub(crate) fn expedite_verified_stop(app: &Bridge, device: Uuid) -> anyhow::Result<bool> {
    let Some(mut record) = load(&app.data_dir, device)? else {
        return Ok(false);
    };
    if record.coordinated.is_some() {
        return Ok(false);
    }
    if record.phase != "recovery" || !record.writes_settled {
        return Ok(false);
    }
    record.phase = "restoring".into();
    record.updated = timestamp();
    record.retry_at = Some(record.updated);
    persist(app, device, &record)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_unreadable_binding_fails_closed_and_is_never_rewritten() {
        let folder = std::env::temp_dir().join(format!("dreame-binding-{}", Uuid::new_v4()));
        let app = Bridge::new("127.0.0.1:38731".into(), PathBuf::new(), folder.clone());
        let device = Uuid::new_v4();
        app.reset(json!({"device":{"id":device}, "connection":"online"}));
        for _ in 0..2 {
            // Arming the already bound robot again is an idempotent success.
            let armed = arm_coordinated(State(app.clone()), Path(device))
                .await
                .unwrap();
            assert_eq!(armed.0, json!({"armed": true}));
        }
        let oversized = vec![b' '; 4097];
        let nil = br#"{"device":"00000000-0000-0000-0000-000000000000"}"#;
        for broken in [&b"{"[..], &nil[..], &oversized[..]] {
            fs::write(arm_file(&folder), broken).unwrap();
            assert!(matches!(
                arm_coordinated(State(app.clone()), Path(device)).await,
                Err(StatusCode::CONFLICT)
            ));
            assert!(matches!(
                disarm_coordinated(State(app.clone()), Path(device)).await,
                Err(StatusCode::CONFLICT)
            ));
            assert!(coordination_armed(&folder, device));
            assert!(!coordination_bound(&folder, device));
            assert_eq!(fs::read(arm_file(&folder)).unwrap(), broken);
        }
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn terminal_recovery_proof_must_cover_the_exact_local_attempt() {
        let link = StageLink {
            run: Uuid::new_v4(),
            epoch: 3,
            stage: 1,
            permit: Uuid::new_v4(),
        };
        let mut proof = ClosedRun {
            run: link.run,
            epoch: 3,
            stage: 1,
            state: ClosedRunState::Complete,
            device_proof: String::new(),
        };
        assert!(!proof.covers(&link));
        proof.stage = 2;
        assert!(proof.covers(&link));
        proof.epoch = 2;
        assert!(!proof.covers(&link));
        proof.epoch = 4;
        proof.state = ClosedRunState::Cancelled;
        proof.stage = 1;
        assert!(proof.covers(&link));
        proof.run = Uuid::new_v4();
        assert!(!proof.covers(&link));
    }

    #[test]
    fn a_regular_room_plan_preserves_both_native_pass_counts_without_an_exclusion() {
        let mut saved = json!({
            "format":1, "id":Uuid::new_v4(), "name":"Room plan", "mode":"sweepThenMop",
            "sweepPasses":1, "mopPasses":3, "mapRevision":"test",
            "target":{"scope":"rooms","rooms":[6,1]}
        });
        let plan: ExecutionPlan = serde_json::from_value(saved.clone()).unwrap();
        assert!(matches!(plan.target(), StageTarget::Rooms([6, 1])));
        assert_eq!(
            plan.coordinated_stages(),
            Some(vec![(StageMode::Sweep, 1), (StageMode::Mop, 3)])
        );
        saved["target"] = json!({"scope":"all"});
        let plan: ExecutionPlan = serde_json::from_value(saved).unwrap();
        assert!(plan.coordinated_stages().is_none());
    }

    #[test]
    fn whole_home_and_zone_combined_passes_keep_the_scope_and_count() {
        use StageMode::{Both, Mop, Sweep};
        let mut saved = json!({
            "format":3, "id":Uuid::new_v4(), "name":"Coordinated", "mode":"both",
            "sweepPasses":1, "mopPasses":3, "mapRevision":"test", "target":{"scope":"all"}
        });
        let plan: ExecutionPlan = serde_json::from_value(saved.clone()).unwrap();
        assert!(matches!(plan.target(), StageTarget::All));
        assert_eq!(
            plan.coordinated_stages(),
            Some(vec![(Both, 1), (Mop, 1), (Mop, 1)])
        );
        saved["mode"] = json!("sweepThenMop");
        saved["sweepPasses"] = json!(3);
        let plan: ExecutionPlan = serde_json::from_value(saved.clone()).unwrap();
        assert_eq!(
            plan.coordinated_stages(),
            Some(vec![
                (Sweep, 1),
                (Sweep, 1),
                (Sweep, 1),
                (Mop, 1),
                (Mop, 1),
                (Mop, 1)
            ])
        );
        saved["mode"] = json!("both");
        saved["mopPasses"] = json!(1);
        saved["target"] = json!({"scope":"zone","zones":[[100,100,400,600],[500,100,900,600]]});
        let plan: ExecutionPlan = serde_json::from_value(saved).unwrap();
        let StageTarget::Zone(zones) = plan.target() else {
            panic!("expected explicit zones");
        };
        assert_eq!(plan.coordinated_stages(), Some(vec![(Both, 1), (Sweep, 2)]));
        assert!(same_zones(
            &json!({"areas":[[900,600,500,100,1],[100,100,400,600,1]]}),
            zones
        ));
        assert!(!same_zones(
            &json!({"areas":[[900,600,500,100],[100,100,399,600]]}),
            zones
        ));
        assert!(!same_zones(&Value::Null, zones));
    }

    #[test]
    fn dust_emptying_requires_activity_followed_by_idle() {
        let waiting = DustService::Waiting;
        assert_eq!(waiting.observe(Some(AutoEmptyStatus::Idle)), waiting);
        assert_eq!(waiting.observe(Some(AutoEmptyStatus::Returning)), waiting);
        let active = waiting.observe(Some(AutoEmptyStatus::Active));
        assert_eq!(active, DustService::Emptying);
        assert_eq!(active.observe(None), active);
        assert_eq!(active.observe(Some(AutoEmptyStatus::NotPerformed)), waiting);
        assert_eq!(
            active.observe(Some(AutoEmptyStatus::Idle)),
            DustService::Complete
        );
    }

    #[test]
    fn successor_requires_fresh_station_activity_before_accepting_idle() {
        let observation = |phase, idle, scope, dust| commands::SequenceObservation {
            phase,
            idle,
            scope,
            dust,
        };
        let idle = observation("docked", true, None, Some(AutoEmptyStatus::Idle));
        let active = observation("stationBusy", false, None, Some(AutoEmptyStatus::Active));
        assert_eq!(
            observed_dust_cycle(DustService::Waiting, &idle),
            Some(DustService::Waiting)
        );
        let state = observed_dust_cycle(DustService::Waiting, &active).unwrap();
        assert_eq!(state, DustService::Emptying);
        assert_eq!(
            observed_dust_cycle(state, &idle),
            Some(DustService::Complete)
        );
        assert_eq!(
            observed_dust_cycle(state, &observation("docked", true, None, None)),
            None
        );
        assert_eq!(
            observed_dust_cycle(
                state,
                &observation("docked", true, None, Some(AutoEmptyStatus::NotPerformed))
            ),
            None
        );
        assert_eq!(
            observed_dust_cycle(
                state,
                &observation("docked", true, Some("rooms"), Some(AutoEmptyStatus::Idle))
            ),
            None
        );
        assert_eq!(
            observed_dust_cycle(
                state,
                &observation("idle", true, None, Some(AutoEmptyStatus::Idle))
            ),
            None
        );
    }

    #[test]
    fn recovery_digest_removes_only_the_single_owned_rectangle() {
        let original = json!({"rect": [[1,2,3,4]], "line": [[5,6,7,8]], "mop": []});
        let added = [10, 20, 30, 40];
        let expected = snapshot_proof(&original).unwrap();
        let mut temporary = original.clone();
        temporary["rect"].as_array_mut().unwrap().push(json!(added));
        assert_eq!(
            classify_snapshot(&original, &expected, Some(added)).unwrap(),
            Position::Original
        );
        assert_eq!(
            classify_snapshot(&temporary, &expected, Some(added)).unwrap(),
            Position::Temporary
        );
        let mut changed = temporary.clone();
        changed["line"]
            .as_array_mut()
            .unwrap()
            .push(json!([4, 3, 2, 1]));
        assert_eq!(
            classify_snapshot(&changed, &expected, Some(added)).unwrap(),
            Position::Conflict
        );
        temporary["rect"].as_array_mut().unwrap().push(json!(added));
        assert_eq!(
            classify_snapshot(&temporary, &expected, Some(added)).unwrap(),
            Position::Conflict
        );
    }

    #[test]
    fn recovery_survives_a_refreshed_grid_on_the_verified_floor() {
        use dreame_map::{
            Frame, Trailer,
            grid::Encoding,
            header::{FrameType, Header, Pose},
        };
        let mut map = Map::from_frame_with_encoding(
            &Frame {
                header: Header {
                    map_id: 7,
                    frame_id: 0,
                    frame_type: FrameType::I,
                    robot: Pose::new(0, 0, 0),
                    charger: Pose::new(0, 0, 0),
                    grid_size: 50,
                    width: 6,
                    height: 6,
                    left: 25,
                    top: 25,
                },
                pixels: vec![1; 36],
                aes: None,
                trailer: Trailer::from_value(json!({})).unwrap(),
            },
            2,
            Encoding::Saved,
        )
        .unwrap();
        let mut record = recovery_fixture();
        record.original = group(&map).unwrap();
        record.topology = topology(&map);
        record.added = Some([50, 50, 150, 150]);
        record.coordinated = Some(StageLink {
            run: Uuid::new_v4(),
            epoch: 2,
            stage: 0,
            permit: Uuid::new_v4(),
        });
        record.plan_proof = Some("plan".into());
        let snapshot = record.snapshot().unwrap();

        map.grid.pixels[0].carpet = !map.grid.pixels[0].carpet;
        map.restrictions.no_go.push(Rect::new(50., 50., 150., 150.));
        assert_ne!(topology(&map), record.topology);
        assert_eq!(
            recovery_position(&map, 7, &snapshot).unwrap(),
            Position::Temporary
        );
        assert!(recovery_position(&map, 8, &snapshot).is_err());
        map.restrictions
            .no_go
            .push(Rect::new(150., 150., 250., 250.));
        assert_eq!(
            recovery_position(&map, 7, &snapshot).unwrap(),
            Position::Conflict
        );

        let next = StageLink {
            stage: 1,
            ..snapshot.link.clone()
        };
        let signature = Uuid::new_v4().to_string();
        let prior = json!({"phase": "restored", "floor": "7", "link": snapshot.link, "nextMapSignature": signature});
        assert_eq!(recovered_map_for_stage(&prior, 7, &next), Some(signature));
        assert!(recovered_map_for_stage(&prior, 8, &next).is_none());
        assert!(
            recovered_map_for_stage(
                &prior,
                7,
                &StageLink {
                    stage: 2,
                    ..next.clone()
                }
            )
            .is_none()
        );
        assert!(
            recovered_map_for_stage(
                &prior,
                7,
                &StageLink {
                    run: Uuid::new_v4(),
                    ..next
                }
            )
            .is_none()
        );
    }

    #[test]
    fn coordinated_stage_requires_the_observed_room_selection() {
        assert!(same_rooms(&[vec![6, 100], vec![1]], &[1, 6]));
        assert!(!same_rooms(&[vec![1]], &[1, 6]));
        assert!(!same_rooms(&[vec![1], vec![6], vec![7]], &[1, 6]));
        assert!(!same_rooms(&[vec![1], vec![]], &[1, 6]));
    }

    #[test]
    fn coordinated_dispatch_requires_its_device_stage_and_both_lease_clocks() {
        let app = Bridge::new(
            "127.0.0.1:38731".into(),
            PathBuf::new(),
            std::env::temp_dir(),
        );
        let device = Uuid::new_v4();
        let link = StageLink {
            run: Uuid::new_v4(),
            epoch: 2,
            stage: 1,
            permit: Uuid::new_v4(),
        };
        assert!(check_lease(&app, device, Some(&link)).is_err());
        *app.dreame_run_lease.lock().unwrap() = Some(LocalLease {
            device,
            link: link.clone(),
            wall_deadline: timestamp() + 6000,
            monotonic_deadline: Instant::now() + Duration::from_secs(6),
            intent_proof: None,
        });
        assert!(check_lease(&app, device, Some(&link)).is_ok());
        assert!(check_lease(&app, Uuid::new_v4(), Some(&link)).is_err());
        assert!(
            check_lease(
                &app,
                device,
                Some(&StageLink {
                    stage: 0,
                    ..link.clone()
                })
            )
            .is_err()
        );
        app.dreame_run_lease
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .wall_deadline = 0;
        assert!(check_lease(&app, device, Some(&link)).is_err());
        {
            let mut guard = app.dreame_run_lease.lock().unwrap();
            let lease = guard.as_mut().unwrap();
            lease.wall_deadline = timestamp() + 6000;
            lease.monotonic_deadline = Instant::now();
        }
        assert!(check_lease(&app, device, Some(&link)).is_err());
    }

    #[tokio::test]
    async fn shared_intent_acknowledgement_is_bound_to_the_local_attempt() {
        let app = Bridge::new(
            "127.0.0.1:38731".into(),
            PathBuf::new(),
            std::env::temp_dir(),
        );
        let device = Uuid::new_v4();
        let link = StageLink {
            run: Uuid::new_v4(),
            epoch: 1,
            stage: 0,
            permit: Uuid::new_v4(),
        };
        let digest = "a".repeat(64);
        *app.dreame_run_lease.lock().unwrap() = Some(LocalLease {
            device,
            link: link.clone(),
            wall_deadline: timestamp() + 1000,
            monotonic_deadline: Instant::now() + Duration::from_secs(1),
            intent_proof: Some(digest.clone()),
        });
        let stop = app.stop.subscribe();
        assert!(
            await_shared_intent(&app, device, &link, &digest, &stop)
                .await
                .is_ok()
        );
        let other = StageLink {
            permit: Uuid::new_v4(),
            ..link
        };
        assert!(
            await_shared_intent(&app, device, &other, &digest, &stop)
                .await
                .is_err()
        );
        *app.dreame_run_lease.lock().unwrap() = None;
        assert!(
            await_shared_intent(&app, device, &other, &digest, &stop)
                .await
                .is_err()
        );
    }

    #[test]
    fn recovery_history_needs_one_new_successful_job_and_a_retained_baseline() {
        let job = |start: i64, stored: i64, status: i64, result: i64| {
            history::job_from_entry(&json!({
                "time": stored, "arguments": [
                    {"piid":1,"value":status}, {"piid":8,"value":start}, {"piid":13,"value":result}
                ]
            }))
            .unwrap()
        };
        let earlier = job(1_700_000_000, 1_700_000_060, 18, 1);
        let sent = 1_700_000_100;
        let intent = StageIntent {
            command_id: Uuid::new_v4(),
            sent_at_secs: sent,
            history_before: vec![history_fingerprint(&earlier)],
        };
        let witness = StageWitness {
            intent_proof: snapshot_proof(&intent).unwrap(),
            seen_at_secs: sent + 10,
            station_required: false,
        };
        let finished = job(sent + 3, sent + 45, 18, 1);
        let evaluate = |jobs: &[history::Job]| {
            recovery_history_match(
                jobs,
                &intent,
                &witness,
                VacuumStatus::SegmentCleaning,
                sent + 65,
            )
        };
        assert_eq!(evaluate(&[earlier.clone(), finished.clone()]), Some(1));
        assert_eq!(evaluate(&[finished.clone(), earlier.clone()]), Some(0));
        assert_eq!(evaluate(std::slice::from_ref(&finished)), None);
        assert_eq!(
            evaluate(&[
                earlier.clone(),
                finished.clone(),
                job(sent + 6, sent + 50, 18, 1)
            ]),
            None
        );
        assert_eq!(
            evaluate(&[earlier.clone(), finished, job(sent + 20, sent + 55, 18, 1)]),
            None
        );
        assert_eq!(
            evaluate(&[earlier.clone(), job(sent + 3, sent + 45, 18, 2)]),
            None
        );
        assert_eq!(evaluate(&[earlier, job(sent + 3, sent + 45, 19, 1)]), None);
    }

    fn recovery_fixture() -> Recovery {
        Recovery {
            floor: 7,
            plan: Uuid::nil(),
            topology: "test".into(),
            original: json!({"rect":[],"line":[],"mop":[]}),
            added: Some([0, 0, 100, 100]),
            phase: "recovery".into(),
            updated: 100_000,
            restore_customized: false,
            writes_settled: true,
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
        }
    }

    #[test]
    fn durable_cleaning_evidence_does_not_authorize_advancement_before_station_service() {
        let path = std::env::temp_dir().join(format!("dreame-station-test-{}", Uuid::new_v4()));
        fs::create_dir_all(dir(&path)).unwrap();
        let app = Bridge::new("127.0.0.1:38731".into(), PathBuf::new(), path.clone());
        let device = Uuid::new_v4();
        let mut record = recovery_fixture();
        record.coordinated = Some(StageLink {
            run: Uuid::new_v4(),
            epoch: 1,
            stage: 0,
            permit: Uuid::new_v4(),
        });
        let evidence = "a".repeat(64);
        record.history_evidence = Some(evidence.clone());
        record.station_service_pending = true;
        record.dust_service = Some(DustService::Waiting);
        durable_json(&dir(&path), &format!("{device}.json"), &record).unwrap();
        assert_eq!(
            load(&path, device)
                .unwrap()
                .unwrap()
                .history_evidence
                .as_deref(),
            Some(evidence.as_str())
        );
        let pending = coordinated_receipt(&app, device, record.floor).unwrap();
        assert!(pending["observedEnd"].is_null());
        assert_eq!(pending["stationCleaningEnd"], evidence);
        assert_eq!(pending["stationVerified"], false);
        record.dust_service = Some(DustService::Complete);
        durable_json(&dir(&path), &format!("{device}.json"), &record).unwrap();
        assert_eq!(
            coordinated_receipt(&app, device, record.floor).unwrap()["stationVerified"],
            true
        );
        record.station_service_pending = false;
        durable_json(&dir(&path), &format!("{device}.json"), &record).unwrap();
        assert_eq!(
            coordinated_receipt(&app, device, record.floor).unwrap()["observedEnd"],
            evidence
        );
        fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn stage_intents_survive_restart_and_require_new_evidence_before_advancing() {
        let path = std::env::temp_dir().join(format!("dreame-checkpoint-test-{}", Uuid::new_v4()));
        fs::create_dir_all(dir(&path)).unwrap();
        let device = Uuid::new_v4();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let mut record = recovery_fixture();
        record.progress = Some(RunProgress {
            run_id: Uuid::new_v4(),
            stages: vec![(StageMode::Sweep, 1), (StageMode::Mop, 2)],
            intent: None,
            completed: Vec::new(),
        });
        let intent = StageIntent {
            command_id: first,
            sent_at_secs: 10,
            history_before: vec!["past".into()],
        };
        record
            .progress
            .as_mut()
            .unwrap()
            .begin(intent.clone())
            .unwrap();
        durable_json(&dir(&path), &format!("{device}.json"), &record).unwrap();
        let mut recovered = load(&path, device).unwrap().unwrap();
        assert_eq!(
            record_view(&recovered, "unknown")["progress"]["awaitingEvidence"],
            true
        );
        let progress = recovered.progress.as_mut().unwrap();
        assert!(progress.begin(intent).is_err());
        assert!(progress.settle(second, "new".into()).is_err());
        assert!(progress.settle(first, "past".into()).is_err());
        progress.settle(first, "new".into()).unwrap();
        progress
            .begin(StageIntent {
                command_id: second,
                sent_at_secs: 15,
                history_before: Vec::new(),
            })
            .unwrap();
        assert!(progress.settle(second, "new".into()).is_err());
        assert_eq!(progress.completed.len(), 1);
        assert!(progress.intent.is_some());
        fs::remove_dir_all(&path).unwrap();
    }

    #[test]
    fn recovery_preserves_grace_period_for_uncertain_writes_and_legacy_records() {
        let mut record = recovery_fixture();
        assert!(!recovery_due(&record, 159_999));
        assert!(recovery_due(&record, 160_000));
        record.retry_at = Some(100_000);
        assert!(recovery_due(&record, 100_000));
        record.writes_settled = false;
        assert!(!recovery_due(&record, 100_000));
        let mut old = serde_json::to_value(&record).unwrap();
        old.as_object_mut().unwrap().remove("writesSettled");
        old.as_object_mut().unwrap().remove("retryAt");
        let old: Recovery = serde_json::from_value(old).unwrap();
        assert!(!recovery_due(&old, 100_000));
        record.writes_settled = true;
        record.phase = "held".into();
        assert!(!recovery_due(&record, u64::MAX));
    }

    #[test]
    fn verified_stop_expedites_only_settled_recovery_and_publishes_lock() {
        let data = std::env::temp_dir().join(format!("dreame-stop-recovery-{}", Uuid::new_v4()));
        let app = Bridge::new("127.0.0.1:38731".into(), PathBuf::new(), data.clone());
        let device = Uuid::new_v4();
        app.reset(json!({"device":{"id":device}}));
        let mut record = recovery_fixture();
        record.writes_settled = false;
        persist(&app, device, &record).unwrap();
        assert_eq!(app.live.read().unwrap().snapshot["exclusionBusy"], true);
        assert!(!expedite_verified_stop(&app, device).unwrap());
        record.writes_settled = true;
        persist(&app, device, &record).unwrap();
        assert!(expedite_verified_stop(&app, device).unwrap());
        let expedited = load(&data, device).unwrap().unwrap();
        assert_eq!(expedited.phase, "restoring");
        assert!(recovery_due(&expedited, timestamp()));
        record.phase = "held".into();
        persist(&app, device, &record).unwrap();
        assert!(!expedite_verified_stop(&app, device).unwrap());
        assert_eq!(app.live.read().unwrap().snapshot["exclusionBusy"], false);
        std::fs::remove_file(path(&data, device)).unwrap();
        publish_lock(&app, device);
        assert!(!controls_locked(&data, device));
        std::fs::remove_dir_all(data).unwrap();
    }

    #[tokio::test]
    async fn cancellation_interrupts_pending_history_or_status_read() {
        let (tx, rx) = watch::channel(0);
        let task =
            tokio::spawn(
                async move { interruptible_read(&rx, std::future::pending::<()>()).await },
            );
        tx.send_modify(|n| *n += 1);
        assert!(
            tokio::time::timeout(Duration::from_secs(1), task)
                .await
                .unwrap()
                .unwrap()
                .is_err()
        );
    }
    #[test]
    fn sequence_uses_independent_passes_and_applies_settings_before_each_stage() {
        use commands::Request;
        assert_eq!(
            stages(PlanMode::Mop, Some(1), 2, None),
            vec![(StageMode::Sweep, 1), (StageMode::Mop, 2)]
        );
        assert_eq!(
            stages(PlanMode::Mop, Some(1), 2, Some(1)),
            vec![(StageMode::Sweep, 1), (StageMode::Mop, 1)]
        );
        assert_eq!(
            stages(PlanMode::Sweep, None, 2, None),
            vec![(StageMode::Sweep, 2)]
        );
        let settings = living_kitchen::PlanSettings {
            suction: Some("strong".into()),
            route: Some("intensive".into()),
            sweep_route: None,
            wetness: Some(20),
            water: None,
        };
        assert_eq!(
            stage_settings(PlanMode::Sweep, &settings),
            vec![
                Request::Mode {
                    value: "sweep".into()
                },
                Request::Suction {
                    value: "strong".into()
                }
            ]
        );
        assert_eq!(
            stage_settings(PlanMode::Mop, &settings),
            vec![
                Request::Mode {
                    value: "mop".into()
                },
                Request::Route {
                    value: "intensive".into(),
                    expected_mode: Some(PlanMode::Mop)
                },
                Request::Wetness { value: 20 }
            ]
        );
        assert_eq!(
            stage_settings(PlanMode::Mop, &Default::default()),
            vec![
                Request::Mode {
                    value: "mop".into()
                },
                Request::Route {
                    value: "slow".into(),
                    expected_mode: Some(PlanMode::Mop)
                }
            ]
        );
        assert!(settings.valid());
        let mut separate = settings.clone();
        separate.sweep_route = Some("quick".into());
        assert_eq!(
            stage_settings(PlanMode::Sweep, &separate),
            vec![
                Request::Mode {
                    value: "sweep".into()
                },
                Request::Suction {
                    value: "strong".into()
                },
                Request::Route {
                    value: "quick".into(),
                    expected_mode: Some(PlanMode::Sweep)
                }
            ]
        );
        assert_eq!(
            stage_settings(PlanMode::Mop, &separate),
            stage_settings(PlanMode::Mop, &settings)
        );
        let mut invalid = settings.clone();
        invalid.water = Some("high".into());
        assert!(!invalid.valid());
    }
    #[test]
    fn run_levels_override_only_requested_stages_without_mutating_saved_defaults() {
        let saved = living_kitchen::PlanSettings {
            suction: Some("strong".into()),
            route: Some("slow".into()),
            sweep_route: None,
            water: None,
            wetness: Some(24),
        };
        let request = |fields: Value| {
            let mut fields = fields;
            fields["id"] = json!(Uuid::nil());
            serde_json::from_value::<Start>(fields).unwrap()
        };
        let input = request(json!({"suction":"quiet", "route":"quick", "passes":1}));
        let actual = effective_settings(PlanMode::Mop, Some(1), &saved, &input).unwrap();
        assert_eq!(actual.suction.as_deref(), Some("quiet"));
        assert_eq!(actual.route(), "quick");
        assert_eq!(actual.wetness, Some(24));
        assert_eq!(saved.suction.as_deref(), Some("strong"));
        assert_eq!(saved.route(), "slow");
        assert_eq!(
            effective_settings(PlanMode::Mop, Some(1), &saved, &request(json!({}))).unwrap(),
            saved
        );
        assert!(effective_settings(PlanMode::Mop, None, &saved, &input).is_err());
        assert!(effective_settings(PlanMode::Sweep, None, &saved, &input).is_err());
        let water = effective_settings(
            PlanMode::Mop,
            Some(1),
            &saved,
            &request(json!({"water":"high"})),
        )
        .unwrap();
        assert_eq!(water.water.as_deref(), Some("high"));
        assert_eq!(water.wetness, None);
        let wetness =
            effective_settings(PlanMode::Mop, None, &water, &request(json!({"wetness":12})))
                .unwrap();
        assert_eq!(wetness.wetness, Some(12));
        assert_eq!(wetness.water, None);
        assert_eq!(saved.wetness, Some(24));
        let separate = effective_settings(
            PlanMode::Mop,
            Some(1),
            &saved,
            &request(json!({"sweepRoute":"quick"})),
        )
        .unwrap();
        assert_eq!(separate.sweep_route.as_deref(), Some("quick"));
        assert_eq!(separate.route(), "slow");
        assert!(saved.sweep_route.is_none());
        assert!(
            effective_settings(
                PlanMode::Mop,
                None,
                &saved,
                &request(json!({"sweepRoute":"quick"}))
            )
            .is_err()
        );
        assert!(
            effective_settings(
                PlanMode::Sweep,
                None,
                &saved,
                &request(json!({"sweepRoute":"intensive"}))
            )
            .is_err()
        );
        assert!(
            effective_settings(
                PlanMode::Sweep,
                None,
                &saved,
                &request(json!({"action":"apply","sweepRoute":"quick"}))
            )
            .is_err()
        );
        let sequence = request(json!({"sweepPasses":2,"passes":1}));
        assert!(effective_settings(PlanMode::Mop, Some(1), &saved, &sequence).is_ok());
        assert_eq!(
            stages(
                PlanMode::Mop,
                sequence.sweep_passes.or(Some(1)),
                2,
                sequence.passes
            ),
            vec![(StageMode::Sweep, 2), (StageMode::Mop, 1)]
        );
        assert!(effective_settings(PlanMode::Mop, None, &saved, &sequence).is_err());
        assert!(
            effective_settings(
                PlanMode::Sweep,
                None,
                &saved,
                &request(json!({"wetness":12}))
            )
            .is_err()
        );
        for fields in [
            json!({"wetness":0}),
            json!({"wetness":33}),
            json!({"water":"bad"}),
            json!({"water":"high","wetness":10}),
            json!({"sweepPasses":3}),
            json!({"action":"apply","water":"low"}),
            json!({"action":"remove","sweepPasses":2}),
        ] {
            assert!(effective_settings(PlanMode::Mop, Some(1), &saved, &request(fields)).is_err());
        }
        for fields in [
            json!({"suction":"bad"}),
            json!({"route":"bad"}),
            json!({"passes":3}),
            json!({"action":"apply","suction":"quiet"}),
            json!({"action":"remove","route":"quick"}),
        ] {
            assert!(effective_settings(PlanMode::Mop, Some(1), &saved, &request(fields)).is_err());
        }
    }
    #[test]
    fn coordinated_override_serialization_preserves_legacy_request_proof() {
        let legacy = json!({"passes":1,"suction":null,"route":"quick","water":null,"wetness":22});
        let overrides: ShortcutOverrides = serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!(serde_json::to_value(&overrides).unwrap(), legacy);
        let new: ShortcutOverrides = serde_json::from_value(json!({"sweepPasses":2})).unwrap();
        assert_eq!(serde_json::to_value(new).unwrap()["sweepPasses"], 2);
        let route: ShortcutOverrides =
            serde_json::from_value(json!({"sweepRoute":"quick"})).unwrap();
        assert_eq!(serde_json::to_value(route).unwrap()["sweepRoute"], "quick");
        assert!(
            !serde_json::to_value(living_kitchen::PlanSettings::default())
                .unwrap()
                .as_object()
                .unwrap()
                .contains_key("sweepRoute")
        );
    }
    #[test]
    fn manual_hold_allows_normal_cleaning_but_preserves_map_ownership() {
        use commands::Request;
        assert_eq!(held_access(&Request::Start), HeldAccess::VerifyMap);
        assert_eq!(held_access(&Request::Resume), HeldAccess::VerifyMap);
        assert_eq!(
            held_access(&Request::Rooms {
                map_id: commands::MapId(1),
                revision: "r".into(),
                rooms: vec![1],
                passes: Some(1),
                expected_mode: None
            }),
            HeldAccess::VerifyMap
        );
        assert_eq!(
            held_access(&Request::Zone {
                map_id: commands::MapId(1),
                revision: "r".into(),
                zone: Some([0., 0., 100., 100.]),
                zones: None,
                passes: Some(1),
                expected_mode: None
            }),
            HeldAccess::VerifyMap
        );
        assert_eq!(held_access(&Request::Pause), HeldAccess::Allow);
        assert_eq!(held_access(&Request::Dock), HeldAccess::Allow);
        assert_eq!(held_access(&Request::Locate {}), HeldAccess::Allow);
        assert_eq!(
            held_access(&Request::Mode {
                value: "mop".into()
            }),
            HeldAccess::Allow
        );
        assert_eq!(
            held_access(&Request::GoTo {
                map_id: commands::MapId(1),
                revision: "r".into(),
                point: [0., 0.]
            }),
            HeldAccess::Deny
        );
    }
    #[test]
    fn recovery_never_overwrites_other_map_edits() {
        let original = json!({"rect":[[0,0,10,10,0]],"line":[],"mop":[],"vendor":9});
        let temporary =
            json!({"rect":[[0,0,10,10,0],[20,20,30,30,0]],"line":[],"mop":[],"vendor":9});
        let added = Some([20, 20, 30, 30]);
        assert_eq!(classify(&original, &original, added), Position::Original);
        assert_eq!(classify(&temporary, &original, added), Position::Temporary);
        let mut changed = temporary.clone();
        changed["vendor"] = json!(10);
        assert_eq!(classify(&changed, &original, added), Position::Conflict);
        changed = temporary.clone();
        changed["rect"]
            .as_array_mut()
            .unwrap()
            .push(json!([20, 20, 30, 30]));
        assert_eq!(classify(&changed, &original, added), Position::Conflict);
    }
}
