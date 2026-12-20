//! The home's default robot: the robot a browser opens when neither its tab
//! nor the browser has chosen one. It is a display preference shared by the
//! home's computers. Choosing it sends nothing to a robot, does not change the
//! robot this computer shows and grants no permission.
//!
//! `default-device.json` holds this computer's latest choice and is written
//! only here. `default-device-cloud.json` is the home's choice as Platform last
//! read it from the cluster, with whether the cluster processed the local
//! choice, and is written only by Platform. A local choice is shown until the
//! cluster has processed it; after that the home's choice is shown.

use crate::{Api, App};
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use uuid::Uuid;

/// Each change reads the current choice and writes the next one as one step.
static WRITES: Mutex<()> = Mutex::new(());

#[derive(Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Local {
    device: Option<Uuid>,
    edit_id: Uuid,
    /// The cluster this choice was made against; none before one was known.
    edit_scope: Option<String>,
    base_revision: u32,
    /// This computer's previous choice when the cluster had not yet confirmed it.
    prior_edit: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Cloud {
    format: u8,
    scope: String,
    value: Option<Shared>,
    processed: Option<Processed>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Shared {
    device: Option<Uuid>,
    revision: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Processed {
    edit_id: Uuid,
    conflict: bool,
}

#[derive(Debug, PartialEq)]
struct Current {
    device: Option<Uuid>,
    /// The cluster rejected this computer's latest choice: another computer
    /// changed the default first, and its choice is shown instead.
    conflict: bool,
}

fn local_file(data_dir: &Path) -> PathBuf {
    data_dir.join("default-device.json")
}

// A file that cannot be read is treated as absent: the default only decides
// which robot a browser opens first, and a later choice replaces the file.
fn read_local(data_dir: &Path) -> Option<Local> {
    serde_json::from_slice(&std::fs::read(local_file(data_dir)).ok()?).ok()
}

fn read_cloud(data_dir: &Path) -> Option<Cloud> {
    let cloud: Cloud =
        serde_json::from_slice(&std::fs::read(data_dir.join("default-device-cloud.json")).ok()?)
            .ok()?;
    let valid = cloud.format == 1 && cloud.value.as_ref().is_none_or(|value| value.revision > 0);
    valid.then_some(cloud)
}

/// The local choice the cluster has not processed yet, if any.
fn pending<'a>(local: Option<&'a Local>, cloud: Option<&Cloud>) -> Option<&'a Local> {
    local.filter(|local| {
        let scope = cloud.map(|cloud| &cloud.scope);
        (local.edit_scope.is_none() || local.edit_scope.as_ref() == scope)
            && cloud
                .and_then(|cloud| cloud.processed.as_ref())
                .is_none_or(|processed| processed.edit_id != local.edit_id)
    })
}

fn displayed(local: Option<&Local>, cloud: Option<&Cloud>) -> Current {
    let shared = cloud.and_then(|cloud| cloud.value.as_ref());
    let device = match (pending(local, cloud), shared) {
        (None, Some(shared)) => shared.device,
        _ => local.and_then(|local| local.device),
    };
    let conflict = local.is_some_and(|local| {
        cloud
            .and_then(|cloud| cloud.processed.as_ref())
            .is_some_and(|processed| processed.edit_id == local.edit_id && processed.conflict)
    });
    Current { device, conflict }
}

fn public(current: &Current) -> Value {
    json!({ "id": current.device, "conflict": current.conflict })
}

