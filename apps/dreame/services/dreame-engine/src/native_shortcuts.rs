use crate::fault::Intact;
use crate::{Api, App, Live, maps, robot_context, telemetry};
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

pub(super) mod editor;
mod room_task;
use room_task::{Task, stage_modes, tasks};

#[cfg(test)]
mod content_qualification;
#[cfg(test)]
mod rename_qualification;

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
    let mut properties = replies.into_iter().filter(|reply| reply.id == SHORTCUTS);
    let property = properties
        .next()
        .ok_or_else(|| anyhow::anyhow!("shortcut property missing from reply"))?;
    anyhow::ensure!(properties.next().is_none(), "duplicate shortcut property");
    catalogue_payload(property.code, property.value.map(|value| value.to_json()))
}

fn catalogue_payload(code: i64, value: Option<Value>) -> anyhow::Result<Option<Value>> {
    if code == -4004 {
        return Ok(None);
    }
    anyhow::ensure!(code == 0, "shortcut property rejected ({code})");
    let raw =
        payload(value.ok_or_else(|| anyhow::anyhow!("successful shortcut reply has no value"))?)?;
    anyhow::ensure!(raw.is_array(), "invalid shortcut catalogue");
    Ok(Some(raw))
}

async fn query(robot: &Robot, shortcut: Option<u32>) -> anyhow::Result<Value> {
    let (cmd, params) = match shortcut {
        Some(id) => ("GET_COMMAND_BY_ID", json!({ "id": id })),
        None => ("GET_COMMANDS", json!({})),
    };
    query_payload(&shortcut_action(robot, cmd, params).await?)
}

fn shortcut_input(cmd: &str, params: Value) -> Vec<Value> {
    vec![json!({ "piid": 10, "value": json!({ "cmd": cmd, "params": params }).to_string() })]
}

async fn shortcut_action(robot: &Robot, cmd: &str, params: Value) -> anyhow::Result<Value> {
    let cloud = robot.cloud_link();
    Ok(cloud
        .client
        .action(
            &cloud.device,
            ActionId::new(4, 8),
            shortcut_input(cmd, params),
        )
        .await?)
}

fn query_payload(response: &Value) -> anyhow::Result<Value> {
    anyhow::ensure!(
        response["code"].as_i64() == Some(0),
        "shortcut read rejected"
    );
    // Only the single-output response is established by the current protocol
    // evidence. Do not select an arbitrary output when the envelope changes.
    let [entry] = response["out"]
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| anyhow::anyhow!("shortcut output missing"))?
    else {
        anyhow::bail!("ambiguous shortcut output");
    };
    let raw = payload(
        entry
            .get("value")
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("shortcut data missing"))?,
    )?;
    anyhow::ensure!(raw.is_array(), "invalid shortcut query data");
    Ok(raw)
}

// The vendor has no documented atomic snapshot or compare-and-swap. Two
// matching observations reject detectable edits; they cannot exclude ABA or
// an edit after the final observation. Keep raw equality, not lossy UI fields.
struct ShortcutObservation {
    catalogue: Value,
    binding: Value,
    detail: Value,
}

impl ShortcutObservation {
    fn ensure_unchanged(&self, next: &Self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.catalogue == next.catalogue
                && self.binding == next.binding
                && self.detail == next.detail,
            "shortcut changed during read"
        );
        Ok(())
    }
}

async fn required_catalogue(robot: &Robot) -> anyhow::Result<Value> {
    catalog(robot)
        .await?
        .ok_or_else(|| anyhow::anyhow!("shortcut catalogue unavailable"))
}

