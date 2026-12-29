//! Running one cleaning stage: settings, history evidence, station service and restoration.

use super::*;
use crate::fault::Intact;

pub(super) fn stopped(stop: &watch::Receiver<u64>) -> anyhow::Result<()> {
    anyhow::ensure!(!stop.has_changed().unwrap_or(true), "shortcut cancelled");
    Ok(())
}
// Only use this for read-only work. Never drop an in-flight map or robot
// write on cancellation: its outcome may still need durable recovery.
pub(super) async fn interruptible_read<T>(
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
pub(super) async fn step(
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

pub(super) async fn authorized_step(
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
        routes: None,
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
pub(super) async fn setting(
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
pub(super) async fn ensure_no_schedules(robot: &Robot) -> anyhow::Result<()> {
    let schedules = tokio::time::timeout(Duration::from_secs(8), crate::schedules::read(robot))
        .await??
        .ok_or_else(|| anyhow::anyhow!("schedules unavailable"))?;
    anyhow::ensure!(!schedules.has_enabled(), StageRefusal::ScheduleEnabled);
    Ok(())
}
pub(super) async fn history_jobs(robot: &Robot) -> anyhow::Result<Vec<history::Job>> {
    tokio::time::timeout(
        Duration::from_secs(10),
        history::jobs(robot.cloud_link(), 20),
    )
    .await?
}
// The local worker observed the command and the reported room-cleaning period
// directly. This hash deduplicates history entries and carries no vendor IDs.
// It is not a device-provided dispatch ID and does not authorize remote resume.
pub(super) fn history_fingerprint(job: &history::Job) -> String {
    let record = &job.record;
    let value = json!([
        record.start_time,
        record.cleaning_time_min,
        record.cleaned_area_m2,
        record.log_object.as_ref().map(|object| &object.object)
    ]);
    format!("{:x}", Sha256::digest(value.to_string()))
}

pub(super) fn recovery_history_match(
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
pub(super) fn same_rooms(active: &[Vec<i64>], expected: &[u32]) -> bool {
    let active = active
        .iter()
        .map(|room| room.first().and_then(|id| u32::try_from(*id).ok()))
        .collect::<Option<std::collections::BTreeSet<_>>>();
    active.is_some_and(|ids| ids == expected.iter().copied().collect())
}

#[derive(Clone, Copy)]
pub(super) enum StageTarget<'a> {
    All,
    Rooms(&'a [u32]),
    Zone(&'a [[f64; 4]]),
}

impl StageTarget<'_> {
    pub(super) fn scope(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Rooms(_) => "rooms",
            Self::Zone(_) => "zone",
        }
    }

    pub(super) fn history_status(self) -> VacuumStatus {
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

pub(super) async fn observed_stage(
    robot: &Robot,
    floor: i64,
    scope: StageTarget<'_>,
    mode: StageMode,
) -> anyhow::Result<bool> {
    let (_, frame) = maps::read_active_current(robot, floor).await?;
    let Some(frame) = frame else {
        return Ok(false);
    };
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

pub(super) fn same_zones(reported: &Value, expected: &[[f64; 4]]) -> bool {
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
pub(super) enum DustService {
    #[default]
    Waiting,
    Emptying,
    Complete,
}

impl DustService {
    pub(super) fn observe(self, status: Option<AutoEmptyStatus>) -> Self {
        match (self, status) {
            (_, Some(AutoEmptyStatus::Active)) => Self::Emptying,
            (Self::Emptying, Some(AutoEmptyStatus::Idle)) => Self::Complete,
            (Self::Emptying, Some(AutoEmptyStatus::NotPerformed)) => Self::Waiting,
            _ => self,
        }
    }
}

pub(super) async fn wait_completed(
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
                ..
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

pub(super) async fn empty_after_sweep(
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

pub(super) async fn confirm_idle(app: &Bridge, robot: &Robot) -> anyhow::Result<()> {
    let epoch = app.live.read().intact().epoch;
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
pub(super) async fn restore(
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
    if let Some(guard) = record.local_shortcut {
        interruptible_read(
            stop,
            super::release::confirm_local_shortcut_finished(app, device, robot, guard),
        )
        .await??;
    }
    if record.added.is_some() {
        phase(app, device, record, "restoring")?;
    }
    let (_, position) = interruptible_read(stop, observe(robot, record)).await??;
    match position {
        Position::Conflict => anyhow::bail!("original map changed; manual review required"),
        Position::Temporary => {
            // Write the entire saved group, not a removal by an unstable index.
            interruptible_read(stop, confirm_idle(app, robot)).await??;
            stopped(stop)?;
            record.writes_settled = false;
            phase(app, device, record, "restoring")?;
            let (_, current_position) = interruptible_read(stop, observe(robot, record)).await??;
            anyhow::ensure!(
                current_position != Position::Conflict,
                "map changed before restoration"
            );
            check_lease(app, device, restore_link.as_ref())?;
            if current_position == Position::Temporary {
                write_group(robot, record.original.clone()).await?;
                wait_position(robot, record, Position::Original, stop).await?;
            }
            app.maps.updates.send_modify(|n| *n += 1);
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
        if final_phase == "completed" {
            let map = interruptible_read(stop, current(robot, record.floor)).await??;
            anyhow::ensure!(
                classify(&group(&map)?, &record.original, record.added) == Position::Original,
                "restored map no longer matches the stage baseline"
            );
            receipt["nextMapSignature"] = json!(signature(&map)?);
            check_lease(app, device, restore_link.as_ref())?;
        }
    }
    durable_json(
        &dir(&app.data_dir),
        &format!("{device}.last.json"),
        &receipt,
    )?;
    fs::remove_file(path(&app.data_dir, device))?;
    publish_lock(app, device);
    app.maps.updates.send_modify(|n| *n += 1);
    Ok(())
}

pub(super) async fn apply_exclusion(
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
        app.maps.updates.send_modify(|n| *n += 1);
    } else {
        anyhow::ensure!(
            interruptible_read(stop, observe(robot, record)).await??.1 == Position::Original,
            "map changed before shortcut"
        );
    }
    Ok(())
}

pub(super) fn stages(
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
pub(crate) struct MapHoldPlan {
    format: u8,
    shortcut: living_kitchen::Saved,
    // A hold made for a native shortcut ends with that cleaning.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) release: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) native: Option<ShortcutIntent>,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub(crate) enum ExecutionPlan {
    MapHold(MapHoldPlan),
    Exclusion(living_kitchen::Saved),
    Regular(crate::pass_presets::Preset),
}

impl ExecutionPlan {
    pub(super) fn map_only(&self) -> bool {
        matches!(self, Self::MapHold(plan) if plan.format == 4 && plan.shortcut.format == 2)
    }

    pub(super) fn coordinated_stages(&self) -> Option<Vec<(StageMode, u8)>> {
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

    pub(super) fn target(&self) -> StageTarget<'_> {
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

    pub(super) fn stage_command(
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

    pub(super) async fn prepare(
        &self,
        robot: &Robot,
        floor: i64,
        recovered_map: Option<&str>,
    ) -> anyhow::Result<Recovery> {
        match self {
            Self::MapHold(plan) => {
                anyhow::ensure!(
                    !plan.release
                        || plan
                            .native
                            .as_ref()
                            .is_some_and(|intent| intent.expires > timestamp()),
                    StageRefusal::ConsentExpired
                );
                let mut record = prepare_map_hold(robot, floor, &plan.shortcut).await?;
                anyhow::ensure!(record.added.is_some(), StageRefusal::ZoneCovered);
                record.map_only = true;
                record.release_after_cleaning = plan.release;
                Ok(record)
            }
            Self::Exclusion(plan) => prepare_record(robot, floor, plan, recovered_map).await,
            Self::Regular(plan) => {
                anyhow::ensure!(
                    commands::sequence_status(robot).await?.0,
                    StageRefusal::RobotBusy
                );
                ensure_no_schedules(robot).await?;
                let map = current(robot, floor).await?;
                anyhow::ensure!(
                    maps::map_revision(&map) == plan.map_revision()
                        || recovered_map.is_some_and(
                            |proof| signature(&map).is_ok_and(|signature| signature == proof)
                        ),
                    StageRefusal::MapChanged
                );
                match plan.target() {
                    Target::Rooms { rooms } => anyhow::ensure!(
                        rooms.iter().all(|room| map
                            .rooms
                            .get(room)
                            .and_then(|room| room.settings.as_ref())
                            .is_some_and(|values| values.len() >= 3)),
                        StageRefusal::RoomUnavailable
                    ),
                    Target::Zone { zones } => commands::check_cleaning_zones(&map, zones)?,
                    Target::All => {}
                }
                let added = if let Some(area) = plan.area() {
                    let rect = living_kitchen::zone_rect(&map, &area.calibration)
                        .ok_or(StageRefusal::InvalidZone)?;
                    anyhow::ensure!(
                        living_kitchen::zone_rooms(&map, &area.calibration).is_some(),
                        StageRefusal::InvalidZone
                    );
                    if map
                        .restrictions
                        .no_go
                        .iter()
                        .any(|existing| existing.contains_rect(&rect))
                    {
                        None
                    } else {
                        mapedit::build(&map, &Edit::AddNoGo(rect))
                            .map_err(|_| StageRefusal::InvalidZone)?;
                        Some(rect.to_quad())
                    }
                } else {
                    None
                };
                recovery_record(floor, plan.id(), &map, added)
            }
        }
    }
}

pub(super) fn exclusion_mode(mode: StageMode) -> anyhow::Result<PlanMode> {
    match mode {
        StageMode::Sweep => Ok(PlanMode::Sweep),
        StageMode::Mop => Ok(PlanMode::Mop),
        StageMode::Both => anyhow::bail!("combined mode is not an exclusion shortcut stage"),
    }
}

pub(super) fn stage_settings(
    mode: PlanMode,
    settings: &living_kitchen::PlanSettings,
) -> Vec<commands::Request> {
    use commands::Request;
    let mut requests = vec![Request::Mode {
        value: StageMode::from(mode).key().into(),
        thorough_route: false,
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

pub(super) async fn customized_cleaning(robot: &Robot) -> anyhow::Result<bool> {
    let prop = PropId::new(4, 26);
    let fresh =
        tokio::time::timeout(Duration::from_secs(8), commands::fresh(robot, &[prop])).await??;
    match fresh.raw.get(&prop).and_then(RawValue::as_i64) {
        Some(0) => Ok(false),
        Some(1) => Ok(true),
        _ => anyhow::bail!("customized cleaning state unavailable"),
    }
}
