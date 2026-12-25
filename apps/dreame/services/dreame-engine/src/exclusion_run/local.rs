//! Programs run by the computer that holds the device's local reservation.
use super::*;
use crate::fault::Intact;

pub(crate) async fn start_local_program(
    app: App,
    device: Uuid,
    id: Uuid,
    floor: i64,
    request: commands::Request,
    payload_proof: String,
) -> Result<(), StatusCode> {
    let gate = app
        .commands
        .clone()
        .try_lock_owned()
        .map_err(|_| StatusCode::CONFLICT)?;
    if !local_execution(&app.data_dir, device)
        || blocked(&app.data_dir, device)
        || crate::drive::MotionRecord::blocked(&app.data_dir, device)
        || crate::drive::NavigationRecord::blocked(&app.data_dir, device)
    {
        return Err(StatusCode::CONFLICT);
    }
    let (robot, epoch) = robot_context(&app)?;
    let stop = app.stop.subscribe();
    let (plan, native, expected) = match request {
        commands::Request::CoordinatedClean { plan, .. } => {
            let expected = plan.area().cloned();
            (ExecutionPlan::Regular(plan), None, expected)
        }
        commands::Request::CoordinatedShortcut {
            revision,
            shortcut,
            overrides,
            native: Some(native),
            map_only: true,
            ..
        } => {
            let plan = coordinated_shortcut(&app, device, floor, &revision, &shortcut, &overrides)?;
            (
                ExecutionPlan::Exclusion(plan),
                Some((native, revision)),
                Some(*shortcut),
            )
        }
        _ => return Err(StatusCode::UNPROCESSABLE_ENTITY),
    };
    let preflight = async {
        if let Some((selection, revision)) = &native {
            anyhow::ensure!(
                commands::shortcut_qualification_ready(&robot).await?,
                "robot is busy"
            );
            ensure_no_schedules(&robot).await?;
            crate::native_shortcuts::prepare_start(
                &robot,
                selection.shortcut_id,
                floor,
                revision,
                &selection.revision,
                Some(selection.stages),
            )
            .await?;
            let area = expected
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("missing local shortcut area"))?;
            prepare_map_hold(&robot, floor, area).await
        } else {
            plan.prepare(&robot, floor, None).await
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
    if stopped(&stop).is_err() || app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    if let Some((selection, _)) = &native {
        if shortcut_already_sent(&app, device, selection.request)? {
            return Err(StatusCode::CONFLICT);
        }
        record.local_shortcut = Some(release::ShortcutHold {
            request: selection.request,
            stages: selection.stages,
            held: None,
            admitted: None,
            stopped: None,
        });
    } else {
        record.progress = Some(RunProgress {
            run_id: id,
            stages: plan
                .coordinated_stages()
                .ok_or(StatusCode::UNPROCESSABLE_ENTITY)?,
            intent: None,
            completed: Vec::new(),
        });
    }
    let mut entry = journal::Entry {
        device_id: device,
        kind: Some("coordinatedClean".into()),
        issued_at: timestamp(),
        payload_proof: Some(payload_proof),
        dispatched: Some(false),
        ..Default::default()
    };
    {
        let _definitions = app.maps.definitions.lock().intact();
        if let Some(area) = &expected
            && !living_kitchen::saved(&app, device, floor)?.contains(area)
        {
            return Err(StatusCode::CONFLICT);
        }
        app.journal.reserve(id, &entry).map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                StatusCode::CONFLICT
            } else {
                StatusCode::SERVICE_UNAVAILABLE
            }
        })?;
        persist(&app, device, &record).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    }
    entry.outcome = Some(commands::Outcome::Submitted);
    // The saved recovery record owns the job even if writing its reply fails.
    let receipt = app
        .journal
        .finish(id, &entry)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE);
    tokio::spawn(async move {
        let _gate = gate;
        let result = if let Some((selection, _)) = native {
            start_native(&app, device, &robot, &mut record, selection, &stop).await
        } else {
            run(&app, device, &robot, &mut record, plan, &stop).await
        };
        if record.local_shortcut.is_none()
            && result.is_ok()
            && stopped(&stop).is_ok()
            && restore(&app, device, &robot, &mut record, "completed", &stop)
                .await
                .is_ok()
        {
            return;
        }
        let label = if record.local_shortcut.is_some() && result.is_ok() {
            "native"
        } else {
            "recovery"
        };
        let _ = phase(&app, device, &mut record, label);
    });
    receipt
}

/// Whether this request, or another native shortcut of the device, may already be with the robot.
fn shortcut_already_sent(app: &App, device: Uuid, request: Uuid) -> Result<bool, StatusCode> {
    Ok(app
        .journal
        .get(request)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .is_some()
        || app
            .journal
            .for_device(device)
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
            .iter()
            .any(|(_, entry)| entry.blocks_native_shortcut()))
}

async fn start_native(
    app: &App,
    device: Uuid,
    robot: &Robot,
    record: &mut Recovery,
    selection: commands::NativeSelection,
    stop: &watch::Receiver<u64>,
) -> anyhow::Result<()> {
    apply_exclusion(app, device, robot, record, stop).await?;
    let (map, position) = interruptible_read(stop, observe(robot, record)).await??;
    anyhow::ensure!(
        position
            == if record.added.is_some() {
                Position::Temporary
            } else {
                Position::Original
            },
        "temporary area was not verified"
    );
    let mut guard = record
        .local_shortcut
        .ok_or_else(|| anyhow::anyhow!("missing local shortcut"))?;
    guard.held = Some(timestamp());
    guard.admitted = guard.held;
    record.local_shortcut = Some(guard);
    record.writes_settled = true;
    persist(app, device, record)?;
    let outcome = step(
        app,
        device,
        robot,
        selection.request,
        commands::Request::StartNativeShortcut {
            shortcut_id: selection.shortcut_id,
            revision: selection.revision,
            map_id: commands::MapId(record.floor),
            map_revision: maps::map_revision(&map),
            hold_run: None,
            stages: Some(selection.stages),
        },
        stop,
        None,
    )
    .await?;
    anyhow::ensure!(
        matches!(
            outcome,
            commands::Outcome::Accepted | commands::Outcome::Verified
        ),
        "local native shortcut start is unconfirmed"
    );
    Ok(())
}

pub(crate) fn record_local_shortcut_stop(
    app: &Bridge,
    device: Uuid,
    issued_at: u64,
) -> anyhow::Result<()> {
    if let Some(mut record) = load(&app.data_dir, device)?
        && let Some(mut guard) = record.local_shortcut
        && guard.admitted.is_some_and(|admitted| admitted <= issued_at)
    {
        guard.stopped = Some(timestamp());
        record.local_shortcut = Some(guard);
        phase(app, device, &mut record, "recovery")?;
    }
    Ok(())
}