/// The home's default robot as the session reports it.
pub(super) fn current(data_dir: &Path) -> Value {
    public(&displayed(
        read_local(data_dir).as_ref(),
        read_cloud(data_dir).as_ref(),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Choice {
    id: Option<Uuid>,
    /// The default the page showed; a different current default is a conflict.
    expected: Option<Uuid>,
}

pub(super) async fn change(State(app): State<App>, Json(choice): Json<Choice>) -> Api<Value> {
    if let Some(id) = choice.id {
        let account = tokio::time::timeout(Duration::from_secs(2), app.account.lock())
            .await
            .map_err(|_| StatusCode::CONFLICT)?;
        if !account.devices.iter().any(|(device, _)| *device == id) {
            return Err(StatusCode::NOT_FOUND);
        }
    }
    let data_dir = app.data_dir.clone();
    tokio::task::spawn_blocking(move || save(&data_dir, choice))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
}

fn save(data_dir: &Path, choice: Choice) -> Api<Value> {
    let _writes = WRITES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let local = read_local(data_dir);
    let cloud = read_cloud(data_dir);
    let current = displayed(local.as_ref(), cloud.as_ref());
    if current.device != choice.expected {
        return Err(StatusCode::CONFLICT);
    }
    if current.device == choice.id {
        return Ok(Json(public(&current)));
    }
    let next = Local {
        device: choice.id,
        edit_id: Uuid::new_v4(),
        edit_scope: cloud.as_ref().map(|cloud| cloud.scope.clone()),
        base_revision: cloud
            .as_ref()
            .and_then(|cloud| cloud.value.as_ref())
            .map_or(0, |shared| shared.revision),
        prior_edit: pending(local.as_ref(), cloud.as_ref()).map(|local| local.edit_id),
    };
    write_local(data_dir, &next).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(public(&displayed(Some(&next), cloud.as_ref()))))
}

fn write_local(data_dir: &Path, next: &Local) -> std::io::Result<()> {
    std::fs::create_dir_all(data_dir)?;
    let draft = data_dir.join(format!("default-device-{}.pending", Uuid::new_v4()));
    let result = serde_json::to_vec(next)
        .map_err(std::io::Error::other)
        .and_then(|bytes| std::fs::write(&draft, bytes))
        .and_then(|()| std::fs::rename(&draft, local_file(data_dir)));
    if result.is_err() {
        let _ = std::fs::remove_file(draft);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> PathBuf {
        let path = std::env::temp_dir().join(format!("dreame-default-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn choose(dir: &Path, id: Option<Uuid>, expected: Option<Uuid>) -> Result<Value, StatusCode> {
        save(dir, Choice { id, expected }).map(|Json(value)| value)
    }

    // The projection exactly as Platform's syncDreameDefaultDevice writes it.
    fn project(dir: &Path, value: Value, processed: Value) {
        let scope = r#"["https://project.supabase.co","home"]"#;
        let cloud = json!({ "format": 1, "scope": scope, "value": value, "processed": processed });
        std::fs::write(dir.join("default-device-cloud.json"), cloud.to_string()).unwrap();
    }

    fn local(dir: &Path) -> Value {
        serde_json::from_slice(&std::fs::read(local_file(dir)).unwrap()).unwrap()
    }

    #[test]
    fn a_choice_waits_for_the_cluster_and_then_follows_the_home() {
        let dir = folder();
        let (first, second, third) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        assert_eq!(current(&dir), json!({ "id": null, "conflict": false }));
        // Before any cluster is known the choice is local and scoped to none.
        assert_eq!(
            choose(&dir, Some(first), None).unwrap(),
            json!({ "id": first, "conflict": false })
        );
        let made = local(&dir);
        assert_eq!(made["editScope"], Value::Null);
        assert_eq!(made["baseRevision"], 0);
        assert_eq!(made["priorEdit"], Value::Null);
        assert_eq!(made.as_object().unwrap().len(), 5);
        // The home's older choice does not hide a choice still on its way.
        project(
            &dir,
            json!({ "device": second, "revision": 4 }),
            Value::Null,
        );
        assert_eq!(current(&dir)["id"], json!(first));
        let edit = made["editId"].clone();
        // A second choice before the receipt names the first as its own.
        assert_eq!(
            choose(&dir, Some(third), Some(first)).unwrap()["id"],
            json!(third)
        );
        let replaced = local(&dir);
        assert_eq!(replaced["priorEdit"], edit);
        assert_eq!(replaced["baseRevision"], 4);
        assert_eq!(
            replaced["editScope"],
            json!(r#"["https://project.supabase.co","home"]"#)
        );
        // Processed: the home's choice is shown, and a lost race says so.
        project(
            &dir,
            json!({ "device": second, "revision": 5 }),
            json!({ "editId": replaced["editId"], "conflict": true }),
        );
        assert_eq!(current(&dir), json!({ "id": second, "conflict": true }));
        assert_eq!(
            choose(&dir, Some(first), Some(third)),
            Err(StatusCode::CONFLICT)
        );
        assert_eq!(
            choose(&dir, None, Some(second)).unwrap(),
            json!({ "id": null, "conflict": false })
        );
        assert_eq!(local(&dir)["priorEdit"], Value::Null);
        assert_eq!(local(&dir)["baseRevision"], 5);
        project(
            &dir,
            json!({ "device": null, "revision": 6 }),
            json!({ "editId": local(&dir)["editId"], "conflict": false }),
        );
        assert_eq!(current(&dir), json!({ "id": null, "conflict": false }));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_choice_made_for_another_cluster_does_not_hide_this_homes_choice() {
        let dir = folder();
        let (mine, home) = (Uuid::new_v4(), Uuid::new_v4());
        let stale = Local {
            device: Some(mine),
            edit_id: Uuid::new_v4(),
            edit_scope: Some(r#"["https://old.supabase.co","home"]"#.into()),
            base_revision: 2,
            prior_edit: None,
        };
        write_local(&dir, &stale).unwrap();
        assert_eq!(current(&dir)["id"], json!(mine));
        project(&dir, json!({ "device": home, "revision": 1 }), Value::Null);
        assert_eq!(current(&dir), json!({ "id": home, "conflict": false }));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn unreadable_or_unknown_files_are_ignored() {
        let dir = folder();
        let robot = Uuid::new_v4();
        std::fs::write(local_file(&dir), b"{").unwrap();
        project(&dir, json!({ "device": robot, "revision": 0 }), Value::Null);
        assert_eq!(current(&dir)["id"], Value::Null);
        std::fs::write(
            dir.join("default-device-cloud.json"),
            json!({ "format": 2, "scope": "", "value": null, "processed": null }).to_string(),
        )
        .unwrap();
        assert_eq!(current(&dir)["id"], Value::Null);
        assert_eq!(choose(&dir, Some(robot), None).unwrap()["id"], json!(robot));
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            2,
            "no draft is left behind"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}
