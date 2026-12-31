//! A plan that this computer starts for a robot outside the coordination of the home.
use super::*;
use crate::fault::Intact;

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) enum Operation {
    #[default]
    Start,
    Apply,
    Remove,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Start {
    pub(super) id: Uuid,
    pub(super) passes: Option<u8>,
    pub(super) suction: Option<String>,
    pub(super) route: Option<String>,
    #[serde(default)]
    pub(super) sweep_route: Option<String>,
    pub(super) water: Option<String>,
    pub(super) wetness: Option<u8>,
    pub(super) sweep_passes: Option<u8>,
    pub(super) expected: Option<living_kitchen::Saved>,
    #[serde(default)]
    pub(super) action: Operation,
}

pub(crate) async fn status(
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
            // A peer records reconciliation after checking the original map and
            // clearing its local recovery. Keep ledger-only phases and proofs
            // out of the public status, even for receipts from older builds.
            let receipt = last.unwrap_or_else(|| json!({"phase":"idle"}));
            let phase = match receipt["phase"].as_str() {
                Some("idle" | "restored" | "reconciled") => "idle",
                Some("cancelled" | "interrupted") => "interrupted",
                Some("completed") => "completed",
                _ => "recovery",
            };
            let mut value = json!({"phase":phase, "restriction": if phase == "recovery" {"unknown"} else {"inactive"}});
            for field in ["floor", "plan", "progress"] {
                if let Some(v) = receipt.get(field) {
                    value[field] = v.clone();
                }
            }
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

pub(crate) async fn start(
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
    let (original, plan) = reviewed_plan(&app, device, floor, &input)?;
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
        let _definitions = app.maps.definitions.lock().intact();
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
        if !carry_out(&app, device, &robot, &mut record, plan, input.action, &stop).await {
            let _ = phase(&app, device, &mut record, "recovery");
        }
    });
    Ok(Json(response))
}

/// The saved plan as the person reviewed it, and the same plan with the overrides of this run.
fn reviewed_plan(
    app: &App,
    device: Uuid,
    floor: i64,
    input: &Start,
) -> Result<(living_kitchen::Saved, living_kitchen::Saved), StatusCode> {
    let original = living_kitchen::saved(app, device, floor)?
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
    plan.settings = effective_settings(plan.mode, plan.sweep_passes, &plan.settings, input)?;
    plan.sweep_passes = input.sweep_passes.or(plan.sweep_passes);
    Ok((original, plan))
}

/// Applies, removes or runs the plan. `false`: the map may still be changed, so recovery follows.
async fn carry_out(
    app: &App,
    device: Uuid,
    robot: &Robot,
    record: &mut Recovery,
    plan: living_kitchen::Saved,
    action: Operation,
    stop: &watch::Receiver<u64>,
) -> bool {
    match action {
        Operation::Apply => {
            apply_exclusion(app, device, robot, record, stop)
                .await
                .is_ok()
                && stopped(stop).is_ok()
                && phase(app, device, record, "held").is_ok()
        }
        Operation::Remove => restore(app, device, robot, record, "idle", stop)
            .await
            .is_ok(),
        Operation::Start => {
            let plan = ExecutionPlan::Exclusion(plan);
            run(app, device, robot, record, plan, stop).await.is_ok()
                && stopped(stop).is_ok()
                && restore(app, device, robot, record, "completed", stop)
                    .await
                    .is_ok()
        }
    }
}
