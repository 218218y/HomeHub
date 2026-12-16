use super::room_task::encode_room_stages;
use super::*;
use crate::{account, commands, lock_data_store};
use anyhow::{Context, ensure};
use serde::Deserialize;
use std::fs::{OpenOptions, read, remove_file};
use std::io::Write;
use std::path::{Path, PathBuf};

const TEMPLATE: &str = "HH-RESEARCH";
const DISPOSABLE: &str = "HH-RESEARCH-CODE";
const TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
enum Change {
    Create,
    Edit,
    ProbeRoomSettings,
    RestoreRoomSettings,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Intent {
    device: Uuid,
    id: u32,
    map_id: i64,
    change: Change,
    catalogue: Value,
    bindings: Value,
}

fn room_tasks(change: Change) -> anyhow::Result<Value> {
    Ok(match change {
        Change::Create => json!([[[6, 1, 3, 1, 0, 33]]]),
        Change::Edit | Change::RestoreRoomSettings => {
            json!([[[1, 1, 3, 1, 0, 33]], [[6, 1, 3, 1, 0, 33]]])
        }
        Change::ProbeRoomSettings => {
            let stages: Vec<Vec<Task>> = serde_json::from_value(json!([
                [
                    {"roomId":6,"mode":"sweep","passes":3,"suction":"quiet"},
                    {"roomId":1,"mode":"sweep","passes":2,"suction":"strong"}
                ],
                [
                    {"roomId":1,"mode":"mop","passes":2,"suction":"standard","wetness":1,"route":"intensive"},
                    {"roomId":6,"mode":"mop","passes":1,"suction":"standard","wetness":32,"route":"slow"}
                ],
                [{"roomId":6,"mode":"both","passes":2,"suction":"turbo","wetness":22}],
                [{"roomId":1,"mode":"sweepThenMop","passes":1,"suction":"standard","wetness":16}]
            ]))?;
            encode_room_stages(&stages)?
        }
    })
}

impl Intent {
    fn params(&self) -> anyhow::Result<Value> {
        let creating = matches!(self.change, Change::Create);
        let mut params = json!({
            "id": self.id, "mapId": self.map_id, "tasks": room_tasks(self.change)?,
            "type": if creating { 1 } else { 2 },
        });
        if creating {
            params["name"] = json!(STANDARD.encode(DISPOSABLE));
        }
        Ok(params)
    }

