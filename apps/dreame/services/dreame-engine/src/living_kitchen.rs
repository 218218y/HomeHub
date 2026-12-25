use crate::fault::Intact;
use crate::{Api, App, Live, maps, robot_context};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use dreame_map::{
    Map,
    grid::{Grid, PixelClass},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    fmt::Write,
    time::Duration,
};
use uuid::Uuid;

type Bounds = [f64; 4];
const FORMAT: u8 = 2;
const MAX_PLANS: usize = 12;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Calibration {
    pub(crate) revision: String,
    pub(crate) room_ids: Vec<u32>,
    table_exclusion: Bounds,
    margin_mm: u16,
    pub(crate) mop_passes: u8,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PlanMode {
    Sweep,
    Mop,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum PlanStrategy {
    Zones,
    Rooms,
}

fn legacy_name() -> String {
    "סלון + מטבח".into()
}
fn legacy_mode() -> PlanMode {
    PlanMode::Mop
}

// Optional levels preserve the behaviour of existing shortcuts. A missing level
// means use the reported device level; route defaults to thorough/slow.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PlanSettings {
    pub(crate) suction: Option<String>,
    pub(crate) route: Option<String>,
    // Omit absent values to preserve the wire form and proofs of older plans.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) sweep_route: Option<String>,
    pub(crate) water: Option<String>,
    pub(crate) wetness: Option<u8>,
}
impl PlanSettings {
    pub(crate) fn valid(&self) -> bool {
        self.suction
            .as_deref()
            .is_none_or(|v| matches!(v, "quiet" | "standard" | "strong" | "turbo" | "max"))
            && self
                .route
                .as_deref()
                .is_none_or(|v| matches!(v, "quick" | "standard" | "intensive" | "slow"))
            && self
                .sweep_route
                .as_deref()
                .is_none_or(|v| matches!(v, "standard" | "quick"))
            && self
                .water
                .as_deref()
                .is_none_or(|v| matches!(v, "low" | "medium" | "high"))
            && self.wetness.is_none_or(|n| (1..=32).contains(&n))
            && !(self.water.is_some() && self.wetness.is_some())
    }
    pub(crate) fn valid_for(&self, mode: PlanMode, sweep: Option<u8>) -> bool {
        self.valid() && (self.sweep_route.is_none() || mode == PlanMode::Sweep || sweep.is_some())
    }
    pub(crate) fn route(&self) -> &str {
        self.route.as_deref().unwrap_or("slow")
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Saved {
    pub(crate) format: u8,
    pub(crate) id: Uuid,
    #[serde(default = "legacy_name")]
    pub(crate) name: String,
    #[serde(default = "legacy_mode")]
    pub(crate) mode: PlanMode,
    #[serde(default)]
    pub(crate) sweep_passes: Option<u8>,
    #[serde(default)]
    pub(crate) settings: PlanSettings,
    #[serde(default)]
    pub(crate) base_signature: Option<String>,
    #[serde(default)]
    strategy: Option<PlanStrategy>,
    pub(crate) calibration: Calibration,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Change {
    SaveZone {
        revision: String,
        bounds: Bounds,
        #[serde(rename = "marginMm")]
        margin_mm: u16,
        previous: Option<Uuid>,
        expected: Option<Saved>,
        name: String,
    },
    Preview {
        calibration: Calibration,
    },
    Save {
        calibration: Calibration,
        previous: Option<Uuid>,
        #[serde(default)]
        expected: Option<Saved>,
        name: String,
        mode: PlanMode,
        #[serde(default, rename = "sweepPasses")]
        sweep_passes: Option<u8>,
        #[serde(default)]
        settings: PlanSettings,
    },
    Remove {
        id: Uuid,
        #[serde(default)]
        expected: Option<Saved>,
    },
    Rename {
        id: Uuid,
        expected: Saved,
        name: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Stage {
    path: String,
    pub(crate) minimum_zones: usize,
    pub(crate) zones: Option<Vec<Bounds>>,
    pub(crate) all_rooms: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preview {
    pub(crate) exclusion: Bounds,
    pub(crate) sweep: Stage,
    pub(crate) mop: Stage,
    pub(crate) native_rooms: bool,
    zone_limit: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ResultView {
    preview: Option<Preview>,
    saved: Vec<Saved>,
}

fn calibration_dir(app: &App, device: Uuid) -> std::path::PathBuf {
    app.data_dir.join("living-kitchen").join(device.to_string())
}

pub(crate) fn saved(app: &App, device: Uuid, floor: i64) -> Result<Vec<Saved>, StatusCode> {
    let dir = calibration_dir(app, device);
    let read_error = |_| StatusCode::INTERNAL_SERVER_ERROR;
    let entries = match std::fs::read(dir.join(format!("{floor}.plans.json"))) {
        Ok(bytes) if bytes.len() <= 65536 => {
            serde_json::from_slice::<Vec<Saved>>(&bytes).map_err(read_error)?
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // Preserve the original single calibration; never overwrite or silently rebind it.
            match std::fs::read(dir.join(format!("{floor}.json"))) {
                Ok(bytes) if bytes.len() <= 4096 => {
                    vec![serde_json::from_slice::<Saved>(&bytes).map_err(read_error)?]
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
                _ => return Err(StatusCode::INTERNAL_SERVER_ERROR),
            }
        }
        _ => return Err(StatusCode::INTERNAL_SERVER_ERROR),
    };
    if entries.len() > MAX_PLANS
        || entries
            .iter()
            .any(|entry| !matches!(entry.format, 1 | FORMAT))
        || entries
            .iter()
            .map(|entry| entry.id)
            .collect::<HashSet<_>>()
            .len()
            != entries.len()
    {
        return Err(StatusCode::CONFLICT);
    }
    Ok(entries)
}

fn persist(app: &App, device: Uuid, floor: i64, entries: &[Saved]) -> Result<(), StatusCode> {
    let dir = calibration_dir(app, device);
    std::fs::create_dir_all(&dir).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    crate::exclusion_run::durable_json(&dir, &format!("{floor}.plans.json"), &entries)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReplicaChange {
    expected: Vec<Saved>,
    saved: Vec<Saved>,
}

pub(super) async fn replica_get(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
) -> Api<Vec<Saved>> {
    let _maps = app.maps.definitions.lock().intact();
    saved(&app, device, floor).map(Json)
}

pub(super) async fn replica_replace(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(change): Json<ReplicaChange>,
) -> Result<StatusCode, StatusCode> {
    let _maps = app.maps.definitions.lock().intact();
    let current = saved(&app, device, floor)?;
    if current != change.expected {
        return Err(StatusCode::CONFLICT);
    }
    if let Some(owner) = crate::exclusion_run::held_definition(&app.data_dir, device, floor)?
        && current.iter().find(|entry| entry.id == owner)
            != change.saved.iter().find(|entry| entry.id == owner)
    {
        return Err(StatusCode::CONFLICT);
    }
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    if change.saved.len() > MAX_PLANS
        || change.saved.iter().any(|item| {
            !ids.insert(item.id)
                || !names.insert(&item.name)
                || (!current.contains(item) && !valid_replica_plan(item))
        })
        || current
            .iter()
            .any(|item| item.format != FORMAT && !change.saved.contains(item))
    {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    persist(&app, device, floor, &change.saved)?;
    Ok(StatusCode::NO_CONTENT)
}

pub(super) fn valid_replica_plan(item: &Saved) -> bool {
    let plan = &item.calibration;
    let [left, bottom, right, top] = plan.table_exclusion;
    item.format == FORMAT
        && item
            .base_signature
            .as_ref()
            .is_some_and(|s| Uuid::parse_str(s).is_ok())
        && !item.name.is_empty()
        && item.name == item.name.trim()
        && item.name.chars().count() <= 40
        && !item.name.chars().any(char::is_control)
        && item.settings.valid_for(item.mode, item.sweep_passes)
        && item
            .sweep_passes
            .is_none_or(|n| item.mode == PlanMode::Mop && matches!(n, 1 | 2))
        && !plan.revision.is_empty()
        && plan.revision.len() <= 80
        && (1..=63).contains(&plan.room_ids.len())
        && plan.room_ids.iter().all(|id| (1..=63).contains(id))
        && plan.room_ids.iter().collect::<HashSet<_>>().len() == plan.room_ids.len()
        && matches!(plan.mop_passes, 1 | 2)
        && plan.table_exclusion.iter().all(|n| n.is_finite())
        && left < right
        && bottom < top
}

pub(super) fn active(
    live: &Live,
    device: Uuid,
    floor: i64,
    revision: Option<&str>,
    epoch: Option<u64>,
) -> Result<(), StatusCode> {
    // While the engine starts or reconnects it has not yet selected the robot or
    // loaded the active map: that is "not ready yet", not a conflicting device.
    let active_map = &live.snapshot["activeMap"];
    if live.selected_device().is_none()
        || active_map.is_null()
        || (active_map.as_str() == Some(floor.to_string().as_str())
            && !live.geometry.contains_key(&floor))
    {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    if live.selected_device() != Some(device)
        || active_map.as_str() != Some(floor.to_string().as_str())
        || epoch.is_some_and(|value| live.epoch != value)
        || !live
            .geometry
            .get(&floor)
            .is_some_and(|map| revision.is_none_or(|value| map["revision"].as_str() == Some(value)))
    {
        return Err(StatusCode::CONFLICT);
    }
    Ok(())
}

pub(super) async fn get(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
) -> Api<Vec<Saved>> {
    if app.live.read().intact().selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    saved(&app, device, floor).map(Json)
}

pub(super) async fn change(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(change): Json<Change>,
) -> Api<ResultView> {
    match change {
        Change::SaveZone {
            revision,
            bounds,
            margin_mm,
            previous,
            expected,
            name,
        } => {
            let zone = ZoneChange {
                revision,
                bounds,
                margin_mm,
                previous,
                expected,
                name,
            };
            save_zone(&app, device, floor, zone).await
        }
        Change::Rename { id, expected, name } => rename(&app, device, floor, id, &expected, &name),
        Change::Remove { id, expected } => remove(&app, device, floor, id, expected.as_ref()),
        Change::Preview { .. } | Change::Save { .. } => {
            preview_or_save(&app, device, floor, change).await
        }
    }
}

struct ZoneChange {
    revision: String,
    bounds: Bounds,
    margin_mm: u16,
    previous: Option<Uuid>,
    expected: Option<Saved>,
    name: String,
}

/// Keeps one marked area, new or in place of an earlier one.
async fn save_zone(app: &App, device: Uuid, floor: i64, zone: ZoneChange) -> Api<ResultView> {
    let ZoneChange {
        revision,
        bounds,
        margin_mm,
        previous,
        expected,
        name,
    } = zone;
    let (robot, epoch) = robot_context(app)?;
    active(
        &app.live.read().intact(),
        device,
        floor,
        Some(&revision),
        Some(epoch),
    )?;
    let (map, _) = tokio::time::timeout(
        Duration::from_secs(10),
        maps::read_exclusion_target(&robot, floor, &revision),
    )
    .await
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
    .map_err(|_| StatusCode::CONFLICT)?;
    let mut calibration = Calibration {
        revision: revision.clone(),
        room_ids: Vec::new(),
        table_exclusion: bounds,
        margin_mm,
        mop_passes: 1,
    };
    calibration.room_ids =
        zone_rooms(&map, &calibration).ok_or(StatusCode::UNPROCESSABLE_ENTITY)?;
    let name = checked_name(&name)?;
    let _gate = app.maps.definitions.lock().intact();
    active(
        &app.live.read().intact(),
        device,
        floor,
        Some(&revision),
        Some(epoch),
    )?;
    let mut entries = saved(app, device, floor)?;
    if let Some(id) = previous {
        if expected.is_none() {
            return Err(StatusCode::CONFLICT);
        }
        check_edit(app, device, floor, &entries, id, expected.as_ref())?;
    }
    if entries
        .iter()
        .any(|entry| Some(entry.id) != previous && entry.name == name)
        || previous.is_none() && entries.len() >= MAX_PLANS
    {
        return Err(StatusCode::CONFLICT);
    }
    let entry = Saved {
        format: FORMAT,
        id: previous.unwrap_or_else(Uuid::new_v4),
        name,
        mode: PlanMode::Sweep,
        sweep_passes: None,
        settings: PlanSettings::default(),
        base_signature: Some(
            crate::exclusion_run::signature(&map).map_err(|_| StatusCode::UNPROCESSABLE_ENTITY)?,
        ),
        strategy: None,
        calibration,
    };
    if let Some(id) = previous {
        *entries
            .iter_mut()
            .find(|entry| entry.id == id)
            .ok_or(StatusCode::CONFLICT)? = entry;
    } else {
        entries.insert(0, entry);
    }
    persist(app, device, floor, &entries)?;
    Ok(Json(ResultView {
        preview: None,
        saved: entries,
    }))
}

fn rename(
    app: &App,
    device: Uuid,
    floor: i64,
    id: Uuid,
    expected: &Saved,
    name: &str,
) -> Api<ResultView> {
    let name = checked_name(name)?;
    let _gate = app.maps.definitions.lock().intact();
    let live = app.live.read().intact();
    if live.selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    let mut entries = saved(app, device, floor)?;
    check_edit(app, device, floor, &entries, id, Some(expected))?;
    if entries
        .iter()
        .any(|entry| entry.id != id && entry.name == name)
    {
        return Err(StatusCode::CONFLICT);
    }
    let entry = entries
        .iter_mut()
        .find(|entry| entry.id == id)
        .ok_or(StatusCode::CONFLICT)?;
    entry.name = name;
    persist(app, device, floor, &entries)?;
    Ok(Json(ResultView {
        preview: None,
        saved: entries,
    }))
}

fn remove(
    app: &App,
    device: Uuid,
    floor: i64,
    id: Uuid,
    expected: Option<&Saved>,
) -> Api<ResultView> {
    let _gate = app.maps.definitions.lock().intact();
    let live = app.live.read().intact();
    active(&live, device, floor, None, None)?;
    let mut entries = saved(app, device, floor)?;
    check_edit(app, device, floor, &entries, id, expected)?;
    let before = entries.len();
    entries.retain(|entry| entry.id != id);
    if before == entries.len() {
        return Err(StatusCode::CONFLICT);
    }
    persist(app, device, floor, &entries)?;
    Ok(Json(ResultView {
        preview: None,
        saved: entries,
    }))
}

/// Checks a plan against the map as it is now, and keeps it when that was asked.
async fn preview_or_save(app: &App, device: Uuid, floor: i64, change: Change) -> Api<ResultView> {
    let calibration = match &change {
        Change::Preview { calibration } | Change::Save { calibration, .. } => calibration,
        Change::Remove { .. } | Change::Rename { .. } | Change::SaveZone { .. } => unreachable!(),
    };
    let (robot, epoch) = robot_context(app)?;
    active(
        &app.live.read().intact(),
        device,
        floor,
        Some(&calibration.revision),
        Some(epoch),
    )?;
    let (map, restrictions_verified) = tokio::time::timeout(
        Duration::from_secs(10),
        maps::read_exclusion_target(&robot, floor, &calibration.revision),
    )
    .await
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
    .map_err(|_| StatusCode::CONFLICT)?;
    let mut report = preview(&map, calibration).ok_or(StatusCode::UNPROCESSABLE_ENTITY)?;
    report.native_rooms &= restrictions_verified;
    let _gate = app.maps.definitions.lock().intact();
    let live = app.live.read().intact();
    active(
        &live,
        device,
        floor,
        Some(&calibration.revision),
        Some(epoch),
    )?;
    let mut entries = saved(app, device, floor)?;
    if let Change::Save {
        calibration,
        previous,
        expected,
        name,
        mode,
        sweep_passes,
        settings,
    } = change
    {
        if !settings.valid_for(mode, sweep_passes) {
            return Err(StatusCode::UNPROCESSABLE_ENTITY);
        }
        if sweep_passes.is_some_and(|n| !matches!(n, 1 | 2) || mode != PlanMode::Mop) {
            return Err(StatusCode::UNPROCESSABLE_ENTITY);
        }
        let name = checked_name(&name)?;
        if let Some(previous) = previous {
            check_edit(app, device, floor, &entries, previous, expected.as_ref())?;
            let index = entries
                .iter()
                .position(|entry| entry.id == previous)
                .ok_or(StatusCode::CONFLICT)?;
            entries.remove(index);
        }
        if entries.len() >= MAX_PLANS || entries.iter().any(|entry| entry.name == name) {
            return Err(StatusCode::CONFLICT);
        }
        let stage = match mode {
            PlanMode::Sweep => &report.sweep,
            PlanMode::Mop => &report.mop,
        };
        if !stage.all_rooms || sweep_passes.is_some() && !report.sweep.all_rooms {
            return Err(StatusCode::UNPROCESSABLE_ENTITY);
        }
        let strategy = if stage.all_rooms && stage.zones.is_some() {
            Some(PlanStrategy::Zones)
        } else if stage.all_rooms && report.native_rooms {
            Some(PlanStrategy::Rooms)
        } else {
            None
        };
        entries.insert(
            0,
            Saved {
                format: FORMAT,
                id: previous.unwrap_or_else(Uuid::new_v4),
                name,
                mode,
                sweep_passes,
                settings,
                base_signature: Some(
                    crate::exclusion_run::signature(&map)
                        .map_err(|_| StatusCode::UNPROCESSABLE_ENTITY)?,
                ),
                strategy,
                calibration,
            },
        );
        persist(app, device, floor, &entries)?;
    }
    Ok(Json(ResultView {
        preview: Some(report),
        saved: entries,
    }))
}

fn checked_name(input: &str) -> Result<String, StatusCode> {
    let name = input.trim();
    if name.is_empty() || name.chars().count() > 40 || name.chars().any(char::is_control) {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    Ok(name.to_owned())
}

fn check_edit(
    app: &App,
    device: Uuid,
    floor: i64,
    entries: &[Saved],
    id: Uuid,
    expected: Option<&Saved>,
) -> Result<(), StatusCode> {
    if crate::exclusion_run::held_definition(&app.data_dir, device, floor)? == Some(id)
        || expected
            .is_some_and(|entry| entries.iter().find(|current| current.id == id) != Some(entry))
        || (expected.is_none()
            && entries
                .iter()
                .any(|entry| entry.id == id && entry.settings.sweep_route.is_some()))
    {
        return Err(StatusCode::CONFLICT);
    }
    Ok(())
}

fn overlaps(a: Bounds, b: Bounds) -> bool {
    a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]
}

/// A saved zone uses the floor's world coordinates. Room membership is derived
/// only for compatibility with the replicated format; it is not a cleaning target.
pub(super) fn zone_rect(map: &Map, calibration: &Calibration) -> Option<dreame_map::model::Rect> {
    let [a, b, c, d] = calibration.table_exclusion;
    let margin = f64::from(calibration.margin_mm);
    if ![a, b, c, d].iter().all(|v| v.is_finite()) || a >= c || b >= d {
        return None;
    }
    let rect = dreame_map::model::Rect::new(
        (a - margin).floor(),
        (b - margin).floor(),
        (c + margin).ceil(),
        (d + margin).ceil(),
    );
    (rect.width() >= 100. && rect.height() >= 100. && map.bounds().contains_rect(&rect))
        .then_some(rect)
}

pub(super) fn zone_rooms(map: &Map, calibration: &Calibration) -> Option<Vec<u32>> {
    let rect = zone_rect(map, calibration)?;
    let tf = map.grid.transform();
    let mut rooms = HashSet::new();
    for row in 0..map.grid.height {
        for col in 0..map.grid.width {
            if let PixelClass::Floor(room) = map.grid.get(col, row).class {
                let id = u32::from(room);
                let (x, y) = tf.grid_to_world(col as f64, row as f64);
                if (1..=63).contains(&id)
                    && map.rooms.get(&id).is_some_and(|r| !r.hidden)
                    && overlaps(
                        [x, y, x + tf.grid_size, y + tf.grid_size],
                        [rect.x0, rect.y0, rect.x1, rect.y1],
                    )
                {
                    rooms.insert(id);
                }
            }
        }
    }
    let mut rooms: Vec<_> = rooms.into_iter().collect();
    rooms.sort_unstable();
    (!rooms.is_empty()).then_some(rooms)
}

fn wall_intersects(cell: Bounds, start: [f64; 2], end: [f64; 2]) -> bool {
    let (mut enter, mut leave) = (0.0_f64, 1.0_f64);
    for axis in 0..2 {
        let delta = end[axis] - start[axis];
        if delta == 0.0 {
            if start[axis] < cell[axis] || start[axis] > cell[axis + 2] {
                return false;
            }
        } else {
            let a = (cell[axis] - start[axis]) / delta;
            let b = (cell[axis + 2] - start[axis]) / delta;
            enter = enter.max(a.min(b));
            leave = leave.min(a.max(b));
        }
    }
    enter <= leave
}

pub(crate) fn preview(map: &Map, calibration: &Calibration) -> Option<Preview> {
    let [x0, y0, x1, y1] = calibration.table_exclusion;
    let grid = &map.grid;
    let tf = grid.transform();
    let (left, bottom, right, top) = tf.bounds();
    let margin = f64::from(calibration.margin_mm);
    let exclusion = [x0 - margin, y0 - margin, x1 + margin, y1 + margin];
    if !(1..=63).contains(&calibration.room_ids.len())
        || calibration.room_ids.iter().collect::<HashSet<_>>().len() != calibration.room_ids.len()
        || calibration
            .room_ids
            .iter()
            .any(|&id| !(1..=63).contains(&id))
        || calibration.revision.is_empty()
        || calibration.revision.len() > 80
        || !calibration
            .room_ids
            .iter()
            .all(|room| map.rooms.get(room).is_some_and(|room| !room.hidden))
        || !matches!(calibration.mop_passes, 1 | 2)
        || ![x0, y0, x1, y1].iter().all(|value| value.is_finite())
        || x0 >= x1
        || y0 >= y1
        || exclusion[0] < left
        || exclusion[1] < bottom
        || exclusion[2] > right
        || exclusion[3] > top
    {
        return None;
    }
    let mut intersects_selection = false;
    let mut rooms_have_sweep_floor = vec![false; calibration.room_ids.len()];
    let mut rooms_have_mop_floor = rooms_have_sweep_floor.clone();
    let mut sweep = vec![false; grid.pixels.len()];
    let mut mop = sweep.clone();
    for row in 0..grid.height {
        for col in 0..grid.width {
            let PixelClass::Floor(room) = grid.get(col, row).class else {
                continue;
            };
            let Some(index) = calibration
                .room_ids
                .iter()
                .position(|&id| id == u32::from(room))
            else {
                continue;
            };
            let (x, y) = tf.grid_to_world(col as f64, row as f64);
            let cell = [x, y, x + tf.grid_size, y + tf.grid_size];
            if overlaps(cell, calibration.table_exclusion) {
                intersects_selection = true;
            }
            if overlaps(cell, exclusion) {
                continue;
            }
            let hits_rect = |rect: &dreame_map::model::Rect| {
                overlaps(cell, [rect.x0, rect.y0, rect.x1, rect.y1])
            };
            if map.restrictions.no_go.iter().any(hits_rect)
                || map
                    .restrictions
                    .virtual_walls
                    .iter()
                    .chain(&map.restrictions.impassable_thresholds)
                    .any(|line| wall_intersects(cell, [line.a.x, line.a.y], [line.b.x, line.b.y]))
            {
                continue;
            }
            let offset = row * grid.width + col;
            sweep[offset] = true;
            rooms_have_sweep_floor[index] = true;
            if !map.restrictions.no_mop.iter().any(hits_rect) {
                mop[offset] = true;
                rooms_have_mop_floor[index] = true;
            }
        }
    }
    if !intersects_selection || !rooms_have_sweep_floor.into_iter().all(|usable| usable) {
        return None;
    }
    Some(Preview {
        exclusion,
        sweep: stage(grid, &sweep, true),
        mop: stage(
            grid,
            &mop,
            rooms_have_mop_floor.into_iter().all(|usable| usable),
        ),
        native_rooms: map.restrictions.no_go.iter().any(|rect| {
            rect.x0 <= exclusion[0]
                && rect.y0 <= exclusion[1]
                && rect.x1 >= exclusion[2]
                && rect.y1 >= exclusion[3]
        }),
        zone_limit: crate::commands::MAX_CLEANING_ZONES,
    })
}

fn stage(grid: &Grid, cells: &[bool], all_rooms: bool) -> Stage {
    let tf = grid.transform();
    let mut path = String::new();
    let mut corners = [0; 4];
    for row in 0..grid.height {
        let eligible = |col: usize, row: usize| cells[row * grid.width + col];
        let mut run = None;
        for col in 0..=grid.width {
            if col < grid.width && eligible(col, row) {
                run.get_or_insert(col);
                let left_edge = col == 0 || !eligible(col - 1, row);
                let right_edge = col + 1 == grid.width || !eligible(col + 1, row);
                let near_edge = row == 0 || !eligible(col, row - 1);
                let far_edge = row + 1 == grid.height || !eligible(col, row + 1);
                for (counter, corner) in corners.iter_mut().zip([
                    left_edge && near_edge,
                    left_edge && far_edge,
                    right_edge && near_edge,
                    right_edge && far_edge,
                ]) {
                    *counter += usize::from(corner);
                }
            } else if let Some(start) = run.take() {
                let (x, y) = tf.grid_to_world(start as f64, row as f64);
                let width = (col - start) as f64 * tf.grid_size;
                let _ = write!(path, "M{x} {y}h{width}v{}h{}Z", tf.grid_size, -width);
            }
        }
    }
    // An exposed corner cell must be the corresponding corner of any rectangle covering it.
    // Each rectangle can cover one such cell per orientation, even if overlaps are allowed.
    let minimum_zones = corners.into_iter().max().unwrap_or(0);
    Stage {
        path,
        minimum_zones,
        zones: (all_rooms && minimum_zones <= crate::commands::MAX_CLEANING_ZONES)
            .then(|| exact_zones(grid, cells))
            .flatten(),
        all_rooms,
    }
}

// Merge identical runs across adjacent rows. Only accept a complete, disjoint
// cover with integer wire boundaries and the existing bridge size limits.
// A failed tiling is not a proof that no other tiling exists.
fn exact_zones(grid: &Grid, cells: &[bool]) -> Option<Vec<Bounds>> {
    zones_along(grid, cells, false).or_else(|| zones_along(grid, cells, true))
}

fn zones_along(grid: &Grid, cells: &[bool], transpose: bool) -> Option<Vec<Bounds>> {
    let tf = grid.transform();
    let (width, height) = if transpose {
        (grid.height, grid.width)
    } else {
        (grid.width, grid.height)
    };
    let coordinates = |col, row| if transpose { (row, col) } else { (col, row) };
    let mut open = BTreeMap::<(usize, usize), usize>::new();
    let mut result = Vec::new();
    let mut finish = |start: usize, end: usize, row: usize, last: usize| -> Option<()> {
        let (a, b) = coordinates(start, row);
        let (c, d) = coordinates(end, last);
        let (x0, y0) = tf.grid_to_world(a as f64, b as f64);
        let (x1, y1) = tf.grid_to_world(c as f64, d as f64);
        let bounds = [x0, y0, x1, y1];
        if result.len() >= crate::commands::MAX_CLEANING_ZONES
            || bounds
                .iter()
                .any(|n| !n.is_finite() || n.fract() != 0. || n.abs() >= 100_000.)
            || x1 - x0 < 100.
            || y1 - y0 < 100.
            || x1 - x0 <= 2. * tf.grid_size
            || y1 - y0 <= 2. * tf.grid_size
        {
            return None;
        }
        result.push(bounds);
        Some(())
    };
    for row in 0..=height {
        let mut next = BTreeMap::new();
        let mut run = None;
        for col in 0..=width {
            let (x, y) = coordinates(col, row);
            if row < height && col < width && cells[y * grid.width + x] {
                run.get_or_insert(col);
            } else if let Some(start) = run.take() {
                next.insert((start, col), open.remove(&(start, col)).unwrap_or(row));
            }
        }
        for ((start, end), first) in open {
            finish(start, end, first, row)?;
        }
        open = next;
        if open.len() > crate::commands::MAX_CLEANING_ZONES {
            return None;
        }
    }
    if result.is_empty() {
        None
    } else {
        Some(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dreame_map::{
        Frame, Trailer,
        grid::Encoding,
        header::{FrameType, Header, Pose},
        model::Rect,
    };

    fn map() -> Map {
        let bytes = [1, 1, 1, 0, 6, 6, 1, 1, 1, 0, 6, 6, 1, 1, 1, 0, 6, 6];
        Map::from_frame_with_encoding(
            &Frame {
                header: Header {
                    map_id: 1,
                    frame_id: 0,
                    frame_type: FrameType::I,
                    robot: Pose::new(0, 0, 0),
                    charger: Pose::new(0, 0, 0),
                    grid_size: 50,
                    width: 6,
                    height: 3,
                    left: 25,
                    top: 25,
                },
                pixels: bytes.into(),
                aes: None,
                trailer: Trailer::from_value(serde_json::json!({})).unwrap(),
            },
            2,
            Encoding::Saved,
        )
        .unwrap()
    }

    #[test]
    fn saved_area_does_not_depend_on_legacy_room_selection_or_revision() {
        let mut map = map();
        let mut calibration = Calibration {
            revision: "old".into(),
            room_ids: vec![63],
            table_exclusion: [10., 10., 130., 140.],
            margin_mm: 0,
            mop_passes: 1,
        };
        assert!(preview(&map, &calibration).is_none());
        assert_eq!(zone_rooms(&map, &calibration), Some(vec![1]));
        let revision = maps::map_revision(&map);
        map.dock = Some(dreame_map::model::WorldPose {
            x: 75.,
            y: 120.,
            angle: 180.,
        });
        assert_ne!(maps::map_revision(&map), revision);
        assert_eq!(zone_rooms(&map, &calibration), Some(vec![1]));
        calibration.table_exclusion = [10., 10., 400., 140.];
        assert!(zone_rooms(&map, &calibration).is_none());
    }

    #[test]
    fn grid_preview_omits_table_and_no_mop_from_the_appropriate_stage() {
        let mut map = map();
        map.restrictions.no_mop.push(Rect::new(200., 0., 250., 50.));
        let mut calibration = Calibration {
            revision: "r".into(),
            room_ids: vec![1, 6],
            table_exclusion: [60., 60., 90., 90.],
            margin_mm: 0,
            mop_passes: 2,
        };
        let report = preview(&map, &calibration).unwrap();
        assert_eq!(
            report.sweep.path,
            "M0 0h150v50h-150ZM200 0h100v50h-100ZM0 50h50v50h-50ZM100 50h50v50h-50ZM200 50h100v50h-100ZM0 100h150v50h-150ZM200 100h100v50h-100Z"
        );
        assert!(report.mop.path.contains("M250 0h50v50h-50Z"));
        assert!(!report.mop.path.contains("M200 0h100"));
        assert_eq!(report.sweep.minimum_zones, 2);
        calibration.table_exclusion = [60., 60., 220., 90.];
        assert!(preview(&map, &calibration).is_some());
        calibration.table_exclusion = [150., 60., 200., 90.];
        assert!(preview(&map, &calibration).is_none());
        calibration.table_exclusion = [60., 60., 90., 90.];
        calibration.room_ids = vec![1, 5];
        assert!(preview(&map, &calibration).is_none());
    }

    #[test]
    fn native_no_go_covers_exclusion_even_when_exact_zone_cover_is_unavailable() {
        let mut map = map();
        let mut calibration = Calibration {
            revision: "r".into(),
            room_ids: vec![1, 6],
            table_exclusion: [60., 60., 90., 90.],
            margin_mm: 5,
            mop_passes: 2,
        };
        map.restrictions.no_mop.push(Rect::new(55., 55., 95., 95.));
        let report = preview(&map, &calibration).unwrap();
        assert!(!report.native_rooms);
        assert!(report.sweep.zones.is_none());
        map.restrictions.no_go.push(Rect::new(55., 55., 95., 95.));
        assert!(preview(&map, &calibration).unwrap().native_rooms);
        calibration.margin_mm = 6;
        assert!(!preview(&map, &calibration).unwrap().native_rooms);
        calibration.room_ids = vec![1, 1];
        assert!(preview(&map, &calibration).is_none());
        calibration.room_ids = vec![6];
        assert!(preview(&map, &calibration).is_none());
    }

    #[test]
    fn four_rectangles_cover_a_hole_exactly_without_overlap() {
        let grid = Grid::decode(&[], 12, 12, 25, 25, 50, Encoding::Saved);
        let cells: Vec<_> = (0..144)
            .map(|i| !(4..8).contains(&(i / 12)) || !(4..8).contains(&(i % 12)))
            .collect();
        let zones = exact_zones(&grid, &cells).unwrap();
        assert_eq!(zones.len(), 4);
        for row in 0..12 {
            for col in 0..12 {
                let (x, y) = grid.transform().cell_center(col, row);
                let count = zones
                    .iter()
                    .filter(|b| b[0] <= x && x < b[2] && b[1] <= y && y < b[3])
                    .count();
                assert_eq!(count, usize::from(cells[row * 12 + col]));
            }
        }
        let grid = Grid::decode(&[], 12, 12, 25, 25, 50, Encoding::Saved);
        let cells: Vec<_> = (0..144).map(|i| i % 2 == 0).collect();
        assert!(exact_zones(&grid, &cells).is_none());
    }

    #[test]
    fn exclusion_request_is_motion_and_cannot_interrupt_existing_work() {
        let request: crate::commands::Request = serde_json::from_value(serde_json::json!({
            "kind":"exclusionClean", "mapId":"5", "mode":"mop", "calibration":{
                "revision":"r", "roomIds":[1,6], "tableExclusion":[60,60,90,90], "marginMm":0,"mopPasses":2
            }
        })).unwrap();
        assert!(request.can_initiate_motion());
        assert!(!request.can_replace_work());
        assert_eq!(request.kind(), "exclusionClean");
    }

    #[test]
    fn corner_bound_can_rule_out_four_rectangles() {
        let grid = Grid::decode(&[], 9, 1, 0, 0, 50, Encoding::Saved);
        assert_eq!(
            stage(
                &grid,
                &[true, false, true, false, true, false, true, false, true],
                true,
            )
            .minimum_zones,
            5
        );
    }

    #[test]
    fn perpendicular_runs_recover_two_valid_rectangles() {
        let grid = Grid::decode(&[], 6, 9, 25, 25, 50, Encoding::Saved);
        let cells: Vec<_> = (0..9)
            .flat_map(|row| (0..6).map(move |col| col < 3 || (1..7).contains(&row)))
            .collect();
        assert!(zones_along(&grid, &cells, false).is_none());
        assert_eq!(
            exact_zones(&grid, &cells).unwrap(),
            vec![[0., 0., 150., 450.], [150., 50., 300., 350.]]
        );
    }
}
