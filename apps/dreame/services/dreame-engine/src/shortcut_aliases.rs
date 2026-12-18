//! Private names for the robot's own shortcuts. The robot keeps its names; these
//! live only in HomeHub's data folder, and reading or changing them sends nothing
//! to the robot.

use crate::{Api, App, views};
use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use std::{fs, io, path::Path as FilePath, path::PathBuf};
use uuid::Uuid;

const MAX_ALIASES: usize = 128;
const MAX_ALIAS: usize = 40;
const MAX_NAME: usize = 200;
const MAX_FILE: usize = 64 * 1024;

/// `name` is the robot's name when the alias was given. A shortcut that now
/// carries another name may be a different one that reused the number.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Alias {
    id: i64,
    name: String,
    alias: String,
}

/// An absent alias removes the private name.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Change {
    id: i64,
    name: String,
    alias: Option<String>,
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

fn read(root: &FilePath, device: Uuid) -> io::Result<Vec<Alias>> {
    match fs::read(folder(root).join(format!("{device}.json"))) {
        Ok(bytes) if bytes.len() <= MAX_FILE => {
            serde_json::from_slice(&bytes).map_err(io::Error::other)
        }
        Ok(_) => Err(io::Error::other("invalid alias file")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

fn apply(root: &FilePath, device: Uuid, change: Change) -> io::Result<Vec<Alias>> {
    let mut entries = read(root, device)?;
    entries.retain(|entry| entry.id != change.id);
    if let Some(alias) = change.alias {
        if entries.len() >= MAX_ALIASES {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        entries.push(Alias {
            id: change.id,
            name: change.name,
            alias,
        });
        entries.sort_by_key(|entry| entry.id);
    }
    let dir = folder(root);
    fs::create_dir_all(&dir)?;
    views::write_json(&dir, &format!("{device}.json"), &entries)?;
    Ok(entries)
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
    } else {
        eprintln!(
            "Shortcut alias storage failed: {:?}, OS code {:?}",
            error.kind(),
            error.raw_os_error()
        );
        StatusCode::INTERNAL_SERVER_ERROR
    }
}

pub(super) async fn list(State(app): State<App>, Path(device): Path<Uuid>) -> Api<Vec<Alias>> {
    let _gate = app.map_views.lock().unwrap();
    selected(&app, device)?;
    read(&app.data_dir, device).map(Json).map_err(storage_error)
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
