use crate::{Api, App, Live, maps, robot_context};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use dreame::Robot;
use dreame_cloud::{ActionId, PropId};
use dreame_model::Command;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, time::Duration};
use uuid::Uuid;

const SHORTCUTS: PropId = PropId::new(4, 48);
const MAX_PAYLOAD: usize = 64 * 1024;
const MAX_SHORTCUTS: usize = 128;
const MODEL: &str = "dreame.vacuum.r2253w";
const FIRMWARE: &str = "4.3.6_1639";

fn payload(value: Value) -> anyhow::Result<Value> {
    if let Value::String(body) = value {
        anyhow::ensure!(body.len() <= MAX_PAYLOAD, "oversized shortcut reply");
        Ok(serde_json::from_str(&body)?)
    } else {
        anyhow::ensure!(
            serde_json::to_vec(&value)?.len() <= MAX_PAYLOAD,
            "oversized shortcut reply"
        );
        Ok(value)
    }
}

async fn catalog(robot: &Robot) -> anyhow::Result<Option<Value>> {
    let cloud = robot.cloud_link();
    let replies = cloud
        .client
        .get_properties(&cloud.device, &[SHORTCUTS])
        .await?;
    let Some(property) = replies.into_iter().find(|reply| reply.id == SHORTCUTS) else {
        anyhow::bail!("shortcut property missing from reply");
    };
    if property.code == -4004 {
        return Ok(None);
    }
    if property.code != 0 {
        anyhow::bail!("shortcut property rejected ({})", property.code);
    }
    property
        .value
        .map(|value| payload(value.to_json()))
        .transpose()
}

