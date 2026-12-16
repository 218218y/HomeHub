//! Do-not-disturb windows and policies, in both the legacy and the task-list representation.

use super::*;

// DND is either a legacy three-property window or a task-list property.
// A usable task list has priority, including empty and weekly lists. A
// successful read of 5:4 alone is not proof of that protocol: some firmware
// reports an undecodable value alongside a complete, usable 5:1–5:3 window.
// Never reconstruct a list from legacy fields or write an invalid list.
pub(super) const DND_WINDOW_PROPERTIES: &[PropId] = &[DND_ENABLED, DND_START, DND_END, DND_TASK];
pub(super) const DND_DISABLE_RESUME: PropId = PropId::new(28, 14);
pub(super) const DND_DISABLE_EMPTY: PropId = PropId::new(28, 15);
pub(super) const DND_REDUCE_VOLUME: PropId = PropId::new(28, 16);
pub(super) const DND_POLICY_PROPERTIES: &[PropId] =
    &[DND_DISABLE_RESUME, DND_DISABLE_EMPTY, DND_REDUCE_VOLUME];
pub(crate) const DND_SETTINGS: &[PropId] = &[
    DND_ENABLED,
    DND_START,
    DND_END,
    DND_TASK,
    DND_DISABLE_RESUME,
    DND_DISABLE_EMPTY,
    DND_REDUCE_VOLUME,
];

pub(super) fn dnd_policy(status: &Status, id: PropId) -> Option<bool> {
    let enabled = if let Some((_, tasks)) = editable_dnd_list(status) {
        tasks
            .iter()
            .any(|task| task.enabled && task.start != task.end)
            && tasks
                .iter()
                .all(|task| !task.enabled || task.start != task.end)
    } else {
        let window = legacy_dnd(status)?;
        window.enabled && window.start != window.end
    };
    if !enabled {
        return None;
    }
    reported_switch(status, id)
}

pub(super) fn decoded_dnd_list(
    raw: &RawValue,
) -> Option<(Value, Vec<dreame_model::codec::dnd::DndTask>)> {
    // Tasshack treats an explicitly reported empty string as an empty task
    // list. Missing observations, nulls, whitespace and malformed lists do
    // not grant support. Preserve the full original JSON for revision/proof.
    if matches!(raw, RawValue::Str(text) if text.is_empty()) {
        return Some((json!([]), Vec::new()));
    }
    let tasks = decode_tasks(raw).ok()?;
    let list = match raw {
        RawValue::Str(text) => serde_json::from_str(text).ok()?,
        RawValue::Json(value) => value.clone(),
        _ => return None,
    };
    Some((list, tasks))
}

pub(crate) fn dnd_task_json(raw: &RawValue) -> Option<Value> {
    decoded_dnd_list(raw).map(|(list, _)| list)
}

pub(super) fn daily_task(status: &Status) -> Option<(ChargingWindow, Value)> {
    let (list, tasks) = editable_dnd_list(status)?;
    let window = match tasks.as_slice() {
        // Upstream initializes an empty list with one daily task (id 1).
        [] => ChargingWindow {
            enabled: false,
            start: HhMm::new(22, 0).ok()?,
            end: HhMm::new(8, 0).ok()?,
        },
        [task] if task.weekdays == 127 && (1..=i64::from(u32::MAX)).contains(&task.id) => {
            ChargingWindow {
                enabled: task.enabled,
                start: task.start,
                end: task.end,
            }
        }
        _ => return None,
    };
    Some((window, list))
}

pub(super) fn legacy_dnd(status: &Status) -> Option<ChargingWindow> {
    if editable_dnd_list(status).is_some() {
        return None;
    }
    Some(ChargingWindow {
        enabled: reported_switch(status, DND_ENABLED)?,
        start: HhMm::decode(status.raw.get(&DND_START)?).ok()?,
        end: HhMm::decode(status.raw.get(&DND_END)?).ok()?,
    })
}

pub(super) fn dnd_schedule(status: &Status) -> Option<Value> {
    let (source, window) = if editable_dnd_list(status).is_some() {
        ("task", daily_task(status)?.0)
    } else {
        ("legacy", legacy_dnd(status)?)
    };
    Some(json!({"source":source, "enabled":window.enabled, "start":window.start, "end":window.end}))
}

