//! Stopping a coordinated stage, locally or as the backup computer.

use super::*;
use crate::fault::Intact;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BackupStop {
    snapshot: RecoverySnapshot,
    plan: ExecutionPlan,
    device_proof: String,
    generation: Uuid,
    authority: Option<StopAuthority>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct StopAuthority {
    permit: Uuid,
    expires: u64,
}

pub(crate) async fn backup_stop(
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
        let live = app.live.read().intact();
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
        || input.generation != Uuid::new_v5(&app.run.boot, &epoch.to_be_bytes())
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
            withdraw_lease(&app, device, epoch, &snapshot.link)?;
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
    let verified = stop_and_confirm(&robot, deadline, &same_device).await;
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

/// Ends the permission of the stage that runs on this computer, and tells it to stop.
fn withdraw_lease(app: &App, device: Uuid, epoch: u64, link: &StageLink) -> Result<(), StatusCode> {
    let live = app.live.read().intact();
    if live.epoch != epoch || live.selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    let mut lease = app.run.lease.lock().intact();
    if lease.as_ref().is_some_and(|lease| {
        lease.device != device || lease.link.run != link.run || lease.link.stage != link.stage
    }) {
        return Err(StatusCode::CONFLICT);
    }
    *lease = None;
    app.stop.send_modify(|generation| *generation += 1);
    Ok(())
}

/// Sends the stop once, and waits until the robot is seen idle twice in a row.
async fn stop_and_confirm(
    robot: &Robot,
    deadline: Instant,
    same_device: &(impl Fn() -> bool + Sync),
) -> bool {
    // This path only stops the matched cleaning task. The generic station
    // cancellation path can also stop pad drying and is inappropriate here.
    let _ = tokio::time::timeout_at(
        deadline.min(Instant::now() + Duration::from_secs(7)).into(),
        commands::send_once(robot, &dreame_model::commands::stop()),
    )
    .await;
    tokio::time::timeout_at(deadline.into(), async {
        let mut idle_reads = 0;
        while same_device() {
            if commands::recovered_map_observation(robot).await.is_ok() {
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
        && same_device()
}

pub(crate) async fn stop_coordinated(
    State(app): State<App>,
    Path((device, floor, run_id, stage)): Path<(Uuid, i64, Uuid, usize)>,
) -> Api<Value> {
    if app.live.read().intact().selected_device() != Some(device) {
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
        let live = app.live.read().intact();
        if live.selected_device() != Some(device) || !coordination_bound(&app.data_dir, device) {
            return Err(StatusCode::CONFLICT);
        }
        let mut lease = app.run.lease.lock().intact();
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
        let live = app.live.read().intact();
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
            expected_hold: None,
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