async fn query(robot: &Robot, shortcut: Option<u32>) -> anyhow::Result<Value> {
    let (cmd, params) = match shortcut {
        Some(id) => ("GET_COMMAND_BY_ID", json!({ "id": id })),
        None => ("GET_COMMANDS", json!({})),
    };
    let cloud = robot.cloud_link();
    let response = cloud
        .client
        .action(
            &cloud.device,
            ActionId::new(4, 8),
            vec![
                json!({ "piid": 10, "value": json!({ "cmd": cmd, "params": params }).to_string() }),
            ],
        )
        .await?;
    anyhow::ensure!(
        response["code"].as_i64() == Some(0),
        "shortcut read rejected"
    );
    let output = response["out"]
        .as_array()
        .and_then(|values| values.first())
        .and_then(|entry| entry.get("value"))
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("shortcut data missing"))?;
    payload(output)
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Activity {
    Idle,
    Running,
    Unknown,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Shortcut {
    id: u32,
    name: String,
    activity: Activity,
}

fn summaries(raw: &Value) -> anyhow::Result<Vec<Shortcut>> {
    let items = raw
        .as_array()
        .filter(|items| items.len() <= MAX_SHORTCUTS)
        .ok_or_else(|| anyhow::anyhow!("invalid shortcut catalogue"))?;
    let mut unique = HashSet::new();
    items
        .iter()
        .map(|item| {
            let id = item["id"]
                .as_u64()
                .and_then(|id| u32::try_from(id).ok())
                .filter(|&id| id > 0 && unique.insert(id))
                .ok_or_else(|| anyhow::anyhow!("invalid shortcut ID"))?;
            let encoded = item["name"]
                .as_str()
                .filter(|name| name.len() <= 1024)
                .ok_or_else(|| anyhow::anyhow!("invalid shortcut name"))?;
            let bytes: Vec<_> = encoded
                .bytes()
                .filter(|c| !c.is_ascii_whitespace())
                .collect();
            let name = String::from_utf8(STANDARD.decode(bytes)?)?;
            anyhow::ensure!(
                !name.trim().is_empty()
                    && name.chars().count() <= 100
                    && !name.chars().any(char::is_control),
                "invalid shortcut name"
            );
            let activity = match item.get("state") {
                None => Activity::Idle,
                Some(value) if matches!(value.as_str(), Some("0" | "1")) => Activity::Running,
                Some(_) => Activity::Unknown,
            };
            Ok(Shortcut { id, name, activity })
        })
        .collect()
}

fn floor_binding(raw: &Value, shortcut_id: u32) -> Option<i64> {
    let mut entries = raw
        .as_array()?
        .iter()
        .filter(|item| item["id"].as_u64() == Some(u64::from(shortcut_id)));
    let entry = entries.next()?;
    if entries.next().is_some() {
        return None;
    }
    entry["mapId"].as_i64().filter(|&id| id > 0)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Task {
    room_id: u32,
    mode: &'static str,
    passes: u8,
    suction: &'static str,
    wetness: Option<u8>,
    route: Option<&'static str>,
}

fn tasks(raw: &Value) -> Option<Vec<Vec<Task>>> {
    let stages = raw
        .as_array()
        .filter(|stages| (1..=16).contains(&stages.len()))?;
    stages
        .iter()
        .map(|stage| {
            let rooms = stage
                .as_array()
                .filter(|rooms| (1..=63).contains(&rooms.len()))?;
            let mut unique = HashSet::new();
            rooms
                .iter()
                .map(|row| {
                    // Observed six-field room format on the qualified decoder model.
                    // Special scopes, other tuple layouts and unknown settings stay read-only.
                    let [room, suction, humidity, passes, mode, packed] =
                        row.as_array()?.as_slice()
                    else {
                        return None;
                    };
                    let room_id = u32::try_from(room.as_i64()?)
                        .ok()
                        .filter(|id| (1..=63).contains(id) && unique.insert(*id))?;
                    let suction = ["quiet", "standard", "strong", "turbo"]
                        .get(usize::try_from(suction.as_i64()?).ok()?)?;
                    let passes = u8::try_from(passes.as_i64()?)
                        .ok()
                        .filter(|passes| (1..=3).contains(passes))?;
                    let (mode, wetness, route) = match mode.as_i64()? {
                        0 => ("sweep", None, None),
                        1 => {
                            let pack = packed.as_i64()?;
                            // A zero high byte selects the new layout. Numeric wetness
                            // is carried separately when the middle nibble is zero.
                            if !(1..=4).contains(&pack) {
                                return None;
                            }
                            let route =
                                ["standard", "intensive", "slow", "quick"][(pack - 1) as usize];
                            let wetness = u8::try_from(humidity.as_i64()?)
                                .ok()
                                .filter(|wetness| (1..=32).contains(wetness))?;
                            ("mop", Some(wetness), Some(route))
                        }
                        _ => return None,
                    };
                    Some(Task {
                        room_id,
                        mode,
                        passes,
                        suction,
                        wetness,
                        route,
                    })
                })
                .collect()
        })
        .collect()
}

fn known_model(robot: &Robot) -> bool {
    let device = &robot.cloud_link().device;
    device.model == MODEL && device.firmware == FIRMWARE
}

pub(crate) fn trial_enabled(robot: &Robot, device: Uuid) -> bool {
    known_model(robot)
        && std::env::var("DREAME_NATIVE_SHORTCUT_TRIAL")
            .ok()
            .and_then(|value| value.parse::<Uuid>().ok())
            == Some(device)
}

#[derive(Serialize)]
pub(super) struct Catalogue {
    status: &'static str,
    shortcuts: Vec<Shortcut>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Detail {
    shortcut: Shortcut,
    map_id: Option<String>,
    revision: String,
    tasks: Option<Vec<Vec<Task>>>,
    trial_start: bool,
}

fn detail_view(
    robot: &Robot,
    trial_allowed: bool,
    shortcut: Shortcut,
    binding: &Value,
    raw: &Value,
) -> Detail {
    let id = shortcut.id;
    let map_id = floor_binding(binding, id).map(|id| id.to_string());
    let digest = Sha256::digest(
        json!([id, shortcut.name, map_id, raw])
            .to_string()
            .as_bytes(),
    );
    let tasks = known_model(robot).then(|| tasks(raw)).flatten();
    let trial_start =
        (26..=128).contains(&id) && map_id.is_some() && tasks.is_some() && trial_allowed;
    Detail {
        shortcut,
        map_id,
        revision: format!("{digest:x}"),
        tasks,
        trial_start,
    }
}

fn check_device(live: &Live, device: Uuid, epoch: u64) -> Result<(), StatusCode> {
    if live.epoch != epoch || live.selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    if live.snapshot["connection"] != "online" {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    Ok(())
}

async fn read_timeout<T>(
    future: impl std::future::Future<Output = anyhow::Result<T>>,
) -> Result<T, StatusCode> {
    tokio::time::timeout(Duration::from_secs(8), future)
        .await
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        .map_err(|_| StatusCode::BAD_GATEWAY)
}

pub(super) async fn list(State(app): State<App>, Path(device): Path<Uuid>) -> Api<Catalogue> {
    let (robot, epoch) = robot_context(&app)?;
    check_device(&app.live.read().unwrap(), device, epoch)?;
    let _read = app
        .shortcut_reads
        .try_acquire()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    let raw = read_timeout(catalog(&robot)).await?;
    check_device(&app.live.read().unwrap(), device, epoch)?;
    match raw {
        None => Ok(Json(Catalogue {
            status: "unsupported",
            shortcuts: Vec::new(),
        })),
        Some(raw) => Ok(Json(Catalogue {
            status: "online",
            shortcuts: summaries(&raw).map_err(|_| StatusCode::BAD_GATEWAY)?,
        })),
    }
}

pub(super) async fn detail(
    State(app): State<App>,
    Path((device, id)): Path<(Uuid, u32)>,
) -> Api<Detail> {
    let (robot, epoch) = robot_context(&app)?;
    check_device(&app.live.read().unwrap(), device, epoch)?;
    let _read = app
        .shortcut_reads
        .try_acquire()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    let raw = read_timeout(catalog(&robot))
        .await?
        .ok_or(StatusCode::NOT_FOUND)?;
    let entry = summaries(&raw)
        .map_err(|_| StatusCode::BAD_GATEWAY)?
        .into_iter()
        .find(|entry| entry.id == id)
        .ok_or(StatusCode::NOT_FOUND)?;
    let (binding, detail) = tokio::try_join!(
        read_timeout(query(&robot, None)),
        read_timeout(query(&robot, Some(id)))
    )?;
    check_device(&app.live.read().unwrap(), device, epoch)?;
    Ok(Json(detail_view(
        &robot,
        trial_enabled(&robot, device),
        entry,
        &binding,
        &detail,
    )))
}

pub(crate) async fn running(robot: &Robot, id: u32) -> anyhow::Result<bool> {
    let Some(raw) = catalog(robot).await? else {
        return Ok(false);
    };
    Ok(summaries(&raw)?
        .iter()
        .any(|item| item.id == id && item.activity == Activity::Running))
}

pub(crate) async fn prepare_start(
    robot: &Robot,
    id: u32,
    floor: i64,
    map_revision: &str,
    revision: &str,
) -> anyhow::Result<Command> {
    anyhow::ensure!(
        known_model(robot) && (26..=128).contains(&id),
        "shortcut start is not qualified"
    );
    let (list, binding, raw, map) = tokio::try_join!(
        catalog(robot),
        query(robot, None),
        query(robot, Some(id)),
        maps::read_target(robot, floor, map_revision)
    )?;
    let entries =
        summaries(&list.ok_or_else(|| anyhow::anyhow!("shortcut catalogue unavailable"))?)?;
    anyhow::ensure!(
        entries.iter().all(|item| item.activity == Activity::Idle),
        "a native shortcut might already be active"
    );
    let entry = entries
        .into_iter()
        .find(|item| item.id == id)
        .ok_or_else(|| anyhow::anyhow!("shortcut was removed"))?;
    let detail = detail_view(robot, false, entry, &binding, &raw);
    anyhow::ensure!(
        detail.revision == revision && floor_binding(&binding, id) == Some(floor),
        "shortcut changed"
    );
    let steps = detail
        .tasks
        .ok_or_else(|| anyhow::anyhow!("unsupported shortcut tasks"))?;
    anyhow::ensure!(
        steps.iter().flatten().all(|task| map
            .rooms
            .get(&task.room_id)
            .is_some_and(|room| !room.hidden)),
        "shortcut rooms changed"
    );
    Ok(start_command(id))
}

fn start_command(id: u32) -> Command {
    Command::Action {
        id: ActionId::new(4, 1),
        input: vec![
            json!({ "piid": 1, "value": 25 }),
            json!({ "piid": 10, "value": id.to_string() }),
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalogue_decodes_unicode_and_rejects_duplicates() {
        let name = STANDARD.encode("סלון");
        let raw = json!([
            {"id": 32, "name": name, "state": "1"},
            {"id": 33, "name": "VFJZ"},
            {"id": 34, "name": "VFJZ", "state": "future"}
        ]);
        let rows = summaries(&raw).unwrap();
        assert_eq!(rows[0].name, "סלון");
        assert!(rows[0].activity == Activity::Running && rows[1].activity == Activity::Idle);
        assert!(rows[2].activity == Activity::Unknown);
        assert!(summaries(&json!([raw[0], raw[0]])).is_err());
        assert!(summaries(&json!([{"id": 32, "name": "!!!!"}])).is_err());
    }

    #[test]
    fn reported_room_tuple_preserves_stage_order_and_refuses_unknown_scopes() {
        let raw = json!([
            [[3, 1, 3, 1, 0, 33], [2, 1, 3, 1, 0, 33]],
            [[4, 1, 32, 2, 1, 3]]
        ]);
        let decoded = tasks(&raw).unwrap();
        assert_eq!(
            decoded[0].iter().map(|row| row.room_id).collect::<Vec<_>>(),
            [3, 2]
        );
        assert_eq!((decoded[0][0].mode, decoded[0][0].passes), ("sweep", 1));
        assert_eq!(
            (
                decoded[1][0].mode,
                decoded[1][0].passes,
                decoded[1][0].wetness,
                decoded[1][0].route
            ),
            ("mop", 2, Some(32), Some("slow"))
        );
        assert!(tasks(&json!([[[-2, 1, 3, 1, 0, 33]]])).is_none());
        assert!(tasks(&json!([[[4, 1, 32, 2, 1, 32]]])).is_none());
        assert_eq!(
            floor_binding(&json!([{"id": 32, "mapId": 1}, {"id": 32, "mapId": 2}]), 32),
            None
        );
        assert_eq!(
            dreame::control::describe(&start_command(32)),
            json!({
                "action": "4.1", "in": [{"piid": 1, "value": 25}, {"piid": 10, "value": "32"}]
            })
        );
    }

    #[tokio::test]
    #[ignore = "requires a selected L20 Ultra test device; reads the catalogue and TRY only"]
    async fn hardware_catalogue() -> anyhow::Result<()> {
        let directory = std::env::var_os("DREAME_SHORTCUT_QUALIFICATION_DATA")
            .ok_or_else(|| anyhow::anyhow!("a qualification data directory is required"))?;
        let (_, robot) = crate::account::qualification_robot(
            std::path::Path::new(&directory),
            "dreame.vacuum.r2253w",
        )
        .await
        .map_err(|_| anyhow::anyhow!("the selected L20 Ultra is unavailable"))?;
        let list = catalog(&robot)
            .await
            .map_err(|_| anyhow::anyhow!("shortcut list read failed"))?
            .ok_or_else(|| anyhow::anyhow!("shortcut list unavailable"))?;
        let entries = list
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("unexpected list response"))?;
        let trial = entries
            .iter()
            .find(|entry| entry["name"] == "VFJZ")
            .ok_or_else(|| anyhow::anyhow!("TRY is absent from the shortcut list"))?;
        let id: u32 = serde_json::from_value(trial["id"].clone())?;
        let maps = query(&robot, None)
            .await
            .map_err(|_| anyhow::anyhow!("shortcut map read failed"))?;
        let detail = query(&robot, Some(id))
            .await
            .map_err(|_| anyhow::anyhow!("shortcut detail read failed"))?;
        let steps = tasks(&detail).ok_or_else(|| anyhow::anyhow!("unexpected TRY task layout"))?;
        anyhow::ensure!(floor_binding(&maps, id).is_some(), "unbound shortcut");
        println!(
            "model={} firmware={} shortcutCount={} stageCount={} passesByStage={:?}",
            robot.cloud_link().device.model,
            robot.cloud_link().device.firmware,
            entries.len(),
            steps.len(),
            steps
                .iter()
                .map(|stage| stage.iter().map(|task| task.passes).collect::<Vec<_>>())
                .collect::<Vec<_>>()
        );
        Ok(())
    }
}