pub(crate) fn known_task_dnd(robot: &dreame::Robot) -> bool {
    robot.has(dreame_model::Feature::DndTask) == Some(true)
        || robot
            .capabilities()
            .is_some_and(|caps| caps.present(DND_TASK))
}

#[derive(Clone, Copy)]
pub(super) enum DndChange {
    Enabled(bool),
    Start(HhMm),
    End(HhMm),
}

impl DndChange {
    pub(super) fn property(self) -> PropId {
        match self {
            Self::Enabled(_) => DND_ENABLED,
            Self::Start(_) => DND_START,
            Self::End(_) => DND_END,
        }
    }
    pub(super) fn command(self, status: &Status) -> anyhow::Result<Command> {
        let mut current =
            legacy_dnd(status).ok_or_else(|| anyhow::anyhow!("legacy DND unavailable"))?;
        let value = match self {
            Self::Enabled(value) => {
                current.enabled = value;
                match status.raw.get(&DND_ENABLED) {
                    Some(RawValue::Bool(_)) => RawValue::Bool(value),
                    Some(RawValue::Int(_)) => RawValue::Int(i64::from(value)),
                    _ => anyhow::bail!("DND switch type unavailable"),
                }
            }
            Self::Start(value) => {
                current.start = value;
                RawValue::Str(value.to_string())
            }
            Self::End(value) => {
                current.end = value;
                RawValue::Str(value.to_string())
            }
        };
        anyhow::ensure!(
            !current.enabled || current.start != current.end,
            "DND window must not be empty"
        );
        Ok(Command::write(self.property(), value))
    }
}

// Existing multi-window/weekly schedules can be edited by stable task ID.
// Do not infer the weekday bit order. New tasks use the established daily mask.
// The revision covers the full raw list, including unknown firmware fields.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DndTaskEdit {
    pub id: u32,
    pub revision: uuid::Uuid,
    pub window: ChargingWindow,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DndTaskAdd {
    pub revision: uuid::Uuid,
    pub window: ChargingWindow,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DndTaskDelete {
    pub id: u32,
    pub revision: uuid::Uuid,
}

// Local payload sanity limit, not a claim about the robot's maximum task count.
pub(super) const DND_LIST_LIMIT: usize = 128;

pub(super) fn editable_dnd_list(
    status: &Status,
) -> Option<(Value, Vec<dreame_model::codec::dnd::DndTask>)> {
    let raw = status.raw.get(&DND_TASK)?;
    let (list, tasks) = decoded_dnd_list(raw)?;
    let mut ids = std::collections::HashSet::new();
    if tasks.len() > DND_LIST_LIMIT
        || tasks.iter().any(|task| {
            !(1..=i64::from(u32::MAX)).contains(&task.id)
                || !(1..=127).contains(&task.weekdays)
                || !ids.insert(task.id)
        })
    {
        return None;
    }
    Some((list, tasks))
}

pub(super) fn dnd_list_revision(list: &Value) -> uuid::Uuid {
    uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_OID, list.to_string().as_bytes())
}

pub(super) fn dnd_task_list(status: &Status) -> Option<Value> {
    let (list, tasks) = editable_dnd_list(status)?;
    if tasks.is_empty() {
        return None;
    }
    Some(
        json!({"revision": dnd_list_revision(&list), "managementSupported": true, "tasks": tasks.iter().map(|task|
        json!({"id":task.id,"enabled":task.enabled,"start":task.start,"end":task.end,"weekdays":task.weekdays})
    ).collect::<Vec<_>>() }),
    )
}

// Preserve the v1 non-empty list contract for older web clients. An explicit
// empty revision distinguishes a genuinely empty list from missing telemetry.
pub(super) fn empty_dnd_revision(status: &Status) -> Option<uuid::Uuid> {
    let (list, tasks) = editable_dnd_list(status)?;
    tasks.is_empty().then(|| dnd_list_revision(&list))
}

pub(super) fn checked_dnd_list(
    status: &Status,
    revision: uuid::Uuid,
) -> anyhow::Result<(Value, Vec<dreame_model::codec::dnd::DndTask>)> {
    let (list, tasks) =
        editable_dnd_list(status).ok_or_else(|| anyhow::anyhow!("DND task list unavailable"))?;
    anyhow::ensure!(
        dnd_list_revision(&list) == revision,
        "DND task list changed; refresh first"
    );
    Ok((list, tasks))
}

