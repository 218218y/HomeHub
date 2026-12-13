//! A device-owned cleaning transaction. No browser timer, no map cloning, no
//! automatic resumption of motion after a restart. The recovery record precedes
//! the first map write and remains until the original restriction group is read back.
use crate::{Api, App, Bridge, commands, journal, living_kitchen::{self, PlanMode}, maps, robot_context, timestamp};
use axum::{Json, extract::{Path, State}, http::StatusCode};
use dreame::{Robot, history, mapedit::{self, Edit}};
use dreame_cloud::{ActionId, PropId, RawValue};
use dreame_map::{Map, edit::{self, EditCommand}, model::Rect};
use dreame_model::Command;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, io::Write, path::{Path as FsPath, PathBuf}, sync::Arc, time::Duration};
use tokio::sync::watch;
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
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StageIntent {
    command_id: Uuid,
    sent_at_secs: i64,
    history_before: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunProgress {
    run_id: Uuid,
    stages: Vec<(PlanMode, u8)>,
    intent: Option<StageIntent>,
    completed: Vec<String>,
}

impl RunProgress {
    fn begin(&mut self, intent: StageIntent) -> anyhow::Result<()> {
        anyhow::ensure!(self.intent.is_none() && self.completed.len() < self.stages.len(), "previous stage is unresolved");
        self.intent = Some(intent);
        Ok(())
    }

    fn settle(&mut self, id: Uuid, proof: String) -> anyhow::Result<()> {
        let intent = self.intent.as_ref().ok_or_else(|| anyhow::anyhow!("missing stage intent"))?;
        anyhow::ensure!(intent.command_id == id && !intent.history_before.contains(&proof) &&
            !self.completed.contains(&proof) && self.completed.len() < self.stages.len(), "cleaning evidence does not match stage");
        self.completed.push(proof);
        self.intent = None;
        Ok(())
    }

    fn view(&self) -> Value {
        json!({"runId": self.run_id, "completedStages": self.completed.len(), "totalStages": self.stages.len(),
            "awaitingEvidence": self.intent.is_some()})
    }
}

fn dir(data: &FsPath) -> PathBuf { data.join("command-receipts").join("exclusion-runs") }
fn path(data: &FsPath, device: Uuid) -> PathBuf { dir(data).join(format!("{device}.json")) }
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
enum HeldAccess { Allow, VerifyMap, Deny }
fn held_access(request: &commands::Request) -> HeldAccess {
    use commands::Request::*;
    match request {
        Start | Resume | Rooms { .. } | Zone { .. } => HeldAccess::VerifyMap,
        EditMap { .. } | Schedule { .. } | GoTo { .. } | ExclusionClean { .. } |
        StartNativeShortcut { .. } => HeldAccess::Deny,
        Pause | Stop | Dock | Wash | Dry | Empty | StopWash | StopDry |
        Mode { .. } | Route { .. } | Suction { .. } | Water { .. } | Wetness { .. } |
        CleanGenius { .. } | CleanGeniusMode { .. } | Setting { .. } | ResetConsumable { .. } => HeldAccess::Allow,
    }
}
pub(crate) async fn authorize_command(data: &FsPath, device: Uuid, robot: &Robot, request: &commands::Request) -> anyhow::Result<()> {
    if !blocked(data, device) { return Ok(()); }
    let record = load(data, device)?.ok_or_else(|| anyhow::anyhow!("missing recovery record"))?;
    anyhow::ensure!(record.phase == "held", "cleaning transaction owns the command gate");
    match held_access(request) {
        HeldAccess::Allow => Ok(()),
        HeldAccess::Deny => anyhow::bail!("command would conflict with manual exclusion ownership"),
        HeldAccess::VerifyMap => {
            use commands::Request::*;
            if let Rooms { map_id, .. } | Zone { map_id, .. } = request {
                anyhow::ensure!(map_id.0 == record.floor, "manual exclusion belongs to another floor");
            }
            let (_, position) = observe(robot, &record).await?;
            anyhow::ensure!(position == Position::Temporary, "manual exclusion not verified");
            Ok(())
        }
    }
}
// The durable record, not a browser timer or a robot phase, owns this lock.
// A manually held restriction deliberately permits ordinary cleaning.
pub(crate) fn controls_locked(data: &FsPath, device: Uuid) -> bool {
    match load(data, device) {
        Ok(None) => false,
        Ok(Some(record)) => record.phase != "held",
        Err(_) => true,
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
pub(crate) fn durable_json(directory: &FsPath, name: &str, value: &impl Serialize) -> anyhow::Result<()> {
    let draft = directory.join(format!("{}.pending", Uuid::new_v4()));
    let bytes = serde_json::to_vec(value)?;
    anyhow::ensure!(bytes.len() <= 256 * 1024, "exclusion record too large");
    let result = (|| -> std::io::Result<()> {
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&draft)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&draft, directory.join(name))
    })();
    if result.is_err() { let _ = fs::remove_file(draft); }
    Ok(result?)
}
fn phase(app: &Bridge, device: Uuid, record: &mut Recovery, phase: &str) -> anyhow::Result<()> {
    record.phase = phase.into(); record.updated = timestamp(); record.retry_at = None; persist(app, device, record)
}
fn group(map: &Map) -> anyhow::Result<Value> { Ok(edit::restrictions(map)?.value()["vw"].clone()) }
fn topology(map: &Map) -> String {
    let mut base = map.clone();
    base.restrictions.no_go.clear(); base.stored_vw = None;
    maps::map_revision(&base)
}
pub(crate) fn signature(map: &Map) -> anyhow::Result<String> {
    Ok(Uuid::new_v5(&Uuid::NAMESPACE_OID, serde_json::to_string(&(topology(map), group(map)?))?.as_bytes()).to_string())
}

// Only the one newly added rectangle may differ. Never overwrite concurrent
// map edits, even when the added rectangle itself is still present.
#[derive(Debug, PartialEq, Eq)]
enum Position { Original, Temporary, Conflict }
fn classify(actual: &Value, original: &Value, added: Option<[i64; 4]>) -> Position {
    if actual == original { return Position::Original; }
    let Some(quad) = added else { return Position::Conflict; };
    let mut copy = actual.clone();
    let Some(rects) = copy.get_mut("rect").and_then(Value::as_array_mut) else { return Position::Conflict; };
    let matches: Vec<_> = rects.iter().enumerate().filter(|(_, r)| {
        r.as_array().is_some_and(|v| v.len() >= 4 && v[..4].iter().zip(quad).all(|(n, q)| n.as_i64() == Some(q)))
    }).map(|(i, _)| i).collect();
    if matches.len() != 1 { return Position::Conflict; }
    rects.remove(matches[0]);
    if &copy == original { Position::Temporary } else { Position::Conflict }
}
async fn current(robot: &Robot, floor: i64) -> anyhow::Result<Map> {
    let (map, live) = tokio::time::timeout(Duration::from_secs(10), maps::read_active_current(robot, floor)).await??;
    anyhow::ensure!(live.trailer.vw.as_ref().is_none_or(|v| map.stored_vw.as_ref() == Some(v)), "live restrictions differ from saved map");
    Ok(map)
}
async fn observe(robot: &Robot, record: &Recovery) -> anyhow::Result<(Map, Position)> {
    let map = current(robot, record.floor).await?;
    let position = if topology(&map) == record.topology { classify(&group(&map)?, &record.original, record.added) } else { Position::Conflict };
    Ok((map, position))
}
async fn write_group(robot: &Robot, group: Value) -> anyhow::Result<()> {
    let payload = EditCommand(json!({"vw": group}));
    let command = Command::Action { id: ActionId::new(6, 2), input: vec![payload.action_in()] };
    let code = tokio::time::timeout(Duration::from_secs(10), commands::send_once(robot, &command)).await??;
    anyhow::ensure!(code == Some(0), "map write not acknowledged");
    Ok(())
}
async fn wait_position(robot: &Robot, record: &Recovery, wanted: Position, stop: &watch::Receiver<u64>) -> anyhow::Result<Map> {
    for _ in 0..20 {
        stopped(stop)?;
        if let Ok(Ok((map, actual))) = interruptible_read(stop, tokio::time::timeout(Duration::from_secs(10), observe(robot, record))).await? {
            if actual == wanted { return Ok(map); }
            anyhow::ensure!(actual != Position::Conflict, "map changed outside the shortcut");
        }
        let mut signal = stop.clone();
        tokio::select! { _ = signal.changed() => anyhow::bail!("shortcut cancelled"), _ = tokio::time::sleep(Duration::from_secs(3)) => {} }
    }
    anyhow::bail!("map update not verified")
}
fn stopped(stop: &watch::Receiver<u64>) -> anyhow::Result<()> {
    anyhow::ensure!(!stop.has_changed().unwrap_or(true), "shortcut cancelled"); Ok(())
}
// Only use this for read-only work. Never drop an in-flight map or robot
// write on cancellation: its outcome may still need durable recovery.
async fn interruptible_read<T>(stop: &watch::Receiver<u64>, read: impl std::future::Future<Output = T>) -> anyhow::Result<T> {
    let mut signal = stop.clone();
    tokio::select! {
        biased;
        _ = signal.changed() => anyhow::bail!("shortcut cancelled"),
        result = read => Ok(result),
    }
}
async fn step(app: &Bridge, device: Uuid, robot: &Robot, id: Uuid, request: commands::Request, stop: &watch::Receiver<u64>) -> anyhow::Result<commands::Outcome> {
    stopped(stop)?;
    let mut entry = journal::Entry { device_id: device, kind: Some(request.kind().into()), issued_at: timestamp(), dispatched: Some(false), ..Default::default() };
    app.journal.reserve(id, &entry)?;
    let mut dispatch = commands::Dispatch { id, deadline: tokio::time::Instant::now() + Duration::from_secs(45), journal: &app.journal, entry: &mut entry };
    let result = commands::execute(robot, &request, false, false, stop.clone(), &mut dispatch).await;
    entry.outcome = result.as_ref().ok().copied(); entry.rejected = result.is_err();
    app.journal.finish(id, &entry)?;
    result
}
async fn setting(app: &Bridge, device: Uuid, robot: &Robot, request: commands::Request, stop: &watch::Receiver<u64>) -> anyhow::Result<()> {
    anyhow::ensure!(matches!(step(app, device, robot, Uuid::new_v4(), request, stop).await?, commands::Outcome::Verified), "cleaning setting not verified"); Ok(())
}
async fn ensure_no_schedules(robot: &Robot) -> anyhow::Result<()> {
    let schedules = tokio::time::timeout(Duration::from_secs(8), crate::schedules::read(robot)).await??.ok_or_else(|| anyhow::anyhow!("schedules unavailable"))?;
    anyhow::ensure!(!schedules.has_enabled(), "disable scheduled cleaning during the shortcut");
    Ok(())
}
async fn history_jobs(robot: &Robot) -> anyhow::Result<Vec<history::Job>> {
    Ok(tokio::time::timeout(Duration::from_secs(10), history::jobs(robot.cloud_link(), 20)).await??)
}
// The local worker observed the command and the reported room-cleaning period
// directly. This hash deduplicates history entries and carries no vendor IDs.
// It is not a device-provided dispatch ID and does not authorize remote resume.
fn history_fingerprint(job: &history::Job) -> String {
    let record = &job.record;
    let value = json!([record.start_time, record.cleaning_time_min, record.cleaned_area_m2,
        record.log_object.as_ref().map(|object| &object.object)]);
    format!("{:x}", Sha256::digest(value.to_string()))
}
// A return to the dock alone also happens after cancellations. Require a new
// successful history record, linked to a freshly observed room-cleaning job.
async fn wait_completed(robot: &Robot, before: &[String], sent: i64, stop: &watch::Receiver<u64>) -> anyhow::Result<String> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4 * 3600);
    let mut seen = false;
    let mut latest_start = sent + 120;
    let mut idle_since = None;
    loop {
        stopped(stop)?;
        anyhow::ensure!(tokio::time::Instant::now() < deadline, "cleaning completion timed out");
        if let Ok(Ok((idle, scope))) = interruptible_read(stop, tokio::time::timeout(Duration::from_secs(10), commands::sequence_status(robot))).await? {
            if scope == Some("rooms") && !seen {
                seen = true; latest_start = (timestamp() / 1000) as i64 + 5;
            }
            anyhow::ensure!(scope.is_none_or(|s| s == "rooms"), "another cleaning job intervened");
            if idle {
                let since = *idle_since.get_or_insert_with(tokio::time::Instant::now);
                if let Ok(jobs) = interruptible_read(stop, history_jobs(robot)).await? {
                    let new: Vec<_> = jobs.iter().filter(|job| job.record.start_time.is_some_and(|t| t >= sent - 2 && t <= latest_start))
                        .filter_map(|job| {
                            let proof = history_fingerprint(job);
                            (!before.contains(&proof)).then_some((job, proof))
                        }).collect();
                    match new.as_slice() {
                        [(job, proof)] if seen &&
                            job.record.status.and_then(|v| v.known()) == Some(dreame_model::enums::VacuumStatus::SegmentCleaning) &&
                            history::outcome(&job.record) == "completed" => return Ok(proof.clone()),
                        [] => {},
                        _ => anyhow::bail!("cleaning completion not attributable or not successful"),
                    }
                }
                anyhow::ensure!(since.elapsed() < Duration::from_secs(180), "no confirmed cleaning completion");
            } else { idle_since = None; }
        }
        let mut signal = stop.clone();
        tokio::select! { _ = signal.changed() => anyhow::bail!("shortcut cancelled"), _ = tokio::time::sleep(Duration::from_secs(5)) => {} }
    }
}

