//! The checks before a run: the plan with its overrides, the map, and the refusals known in advance.
use super::*;
use crate::fault::Intact;

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShortcutOverrides {
    pub(super) passes: Option<u8>,
    pub(super) suction: Option<String>,
    pub(super) route: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) sweep_route: Option<String>,
    pub(super) water: Option<String>,
    pub(super) wetness: Option<u8>,
    // Preserve the payload proof of already-submitted legacy requests.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) sweep_passes: Option<u8>,
}

pub(crate) fn coordinated_shortcut(
    app: &App,
    device: Uuid,
    floor: i64,
    revision: &str,
    expected: &living_kitchen::Saved,
    levels: &ShortcutOverrides,
) -> Result<living_kitchen::Saved, StatusCode> {
    let _definitions = app.maps.definitions.lock().intact();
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

pub(crate) fn held_definition(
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
pub(super) fn effective_settings(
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

pub(super) async fn prepare_record(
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

pub(super) async fn prepare_map_hold(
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