    fn matches(&self, after: ShortcutObservation) -> anyhow::Result<bool> {
        let entries = summaries(&after.catalogue)?;
        if entries.iter().filter(|row| row.name == DISPOSABLE).count() != 1
            || !entries.iter().any(|row| {
                row.id == self.id && row.name == DISPOSABLE && row.activity == Activity::Idle
            })
            || floor_binding(&after.binding, self.id) != Some(self.map_id)
            || after.detail != room_tasks(self.change)?
        {
            return Ok(false);
        }
        let (catalogue, bindings) = match self.change {
            Change::Create => {
                let catalogue = without_row(after.catalogue, self.id)?;
                let bindings = without_row(after.binding, self.id)?;
                (catalogue, bindings)
            }
            _ => (after.catalogue, after.binding),
        };
        Ok(catalogue == self.catalogue && bindings == self.bindings)
    }
}

fn without_row(mut list: Value, id: u32) -> anyhow::Result<Value> {
    list.as_array_mut()
        .context("expected a shortcut list")?
        .retain(|row| row["id"].as_u64() != Some(u64::from(id)));
    Ok(list)
}

fn select_id(entries: &[Shortcut]) -> anyhow::Result<u32> {
    ensure!(entries.len() < 10, "the app shortcut limit was reached");
    (32..=128)
        .find(|id| entries.iter().all(|row| row.id != *id))
        .context("no qualified shortcut ID is free")
}

fn persist(path: &Path, intent: &Intent) -> anyhow::Result<()> {
    let bytes = serde_json::to_vec(intent)?;
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(&bytes)?;
    Ok(file.sync_all()?)
}

async fn plan(
    robot: &Robot,
    device: Uuid,
    change: Change,
    map_revision: &str,
) -> anyhow::Result<Intent> {
    let template = rename_qualification::observe(robot, 33).await?;
    let entries = summaries(&template.catalogue)?;
    ensure!(
        entries.iter().filter(|row| row.name == TEMPLATE).count() == 1
            && entries
                .iter()
                .any(|row| row.id == 33 && row.name == TEMPLATE)
            && entries.iter().all(|row| row.activity == Activity::Idle)
            && template.detail == room_tasks(Change::Create)?,
        "the template is missing, changed or busy"
    );
    let map_id = floor_binding(&template.binding, 33).context("template has no map binding")?;
    let map = maps::read_target(robot, map_id, map_revision).await?;
    ensure!(
        [1, 6]
            .iter()
            .all(|id| map.rooms.get(id).is_some_and(|room| !room.hidden)),
        "a recorded test room is unavailable"
    );
    let mut disposable = entries.iter().filter(|row| row.name == DISPOSABLE);
    let predecessor = match change {
        Change::Create => None,
        Change::Edit => Some(Change::Create),
        Change::ProbeRoomSettings => Some(Change::Edit),
        Change::RestoreRoomSettings => Some(Change::ProbeRoomSettings),
    };
    let (id, current) = match predecessor {
        None => {
            ensure!(
                disposable.next().is_none(),
                "the code test shortcut already exists"
            );
            let id = select_id(&entries)?;
            ensure!(
                template
                    .binding
                    .as_array()
                    .context("expected a binding list")?
                    .iter()
                    .all(|row| row["id"].as_u64() != Some(u64::from(id))),
                "the free catalogue ID still has a map binding"
            );
            (id, template)
        }
        Some(predecessor) => {
            let id = disposable
                .next()
                .context("the code test shortcut does not exist")?
                .id;
            ensure!(
                id >= 32 && disposable.next().is_none(),
                "the code test shortcut is ambiguous"
            );
            let target = rename_qualification::observe(robot, id).await?;
            ensure!(
                target.catalogue == template.catalogue
                    && target.binding == template.binding
                    && target.detail == room_tasks(predecessor)?
                    && floor_binding(&target.binding, id) == Some(map_id),
                "the code test shortcut changed"
            );
            (id, target)
        }
    };
    Ok(Intent {
        device,
        id,
        map_id,
        change,
        catalogue: current.catalogue,
        bindings: current.binding,
    })
}

#[tokio::test]
#[ignore = "local writes to the dedicated L20 shortcut test fixture; requires exclusive ownership"]
async fn hardware_research_content() -> anyhow::Result<()> {
    let operation = std::env::var("DREAME_SHORTCUT_CONTENT_QUALIFICATION")?;
    let change = match operation.as_str() {
        "create-disposable" => Some(Change::Create),
        "edit-disposable" => Some(Change::Edit),
        "probe-room-settings" => Some(Change::ProbeRoomSettings),
        "restore-room-settings" => Some(Change::RestoreRoomSettings),
        "reconcile-only" => None,
        _ => anyhow::bail!("select a disposable content experiment"),
    };
    let directory = PathBuf::from(
        std::env::var_os("DREAME_SHORTCUT_QUALIFICATION_DATA")
            .context("an absolute qualification data directory is required")?,
    );
    ensure!(
        directory.is_absolute() && directory.join("session.dpapi").is_file(),
        "use the selected device's existing data directory"
    );
    let _lock = lock_data_store(&directory)?;
    let (device, robot) =
        tokio::time::timeout(TIMEOUT, account::qualification_robot(&directory, MODEL))
            .await?
            .map_err(|_| anyhow::anyhow!("selected research device unavailable"))?;
    ensure!(
        known_model(&robot),
        "qualification requires the pinned research firmware"
    );
    let path = directory.join(format!("native-shortcut-content-{device}.intent"));
    let (intent, ack) = if let Some(change) = change {
        rename_qualification::check_write_interlocks(&directory, device)?;
        ensure!(
            !directory
                .join(format!("native-shortcut-rename-{device}.intent"))
                .exists(),
            "a previous rename requires reconciliation"
        );
        ensure!(
            !path.exists(),
            "a previous content write requires reconciliation"
        );
        let revision = std::env::var("DREAME_SHORTCUT_RESEARCH_MAP_REVISION")?;
        let intent =
            tokio::time::timeout(TIMEOUT, plan(&robot, device, change, &revision)).await??;
        ensure!(
            tokio::time::timeout(TIMEOUT, commands::shortcut_qualification_ready(&robot))
                .await
                .is_ok_and(|result| result.is_ok_and(|ready| ready)),
            "the device is not confirmed ready"
        );
        let params = intent.params()?;
        persist(&path, &intent)?;
        let reply =
            tokio::time::timeout(TIMEOUT, shortcut_action(&robot, "EDIT_COMMAND", params)).await;
        let accepted = reply.is_ok_and(|result| {
            result.is_ok_and(|reply| rename_qualification::acknowledged(&reply))
        });
        (intent, Some(accepted))
    } else {
        ensure!(
            path.symlink_metadata()?.is_file()
                && path.metadata()?.len() <= (2 * MAX_PAYLOAD + 1024) as u64,
            "invalid qualification intent"
        );
        let intent: Intent = serde_json::from_slice(&read(&path)?)?;
        ensure!(
            intent.device == device && (32..=128).contains(&intent.id),
            "pending intent belongs to another device"
        );
        (intent, None)
    };
    let mut verified = false;
    for attempt in 0..3 {
        if rename_qualification::observe(&robot, intent.id)
            .await
            .is_ok_and(|after| intent.matches(after).unwrap_or(false))
        {
            verified = true;
            break;
        }
        if attempt < 2 {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
    println!(
        "{}",
        json!({"operation": intent.change, "id": intent.id, "mapId": intent.map_id,
        "acknowledged": ack, "exactReadback": verified})
    );
    ensure!(
        verified,
        "content write unresolved; run read-only reconciliation"
    );
    remove_file(path)?;
    Ok(())
}

#[test]
fn official_create_and_edit_payloads_and_id_selection() {
    let empty = || json!([]);
    let mut intent = Intent {
        device: Uuid::nil(),
        id: 34,
        map_id: 5,
        change: Change::Create,
        catalogue: empty(),
        bindings: empty(),
    };
    assert_eq!(
        intent.params().unwrap(),
        json!({"id":34,"mapId":5,"type":1,
        "name":STANDARD.encode(DISPOSABLE),"tasks":[[[6,1,3,1,0,33]]]})
    );
    intent.change = Change::Edit;
    assert_eq!(
        intent.params().unwrap(),
        json!({"id":34,"mapId":5,"type":2,
        "tasks":[[[1,1,3,1,0,33]],[[6,1,3,1,0,33]]]})
    );
    let catalogue = json!([{"id":34,"name":STANDARD.encode("other")},{"id":32,"name":STANDARD.encode(TEMPLATE)}]);
    assert_eq!(select_id(&summaries(&catalogue).unwrap()).unwrap(), 33);
}

#[test]
fn room_settings_probe_matches_the_manual_editor_rows() {
    let raw = room_tasks(Change::ProbeRoomSettings).unwrap();
    assert_eq!(
        raw,
        json!([
            [[6, 0, 3, 3, 0, 33], [1, 2, 3, 2, 0, 33]],
            [[1, 1, 1, 2, 1, 2], [6, 1, 32, 1, 1, 3]],
            [[6, 3, 22, 2, 2, 1]],
            [[1, 1, 16, 1, 3, 1]]
        ])
    );
    assert_eq!(encode_room_stages(&tasks(&raw).unwrap()).unwrap(), raw);
    assert_eq!(
        room_tasks(Change::RestoreRoomSettings).unwrap(),
        room_tasks(Change::Edit).unwrap()
    );
}
