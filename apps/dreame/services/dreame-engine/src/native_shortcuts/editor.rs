//! Qualified native shortcut writes. No arbitrary vendor action endpoint.
use super::*;
use crate::fault::Intact;
use crate::{commands, drive, exclusion_run, manual_control};
use anyhow::{Context, ensure};
use serde::Deserialize;
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::PathBuf,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Stage {
    source: Option<usize>,
    rooms: Vec<Task>,
}

#[derive(Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Edit {
    Create {
        name: String,
        catalogue_revision: String,
        map_id: String,
        map_revision: String,
        stages: Vec<Stage>,
    },
    Content {
        id: u32,
        revision: String,
        map_id: String,
        map_revision: String,
        stages: Vec<Stage>,
    },
    Rename {
        id: u32,
        revision: String,
        map_id: String,
        map_revision: String,
        name: String,
    },
    Delete {
        id: u32,
        revision: String,
        map_id: String,
        map_revision: String,
    },
    Reconcile,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Intent {
    device: Uuid,
    id: u32,
    map_id: i64,
    name: String,
    create: bool,
    #[serde(default)]
    delete: bool,
    catalogue: Value,
    binding: Value,
    detail: Value,
}

fn path(app: &App, device: Uuid) -> PathBuf {
    app.data_dir
        .join(format!("native-shortcut-editor-{device}.intent"))
}

