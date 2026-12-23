use crate::fault::Intact;
use crate::{Api, App};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{collections::HashMap, path::Path as FilePath, sync::Mutex};
use uuid::Uuid;

static WRITES: Mutex<()> = Mutex::new(());
const EDITS: &str = "cleaning-defaults.json";

#[derive(Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Mode {
    Sweep,
    Mop,
    Both,
    SweepThenMop,
}

#[derive(Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Defaults {
    mode: Option<Mode>,
    passes: u8,
    sweep_passes: u8,
    mop_passes: u8,
    separate: bool,
}

impl Defaults {
    fn valid(self) -> bool {
        [self.passes, self.sweep_passes, self.mop_passes]
            .into_iter()
            .all(|n| (1..=3).contains(&n))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Edit {
    value: Defaults,
    edit_id: Uuid,
    edit_scope: Option<String>,
    base_revision: u32,
    prior_edit: Option<Uuid>,
}

#[derive(Deserialize)]
struct Shared {
    value: Defaults,
    revision: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Processed {
    edit_id: Uuid,
    conflict: bool,
}

#[derive(Deserialize)]
struct Cloud {
    scope: String,
    items: HashMap<Uuid, Shared>,
    processed: HashMap<Uuid, Processed>,
}

fn read<T: DeserializeOwned>(data: &FilePath, file: &str) -> Result<Option<T>, StatusCode> {
    match std::fs::read(data.join(file)) {
        Ok(bytes) if bytes.len() <= 64 * 1024 => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        _ => Err(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

struct Current {
    value: Option<Defaults>,
    revision: u32,
    edit_id: Option<Uuid>,
    conflict: bool,
}

fn current(id: Uuid, edits: &HashMap<Uuid, Edit>, cloud: Option<&Cloud>) -> Current {
    let edit = edits.get(&id).filter(|edit| {
        edit.value.valid()
            && edit
                .edit_scope
                .as_deref()
                .is_none_or(|scope| cloud.is_some_and(|cloud| cloud.scope == scope))
    });
    let receipt = edit.and_then(|edit| {
        cloud?
            .processed
            .get(&id)
            .filter(|receipt| receipt.edit_id == edit.edit_id)
    });
    let pending = edit.filter(|_| receipt.is_none());
    let shared = cloud
        .and_then(|cloud| cloud.items.get(&id))
        .filter(|row| row.value.valid() && row.revision > 0);
    Current {
        value: pending
            .map(|e| e.value)
            .or_else(|| shared.map(|row| row.value)),
        revision: shared.map_or(0, |row| row.revision),
        edit_id: pending.map(|e| e.edit_id),
        conflict: receipt.is_some_and(|r| r.conflict),
    }
}

fn view(current: Current, shared: bool) -> Json<Value> {
    Json(
        json!({"value": current.value, "revision": current.revision, "editId": current.edit_id,
        "shared": shared, "conflict": current.conflict}),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Change {
    value: Defaults,
    revision: u32,
    edit_id: Option<Uuid>,
}

fn selected(app: &App, device: Uuid) -> Result<(), StatusCode> {
    // The public path is routed to the robot runtime. Only the root bridge
    // owns the account's device list.
    match app.live.read().intact().selected_device() {
        Some(id) if id == device => Ok(()),
        Some(_) => Err(StatusCode::CONFLICT),
        None => Err(StatusCode::SERVICE_UNAVAILABLE),
    }
}

pub(super) async fn get(State(app): State<App>, Path(device): Path<Uuid>) -> Api<Value> {
    selected(&app, device)?;
    let cloud = read::<Cloud>(&app.data_dir, "cleaning-defaults-cloud.json")?;
    let edits = read(&app.data_dir, EDITS)?.unwrap_or_default();
    Ok(view(
        current(device, &edits, cloud.as_ref()),
        cloud.is_some(),
    ))
}

pub(super) async fn change(
    State(app): State<App>,
    Path(device): Path<Uuid>,
    Json(change): Json<Change>,
) -> Api<Value> {
    selected(&app, device)?;
    if !change.value.valid() {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let _writes = WRITES.lock().unwrap_or_else(|error| error.into_inner());
    let cloud = read::<Cloud>(&app.data_dir, "cleaning-defaults-cloud.json")?;
    let mut edits = read(&app.data_dir, EDITS)?.unwrap_or_default();
    let old = current(device, &edits, cloud.as_ref());
    if old.revision != change.revision || old.edit_id != change.edit_id {
        return Err(StatusCode::CONFLICT);
    }
    if old.value != Some(change.value) {
        if !edits.contains_key(&device) && edits.len() >= 32 {
            return Err(StatusCode::UNPROCESSABLE_ENTITY);
        }
        edits.insert(
            device,
            Edit {
                value: change.value,
                edit_id: Uuid::new_v4(),
                edit_scope: cloud.as_ref().map(|cloud| cloud.scope.clone()),
                base_revision: old.revision,
                prior_edit: old.edit_id,
            },
        );
        crate::exclusion_run::durable_json(&app.data_dir, EDITS, &edits)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    }
    Ok(view(
        current(device, &edits, cloud.as_ref()),
        cloud.is_some(),
    ))
}
