//! Read-side coordination endpoints: readiness, stage evidence and the projected shared run.

use super::*;
use crate::fault::Intact;

pub(crate) async fn readiness(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
) -> Api<Value> {
    let live = app.live.read().intact();
    let selected = live.snapshot["activeMap"]
        .as_str()
        .is_some_and(|id| id == floor.to_string())
        || live.snapshot["activeMap"].as_i64() == Some(floor);
    let local = load(&app.data_dir, device).map_err(|_| StatusCode::CONFLICT)?;
    let station_drying = release::parked_drying(&live.snapshot);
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
    // The hold whose map may be restored now. The coordinator asks for a cleanup permit only
    // then: a permit in force refuses the Stop with which a person proves the end.
    let ended_shortcut = live
        .shortcut_hold
        .filter(|(run, guard)| shortcut_ended(&app, &live.snapshot, *run, *guard))
        .map(|(run, _)| run);
    Ok(Json(
        json!({"endedShortcut": ended_shortcut, "ready": ready, "reason": reason, "backupStop": backup_stop, "regularRooms": true, "regularPlans": true,
        "stopDispatch": if stop_dispatch { Some(2) } else { None },
        "stageIntentProtocol": 1, "mapHoldProtocol": 1, "shortcutProtocol": 2, "regularAreaProtocol": 1,
            "localAuthorityProtocol": local_owner().map(|_| 1),
            "localAuthorityReady": ready && local.is_none() && live.snapshot["workActive"] == false,
            "localExecution": local_execution(&app.data_dir, device),
        "engine": Uuid::new_v5(&app.run.boot, &live.epoch.to_be_bytes())}),
    ))
}

pub(crate) async fn verify_coordinated(
    State(app): State<App>,
    Path((device, run, proof)): Path<(Uuid, Uuid, String)>,
) -> Api<Value> {
    if proof.len() != 64
        || !proof.bytes().all(|byte| byte.is_ascii_hexdigit())
        || app.live.read().intact().selected_device() != Some(device)
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let (robot, epoch) = robot_context(&app)?;
    let events = crate::history_api::completion_proofs(&robot, run, |_| true)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    Ok(Json(json!({"verified": events.contains(&proof)})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ObserveStage {
    snapshot: RecoverySnapshot,
    snapshot_proof: String,
    plan: ExecutionPlan,
    device_proof: String,
    intent: StageIntent,
    witness: StageWitness,
}

pub(super) fn observed_dust_cycle(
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

pub(super) async fn observe_station_cycle(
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
pub(crate) async fn observe_coordinated_stage(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(input): Json<ObserveStage>,
) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    let same_device = || {
        let live = app.live.read().intact();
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

pub(crate) async fn coordinated_identity(
    State(app): State<App>,
    Path((device, run)): Path<(Uuid, Uuid)>,
) -> Api<Value> {
    if app.live.read().intact().selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    let (robot, _) = robot_context(&app)?;
    Ok(Json(
        json!({"deviceProof": crate::history_api::device_proof(&robot, run)}),
    ))
}

/// The cleaning mode of the whole plan. Each stage changes the robot's own mode.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Program {
    Sweep,
    Mop,
    Both,
    SweepThenMop,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SharedRun {
    id: Uuid,
    state: String,
    stage: u8,
    total: u8,
    control_paused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    program: Option<Program>,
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
pub(super) enum MapHoldState {
    Applying,
    Held,
    Review,
    Removing,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ControlIntent {
    revision: u64,
    action: ControlAction,
    status: ControlStatus,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum ControlAction {
    Pause,
    Resume,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum ControlStatus {
    Pending,
    Applying,
    Verified,
    Unknown,
    Cancelled,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RunProjection {
    run: Option<SharedRun>,
    #[serde(default)]
    regular_plans_available: bool,
    #[serde(default)]
    regular_plans_ready: bool,
    #[serde(default)]
    map_hold_ready: bool,
    #[serde(default)]
    shortcut_ready: bool,
    #[serde(default)]
    regular_area_ready: bool,
    #[serde(default)]
    shortcut_review: bool,
    shortcut: Option<ShortcutHold>,
    #[serde(default)]
    unavailable: bool,
}

pub(crate) async fn project_run(
    State(app): State<App>,
    Path(device): Path<Uuid>,
    Json(view): Json<RunProjection>,
) -> Result<StatusCode, StatusCode> {
    let RunProjection {
        run,
        regular_plans_available,
        regular_plans_ready,
        map_hold_ready,
        shortcut_ready,
        regular_area_ready,
        shortcut_review,
        shortcut,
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
            let live = app.live.read().intact();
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
    let held = run
        .as_ref()
        .zip(shortcut)
        .map(|(run, guard)| (run.id, guard));
    let mut snapshot = json!(run);
    if held.is_some() {
        // The page must tell a zone added for one shortcut from a zone the person added.
        snapshot["forShortcut"] = json!(true);
    }
    let updated_at = timestamp();
    let mut refresh_map = false;
    let epoch = {
        let live = app.live.read().intact();
        if live.selected_device() != Some(device) {
            return Err(StatusCode::CONFLICT);
        }
        if live.snapshot["sharedRun"] == snapshot
            && live.snapshot["coordinatedPlansAvailable"] == regular_plans_available
            && live.snapshot["coordinationUnknown"] != true
            && live.snapshot["coordinatedPlansReady"] == regular_plans_ready
            && live.snapshot["mapHoldReady"] == map_hold_ready
            && live.snapshot["regularAreaReady"] == regular_area_ready
            && live.shortcut_hold == held
            && live.snapshot["shortcutReview"] == shortcut_review
            && live.snapshot["mapHoldRelease"] == shortcut_ready
            && live.snapshot["coordinationUpdatedAt"]
                .as_u64()
                .is_some_and(|previous| updated_at >= previous && updated_at - previous < 5_000)
        {
            return Ok(StatusCode::NO_CONTENT);
        }
        live.epoch
    };
    if !app.update(epoch, |live| {
        let previous = &live.snapshot["sharedRun"];
        refresh_map = temporary_zone_changed(previous, &snapshot);
        live.snapshot["sharedRun"] = snapshot;
        live.snapshot["coordinatedPlansAvailable"] = json!(regular_plans_available);
        live.snapshot["coordinatedPlansReady"] = json!(regular_plans_ready);
        live.snapshot["mapHoldReady"] = json!(map_hold_ready);
        live.snapshot["regularAreaReady"] = json!(regular_area_ready);
        live.shortcut_hold = held;
        live.snapshot["shortcutReview"] = json!(shortcut_review);
        live.snapshot["mapHoldRelease"] = json!(shortcut_ready);
        live.snapshot["shortcutProtocol"] = json!(if shortcut_ready { 2 } else { 0 });
        live.snapshot["coordinationUnknown"] = json!(false);
        live.snapshot["coordinationUpdatedAt"] = json!(updated_at);
    }) {
        return Err(StatusCode::CONFLICT);
    }
    if refresh_map {
        app.maps.updates.send_modify(|n| *n += 1);
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Whether the robot's map now differs from the one this computer last read because a temporary
/// zone was added or taken away. Usually another computer wrote it, so this projection is the
/// only sign here; the computer that wrote it has already read its own result.
pub(super) fn temporary_zone_changed(previous: &Value, next: &Value) -> bool {
    let same = previous["id"] == next["id"];
    let held = |run: &Value| run["mapHold"] == "held";
    !same && !previous["mapHold"].is_null() || held(next) && !(same && held(previous))
}