fn exists(path: &std::path::Path) -> bool {
    !matches!(fs::symlink_metadata(path), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
}

pub(crate) fn pending(app: &App, device: Uuid) -> bool {
    exists(&path(app, device))
        || ["rename", "content"].iter().any(|kind| {
            exists(
                &app.data_dir
                    .join(format!("native-shortcut-{kind}-{device}.intent")),
            )
        })
}

pub(super) fn catalogue_revision(raw: &Value) -> String {
    format!("{:x}", Sha256::digest(raw.to_string().as_bytes()))
}

fn name_ok(name: &str) -> bool {
    !name.trim().is_empty()
        && name.trim() == name
        && name.chars().count() <= 100
        && !name.chars().any(char::is_control)
}

fn ready(app: &App, device: Uuid) -> bool {
    !exclusion_run::blocked(&app.data_dir, device)
        && !drive::MotionRecord::blocked(&app.data_dir, device)
        && !drive::NavigationRecord::blocked(&app.data_dir, device)
        && app
            .journal
            .for_device(device)
            .is_ok_and(|rows| !rows.iter().any(|(_, row)| row.blocks_native_shortcut()))
}

// The browser sends typed settings and the source stage index, never raw
// vendor rows. Unchanged rooms retain their exact original encoding, even
// when a stage or room moves. Unknown/opaque rows cannot be edited lossily.
fn encode(stages: &[Stage], original: Option<&Value>) -> anyhow::Result<Value> {
    let decoded = original
        .map(|raw| tasks(raw).context("unsupported original tasks"))
        .transpose()?;
    let mut sources = HashSet::new();
    ensure!((1..=6).contains(&stages.len()), "invalid stage count");
    let mut encoded = Vec::new();
    for stage in stages {
        ensure!((1..=63).contains(&stage.rooms.len()), "invalid room count");
        let previous = if let Some(source) = stage.source {
            ensure!(sources.insert(source), "duplicate source stage");
            Some(
                decoded
                    .as_ref()
                    .and_then(|rows| rows.get(source))
                    .context("invalid source stage")?,
            )
        } else {
            None
        };
        if stage
            .rooms
            .iter()
            .any(|r| r.room_id == room_task::WHOLE_HOME)
        {
            ensure!(
                stage.rooms.len() == 1
                    && previous.is_some_and(
                        |old| old.len() == 1 && old[0].room_id == room_task::WHOLE_HOME
                    ),
                "whole-home targets require a matching original stage"
            );
        }
        let mut rooms = Vec::new();
        let mut unique = HashSet::new();
        for room in &stage.rooms {
            ensure!(unique.insert(room.room_id), "duplicate room");
            let unchanged = previous.and_then(|previous| {
                previous
                    .iter()
                    .enumerate()
                    .find(|(_, old)| old.room_id == room.room_id)
            });
            if let Some((old_index, old)) = unchanged
                && serde_json::to_value(old)? == serde_json::to_value(room)?
            {
                rooms.push(
                    original.context("missing source")?
                        [stage.source.context("missing source index")?][old_index]
                        .clone(),
                );
                continue;
            }
            let canonical = room_task::encode_room_stages(&[vec![room.clone()]])?;
            rooms.push(canonical[0][0].clone());
        }
        encoded.push(Value::Array(rooms));
    }
    Ok(Value::Array(encoded))
}

fn row_index(raw: &Value, id: u32) -> Option<usize> {
    let mut rows = raw
        .as_array()?
        .iter()
        .enumerate()
        .filter(|(_, row)| row["id"].as_u64() == Some(u64::from(id)));
    let (index, _) = rows.next()?;
    rows.next().is_none().then_some(index)
}

fn remove_row(raw: &mut Value, id: u32) -> Option<()> {
    let index = row_index(raw, id)?;
    raw.as_array_mut()?.remove(index);
    Some(())
}

fn matches(mut actual: ShortcutObservation, intent: &Intent) -> bool {
    let Ok(entries) = summaries(&actual.catalogue) else {
        return false;
    };
    if !entries
        .iter()
        .any(|row| row.id == intent.id && row.name == intent.name && row.activity == Activity::Idle)
        || floor_binding(&actual.binding, intent.id) != Some(intent.map_id)
        || actual.detail != intent.detail
    {
        return false;
    }
    let Some(binding) = row_index(&actual.binding, intent.id) else {
        return false;
    };
    if let Some(name) = actual.binding[binding].get("name")
        && name.as_str() != Some(STANDARD.encode(&intent.name).as_str())
    {
        return false;
    }
    if intent.create
        && (remove_row(&mut actual.catalogue, intent.id).is_none()
            || remove_row(&mut actual.binding, intent.id).is_none())
    {
        return false;
    }
    actual.catalogue == intent.catalogue && actual.binding == intent.binding
}

fn deletion_matches(catalogue: &Value, binding: &Value, intent: &Intent) -> bool {
    intent.delete && catalogue == &intent.catalogue && binding == &intent.binding
}

async fn verify_change(robot: &Robot, intent: &Intent) -> anyhow::Result<bool> {
    if !intent.delete {
        return Ok(matches(
            stable_observation(robot, required_catalogue(robot).await?, intent.id).await?,
            intent,
        ));
    }
    // A missing item detail could be a failed read. Require two complete
    // observations with only the selected catalogue and binding rows removed.
    for _ in 0..2 {
        let (catalogue, binding) = tokio::try_join!(required_catalogue(robot), query(robot, None))?;
        if !deletion_matches(&catalogue, &binding, intent) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn targets_available(stages: &[Stage], map: &dreame_map::Map) -> bool {
    stages.iter().flat_map(|stage| &stage.rooms).all(|task| {
        task.room_id == room_task::WHOLE_HOME
            || task
                .room_number()
                .and_then(|id| map.rooms.get(&id))
                .is_some_and(|room| !room.hidden)
    })
}

async fn plan(robot: &Robot, device: Uuid, edit: Edit) -> anyhow::Result<(Intent, Value)> {
    let initial = required_catalogue(robot).await?;
    let entries = summaries(&initial)?;
    ensure!(
        entries.iter().all(|row| row.activity == Activity::Idle),
        "shortcut activity"
    );
    let delete = matches!(edit, Edit::Delete { .. });
    let (id, revision, map_id, map_revision, name, stages, create) = match edit {
        Edit::Create {
            name,
            catalogue_revision: revision,
            map_id,
            map_revision,
            stages,
        } => {
            ensure!(
                catalogue_revision(&initial) == revision && entries.len() < 10,
                "catalogue changed or full"
            );
            let id = (32..=128)
                .find(|id| entries.iter().all(|row| row.id != *id))
                .context("no free ID")?;
            (
                id,
                String::new(),
                map_id,
                map_revision,
                Some(name),
                Some(stages),
                true,
            )
        }
        Edit::Content {
            id,
            revision,
            map_id,
            map_revision,
            stages,
        } => (
            id,
            revision,
            map_id,
            map_revision,
            None,
            Some(stages),
            false,
        ),
        Edit::Rename {
            id,
            revision,
            map_id,
            map_revision,
            name,
        } => (id, revision, map_id, map_revision, Some(name), None, false),
        Edit::Delete {
            id,
            revision,
            map_id,
            map_revision,
        } => (id, revision, map_id, map_revision, None, None, false),
        Edit::Reconcile => anyhow::bail!("not a write"),
    };
    ensure!((26..=128).contains(&id), "unqualified ID");
    let floor = map_id.parse::<i64>()?;
    ensure!(floor > 0 && floor.to_string() == map_id, "invalid map ID");
    let map = maps::read_target(robot, floor, &map_revision).await?;
    let (mut observation, original_name) = if create {
        let binding = query(robot, None).await?;
        ensure!(
            binding.as_array().is_some_and(|rows| rows
                .iter()
                .all(|row| row["id"].as_u64() != Some(u64::from(id)))),
            "ID already bound"
        );
        ensure!(
            binding == query(robot, None).await? && initial == required_catalogue(robot).await?,
            "catalogue changed"
        );
        (
            ShortcutObservation {
                catalogue: initial,
                binding,
                detail: json!([]),
            },
            String::new(),
        )
    } else {
        let entry = entries
            .into_iter()
            .find(|row| row.id == id)
            .context("shortcut missing")?;
        let original_name = entry.name.clone();
        let observation = stable_observation(robot, initial, id).await?;
        let detail = detail_view(true, entry, &observation.binding, &observation.detail);
        ensure!(
            detail.revision == revision && floor_binding(&observation.binding, id) == Some(floor),
            "shortcut changed"
        );
        (observation, original_name)
    };
    let name = name.unwrap_or(original_name);
    ensure!(name_ok(&name), "invalid shortcut name");
    let params = if delete {
        // Dreamehome's L20 plugin sends EDIT_COMMAND with type 4 for deletion.
        remove_row(&mut observation.catalogue, id).context("missing catalogue row")?;
        remove_row(&mut observation.binding, id).context("missing binding row")?;
        observation.detail = Value::Null;
        json!({"id": id, "type": 4})
    } else if let Some(stages) = stages {
        let raw = encode(&stages, (!create).then_some(&observation.detail))?;
        ensure!(targets_available(&stages, &map), "room changed");
        observation.detail = raw;
        if create {
            json!({"id":id,"mapId":floor,"type":1,"name":STANDARD.encode(&name),"tasks":observation.detail})
        } else {
            json!({"id":id,"mapId":floor,"type":2,"tasks":observation.detail})
        }
    } else {
        let index = row_index(&observation.catalogue, id).context("missing catalogue row")?;
        observation.catalogue[index]["name"] = json!(STANDARD.encode(&name));
        let index = row_index(&observation.binding, id).context("missing binding row")?;
        if observation.binding[index].get("name").is_some() {
            observation.binding[index]["name"] = json!(STANDARD.encode(&name));
        }
        json!({"id":id,"type":3,"name":STANDARD.encode(&name)})
    };
    Ok((
        Intent {
            device,
            id,
            map_id: floor,
            name,
            create,
            delete,
            catalogue: observation.catalogue,
            binding: observation.binding,
            detail: observation.detail,
        },
        params,
    ))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResultView {
    status: &'static str,
    id: u32,
    deleted: bool,
}

pub(crate) async fn save(
    State(app): State<App>,
    Path(device): Path<Uuid>,
    Json(edit): Json<Edit>,
) -> Api<ResultView> {
    let (robot, epoch) = robot_context(&app)?;
    check_device(&app.live.read().intact(), device, epoch)?;
    if !editor_supported(&robot) {
        return Err(StatusCode::FORBIDDEN);
    }
    let stop = app.stop.subscribe();
    let reconcile = matches!(edit, Edit::Reconcile);
    let armed = exclusion_run::coordination_armed(&app.data_dir, device);
    let request = Uuid::new_v4();
    let permit = if armed && !reconcile {
        match app
            .manual_control
            .request(
                &app,
                manual_control::Admission {
                    epoch,
                    device,
                    request,
                    action: None,
                },
                "nativeShortcutEdit",
                Duration::from_secs(5),
            )
            .await?
        {
            manual_control::DecisionResult::Manual(permit) => Some(*permit),
            _ => return Err(StatusCode::CONFLICT),
        }
    } else {
        None
    };
    // Like the regular command API, finish verification even when the tab
    // disconnects. The durable intent is still authoritative after a restart.
    tokio::spawn(async move {
        let result = save_inner(&app, &robot, device, epoch, edit, stop, permit.as_ref()).await;
        if let Some(permit) = permit.as_ref() {
            app.manual_control.finish(device, request, permit);
        }
        result
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
}

async fn save_inner(
    app: &App,
    robot: &Robot,
    device: Uuid,
    epoch: u64,
    edit: Edit,
    mut stop: tokio::sync::watch::Receiver<u64>,
    permit: Option<&manual_control::Permit>,
) -> Api<ResultView> {
    let _gate = tokio::time::timeout(Duration::from_secs(2), app.commands.lock())
        .await
        .map_err(|_| StatusCode::CONFLICT)?;
    check_device(&app.live.read().intact(), device, epoch)?;
    let path = path(app, device);
    let intent = if matches!(edit, Edit::Reconcile) {
        let mut bytes = Vec::new();
        if !fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file()) {
            return Err(StatusCode::CONFLICT);
        }
        fs::File::open(&path)
            .and_then(|file| {
                file.take((3 * MAX_PAYLOAD + 4097) as u64)
                    .read_to_end(&mut bytes)
            })
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let intent: Intent = serde_json::from_slice(&bytes).map_err(|_| StatusCode::CONFLICT)?;
        if intent.device != device || bytes.len() > 3 * MAX_PAYLOAD + 4096 {
            return Err(StatusCode::CONFLICT);
        }
        intent
    } else {
        let authority = || -> bool {
            match permit {
                Some(permit) => {
                    permit.hold.is_none()
                        && exclusion_run::coordination_bound(&app.data_dir, device)
                        && permit.check().is_ok()
                }
                None => !exclusion_run::coordination_armed(&app.data_dir, device),
            }
        };
        if pending(app, device) || !ready(app, device) || !authority() {
            return Err(StatusCode::CONFLICT);
        }
        let deadline = (tokio::time::Instant::now() + Duration::from_secs(18)).min(permit.map_or(
            tokio::time::Instant::now() + Duration::from_secs(18),
            |permit| permit.deadline().into(),
        ));
        let (intent, params) = tokio::select! {
            biased;
            _ = stop.changed() => return Err(StatusCode::CONFLICT),
            result = tokio::time::timeout_at(deadline, async {
                let result = plan(robot, device, edit).await?;
                ensure!(commands::shortcut_qualification_ready(robot).await?, "robot busy");
                Ok::<_, anyhow::Error>(result)
            }) => result.map_err(|_| StatusCode::GATEWAY_TIMEOUT)?.map_err(|_| StatusCode::CONFLICT)?,
        };
        check_device(&app.live.read().intact(), device, epoch)?;
        if stop.has_changed().unwrap_or(true)
            || !ready(app, device)
            || !authority()
            || deadline.saturating_duration_since(tokio::time::Instant::now())
                < Duration::from_secs(2)
        {
            return Err(StatusCode::CONFLICT);
        }
        let bytes = serde_json::to_vec(&intent).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        if bytes.len() > 3 * MAX_PAYLOAD + 4096 {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&path)
            .and_then(|mut file| {
                file.write_all(&bytes)?;
                file.sync_all()
            })
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        if stop.has_changed().unwrap_or(true)
            || !authority()
            || check_device(&app.live.read().intact(), device, epoch).is_err()
            || tokio::time::Instant::now() >= deadline
        {
            // The vendor call has not been made. Only this known-not-sent
            // path may remove the intent without readback.
            fs::remove_file(&path).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
            return Err(StatusCode::CONFLICT);
        }
        if let Some(permit) = permit {
            permit.track_transport();
        }
        let dispatch_deadline = if permit.is_some() {
            deadline
        } else {
            tokio::time::Instant::now() + Duration::from_secs(8)
        };
        let _reply = tokio::time::timeout_at(
            dispatch_deadline,
            shortcut_action(robot, "EDIT_COMMAND", params),
        )
        .await;
        // No transport response alone proves the saved contents. The exact
        // readback below is required even after a positive acknowledgement.
        intent
    };
    let observed = tokio::select! {
        biased;
        _ = stop.changed() => false,
        result = tokio::time::timeout(Duration::from_secs(12), verify_change(robot, &intent))
            => result.is_ok_and(|result| result.is_ok_and(|verified| verified)),
    };
    let verified = observed
        && check_device(&app.live.read().intact(), device, epoch).is_ok()
        && fs::remove_file(&path).is_ok();
    if verified && let Some(permit) = permit {
        permit.mark_settled();
    }
    Ok(Json(ResultView {
        status: if verified { "verified" } else { "pending" },
        id: intent.id,
        deleted: verified && intent.delete,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whole_home_edits_preserve_the_vendor_target_and_require_its_source() {
        let raw = json!([[[-1, 2, 32, 1, 2, 1]]]);
        let mut stages = [Stage {
            source: Some(0),
            rooms: tasks(&raw).unwrap().remove(0),
        }];
        stages[0].rooms[0].passes = 2;
        assert_eq!(
            encode(&stages, Some(&raw)).unwrap(),
            json!([[[-1, 2, 32, 2, 2, 1]]])
        );
        assert!(encode(&stages, Some(&json!([[[1, 2, 32, 1, 2, 1]]]))).is_err());
        stages[0].source = None;
        assert!(encode(&stages, None).is_err());
        assert!(tasks(&json!([[[-1, 2, 32, 1, 2, 1], [1, 2, 32, 1, 2, 1]]])).is_none());
        assert!(tasks(&json!([[[-2, 2, 32, 1, 2, 1]]])).is_none());
    }

    #[test]
    fn a_delete_only_verifies_with_every_other_row_preserved() {
        let mut catalogue = json!([{"id":32,"name":"A"},{"id":33,"name":"B"}]);
        let mut binding = json!([{"id":32,"mapId":1},{"id":33,"mapId":1}]);
        let previous = catalogue.clone();
        remove_row(&mut catalogue, 32).unwrap();
        remove_row(&mut binding, 32).unwrap();
        let intent = Intent {
            device: Uuid::nil(),
            id: 32,
            map_id: 1,
            name: "A".into(),
            create: false,
            delete: true,
            catalogue: catalogue.clone(),
            binding: binding.clone(),
            detail: Value::Null,
        };
        assert!(deletion_matches(&catalogue, &binding, &intent));
        assert!(!deletion_matches(&previous, &binding, &intent));
        assert!(!deletion_matches(&catalogue, &json!([]), &intent));
    }

    #[test]
    fn preserves_unchanged_vendor_rows_when_reordering() {
        let raw = json!([[[1, 1, 3, 1, 1, 33]], [[2, 1, 3, 1, 0, 33]]]);
        let mut decoded = tasks(&raw).unwrap();
        let stages = vec![
            Stage {
                source: Some(1),
                rooms: decoded.pop().unwrap(),
            },
            Stage {
                source: Some(0),
                rooms: decoded.pop().unwrap(),
            },
        ];
        assert_eq!(
            encode(&stages, Some(&raw)).unwrap(),
            json!([[[2, 1, 3, 1, 0, 33]], [[1, 1, 3, 1, 1, 33]]])
        );
        assert!(encode(&stages, None).is_err());
    }
    #[test]
    fn create_readback_requires_exact_rows_and_binding() {
        let intent = Intent {
            device: Uuid::nil(),
            id: 32,
            map_id: 7,
            name: "Test".into(),
            create: true,
            delete: false,
            catalogue: json!([]),
            binding: json!([]),
            detail: json!([[[1, 1, 3, 1, 0, 33]]]),
        };
        let observed = || ShortcutObservation {
            catalogue: json!([{"id":32,"name":STANDARD.encode("Test")}]),
            binding: json!([{"id":32,"mapId":7}]),
            detail: intent.detail.clone(),
        };
        assert!(matches(observed(), &intent));
        let mut wrong = observed();
        wrong.detail[0][0][3] = json!(2);
        assert!(!matches(wrong, &intent));
    }
}