async fn confirm_idle(app: &Bridge, robot: &Robot) -> anyhow::Result<()> {
    let epoch = app.live.read().unwrap().epoch;
    let observed = std::time::Instant::now();
    let status = tokio::time::timeout(Duration::from_secs(8), commands::idle_observation(robot)).await??;
    crate::device_runtime::publish_status(app, epoch, robot, &status, observed, crate::device_runtime::Observation::Command);
    Ok(())
}
async fn restore(app: &Bridge, device: Uuid, robot: &Robot, record: &mut Recovery, final_phase: &str, stop: &watch::Receiver<u64>) -> anyhow::Result<()> {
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
            write_group(robot, record.original.clone()).await?;
            wait_position(robot, record, Position::Original, stop).await?;
            app.map_updates.send_modify(|n| *n += 1);
        }
        Position::Original => {}
    }
    // A shortcut may temporarily disable room-specific profiles. Restore the
    // original enabled state only after the map is back, while still idle.
    if record.restore_customized {
        let custom = PropId::new(4,26);
        let status = interruptible_read(stop, tokio::time::timeout(Duration::from_secs(8), commands::fresh(robot, &[custom]))).await???;
        match status.raw.get(&custom).and_then(RawValue::as_i64) {
            Some(1) => {},
            Some(0) => {
                record.writes_settled = false;
                phase(app, device, record, "restoring")?;
                setting(app, device, robot, commands::Request::Setting { setting: crate::device_settings::DeviceSetting::CustomizedCleaning { value: true } }, stop).await?;
            },
            _ => anyhow::bail!("customized cleaning restoration unavailable"),
        }
    }
    let mut receipt = json!({
        "phase": final_phase, "floor":record.floor.to_string(), "plan":record.plan
    });
    if let Some(progress) = &record.progress { receipt["progress"] = progress.view(); }
    durable_json(&dir(&app.data_dir), &format!("{device}.last.json"), &receipt)?;
    fs::remove_file(path(&app.data_dir, device))?;
    publish_lock(app, device);
    app.map_updates.send_modify(|n| *n += 1);
    Ok(())
}