async fn stable_observation(
    robot: &Robot,
    initial: Value,
    id: u32,
) -> anyhow::Result<ShortcutObservation> {
    let (binding, detail) = tokio::try_join!(query(robot, None), query(robot, Some(id)))?;
    let first = ShortcutObservation {
        catalogue: initial,
        binding,
        detail,
    };
    let (binding, detail) = tokio::try_join!(query(robot, None), query(robot, Some(id)))?;
    let second = ShortcutObservation {
        catalogue: required_catalogue(robot).await?,
        binding,
        detail,
    };
    first.ensure_unchanged(&second)?;
    Ok(second)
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

// Editing and physical dispatch have separate hardware qualification.
fn editor_profile(model: &str, firmware: &str) -> bool {
    matches!(
        (model, firmware),
        (MODEL, FIRMWARE) | ("dreame.vacuum.r2416c", "4.3.9_1771")
    )
}

fn editor_supported(robot: &Robot) -> bool {
    let device = &robot.cloud_link().device;
    editor_profile(&device.model, &device.firmware)
}

pub(super) fn known_model(robot: &Robot) -> bool {
    let device = &robot.cloud_link().device;
    device.model == MODEL && device.firmware == FIRMWARE
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Catalogue {
    status: &'static str,
    shortcuts: Vec<Shortcut>,
    start_blocked: bool,
    write_supported: bool,
    delete_supported: bool,
    write_pending: bool,
    catalogue_revision: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Detail {
    shortcut: Shortcut,
    map_id: Option<String>,
    revision: String,
    tasks: Option<Vec<Vec<Task>>>,
    start_supported: bool,
    trial_start: bool,
}

fn detail_view(qualified_model: bool, shortcut: Shortcut, binding: &Value, raw: &Value) -> Detail {
    let id = shortcut.id;
    let map_id = floor_binding(binding, id).map(|id| id.to_string());
    let digest = Sha256::digest(
        json!([id, shortcut.name, map_id, raw])
            .to_string()
            .as_bytes(),
    );
    let tasks = tasks(raw);
    let start_supported = qualified_model
        && (26..=128).contains(&id)
        && map_id.is_some()
        && tasks.as_ref().is_some_and(|stages| {
            stages
                .iter()
                .flatten()
                .all(|task| task.room_number().is_some())
        });
    Detail {
        shortcut,
        map_id,
        revision: format!("{digest:x}"),
        tasks,
        start_supported,
        trial_start: start_supported,
    }
}

fn check_device(live: &Live, device: Uuid, epoch: u64) -> Result<(), StatusCode> {
    // No robot is selected yet while the engine starts or reconnects.
    if live.selected_device().is_none() {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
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
    check_device(&app.live.read().intact(), device, epoch)?;
    let _read = app
        .shortcut_reads
        .try_acquire()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    let raw = read_timeout(catalog(&robot)).await?;
    check_device(&app.live.read().intact(), device, epoch)?;
    match raw {
        None => Ok(Json(Catalogue {
            status: "unsupported",
            shortcuts: Vec::new(),
            start_blocked: false,
            write_supported: false,
            delete_supported: false,
            write_pending: editor::pending(&app, device),
            catalogue_revision: None,
        })),
        Some(raw) => Ok(Json(Catalogue {
            status: "online",
            shortcuts: summaries(&raw).map_err(|_| StatusCode::BAD_GATEWAY)?,
            write_supported: editor_supported(&robot),
            delete_supported: editor_supported(&robot),
            write_pending: editor::pending(&app, device),
            catalogue_revision: Some(editor::catalogue_revision(&raw)),
            start_blocked: editor::pending(&app, device)
                || app
                    .journal
                    .for_device(device)
                    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
                    .iter()
                    .any(|(_, entry)| entry.blocks_native_shortcut()),
        })),
    }
}

pub(super) async fn detail(
    State(app): State<App>,
    Path((device, id)): Path<(Uuid, u32)>,
) -> Api<Detail> {
    let (robot, epoch) = robot_context(&app)?;
    check_device(&app.live.read().intact(), device, epoch)?;
    let _read = app
        .shortcut_reads
        .try_acquire()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    // One overall deadline (also below the browser's 12-second GET budget).
    let (entry, observation) = tokio::time::timeout(Duration::from_secs(8), async {
        let raw = catalog(&robot)
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?
            .ok_or(StatusCode::NOT_FOUND)?;
        let entry = summaries(&raw)
            .map_err(|_| StatusCode::BAD_GATEWAY)?
            .into_iter()
            .find(|entry| entry.id == id)
            .ok_or(StatusCode::NOT_FOUND)?;
        let observation = stable_observation(&robot, raw, id)
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
        Ok::<_, StatusCode>((entry, observation))
    })
    .await
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)??;
    check_device(&app.live.read().intact(), device, epoch)?;
    Ok(Json(detail_view(
        known_model(&robot),
        entry,
        &observation.binding,
        &observation.detail,
    )))
}

// This is evidence of a reported start only, never of run completion. Missing
// catalogue/identity or an unrecognised state is not a negative observation.
fn start_observed(raw: &Value, id: u32) -> anyhow::Result<bool> {
    let entry = summaries(raw)?
        .into_iter()
        .find(|entry| entry.id == id)
        .ok_or_else(|| anyhow::anyhow!("shortcut absent from observation"))?;
    match entry.activity {
        Activity::Running => Ok(true),
        Activity::Idle => Ok(false),
        Activity::Unknown => anyhow::bail!("unknown shortcut activity"),
    }
}

// Release only starts issued before the explicit Stop. The local Stop path
// already holds the command gate and confirmed fresh physical rest.
pub(super) async fn resolve_stopped_starts(
    app: &App,
    robot: &Robot,
    device: Uuid,
    epoch: u64,
    stop_issued_at: u64,
) -> anyhow::Result<()> {
    let blocked = app
        .journal
        .for_device(device)?
        .into_iter()
        .filter(|(_, entry)| entry.issued_at < stop_issued_at && entry.blocks_native_shortcut())
        .collect::<Vec<_>>();
    if blocked.is_empty() {
        return Ok(());
    }
    let catalogue = required_catalogue(robot).await?;
    anyhow::ensure!(
        summaries(&catalogue)?
            .iter()
            .all(|row| row.activity == Activity::Idle),
        "native shortcut still active"
    );
    anyhow::ensure!(
        check_device(&app.live.read().intact(), device, epoch).is_ok(),
        "device changed"
    );
    for (id, mut entry) in blocked {
        entry.native_resolved_by_stop = true;
        app.journal.finish(id, &entry)?;
    }
    Ok(())
}

pub(super) async fn resolve_coordinated_stop(
    app: &App,
    device: Uuid,
    epoch: u64,
    stop_issued_at: u64,
) -> anyhow::Result<()> {
    let _gate = app.commands.try_lock()?;
    let (robot, current_epoch) =
        robot_context(app).map_err(|_| anyhow::anyhow!("robot unavailable"))?;
    anyhow::ensure!(
        current_epoch == epoch && check_device(&app.live.read().intact(), device, epoch).is_ok(),
        "device changed"
    );
    if !known_model(&robot)
        || !app
            .journal
            .for_device(device)?
            .iter()
            .any(|(_, entry)| entry.blocks_native_shortcut())
    {
        return Ok(());
    }
    anyhow::ensure!(
        crate::commands::shortcut_qualification_ready(&robot).await?,
        "robot not confirmed idle"
    );
    resolve_stopped_starts(app, &robot, device, epoch, stop_issued_at).await
}

/// The vendor's own catalogue reports no shortcut as running. A catalogue that cannot be
/// read, or reports an unknown state, is an error rather than "idle".
pub(crate) async fn all_idle(robot: &Robot) -> anyhow::Result<bool> {
    Ok(summaries(&required_catalogue(robot).await?)?
        .iter()
        .all(|item| item.activity == Activity::Idle))
}

/// The stages of the one shortcut that the catalogue shows as running. Reads only.
pub(crate) async fn running_plan(robot: &Robot) -> anyhow::Result<telemetry::ShortcutPlan> {
    let before = required_catalogue(robot).await?;
    let id = running(&before)?;
    let detail = query(robot, Some(id)).await?;
    anyhow::ensure!(
        required_catalogue(robot).await? == before,
        "shortcut changed during read"
    );
    let stages = tasks(&detail).ok_or_else(|| anyhow::anyhow!("unknown shortcut stages"))?;
    Ok(telemetry::ShortcutPlan {
        id,
        modes: stage_modes(&stages),
    })
}

fn running(catalogue: &Value) -> anyhow::Result<u32> {
    let mut running = summaries(catalogue)?
        .into_iter()
        .filter(|item| item.activity == Activity::Running);
    match (running.next(), running.next()) {
        (Some(item), None) => Ok(item.id),
        _ => anyhow::bail!("no single running shortcut"),
    }
}

pub(crate) async fn start_activity_observed(robot: &Robot, id: u32) -> anyhow::Result<bool> {
    start_observed(&required_catalogue(robot).await?, id)
}

pub(crate) async fn prepare_start(
    robot: &Robot,
    id: u32,
    floor: i64,
    map_revision: &str,
    revision: &str,
    stages: Option<usize>,
) -> anyhow::Result<Command> {
    anyhow::ensure!(
        known_model(robot) && (26..=128).contains(&id),
        "shortcut start is unavailable for this device or ID"
    );
    let (observation, map) = tokio::try_join!(
        async {
            let list = required_catalogue(robot).await?;
            stable_observation(robot, list, id).await
        },
        maps::read_target(robot, floor, map_revision)
    )?;
    let entries = summaries(&observation.catalogue)?;
    anyhow::ensure!(
        entries.iter().all(|item| item.activity == Activity::Idle),
        "a native shortcut might already be active"
    );
    let entry = entries
        .into_iter()
        .find(|item| item.id == id)
        .ok_or_else(|| anyhow::anyhow!("shortcut was removed"))?;
    let detail = detail_view(
        known_model(robot),
        entry,
        &observation.binding,
        &observation.detail,
    );
    anyhow::ensure!(
        detail.revision == revision && floor_binding(&observation.binding, id) == Some(floor),
        "shortcut changed"
    );
    let steps = detail
        .tasks
        .ok_or_else(|| anyhow::anyhow!("unsupported shortcut tasks"))?;
    anyhow::ensure!(
        stages.is_none_or(|n| n == steps.len())
            && steps.iter().flatten().all(|task| task
                .room_number()
                .and_then(|id| map.rooms.get(&id))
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
    fn production_admission_accepts_known_modes_and_requires_the_model_and_map() {
        let raw = json!([
            [[1, 0, 3, 1, 0, 33], [6, 1, 16, 2, 1, 1]],
            [[1, 2, 22, 3, 2, 1]],
            [[6, 3, 32, 1, 3, 1]]
        ]);
        let binding = json!([{"id":32,"mapId":5}]);
        let view = |supported, id, binding: &Value, raw: &Value| {
            detail_view(
                supported,
                Shortcut {
                    id,
                    name: "Rooms".into(),
                    activity: Activity::Idle,
                },
                binding,
                raw,
            )
        };
        let detail = view(true, 32, &binding, &raw);
        assert!(detail.start_supported);
        assert_eq!(detail.tasks.unwrap().len(), 3);
        assert!(!view(false, 32, &binding, &raw).start_supported);
        assert!(editor_profile("dreame.vacuum.r2416c", "4.3.9_1771"));
        assert!(!editor_profile("dreame.vacuum.r2416c", FIRMWARE));
        assert!(editor_profile(MODEL, FIRMWARE));
        assert!(!editor_profile("other", "4.3.9_1771"));
        let home = json!([[[-1, 2, 32, 1, 2, 1]]]);
        for can_dispatch in [true, false] {
            let detail = view(can_dispatch, 32, &binding, &home);
            assert!(!detail.start_supported);
            assert_eq!(
                room_task::encode_room_stages(&detail.tasks.unwrap()).unwrap(),
                home
            );
        }
        assert!(view(false, 32, &binding, &raw).tasks.is_some());
        assert!(!view(true, 32, &json!([]), &raw).start_supported);
        assert!(!view(true, 32, &binding, &json!([[[1, 1, 3, 1, 9, 33]]])).start_supported);
    }

    #[test]
    fn only_explicit_unsupported_is_not_a_read_error() {
        assert!(catalogue_payload(-4004, None).unwrap().is_none());
        assert_eq!(
            catalogue_payload(0, Some(json!("[]"))).unwrap(),
            Some(json!([]))
        );
        for value in [
            None,
            Some(Value::Null),
            Some(json!({})),
            Some(json!("invalid")),
        ] {
            assert!(catalogue_payload(0, value).is_err());
        }
        assert!(catalogue_payload(-1, Some(json!([]))).is_err());
    }

    #[test]
    fn query_requires_an_unambiguous_array_payload() {
        assert_eq!(
            query_payload(&json!({"code": 0, "out": [{"value": "[]"}]})).unwrap(),
            json!([])
        );
        for response in [
            json!({"code": 1, "out": [{"value": []}]}),
            json!({"code": 0, "out": []}),
            json!({"code": 0, "out": [{}]}),
            json!({"code": 0, "out": [{"value": null}]}),
            json!({"code": 0, "out": [{"value": []}, {"value": []}]}),
        ] {
            assert!(query_payload(&response).is_err());
        }
    }

    #[test]
    fn observation_fence_includes_raw_fields_and_activity() {
        let snapshot = || ShortcutObservation {
            catalogue: json!([{"id": 32, "name": "VFJZ"}]),
            binding: json!([{"id": 32, "mapId": 1}]),
            detail: json!([[[1, 1, 3, 1, 0, 33]]]),
        };
        let first = snapshot();
        assert!(first.ensure_unchanged(&snapshot()).is_ok());
        let mut next = snapshot();
        next.catalogue[0]["state"] = json!("1");
        assert!(first.ensure_unchanged(&next).is_err());
        let mut next = snapshot();
        next.binding[0]["mapId"] = json!(2);
        assert!(first.ensure_unchanged(&next).is_err());
        let mut next = snapshot();
        next.detail[0][0][5] = json!(34);
        assert!(first.ensure_unchanged(&next).is_err());
    }

    #[test]
    fn start_observation_does_not_confuse_missing_and_unknown_with_inactivity() {
        assert!(start_observed(&json!([]), 32).is_err());
        assert!(
            start_observed(&json!([{"id": 32, "name": "VFJZ", "state": "future"}]), 32).is_err()
        );
        assert!(!start_observed(&json!([{"id": 32, "name": "VFJZ"}]), 32).unwrap());
        assert!(start_observed(&json!([{"id": 32, "name": "VFJZ", "state": "1"}]), 32).unwrap());
    }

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
        assert_eq!(
            serde_json::to_value(&decoded[0][0]).unwrap(),
            json!({"roomId":3,"mode":"sweep","passes":1,"suction":"standard","wetness":null,"route":null})
        );
        assert_eq!(
            serde_json::to_value(&decoded[1][0]).unwrap(),
            json!({"roomId":4,"mode":"mop","passes":2,"suction":"standard","wetness":32,"route":"slow"})
        );
        assert_eq!(stage_modes(&decoded), [Some("sweep"), Some("mop")]);
        assert_eq!(
            running(&json!([{"id":31,"name":"YQ=="}, {"id":32,"name":"YQ==","state":"0"}]))
                .unwrap(),
            32
        );
        assert!(running(&json!([{"id":32,"name":"YQ=="}])).is_err());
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
    #[ignore = "reads a real, explicitly selected robot"]
    async fn hardware_shortcut_profile() -> anyhow::Result<()> {
        let dir = std::env::var("DREAME_SHORTCUT_QUALIFICATION_DATA")?;
        let model = std::env::var("DREAME_SHORTCUT_RESEARCH_MODEL")?;
        let id = std::env::var("DREAME_SHORTCUT_READ_DEVICE")?.parse()?;
        let (_, robot) =
            crate::account::qualification_robot_by_id(std::path::Path::new(&dir), &model, id)
                .await?;
        let raw = required_catalogue(&robot).await?;
        let entries = summaries(&raw)?;
        println!(
            "model={model} firmware={} count={}",
            robot.cloud_link().device.firmware,
            entries.len()
        );
        let floors = maps::read_floors(&robot).await?;
        for entry in entries {
            let observation = stable_observation(&robot, raw.clone(), entry.id).await?;
            let floor = floor_binding(&observation.binding, entry.id);
            let decoded = tasks(&observation.detail);
            println!(
                "activeFloor={} idle={} recognized={} exactRoundTrip={}",
                floor.is_some() && floor == floors.active,
                entry.activity == Activity::Idle,
                decoded.is_some(),
                decoded.is_some_and(|v| room_task::encode_room_stages(&v)
                    .is_ok_and(|out| out == observation.detail))
            );
        }
        println!(
            "ready={}",
            crate::commands::shortcut_qualification_ready(&robot).await?
        );
        Ok(())
    }

    // Deliberately not exposed through HTTP or the normal application build.
    // Capture before/after one official-app edit; never send a write or start.
    #[tokio::test]
    #[ignore = "explicit local research capture; requires the selected device and private output path"]
    async fn hardware_research_capture() -> anyhow::Result<()> {
        use std::io::Write;
        let directory = std::env::var_os("DREAME_SHORTCUT_QUALIFICATION_DATA")
            .ok_or_else(|| anyhow::anyhow!("a qualification data directory is required"))?;
        let output = std::env::var_os("DREAME_SHORTCUT_RESEARCH_OUTPUT")
            .ok_or_else(|| anyhow::anyhow!("a private output path is required"))?;
        let output = std::path::Path::new(&output);
        anyhow::ensure!(
            output.is_absolute() && !output.exists(),
            "use a new absolute output path"
        );
        let model = std::env::var("DREAME_SHORTCUT_RESEARCH_MODEL")?;
        anyhow::ensure!(!model.is_empty(), "the exact selected model is required");
        let (device_id, robot) =
            crate::account::qualification_robot(std::path::Path::new(&directory), &model)
                .await
                .map_err(|_| anyhow::anyhow!("the selected research device is unavailable"))?;
        let (catalogue, binding, detail, target_id) =
            tokio::time::timeout(Duration::from_secs(20), async {
                let catalogue = required_catalogue(&robot).await?;
                let entries = summaries(&catalogue)?;
                let mut targets = entries.iter().filter(|entry| entry.name == "HH-RESEARCH");
                let target_id = targets.next().map(|entry| entry.id);
                anyhow::ensure!(targets.next().is_none(), "ambiguous research shortcut name");
                if let Some(id) = target_id {
                    let observation = stable_observation(&robot, catalogue, id).await?;
                    Ok::<_, anyhow::Error>((
                        observation.catalogue,
                        observation.binding,
                        Some(observation.detail),
                        Some(id),
                    ))
                } else {
                    let binding = query(&robot, None).await?;
                    let binding_again = query(&robot, None).await?;
                    let catalogue_again = required_catalogue(&robot).await?;
                    anyhow::ensure!(
                        catalogue == catalogue_again && binding == binding_again,
                        "catalogue changed during baseline capture"
                    );
                    Ok((catalogue, binding, None, None))
                }
            })
            .await
            .map_err(|_| anyhow::anyhow!("research read timed out"))??;
        let attached = &robot.cloud_link().device;
        let capture = json!({
            "schemaVersion": 1,
            "capturedAtUnixMs": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis() as u64,
            "model": attached.model, "firmware": attached.firmware,
            "localDeviceId": device_id,
            "targetName": "HH-RESEARCH", "targetId": target_id,
            "catalogue": catalogue, "bindings": binding, "detail": detail,
        });
        // No credentials, cloud session or complete transport envelopes are
        // exported. Vendor payloads and names are private nonetheless.
        let bytes = serde_json::to_vec_pretty(&capture)?;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(output)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        println!(
            "Private research capture saved (read-only, target present: {}).",
            target_id.is_some()
        );
        Ok(())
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
