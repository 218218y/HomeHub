//! The stages of a run in order, each with its own intent, evidence and station service.
use super::*;

pub(super) async fn run(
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
    settle_map_and_settings(app, device, robot, record, &plan, stop).await?;
    for (mode, count) in stages {
        stage(app, device, robot, record, &plan, (mode, count), stop).await?;
    }
    Ok(())
}

/// Puts the temporary zone on the map and turns the room profiles off. Each write is read back.
async fn settle_map_and_settings(
    app: &App,
    device: Uuid,
    robot: &Robot,
    record: &mut Recovery,
    plan: &ExecutionPlan,
    stop: &watch::Receiver<u64>,
) -> anyhow::Result<()> {
    // Global settings must take precedence over room-specific profiles. Use
    // the normal typed setting command and require its readback, not a UI toggle.
    let custom_enabled = interruptible_read(stop, customized_cleaning(robot)).await??;
    if let ExecutionPlan::Regular(_) = plan {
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
    Ok(())
}

/// One stage: settings, the intent on disk, the start, the evidence of its end, and emptying the dust.
async fn stage(
    app: &App,
    device: Uuid,
    robot: &Robot,
    record: &mut Recovery,
    plan: &ExecutionPlan,
    (mode, count): (StageMode, u8),
    stop: &watch::Receiver<u64>,
) -> anyhow::Result<()> {
    stopped(stop)?;
    interruptible_read(stop, ensure_no_schedules(robot)).await??;
    stopped(stop)?;
    let label = if mode == StageMode::Sweep {
        "sweeping"
    } else {
        "mopping"
    };
    phase(app, device, record, label)?;
    let settings = match plan {
        ExecutionPlan::Exclusion(plan) => stage_settings(exclusion_mode(mode)?, &plan.settings),
        ExecutionPlan::Regular(_) => vec![commands::Request::Mode {
            value: mode.key().into(),
            thorough_route: false,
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
    let intent = StageIntent {
        command_id,
        sent_at_secs: sent,
        history_before: before.clone(),
    };
    record_intent(app, device, record, intent, stop).await?;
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
            commands::Outcome::Verified
                | commands::Outcome::Accepted
                | commands::Outcome::RoomOrderUnconfirmed
        ),
        "cleaning start not confirmed"
    );
    let needs_empty = mode == StageMode::Sweep
        && mops_next(record, plan)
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
    Ok(())
}

/// Writes what is about to be sent, here and in the shared ledger, before anything is sent.
async fn record_intent(
    app: &App,
    device: Uuid,
    record: &mut Recovery,
    intent: StageIntent,
    stop: &watch::Receiver<u64>,
) -> anyhow::Result<()> {
    record
        .progress
        .as_mut()
        .ok_or_else(|| anyhow::anyhow!("missing cleaning progress"))?
        .begin(intent)?;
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
    Ok(())
}

/// Whether the stage after this one mops; only then is the dust emptied in between.
fn mops_next(record: &Recovery, plan: &ExecutionPlan) -> bool {
    if let Some(link) = &record.coordinated {
        plan.coordinated_stages()
            .and_then(|items| items.get(link.stage + 1).copied())
            .is_some_and(|(next, _)| matches!(next, StageMode::Mop | StageMode::Both))
    } else if let ExecutionPlan::Regular(preset) = plan {
        preset
            .execution_stages()
            .and_then(|stages| {
                let completed = record.progress.as_ref()?.completed.len();
                stages.get(completed + 1).copied()
            })
            .is_some_and(|(next, _)| matches!(next, StageMode::Mop | StageMode::Both))
    } else {
        matches!(plan, ExecutionPlan::Exclusion(plan) if plan.sweep_passes.is_some())
    }
}