async fn apply_exclusion(app: &Bridge, robot: &Robot, record: &Recovery, stop: &watch::Receiver<u64>) -> anyhow::Result<()> {
    stopped(stop)?;
    if let Some(quad) = record.added {
        let (map, position) = interruptible_read(stop, observe(robot, record)).await??;
        if position == Position::Temporary { return Ok(()); }
        anyhow::ensure!(position == Position::Original, "map changed before shortcut");
        let [a,b,c,d] = quad.map(|n| n as f64);
        let payload = mapedit::build(&map, &Edit::AddNoGo(Rect::new(a,b,c,d)))?;
        anyhow::ensure!(interruptible_read(stop, tokio::time::timeout(Duration::from_secs(8), commands::sequence_status(robot))).await???.0, "robot no longer idle");
        stopped(stop)?;
        write_group(robot, payload.value()["vw"].clone()).await?;
        wait_position(robot, record, Position::Temporary, stop).await?;
        app.map_updates.send_modify(|n| *n += 1);
    } else {
        anyhow::ensure!(interruptible_read(stop, observe(robot, record)).await??.1 == Position::Original, "map changed before shortcut");
    }
    Ok(())
}

fn stages(mode: PlanMode, sweep: Option<u8>, final_count: u8, override_count: Option<u8>) -> Vec<(PlanMode, u8)> {
    let mut stages = Vec::new();
    if let Some(n) = sweep { stages.push((PlanMode::Sweep, n)); }
    stages.push((mode, override_count.unwrap_or(final_count)));
    stages
}
fn stage_settings(mode: PlanMode, settings: &living_kitchen::PlanSettings) -> Vec<commands::Request> {
    use commands::Request;
    let mut requests = vec![Request::Mode { value: if mode == PlanMode::Sweep { "sweep" } else { "mop" }.into() }];
    if mode == PlanMode::Sweep {
        if let Some(value) = &settings.suction { requests.push(Request::Suction { value: value.clone() }); }
    } else {
        requests.push(Request::Route { value: settings.route().into() });
        if let Some(value) = &settings.water { requests.push(Request::Water { value: value.clone() }); }
        if let Some(value) = settings.wetness { requests.push(Request::Wetness { value }); }
    }
    requests
}

