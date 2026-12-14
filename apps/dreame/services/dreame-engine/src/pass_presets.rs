use crate::{Api, App, exclusion_run, living_kitchen};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, fs, path::PathBuf};
use uuid::Uuid;

const LIMIT: usize = 12;

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(tag = "scope", rename_all = "camelCase", deny_unknown_fields)]
enum Target {
    All,
    Rooms { rooms: Vec<u32> },
    Zone { zones: Vec<[f64; 4]> },
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Preset {
    format: u8,
    id: Uuid,
    name: String,
    mode: String,
    sweep_passes: u8,
    mop_passes: u8,
    map_revision: String,
    target: Target,
}

impl Preset {
    pub(super) fn sequential_rooms(&self) -> Option<(&[u32], u8, u8)> {
        if let Target::Rooms { rooms } = &self.target
            && self.mode == "sweepThenMop" && self.valid()
        {
            return Some((rooms, self.sweep_passes, self.mop_passes));
        }
        None
    }

    pub(super) fn id(&self) -> Uuid { self.id }
    pub(super) fn map_revision(&self) -> &str { &self.map_revision }

    fn valid(&self) -> bool {
        self.format == 1
            && !self.id.is_nil()
            && !self.name.is_empty()
            && self.name == self.name.trim()
            && self.name.chars().count() <= 40
            && !self.name.chars().any(char::is_control)
            && matches!(self.mode.as_str(), "both" | "sweepThenMop")
            && (1..=3).contains(&self.sweep_passes)
            && (1..=3).contains(&self.mop_passes)
            && !self.map_revision.is_empty()
            && self.map_revision.len() <= 80
            && match &self.target {
                Target::All => true,
                Target::Rooms { rooms } => {
                    (1..=63).contains(&rooms.len())
                        && rooms.iter().all(|room| (1..=63).contains(room))
                        && rooms.iter().collect::<HashSet<_>>().len() == rooms.len()
                }
                Target::Zone { zones } => {
                    (1..=4).contains(&zones.len())
                        && zones.iter().enumerate().all(|(index, zone)| {
                            let [left, bottom, right, top] = *zone;
                            zone.iter()
                                .all(|value| value.is_finite() && value.abs() < 100_000.)
                                && left < right
                                && bottom < top
                                && !zones[..index].contains(zone)
                        })
                }
            }
    }
}

fn validate(plans: &[Preset]) -> Result<(), StatusCode> {
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    if plans.len() > LIMIT
        || plans
            .iter()
            .any(|plan| !plan.valid() || !ids.insert(plan.id) || !names.insert(&plan.name))
    {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    Ok(())
}

fn directory(app: &App, device: Uuid) -> PathBuf {
    app.data_dir.join("living-kitchen").join(device.to_string())
}

fn saved(app: &App, device: Uuid, floor: i64) -> Result<Vec<Preset>, StatusCode> {
    let file = directory(app, device).join(format!("{floor}.passes.json"));
    let plans: Vec<Preset> = match fs::read(file) {
        Ok(bytes) if bytes.len() <= 65536 => {
            serde_json::from_slice(&bytes).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        _ => return Err(StatusCode::INTERNAL_SERVER_ERROR),
    };
    validate(&plans)?;
    Ok(plans)
}

fn save(app: &App, device: Uuid, floor: i64, plans: &[Preset]) -> Result<(), StatusCode> {
    validate(plans)?;
    let dir = directory(app, device);
    fs::create_dir_all(&dir).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    exclusion_run::durable_json(&dir, &format!("{floor}.passes.json"), &plans)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Replace {
    expected: Vec<Preset>,
    saved: Vec<Preset>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Change {
    Save {
        expected: Option<Preset>,
        preset: Preset,
    },
    Remove {
        expected: Preset,
    },
}

pub(super) async fn replica_get(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
) -> Api<Vec<Preset>> {
    let _maps = app.map_views.lock().unwrap();
    saved(&app, device, floor).map(Json)
}

pub(super) async fn replica_put(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(change): Json<Replace>,
) -> Result<StatusCode, StatusCode> {
    let _maps = app.map_views.lock().unwrap();
    if saved(&app, device, floor)? != change.expected {
        return Err(StatusCode::CONFLICT);
    }
    save(&app, device, floor, &change.saved)?;
    Ok(StatusCode::NO_CONTENT)
}

pub(super) async fn list(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
) -> Api<Vec<Preset>> {
    let _maps = app.map_views.lock().unwrap();
    living_kitchen::active(&app.live.read().unwrap(), device, floor, None, None)?;
    saved(&app, device, floor).map(Json)
}

pub(super) async fn change(
    State(app): State<App>,
    Path((device, floor)): Path<(Uuid, i64)>,
    Json(change): Json<Change>,
) -> Api<Vec<Preset>> {
    let _maps = app.map_views.lock().unwrap();
    let live = app.live.read().unwrap();
    let revision = match &change {
        Change::Save { preset, .. } => Some(preset.map_revision.as_str()),
        _ => None,
    };
    living_kitchen::active(&live, device, floor, revision, None)?;
    let mut plans = saved(&app, device, floor)?;
    match change {
        Change::Save { expected, preset } => {
            let previous = plans.iter().position(|item| item.id == preset.id);
            if previous.and_then(|i| plans.get(i)) != expected.as_ref() {
                return Err(StatusCode::CONFLICT);
            }
            if let Some(index) = previous {
                plans[index] = preset;
            } else {
                plans.push(preset);
            }
        }
        Change::Remove { expected } => {
            let index = plans
                .iter()
                .position(|item| item == &expected)
                .ok_or(StatusCode::CONFLICT)?;
            plans.remove(index);
        }
    }
    save(&app, device, floor, &plans)?;
    Ok(Json(plans))
}
