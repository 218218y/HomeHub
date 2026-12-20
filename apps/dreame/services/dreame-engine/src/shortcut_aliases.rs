//! Private names for the robot's own shortcuts. The robot keeps its names; these
//! live only in HomeHub's data folder, and reading or changing them sends nothing
//! to the robot.

use crate::{Api, App, views};
use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, io, path::Path as FilePath, path::PathBuf};
use uuid::Uuid;

const MAX_ALIASES: usize = 128;
const MAX_ALIAS: usize = 40;
const MAX_NAME: usize = 200;
// Room for every entry at its longest name, alias and icons.
const MAX_FILE: usize = 192 * 1024;

/// A cleaning mode shown as an icon beside the shortcut.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Mode {
    Sweep,
    Mop,
    Both,
    SweepThenMop,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Mark {
    mode: Mode,
    passes: u8,
}

/// `alias` is empty when only icons were chosen.
/// `name` is the robot's name when the alias was given. A shortcut that now
/// carries another name may be a different one that reused the number.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Alias {
    id: i64,
    name: String,
    alias: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    marks: Vec<Mark>,
}

/// Neither an alias nor icons removes the entry.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Change {
    id: i64,
    name: String,
    alias: Option<String>,
    #[serde(default)]
    marks: Vec<Mark>,
    #[serde(default)]
    expected: Option<Expected>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Expected {
    value: Option<Alias>,
}

/// One icon per mode, each with one to three passes.
fn marked(marks: &[Mark]) -> bool {
    marks.iter().enumerate().all(|(index, mark)| {
        (1..=3).contains(&mark.passes)
            && marks[..index]
                .iter()
                .all(|earlier| earlier.mode != mark.mode)
    })
}

fn text(value: &str, limit: usize) -> bool {
    !value.is_empty()
        && value == value.trim()
        && value.chars().count() <= limit
        && !value.chars().any(char::is_control)
}

fn valid(id: i64, name: &str) -> bool {
    u32::try_from(id).is_ok_and(|id| id > 0) && !name.is_empty() && name.chars().count() <= MAX_NAME
}

fn folder(root: &FilePath) -> PathBuf {
    root.join("shortcut-aliases")
}