async fn run(app: &App, device: Uuid, robot: &Robot, record: &mut Recovery, plan: living_kitchen::Saved, stop: &watch::Receiver<u64>) -> anyhow::Result<()> {
    stopped(stop)?;
    let stages = record.progress.as_ref().ok_or_else(|| anyhow::anyhow!("missing cleaning run record"))?.stages.clone();
    interruptible_read(stop, ensure_no_schedules(robot)).await??;
    // Global settings must take precedence over room-specific profiles. Use
    // the normal typed setting command and require its readback, not a UI toggle.
    let custom = PropId::new(4,26);
    let fresh = interruptible_read(stop, tokio::time::timeout(Duration::from_secs(8), commands::fresh(robot, &[custom]))).await???;
    let custom_enabled = match fresh.raw.get(&custom).and_then(RawValue::as_i64) {
        Some(0) => false,
        Some(1) => true,
        _ => anyhow::bail!("customized cleaning state unavailable"),
    };
    if custom_enabled {
        record.restore_customized = true;
        persist(app, device, record)?; // durable before the first settings write
    }
    apply_exclusion(app, robot, record, stop).await?;
    if custom_enabled {
        setting(app, device, robot, commands::Request::Setting { setting: crate::device_settings::DeviceSetting::CustomizedCleaning { value: false } }, stop).await?;
    }
    // Map restriction and temporary room-profile settings are now verified.
    // A later confirmed Stop can bypass the crash/uncertain-write grace period.
    record.writes_settled = true;
    persist(app, device, record)?;
    for (mode, count) in stages {
        stopped(stop)?;
        interruptible_read(stop, ensure_no_schedules(robot)).await??;
        stopped(stop)?;
        let label = if mode == PlanMode::Sweep { "sweeping" } else { "mopping" };
        phase(app, device, record, label)?;
        for request in stage_settings(mode, &plan.settings) {
            setting(app, device, robot, request, stop).await?;
        }
        let (map, position) = interruptible_read(stop, observe(robot, record)).await??;
        anyhow::ensure!(position == if record.added.is_some() { Position::Temporary } else { Position::Original }, "exclusion not verified");
        let mut calibration = plan.calibration.clone(); calibration.revision = maps::map_revision(&map); calibration.mop_passes = count;
        let history = interruptible_read(stop, history_jobs(robot)).await??;
        let before: Vec<_> = history.iter().map(history_fingerprint).collect();
        let sent = (timestamp() / 1000) as i64;
        let command_id = Uuid::new_v4();
        record.progress.as_mut().ok_or_else(|| anyhow::anyhow!("missing cleaning progress"))?
            .begin(StageIntent { command_id, sent_at_secs: sent, history_before: before.clone() })?;
        record.updated = timestamp();
        persist(app, device, record)?;
        let result = step(app, device, robot, command_id, commands::Request::ExclusionClean { map_id: commands::MapId(record.floor), calibration, mode, native_only: true, settings: plan.settings.clone() }, stop).await?;
        anyhow::ensure!(matches!(result, commands::Outcome::Verified | commands::Outcome::Accepted), "cleaning start not confirmed");
        let proof = wait_completed(robot, &before, sent, stop).await?;
        record.progress.as_mut().ok_or_else(|| anyhow::anyhow!("missing cleaning progress"))?.settle(command_id, proof)?;
        record.updated = timestamp();
        persist(app, device, record)?;
    }
    Ok(())
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Operation { #[default] Start, Apply, Remove }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Start {
    id: Uuid,
    passes: Option<u8>,
    suction: Option<String>,
    route: Option<String>,
    #[serde(default)] action: Operation,
}

// Apply overrides to the in-memory execution plan only, never to saved plans.
fn effective_settings(mode: PlanMode, sweep: Option<u8>, saved: &living_kitchen::PlanSettings, input: &Start) -> Result<living_kitchen::PlanSettings, StatusCode> {
    if input.action != Operation::Start && (input.passes.is_some() || input.suction.is_some() || input.route.is_some())
        || input.passes.is_some_and(|n| !matches!(n, 1 | 2))
        || input.suction.is_some() && mode != PlanMode::Sweep && sweep.is_none()
        || input.route.is_some() && mode != PlanMode::Mop {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let mut settings = saved.clone();
    if let Some(value) = &input.suction { settings.suction = Some(value.clone()); }
    if let Some(value) = &input.route { settings.route = Some(value.clone()); }
    if !settings.valid() { return Err(StatusCode::UNPROCESSABLE_ENTITY); }
    Ok(settings)
}

fn record_view(record: &Recovery, restriction: &str) -> Value {
    let mut view = json!({"phase": record.phase, "floor": record.floor.to_string(), "plan": record.plan, "restriction": restriction, "levelOverrides": true});
    if let Some(progress) = &record.progress { view["progress"] = progress.view(); }
    view
}
pub(super) async fn status(State(app): State<App>, Path((device, _floor)): Path<(Uuid, i64)>) -> Api<Value> {
    if app.live.read().unwrap().selected_device() != Some(device) { return Err(StatusCode::CONFLICT); }
    match load(&app.data_dir, device) {
        Ok(Some(record)) => {
            // A manually held restriction can outlive a browser session. Verify
            // it against the current map rather than treating a journal as truth.
            let restriction = if record.phase == "held" {
                // Read-only observation must not take the command gate: that
                // would make polling race with a click on Start or Remove.
                if let Ok((robot, epoch)) = robot_context(&app) {
                    let observation = observe(&robot, &record).await;
                    let still_held = load(&app.data_dir, device).ok().flatten().is_some_and(|r| r.phase == "held" && r.updated == record.updated && r.plan == record.plan);
                    if !still_held || app.live.read().unwrap().epoch != epoch { "unknown" } else {
                        match observation {
                            Ok((_, Position::Temporary)) => "active",
                            Ok((_, Position::Original)) => "inactive",
                            _ => "unknown",
                        }
                    }
                } else { "unknown" }
            } else if matches!(record.phase.as_str(), "sweeping" | "mopping") {
                if record.added.is_some() { "active" } else { "permanent" }
            } else { "unknown" };
            Ok(Json(record_view(&record, restriction)))
        },
        Ok(None) => {
            let last = fs::read(dir(&app.data_dir).join(format!("{device}.last.json"))).ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
            let mut value = last.unwrap_or_else(|| json!({"phase":"idle"}));
            value["restriction"] = json!("inactive");
            value["levelOverrides"] = json!(true);
            Ok(Json(value))
        },
        Err(_) => Ok(Json(json!({"phase":"recovery", "restriction":"unknown", "levelOverrides":true}))),
    }
}

async fn prepare_record(robot: &Robot, floor: i64, plan: &living_kitchen::Saved) -> anyhow::Result<Recovery> {
    anyhow::ensure!(commands::sequence_status(robot).await?.0, "robot busy");
    ensure_no_schedules(robot).await?;
    let map = current(robot, floor).await?;
    anyhow::ensure!(if let Some(base) = &plan.base_signature { &signature(&map)? == base } else { maps::map_revision(&map) == plan.calibration.revision }, "map changed; review shortcut");
    let report = living_kitchen::preview(&map, &plan.calibration).ok_or_else(|| anyhow::anyhow!("invalid exclusion"))?;
    anyhow::ensure!((plan.mode != PlanMode::Mop || report.mop.all_rooms) && (plan.mode != PlanMode::Sweep && plan.sweep_passes.is_none() || report.sweep.all_rooms), "selected room cannot be cleaned");
    let [a,b,c,d] = report.exclusion;
    let added = if report.native_rooms { None } else {
        let rect = Rect::new(a.floor(),b.floor(),c.ceil(),d.ceil());
        anyhow::ensure!(rect.width() >= 100. && rect.height() >= 100. && map.bounds().contains_rect(&rect), "invalid temporary restriction");
        mapedit::build(&map, &Edit::AddNoGo(rect))?;
        Some(rect.to_quad())
    };
    Ok(Recovery { floor, plan: plan.id, topology: topology(&map), original: group(&map)?, added, phase: "preparing".into(), updated: timestamp(), restore_customized: false, writes_settled: false, retry_at: None, progress: None })
}

pub(super) async fn start(State(app): State<App>, Path((device, floor)): Path<(Uuid, i64)>, Json(input): Json<Start>) -> Api<Value> {
    let gate = app.commands.clone().try_lock_owned().map_err(|_| StatusCode::CONFLICT)?;
    if crate::drive::MotionRecord::blocked(&app.data_dir, device) || crate::drive::NavigationRecord::blocked(&app.data_dir, device) { return Err(StatusCode::CONFLICT); }
    let (robot, epoch) = robot_context(&app)?;
    if app.live.read().unwrap().selected_device() != Some(device) { return Err(StatusCode::CONFLICT); }
    let existing = load(&app.data_dir, device).map_err(|_| StatusCode::CONFLICT)?;
    if existing.as_ref().is_some_and(|r| r.phase != "held" || r.floor != floor || r.plan != input.id) { return Err(StatusCode::CONFLICT); }
    if input.action == Operation::Remove && existing.is_none() || input.action == Operation::Apply && existing.is_some() { return Err(StatusCode::CONFLICT); }
    let mut plan = living_kitchen::saved(&app, device, floor)?.into_iter().find(|p| p.id == input.id).ok_or(StatusCode::NOT_FOUND)?;
    if plan.format != 2 || !plan.settings.valid() || !matches!(plan.calibration.mop_passes, 1 | 2) || plan.sweep_passes.is_some_and(|n| !matches!(n, 1 | 2) || plan.mode != PlanMode::Mop) { return Err(StatusCode::UNPROCESSABLE_ENTITY); }
    plan.settings = effective_settings(plan.mode, plan.sweep_passes, &plan.settings, &input)?;
    let stop = app.stop.subscribe();
    let preflight = async {
        if let Some(record) = existing {
            anyhow::ensure!(commands::sequence_status(&robot).await?.0, "robot busy");
            if input.action == Operation::Start { ensure_no_schedules(&robot).await?; }
            let (_, position) = observe(&robot, &record).await?;
            anyhow::ensure!(position != Position::Conflict, "map changed outside the shortcut");
            Ok(record)
        } else {
            prepare_record(&robot, floor, &plan).await
        }
    };
    let mut record = interruptible_read(&stop, tokio::time::timeout(Duration::from_secs(35), preflight)).await
        .map_err(|_| StatusCode::CONFLICT)?.map_err(|_| StatusCode::GATEWAY_TIMEOUT)?.map_err(|_| StatusCode::UNPROCESSABLE_ENTITY)?;
    // A permanent restriction may already cover the selection. Never claim
    // ownership of it or make a manual Remove capable of deleting it.
    if input.action == Operation::Apply && record.added.is_none() { return Err(StatusCode::UNPROCESSABLE_ENTITY); }
    if app.live.read().unwrap().epoch != epoch || stopped(&stop).is_err() { return Err(StatusCode::CONFLICT); }
    record.phase = if input.action == Operation::Remove { "restoring" } else { "preparing" }.into();
    record.updated = timestamp();
    record.writes_settled = false;
    record.retry_at = None;
    record.progress = (input.action == Operation::Start).then(|| RunProgress {
        run_id: Uuid::new_v4(),
        stages: stages(plan.mode, plan.sweep_passes, plan.calibration.mop_passes, input.passes),
        intent: None,
        completed: Vec::new(),
    });
    persist(&app, device, &record).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let response = record_view(&record, "unknown");
    tokio::spawn(async move {
        let _gate = gate;
        match input.action {
            Operation::Apply => {
                if apply_exclusion(&app, &robot, &record, &stop).await.is_ok() && stopped(&stop).is_ok()
                    && phase(&app, device, &mut record, "held").is_ok() { return; }
            },
            Operation::Remove => {
                if restore(&app, device, &robot, &mut record, "idle", &stop).await.is_ok() { return; }
            },
            Operation::Start => {
                let result = run(&app, device, &robot, &mut record, plan, &stop).await;
                if result.is_ok() && stopped(&stop).is_ok() && restore(&app, device, &robot, &mut record, "completed", &stop).await.is_ok() { return; }
            },
        }
        let _ = phase(&app, device, &mut record, "recovery");
    });
    Ok(Json(response))
}

// Called by the device worker, not by the web page. After a restart or an
// uncertain write, wait for cloud propagation and recover only when idle.
pub(crate) fn recover_if_needed(app: &App, device: Uuid, epoch: u64, robot: &Arc<Robot>) {
    if !blocked(&app.data_dir, device) { return; }
    let Ok(gate) = app.commands.clone().try_lock_owned() else { return; };
    let Ok(Some(mut record)) = load(&app.data_dir, device) else { return; };
    if !recovery_due(&record, timestamp()) { return; }
    let app = app.clone(); let robot = robot.clone();
    tokio::spawn(async move {
        let _gate = gate;
        if app.live.read().unwrap().epoch != epoch { return; }
        let stop = app.stop.subscribe();
        let expedited = record.retry_at.is_some();
        if tokio::time::timeout(Duration::from_secs(280), restore(&app, device, &robot, &mut record, "interrupted", &stop)).await.is_ok_and(|r| r.is_ok()) { return; }
        // Read-only failures after a verified Stop can retry promptly. Once
        // restoration attempted a write, preserve the propagation grace period.
        record.phase = "recovery".into();
        record.updated = timestamp();
        record.retry_at = (expedited && record.writes_settled).then(|| record.updated.saturating_add(5_000));
        let _ = persist(&app, device, &record);
    });
}

fn recovery_due(record: &Recovery, now: u64) -> bool {
    record.phase != "held" && now >= record.retry_at.filter(|_| record.writes_settled)
        .unwrap_or_else(|| record.updated.saturating_add(60_000))
}

// Called under the same command gate as the verified Stop. The cancelled
// worker has already exited, so it cannot dispatch another cleaning stage.
// Do not accelerate old records or unverified map/profile writes.
pub(crate) fn expedite_verified_stop(app: &Bridge, device: Uuid) -> anyhow::Result<bool> {
    let Some(mut record) = load(&app.data_dir, device)? else { return Ok(false); };
    if record.phase != "recovery" || !record.writes_settled { return Ok(false); }
    record.phase = "restoring".into();
    record.updated = timestamp();
    record.retry_at = Some(record.updated);
    persist(app, device, &record)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn recovery_fixture() -> Recovery {
        Recovery { floor: 7, plan: Uuid::nil(), topology: "test".into(), original: json!({"rect":[],"line":[],"mop":[]}),
            added: Some([0,0,100,100]), phase: "recovery".into(), updated: 100_000,
            restore_customized: false, writes_settled: true, retry_at: None, progress: None }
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
            run_id: Uuid::new_v4(), stages: vec![(PlanMode::Sweep, 1), (PlanMode::Mop, 2)],
            intent: None, completed: Vec::new(),
        });
        let intent = StageIntent { command_id: first, sent_at_secs: 10, history_before: vec!["past".into()] };
        record.progress.as_mut().unwrap().begin(intent.clone()).unwrap();
        durable_json(&dir(&path), &format!("{device}.json"), &record).unwrap();
        let mut recovered = load(&path, device).unwrap().unwrap();
        assert_eq!(record_view(&recovered, "unknown")["progress"]["awaitingEvidence"], true);
        let progress = recovered.progress.as_mut().unwrap();
        assert!(progress.begin(intent).is_err());
        assert!(progress.settle(second, "new".into()).is_err());
        assert!(progress.settle(first, "past".into()).is_err());
        progress.settle(first, "new".into()).unwrap();
        progress.begin(StageIntent { command_id: second, sent_at_secs: 15, history_before: Vec::new() }).unwrap();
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
        let task = tokio::spawn(async move { interruptible_read(&rx, std::future::pending::<()>()).await });
        tx.send_modify(|n| *n += 1);
        assert!(tokio::time::timeout(Duration::from_secs(1), task).await.unwrap().unwrap().is_err());
    }
    #[test]
    fn sequence_uses_independent_passes_and_applies_settings_before_each_stage() {
        use commands::Request;
        assert_eq!(stages(PlanMode::Mop, Some(1), 2, None), vec![(PlanMode::Sweep,1), (PlanMode::Mop,2)]);
        assert_eq!(stages(PlanMode::Mop, Some(1), 2, Some(1)), vec![(PlanMode::Sweep,1), (PlanMode::Mop,1)]);
        assert_eq!(stages(PlanMode::Sweep, None, 2, None), vec![(PlanMode::Sweep,2)]);
        let settings = living_kitchen::PlanSettings { suction: Some("strong".into()), route: Some("intensive".into()), wetness: Some(20), water: None };
        assert_eq!(stage_settings(PlanMode::Sweep, &settings), vec![Request::Mode{value:"sweep".into()}, Request::Suction{value:"strong".into()}]);
        assert_eq!(stage_settings(PlanMode::Mop, &settings), vec![Request::Mode{value:"mop".into()}, Request::Route{value:"intensive".into()}, Request::Wetness{value:20}]);
        assert_eq!(stage_settings(PlanMode::Mop, &Default::default()), vec![Request::Mode{value:"mop".into()}, Request::Route{value:"slow".into()}]);
        assert!(settings.valid());
        let mut invalid = settings.clone(); invalid.water = Some("high".into()); assert!(!invalid.valid());
    }
    #[test]
    fn run_levels_override_only_requested_stages_without_mutating_saved_defaults() {
        let saved = living_kitchen::PlanSettings { suction: Some("strong".into()), route: Some("slow".into()), water: None, wetness: Some(24) };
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
        assert_eq!(effective_settings(PlanMode::Mop, Some(1), &saved, &request(json!({}))).unwrap(), saved);
        assert!(effective_settings(PlanMode::Mop, None, &saved, &input).is_err());
        assert!(effective_settings(PlanMode::Sweep, None, &saved, &input).is_err());
        for fields in [json!({"suction":"bad"}), json!({"route":"bad"}), json!({"passes":3}), json!({"action":"apply","suction":"quiet"}), json!({"action":"remove","route":"quick"})] {
            assert!(effective_settings(PlanMode::Mop, Some(1), &saved, &request(fields)).is_err());
        }
    }
    #[test]
    fn manual_hold_allows_normal_cleaning_but_preserves_map_ownership() {
        use commands::Request;
        assert_eq!(held_access(&Request::Start), HeldAccess::VerifyMap);
        assert_eq!(held_access(&Request::Resume), HeldAccess::VerifyMap);
        assert_eq!(held_access(&Request::Rooms { map_id: commands::MapId(1), revision: "r".into(), rooms: vec![1], passes: Some(1), expected_mode: None }), HeldAccess::VerifyMap);
        assert_eq!(held_access(&Request::Zone { map_id: commands::MapId(1), revision: "r".into(), zone: Some([0.,0.,100.,100.]), zones: None, passes: Some(1), expected_mode: None }), HeldAccess::VerifyMap);
        assert_eq!(held_access(&Request::Pause), HeldAccess::Allow);
        assert_eq!(held_access(&Request::Dock), HeldAccess::Allow);
        assert_eq!(held_access(&Request::Mode { value: "mop".into() }), HeldAccess::Allow);
        assert_eq!(held_access(&Request::GoTo { map_id: commands::MapId(1), revision: "r".into(), point: [0.,0.] }), HeldAccess::Deny);
    }
    #[test]
    fn recovery_never_overwrites_other_map_edits() {
        let original = json!({"rect":[[0,0,10,10,0]],"line":[],"mop":[],"vendor":9});
        let temporary = json!({"rect":[[0,0,10,10,0],[20,20,30,30,0]],"line":[],"mop":[],"vendor":9});
        let added = Some([20,20,30,30]);
        assert_eq!(classify(&original,&original,added), Position::Original);
        assert_eq!(classify(&temporary,&original,added), Position::Temporary);
        let mut changed = temporary.clone(); changed["vendor"] = json!(10);
        assert_eq!(classify(&changed,&original,added), Position::Conflict);
        changed = temporary.clone(); changed["rect"].as_array_mut().unwrap().push(json!([20,20,30,30]));
        assert_eq!(classify(&changed,&original,added), Position::Conflict);
    }
}