pub(super) fn edit_dnd_task(edit: DndTaskEdit, status: &Status) -> anyhow::Result<Command> {
    anyhow::ensure!(
        !edit.window.enabled || edit.window.start != edit.window.end,
        "DND window must not be empty"
    );
    let (mut list, _) = checked_dnd_list(status, edit.revision)?;
    let task = list
        .as_array_mut()
        .and_then(|tasks| {
            tasks
                .iter_mut()
                .find(|task| task.get("id").and_then(Value::as_i64) == Some(i64::from(edit.id)))
        })
        .and_then(Value::as_object_mut)
        .ok_or_else(|| anyhow::anyhow!("DND task unavailable"))?;
    task.insert("en".into(), json!(edit.window.enabled));
    task.insert("st".into(), json!(edit.window.start));
    task.insert("et".into(), json!(edit.window.end));
    Ok(Command::write(
        DND_TASK,
        RawValue::Str(serde_json::to_string(&list)?),
    ))
}

// The observed 5:4 task-list wire format supports adding/removing entries.
// Follow the upstream daily default (wk=127, ss=0); never invent partial
// weekday masks or reconstruct the other tasks. The firmware may impose a
// lower maximum; a rejected or altered list is never treated as verified.
pub(super) fn add_dnd_task(add: DndTaskAdd, status: &Status) -> anyhow::Result<Command> {
    anyhow::ensure!(
        add.window.start != add.window.end,
        "DND window must not be empty"
    );
    let (mut list, tasks) = checked_dnd_list(status, add.revision)?;
    anyhow::ensure!(tasks.len() < DND_LIST_LIMIT, "DND task list limit reached");
    anyhow::ensure!(
        !tasks.iter().any(|task| task.weekdays == 127
            && task.start == add.window.start
            && task.end == add.window.end),
        "duplicate daily DND window"
    );
    let id = tasks.iter().map(|task| task.id).max().unwrap_or(0) + 1;
    anyhow::ensure!(id <= i64::from(u32::MAX), "DND task identity limit reached");
    list.as_array_mut().ok_or_else(|| anyhow::anyhow!("invalid DND list"))?.push(json!({
        "id":id,"en":add.window.enabled,"st":add.window.start,"et":add.window.end,"wk":127,"ss":0
    }));
    Ok(Command::write(
        DND_TASK,
        RawValue::Str(serde_json::to_string(&list)?),
    ))
}

pub(super) fn delete_dnd_task(delete: DndTaskDelete, status: &Status) -> anyhow::Result<Command> {
    let (mut list, tasks) = checked_dnd_list(status, delete.revision)?;
    let index = tasks
        .iter()
        .position(|task| task.id == i64::from(delete.id))
        .ok_or_else(|| anyhow::anyhow!("DND task unavailable"))?;
    list.as_array_mut()
        .ok_or_else(|| anyhow::anyhow!("invalid DND list"))?
        .remove(index);
    Ok(Command::write(
        DND_TASK,
        RawValue::Str(serde_json::to_string(&list)?),
    ))
}

pub(super) fn dnd_task_command(window: ChargingWindow, status: &Status) -> anyhow::Result<Command> {
    anyhow::ensure!(
        !window.enabled || window.start != window.end,
        "DND window must not be empty"
    );
    let (_, mut list) =
        daily_task(status).ok_or_else(|| anyhow::anyhow!("daily DND task unavailable"))?;
    let tasks = list
        .as_array_mut()
        .ok_or_else(|| anyhow::anyhow!("invalid DND list"))?;
    if tasks.is_empty() {
        tasks.push(
            json!({"id":1,"en":window.enabled,"st":window.start,"et":window.end,"wk":127,"ss":0}),
        );
    } else {
        let task = tasks[0]
            .as_object_mut()
            .ok_or_else(|| anyhow::anyhow!("invalid DND task"))?;
        // Preserve the exact task identity, days, and all unknown fields.
        task.insert("en".into(), json!(window.enabled));
        task.insert("st".into(), json!(window.start));
        task.insert("et".into(), json!(window.end));
    }
    Ok(Command::write(
        DND_TASK,
        RawValue::Str(serde_json::to_string(&list)?),
    ))
}