fn legacy(root: &FilePath, device: Uuid) -> io::Result<Vec<Alias>> {
    match fs::read(folder(root).join(format!("{device}.json"))) {
        Ok(bytes) if bytes.len() <= MAX_FILE => {
            serde_json::from_slice(&bytes).map_err(io::Error::other)
        }
        Ok(_) => Err(io::Error::other("invalid alias file")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Edit {
    value: Option<Alias>,
    edit_id: Uuid,
    edit_scope: Option<String>,
    base_revision: u32,
    prior_edit: Option<Uuid>,
}

#[derive(Deserialize)]
struct Shared {
    value: Option<Alias>,
    revision: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Processed {
    edit_id: Uuid,
    conflict: bool,
}

#[derive(Default, Deserialize)]
struct Cloud {
    scope: Option<String>,
    #[serde(default)]
    items: BTreeMap<i64, Shared>,
    #[serde(default)]
    processed: BTreeMap<i64, Processed>,
}

fn sync_folder(root: &FilePath) -> PathBuf {
    root.join("shortcut-alias-sync")
}

fn read_json<T: serde::de::DeserializeOwned + Default>(path: PathBuf) -> io::Result<T> {
    match fs::read(path) {
        Ok(bytes) if bytes.len() <= 1024 * 1024 => {
            serde_json::from_slice(&bytes).map_err(io::Error::other)
        }
        Ok(_) => Err(io::Error::other("alias synchronization file too large")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(T::default()),
        Err(error) => Err(error),
    }
}

fn state(root: &FilePath, device: Uuid) -> io::Result<(BTreeMap<i64, Edit>, Cloud)> {
    let dir = sync_folder(root);
    Ok((
        read_json(dir.join(format!("{device}.edits.json")))?,
        read_json(dir.join(format!("{device}.cloud.json")))?,
    ))
}

fn pending(edit: &Edit, cloud: &Cloud, id: i64) -> bool {
    (edit.edit_scope.is_none() || edit.edit_scope == cloud.scope)
        && cloud
            .processed
            .get(&id)
            .is_none_or(|receipt| receipt.edit_id != edit.edit_id)
}

fn projected(
    root: &FilePath,
    device: Uuid,
    edits: &BTreeMap<i64, Edit>,
    cloud: &Cloud,
) -> io::Result<Vec<Alias>> {
    let mut entries: BTreeMap<_, _> = legacy(root, device)?
        .into_iter()
        .map(|entry| (entry.id, entry))
        .collect();
    for (id, row) in &cloud.items {
        entries.remove(id);
        if let Some(value) = row.value.as_ref().filter(|value| value.id == *id) {
            entries.insert(*id, value.clone());
        }
    }
    for (id, edit) in edits {
        if pending(edit, cloud, *id) || (cloud.scope.is_none() && edit.edit_scope.is_none()) {
            entries.remove(id);
            if let Some(value) = &edit.value {
                entries.insert(*id, value.clone());
            }
        }
    }
    Ok(entries.into_values().collect())
}

fn read(root: &FilePath, device: Uuid) -> io::Result<Vec<Alias>> {
    let (edits, cloud) = state(root, device)?;
    projected(root, device, &edits, &cloud)
}

fn apply(root: &FilePath, device: Uuid, change: Change) -> io::Result<Vec<Alias>> {
    let (mut edits, cloud) = state(root, device)?;
    let value = (change.alias.is_some() || !change.marks.is_empty()).then(|| Alias {
        id: change.id,
        name: change.name,
        alias: change.alias.unwrap_or_default(),
        marks: change.marks,
    });
    let mut entries = projected(root, device, &edits, &cloud)?;
    if change.expected.as_ref().is_some_and(|expected| {
        entries.iter().find(|entry| entry.id == change.id) != expected.value.as_ref()
    }) {
        return Err(io::Error::from(io::ErrorKind::AlreadyExists));
    }
    entries.retain(|entry| entry.id != change.id);
    if value.is_some() && entries.len() >= MAX_ALIASES {
        return Err(io::Error::from(io::ErrorKind::InvalidInput));
    }
    if !edits.contains_key(&change.id) && edits.len() >= 512 {
        return Err(io::Error::from(io::ErrorKind::InvalidInput));
    }
    let prior_edit = edits
        .get(&change.id)
        .filter(|edit| pending(edit, &cloud, change.id))
        .map(|edit| edit.edit_id);
    edits.insert(
        change.id,
        Edit {
            value,
            edit_id: Uuid::new_v4(),
            edit_scope: cloud.scope.clone(),
            base_revision: cloud.items.get(&change.id).map_or(0, |row| row.revision),
            prior_edit,
        },
    );
    let dir = sync_folder(root);
    fs::create_dir_all(&dir)?;
    views::write_json(&dir, &format!("{device}.edits.json"), &edits)?;
    projected(root, device, &edits, &cloud)
}

#[derive(Deserialize)]
pub(super) struct ReadOptions {
    #[serde(default)]
    shared: bool,
}

fn report(root: &FilePath, device: Uuid) -> io::Result<serde_json::Value> {
    let (edits, cloud) = state(root, device)?;
    let conflicts = edits
        .iter()
        .filter_map(|(id, edit)| {
            cloud
                .processed
                .get(id)
                .filter(|receipt| receipt.edit_id == edit.edit_id && receipt.conflict)
                .map(|_| *id)
        })
        .collect::<Vec<_>>();
    Ok(serde_json::json!({
        "aliases": projected(root, device, &edits, &cloud)?,
        "conflicts": conflicts,
        "pending": edits.iter().any(|(id, edit)| pending(edit, &cloud, *id)),
        "shared": cloud.scope.is_some(),
    }))
}
/// The names belong to one robot, so only the selected robot's can be read or written.
fn selected(app: &App, device: Uuid) -> Result<(), StatusCode> {
    match app.live.read().unwrap().selected_device() {
        None => Err(StatusCode::SERVICE_UNAVAILABLE),
        Some(id) if id == device => Ok(()),
        Some(_) => Err(StatusCode::CONFLICT),
    }
}

fn storage_error(error: io::Error) -> StatusCode {
    if error.kind() == io::ErrorKind::InvalidInput {
        StatusCode::UNPROCESSABLE_ENTITY
    } else if error.kind() == io::ErrorKind::AlreadyExists {
        StatusCode::CONFLICT
    } else {
        eprintln!(
            "Shortcut alias storage failed: {:?}, OS code {:?}",
            error.kind(),
            error.raw_os_error()
        );
        StatusCode::INTERNAL_SERVER_ERROR
    }
}

pub(super) async fn list(
    State(app): State<App>,
    Path(device): Path<Uuid>,
    Query(options): Query<ReadOptions>,
) -> Api<serde_json::Value> {
    let _gate = app.map_views.lock().unwrap();
    selected(&app, device)?;
    if options.shared {
        report(&app.data_dir, device)
    } else {
        read(&app.data_dir, device)
            .and_then(|entries| serde_json::to_value(entries).map_err(io::Error::other))
    }
    .map(Json)
    .map_err(storage_error)
}

pub(super) async fn change(
    State(app): State<App>,
    Path(device): Path<Uuid>,
    Json(change): Json<Change>,
) -> Api<Vec<Alias>> {
    if !valid(change.id, &change.name)
        || change
            .alias
            .as_deref()
            .is_some_and(|alias| !text(alias, MAX_ALIAS))
        || !marked(&change.marks)
    {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let _gate = app.map_views.lock().unwrap();
    selected(&app, device)?;
    apply(&app.data_dir, device, change)
        .map(Json)
        .map_err(storage_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_private_name_is_replaced_removed_and_kept_per_robot() {
        let root = std::env::temp_dir().join(format!("dreame-alias-{}", Uuid::new_v4()));
        let device = Uuid::new_v4();
        let set = |id, alias: Option<&str>| {
            apply(
                &root,
                device,
                Change {
                    id,
                    name: "Robot name".into(),
                    alias: alias.map(Into::into),
                    marks: Vec::new(),
                    expected: None,
                },
            )
            .unwrap()
        };
        assert!(read(&root, device).unwrap().is_empty());
        set(40, Some("Kitchen"));
        set(33, Some("Hall"));
        let entries = set(40, Some("Kitchen table"));
        assert_eq!(
            entries.iter().map(|entry| entry.id).collect::<Vec<_>>(),
            [33, 40]
        );
        assert_eq!(entries[1].alias, "Kitchen table");
        assert!(read(&root, Uuid::new_v4()).unwrap().is_empty());
        assert_eq!(set(33, None).len(), 1);
        assert_eq!(read(&root, device).unwrap()[0].id, 40);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn icons_are_kept_with_or_without_a_nickname() {
        let root = std::env::temp_dir().join(format!("dreame-alias-{}", Uuid::new_v4()));
        let device = Uuid::new_v4();
        let set = |body: serde_json::Value| {
            apply(&root, device, serde_json::from_value(body).unwrap()).unwrap()
        };
        let marks =
            serde_json::json!([{ "mode": "sweep", "passes": 1 }, { "mode": "mop", "passes": 2 }]);
        let entries = set(
            serde_json::json!({ "id": 32, "name": "Robot name", "alias": null, "marks": marks }),
        );
        assert_eq!(entries[0].alias, "");
        assert_eq!(
            serde_json::to_value(&read(&root, device).unwrap()[0].marks).unwrap(),
            marks
        );
        assert!(
            set(serde_json::json!({ "id": 32, "name": "Robot name", "alias": null, "marks": [] }))
                .is_empty()
        );
        // A nickname without icons is stored as before them.
        let plain = set(serde_json::json!({ "id": 32, "name": "Robot name", "alias": "Table" }));
        assert!(
            serde_json::to_value(&plain[0])
                .unwrap()
                .get("marks")
                .is_none()
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_icon_is_accepted_once_per_mode_with_one_to_three_passes() {
        let mark = |mode, passes| Mark { mode, passes };
        assert!(marked(&[mark(Mode::Sweep, 1), mark(Mode::SweepThenMop, 3)]));
        assert!(!marked(&[mark(Mode::Mop, 0)]));
        assert!(!marked(&[mark(Mode::Mop, 4)]));
        assert!(!marked(&[mark(Mode::Both, 1), mark(Mode::Both, 2)]));
    }

    #[test]
    fn a_cloud_tombstone_overrides_legacy_and_conflicts_retain_the_shared_value() {
        let root = std::env::temp_dir().join(format!("dreame-alias-{}", Uuid::new_v4()));
        let device = Uuid::new_v4();
        fs::create_dir_all(folder(&root)).unwrap();
        views::write_json(
            &folder(&root),
            &format!("{device}.json"),
            &serde_json::json!([
                {"id": 32, "name": "TRY", "alias": "Legacy"}
            ]),
        )
        .unwrap();
        fs::create_dir_all(sync_folder(&root)).unwrap();
        let cloud_file = format!("{device}.cloud.json");
        views::write_json(
            &sync_folder(&root),
            &cloud_file,
            &serde_json::json!({
                "scope": "home", "items": {"32": {"value": null, "revision": 2}}, "processed": {}
            }),
        )
        .unwrap();
        assert!(read(&root, device).unwrap().is_empty());
        let edit =
            serde_json::json!({"id":32,"name":"TRY","alias":"Local","expected":{"value":null}});
        assert_eq!(
            apply(&root, device, serde_json::from_value(edit).unwrap()).unwrap()[0].alias,
            "Local"
        );
        let (edits, _) = state(&root, device).unwrap();
        views::write_json(&sync_folder(&root), &cloud_file, &serde_json::json!({
            "scope":"home", "items":{"32":{"value":{"id":32,"name":"TRY","alias":"Remote"},"revision":3}},
            "processed":{"32":{"editId":edits[&32].edit_id,"conflict":true}}
        })).unwrap();
        assert_eq!(read(&root, device).unwrap()[0].alias, "Remote");
        assert_eq!(
            report(&root, device).unwrap()["conflicts"],
            serde_json::json!([32])
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_a_short_trimmed_name_without_control_characters_is_accepted() {
        assert!(text("אוכל ומטבח", MAX_ALIAS));
        for broken in ["", " padded", "padded ", "line\nbreak"] {
            assert!(!text(broken, MAX_ALIAS), "{broken:?}");
        }
        assert!(!text(&"a".repeat(MAX_ALIAS + 1), MAX_ALIAS));
        assert!(valid(26, "x"));
        assert!(!valid(0, "x"));
        assert!(!valid(1, ""));
    }
}
