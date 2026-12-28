//! Loopback endpoints through which the cluster coordinator arms, leases, starts,
//! commits and cleans up a coordinated stage.

use super::*;
use crate::fault::Intact;

pub(crate) async fn arm_coordinated(
    State(app): State<App>,
    Path(device): Path<Uuid>,
) -> Api<Value> {
    let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let _binding = app.run.binding.lock().intact();
    if app.live.read().intact().selected_device() != Some(device)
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
        let live = app.live.write().intact();
        durable_json(&receipts, "coordinated.lock", &json!({"device": device}))
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        live.epoch
    };
    app.update(epoch, |live| {
        live.snapshot["coordinationArmed"] = json!(true)
    });
    Ok(Json(json!({"armed": true})))
}

pub(crate) async fn disarm_coordinated(
    State(app): State<App>,
    Path(device): Path<Uuid>,
) -> Api<Value> {
    let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let _binding = app.run.binding.lock().intact();
    if app.live.read().intact().selected_device() != Some(device) || blocked(&app.data_dir, device)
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
        let live = app.live.write().intact();
        match fs::remove_file(arm_file(&app.data_dir)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(StatusCode::SERVICE_UNAVAILABLE),
        }
        *app.run.lease.lock().intact() = None;
        app.manual_control.cancel_pending(device);
        live.epoch
    };
    app.update(epoch, |live| {
        live.snapshot["coordinationArmed"] = json!(false);
        live.snapshot["sharedRun"] = Value::Null;
        live.snapshot["coordinatedPlansAvailable"] = Value::Null;
        live.snapshot["coordinatedPlansReady"] = Value::Null;
        live.snapshot["mapHoldReady"] = Value::Null;
        live.snapshot["regularAreaReady"] = Value::Null;
        live.snapshot["mapHoldRelease"] = Value::Null;
        live.snapshot["shortcutProtocol"] = Value::Null;
        live.snapshot["shortcutReview"] = Value::Null;
        live.shortcut_hold = None;
        live.snapshot["coordinationUnknown"] = Value::Null;
        live.snapshot["coordinationUpdatedAt"] = Value::Null;
    });
    Ok(Json(json!({"armed": false})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ExecutionAuthority {
    local: bool,
}

pub(crate) async fn set_execution_authority(
    State(app): State<App>,
    Path(device): Path<Uuid>,
    Json(input): Json<ExecutionAuthority>,
) -> Api<Value> {
    let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let (robot, epoch) = robot_context(&app)?;
    if blocked(&app.data_dir, device)
        || crate::drive::MotionRecord::blocked(&app.data_dir, device)
        || crate::drive::NavigationRecord::blocked(&app.data_dir, device)
    {
        return Err(StatusCode::CONFLICT);
    }
    let stop = app.stop.subscribe();
    let idle = interruptible_read(
        &stop,
        tokio::time::timeout(Duration::from_secs(8), async {
            Ok::<_, anyhow::Error>(
                commands::sequence_status(&robot).await?.0
                    && (!crate::native_shortcuts::known_model(&robot)
                        || crate::native_shortcuts::all_idle(&robot).await?),
            )
        }),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .and_then(Result::ok)
    .unwrap_or(false);
    if !idle || stopped(&stop).is_err() {
        return Err(StatusCode::CONFLICT);
    }
    let _binding = app.run.binding.lock().intact();
    {
        #[allow(clippy::readonly_write_lock)]
        let live = app.live.write().intact();
        if live.epoch != epoch
            || live.selected_device() != Some(device)
            || !(coordination_bound(&app.data_dir, device)
                || local_execution(&app.data_dir, device))
            || live.snapshot["workActive"] != false
        {
            return Err(StatusCode::CONFLICT);
        }
        let receipts = app.data_dir.join("command-receipts");
        let marker = if input.local {
            let owner = local_owner().ok_or(StatusCode::PRECONDITION_FAILED)?;
            json!({"device": device, "local": true, "owner": owner})
        } else {
            json!({"device": device})
        };
        durable_json(&receipts, "coordinated.lock", &marker)
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        *app.run.lease.lock().intact() = None;
        app.manual_control.cancel_pending(device);
    }
    app.update(epoch, |live| {
        live.snapshot["coordinationArmed"] = json!(!input.local);
        live.snapshot["localExecution"] = json!(input.local);
        for key in [
            "sharedRun",
            "coordinatedPlansAvailable",
            "coordinatedPlansReady",
            "mapHoldReady",
            "regularAreaReady",
            "mapHoldRelease",
            "shortcutProtocol",
            "shortcutReview",
            "coordinationUpdatedAt",
        ] {
            live.snapshot[key] = Value::Null;
        }
        live.snapshot["coordinationUnknown"] = json!(!input.local);
        live.shortcut_hold = None;
    });
    Ok(Json(json!({"local": input.local})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Grant {
    link: StageLink,
    expires: u64,
    intent_proof: Option<String>,
}

pub(crate) async fn grant_coordinated(
    State(app): State<App>,
    Path(device): Path<Uuid>,
    Json(grant): Json<Option<Grant>>,
) -> Api<Value> {
    let live = app.live.read().intact();
    if !coordination_bound(&app.data_dir, device) || live.selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    let mut current = app.run.lease.lock().intact();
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

pub(super) fn add_station_receipt(record: &Recovery, result: &mut Value) {
    if let (Some(event), Some(dust)) = (&record.history_evidence, record.dust_service) {
        result["stationCleaningEnd"] = json!(event);
        result["stationVerified"] = json!(dust == DustService::Complete);
    }
}

pub(super) fn coordinated_receipt(app: &Bridge, device: Uuid, floor: i64) -> anyhow::Result<Value> {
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
        if receipt["floor"].as_str() == Some(floor.to_string().as_str())
            && receipt.get("link").is_some()
        {
            receipt
        } else {
            Value::Null
        },
    )
}

pub(crate) async fn read_coordinated(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
) -> Api<Value> {
    if app.live.read().intact().selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    coordinated_receipt(&app, device, floor)
        .map(Json)
        .map_err(|_| StatusCode::CONFLICT)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ClosedRun {
    pub(super) run: Uuid,
    pub(super) epoch: u64,
    pub(super) stage: usize,
    pub(super) state: ClosedRunState,
    pub(super) device_proof: String,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum ClosedRunState {
    Complete,
    Cancelled,
}

impl ClosedRun {
    pub(super) fn covers(&self, link: &StageLink) -> bool {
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
pub(crate) async fn reconcile_closed_run(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(closed): Json<ClosedRun>,
) -> Api<Value> {
    let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let (robot, epoch) = robot_context(&app)?;
    if !coordination_bound(&app.data_dir, device)
        || app.live.read().intact().selected_device() != Some(device)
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
    let live = app.live.read().intact();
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
    app.maps.updates.send_modify(|n| *n += 1);
    Ok(Json(json!({"state": "clear"})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RemoteControl {
    request: Uuid,
    run: Uuid,
    stage: usize,
    epoch: u64,
    action: String,
    expires: u64,
    #[serde(default, rename = "readOnly")]
    read_only: bool,
}

pub(crate) async fn remote_control(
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
            expected_hold: None,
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
pub(crate) struct CoordinatedStart {
    link: StageLink,
    plan: ExecutionPlan,
    #[serde(default)]
    previous_map_signature: Option<Uuid>,
}

pub(super) fn replaceable_checkpoint(record: &Recovery, floor: i64, next: &StageLink) -> bool {
    record.floor == floor
        && record.phase == "checkpoint"
        && record.coordinated.as_ref().is_some_and(|old| {
            old.run != next.run
                || old.stage < next.stage
                || (old.stage == next.stage && old.epoch < next.epoch)
        })
}

pub(super) fn recovered_map_for_stage(
    prior: &Value,
    floor: i64,
    next: &StageLink,
) -> Option<String> {
    if !matches!(prior["phase"].as_str(), Some("restored" | "completed"))
        || prior["floor"].as_str() != Some(floor.to_string().as_str())
    {
        return None;
    }
    let restored: StageLink = serde_json::from_value(prior.get("link")?.clone()).ok()?;
    if restored.run != next.run || restored.stage.checked_add(1) != Some(next.stage) {
        return None;
    }
    let signature = Uuid::parse_str(prior["nextMapSignature"].as_str()?).ok()?;
    Some(signature.to_string())
}

pub(crate) async fn start_coordinated(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(input): Json<CoordinatedStart>,
) -> Api<Value> {
    let link = input.link.clone();
    let refuse = |status: StatusCode, reason: &'static str| {
        record_refusal(&app, device, &link, None, reason);
        status
    };
    let gate = app
        .commands
        .clone()
        .try_lock_owned()
        .map_err(|_| refuse(StatusCode::CONFLICT, "engineBusy"))?;
    let (robot, epoch) =
        robot_context(&app).map_err(|status| refuse(status, "robotUnavailable"))?;
    let local = load(&app.data_dir, device)
        .map_err(|_| refuse(StatusCode::CONFLICT, "localRecordUnreadable"))?;
    let replacing = local
        .as_ref()
        .is_some_and(|record| replaceable_checkpoint(record, floor, &input.link));
    if !coordination_bound(&app.data_dir, device)
        || app.live.read().intact().selected_device() != Some(device)
    {
        return Err(refuse(StatusCode::CONFLICT, "bindingUnavailable"));
    }
    if blocked(&app.data_dir, device) && !replacing {
        return Err(refuse(StatusCode::CONFLICT, "localRecoveryPending"));
    }
    if crate::drive::MotionRecord::blocked(&app.data_dir, device)
        || crate::drive::NavigationRecord::blocked(&app.data_dir, device)
    {
        return Err(refuse(StatusCode::CONFLICT, "motionRecoveryPending"));
    }
    if check_lease(&app, device, Some(&input.link)).is_err() {
        return Err(refuse(StatusCode::CONFLICT, "leaseExpired"));
    }
    let prior = coordinated_receipt(&app, device, floor)
        .map_err(|_| refuse(StatusCode::CONFLICT, "localRecordUnreadable"))?;
    let local_map = recovered_map_for_stage(&prior, floor, &input.link);
    let shared_map = input
        .previous_map_signature
        .map(|signature| signature.to_string());
    if shared_map.is_some()
        && (input.link.stage == 0
            || !matches!(&input.plan, ExecutionPlan::Regular(preset) if preset.area().is_some())
            || local_map
                .as_ref()
                .is_some_and(|local| shared_map.as_ref() != Some(local)))
    {
        return Err(refuse(StatusCode::CONFLICT, "mapRecoveryProofChanged"));
    }
    let recovered_map = shared_map.or(local_map);
    if !replacing
        && prior
            .get("link")
            .cloned()
            .and_then(|value| serde_json::from_value::<StageLink>(value).ok())
            .is_some_and(|old| old.run == input.link.run && old.stage >= input.link.stage)
    {
        return Err(refuse(StatusCode::CONFLICT, "stageAlreadyStarted"));
    }
    let plan = input.plan;
    if !(plan.map_only() && input.link.stage == 0)
        && plan
            .coordinated_stages()
            .and_then(|stages| stages.get(input.link.stage).copied())
            .is_none()
    {
        // The plan itself cannot run here, so no retry can start it.
        record_unsupported(&app, device, &link);
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    clear_refusal(&app, &link);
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
                StageRefusal::CustomizedCleaning
            );
            Ok::<_, anyhow::Error>((record, custom, snapshot_proof(&plan)?))
        };
        let prepared = interruptible_read(
            &stop,
            tokio::time::timeout(Duration::from_secs(35), preparation),
        )
        .await;
        let (mut record, custom, plan_proof) = match prepared {
            Ok(Ok(Ok(prepared))) => prepared,
            Ok(Ok(Err(error))) => {
                record_refusal(
                    &app,
                    device,
                    &link,
                    StageRefusal::of(&error),
                    "robotReadFailed",
                );
                return;
            }
            Ok(Err(_)) => {
                record_refusal(&app, device, &link, None, "robotReadTimeout");
                return;
            }
            Err(_) => {
                record_refusal(&app, device, &link, None, "stopped");
                return;
            }
        };
        if app.live.read().intact().epoch != epoch
            || check_lease(&app, device, Some(&input.link)).is_err()
        {
            record_refusal(&app, device, &link, None, "leaseExpired");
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
pub(crate) struct Commit {
    link: StageLink,
    plan: ExecutionPlan,
    snapshot_proof: String,
    #[serde(default)]
    shared_intent: bool,
}

pub(crate) async fn commit_coordinated(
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
        || app.live.read().intact().selected_device() != Some(device)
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
    if matches!(&plan, ExecutionPlan::MapHold(p) if p.release && p.native.as_ref().is_none_or(|n| n.expires <= timestamp()))
    {
        return Err(StatusCode::CONFLICT);
    }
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
        if app.live.read().intact().epoch != epoch {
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

pub(crate) async fn classify_coordinated(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(snapshot): Json<RecoverySnapshot>,
) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    if snapshot.schema != 1
        || snapshot.floor != floor.to_string()
        || app.live.read().intact().selected_device() != Some(device)
    {
        return Err(StatusCode::CONFLICT);
    }
    let map = current(&robot, floor)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().intact().epoch != epoch {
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
pub(crate) struct Cleanup {
    snapshot: RecoverySnapshot,
    permit: Uuid,
    expires: u64,
    shortcut: Option<ShortcutHold>,
    engine: Option<Uuid>,
}

pub(crate) async fn cleanup_coordinated(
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
        || !cleanup_fits(&app, device, floor, &snapshot)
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
    let after_cleaning = local.as_ref().is_some_and(|r| r.release_after_cleaning);
    let released = || {
        shortcut_released(
            &app,
            epoch,
            &snapshot,
            input.shortcut,
            input.engine,
            after_cleaning,
        )
    };
    if !released() {
        return Ok(Json(json!({"state": "shortcutPending"})));
    }
    let deadline = Instant::now() + Duration::from_millis(remaining);
    let stop = app.stop.subscribe();
    let authorize = || -> anyhow::Result<()> {
        anyhow::ensure!(
            Instant::now() < deadline
                && timestamp() < input.expires
                && released()
                && app.live.read().intact().epoch == epoch,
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
    let native_idle = async {
        if input.shortcut.is_none() {
            return true;
        }
        tokio::time::timeout(
            Duration::from_secs(6),
            crate::native_shortcuts::all_idle(&robot),
        )
        .await
        .is_ok_and(|result| result.unwrap_or(false))
    };
    let (idle_status, map, shortcut_idle) = tokio::join!(idle(), read_map(), native_idle);
    if idle_status.is_err() || !shortcut_idle {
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
    if app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    record_restored(
        &app,
        device,
        floor,
        &snapshot.link,
        local.is_some(),
        &verified_map,
    )
}

/// Whether the snapshot belongs to the device and the floor, and nobody drives the device by hand.
fn cleanup_fits(app: &App, device: Uuid, floor: i64, snapshot: &RecoverySnapshot) -> bool {
    snapshot.schema == 1
        && snapshot.floor == floor.to_string()
        && coordination_bound(&app.data_dir, device)
        && app.live.read().intact().selected_device() == Some(device)
        && !crate::drive::MotionRecord::blocked(&app.data_dir, device)
        && !crate::drive::NavigationRecord::blocked(&app.data_dir, device)
}

/// Whether no native shortcut can still be working inside the temporary restriction.
fn shortcut_released(
    app: &App,
    epoch: u64,
    snapshot: &RecoverySnapshot,
    shortcut: Option<ShortcutHold>,
    engine: Option<Uuid>,
    after_cleaning: bool,
) -> bool {
    let live = app.live.read().intact();
    let run = snapshot.link.run;
    match shortcut {
        Some(guard) => {
            snapshot.map_only
                && engine == Some(app.runtime_generation(epoch))
                && live.snapshot["coordinationUnknown"] != true
                && live.snapshot["coordinationUpdatedAt"]
                    .as_u64()
                    .is_some_and(|at| timestamp().abs_diff(at) < 15_000)
                && live.shortcut_hold == Some((run, guard))
                && shortcut_ended(app, &live.snapshot, run, guard)
        }
        None => !after_cleaning && !live.shortcut_hold.is_some_and(|(id, _)| id == run),
    }
}

/// Whether it is proven that the shortcut of this hold will not move the robot any more.
/// Cleanup authority exists only after cancellation closed admission. An unadmitted start
/// cannot have been sent by HomeHub; the fresh idle and exact map checks of the cleanup
/// still apply before the restriction is removed.
pub(super) fn shortcut_ended(app: &App, snapshot: &Value, run: Uuid, guard: ShortcutHold) -> bool {
    guard.admitted.is_none()
        || guard.stopped.is_some()
        || (Activity::under_hold(snapshot) == Activity::Quiet
            && app
                .run
                .release_watch
                .lock()
                .intact()
                .allows(run, guard, Instant::now()))
}

/// The map is as it was before the run: keep that, and let go of the device.
fn record_restored(
    app: &App,
    device: Uuid,
    floor: i64,
    link: &StageLink,
    held_here: bool,
    map: &Map,
) -> Api<Value> {
    let next_signature = signature(map).map_err(|_| StatusCode::BAD_GATEWAY)?;
    let directory = dir(&app.data_dir);
    fs::create_dir_all(&directory).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    durable_json(&directory, &format!("{device}.last.json"), &json!({
        "phase": "restored", "floor": floor.to_string(), "link": link, "nextMapSignature": next_signature,
    })).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    if held_here {
        fs::remove_file(path(&app.data_dir, device))
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        publish_lock(app, device);
    }
    app.maps.updates.send_modify(|n| *n += 1);
    Ok(Json(
        json!({"state": "restored", "nextMapSignature": next_signature}),
    ))
}
