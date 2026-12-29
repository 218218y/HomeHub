use crate::fault::Intact;
use crate::{Api, App, robot_context};
use axum::{Json, extract::State, http::StatusCode};
use dreame::Robot;
use dreame_cloud::{PropId, RawValue};
use dreame_model::codec::{
    HhMm,
    schedule::{self, RoomTask, ScheduleSlot},
};
use dreame_model::{Command, commands};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashSet, time::Duration};
use tokio::sync::watch;
use uuid::Uuid;

pub(super) async fn get_schedules(State(app): State<App>) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    let mut stop = app.stop.subscribe();
    let items = tokio::select! {
        biased;
        _ = stop.changed() => return Err(StatusCode::CONFLICT),
        result = tokio::time::timeout(Duration::from_secs(8), read(&robot)) => {
            result.map_err(|_| StatusCode::GATEWAY_TIMEOUT)?.map_err(|_| StatusCode::BAD_GATEWAY)?
        }
    };
    if app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    let device = app
        .live
        .read()
        .intact()
        .selected_device()
        .ok_or(StatusCode::NOT_FOUND)?;
    let blocked = app
        .journal
        .for_device(device)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .iter()
        .any(|(_, entry)| entry.blocks_schedule());
    Ok(Json(items.map_or_else(
        || json!({"supported": false, "items": []}),
        |list| {
            let mut value = list.value();
            value["supported"] = json!(true);
            value["blocked"] = json!(blocked);
            value["roomCreationSettings"] = json!(true);
            value
        },
    )))
}

const PROPERTY: PropId = PropId::new(8, 2);

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Change {
    Add {
        draft: Draft,
    },
    Toggle {
        id: i64,
        enabled: bool,
    },
    EditTiming {
        id: i64,
        time: String,
        days: [bool; 7],
    },
    EditRooms {
        id: i64,
        tasks: Vec<RoomSettings>,
    },
    Delete {
        id: i64,
    },
}

impl Change {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Add { .. } => "scheduleAdd",
            Self::Toggle { .. } => "scheduleToggle",
            Self::EditTiming { .. } => "scheduleEditTiming",
            Self::EditRooms { .. } => "scheduleEditRooms",
            Self::Delete { .. } => "scheduleDelete",
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    floor: String,
    map_revision: String,
    rooms: Vec<u8>,
    time: String,
    days: [bool; 7],
    weekly: bool,
    passes: u8,
    suction: u8,
    mode: u8,
    wetness: u8,
    room_tasks: Option<Vec<RoomSettings>>,
}

impl Draft {
    pub fn slot(&self, id: i64) -> anyhow::Result<ScheduleSlot> {
        let mut seen = HashSet::new();
        anyhow::ensure!(
            !self.rooms.is_empty()
                && self.rooms.len() <= 63
                && self.rooms.iter().all(|id| *id > 0 && seen.insert(*id)),
            "invalid rooms"
        );
        anyhow::ensure!(
            self.days.iter().any(|day| *day)
                && (1..=3).contains(&self.passes)
                && self.suction <= 3
                && self.mode <= 2
                && (1..=32).contains(&self.wetness),
            "invalid schedule options"
        );
        let time = HhMm::parse(&self.time)?;
        anyhow::ensure!(time.to_string() == self.time, "expected HH:MM");
        let tasks: Vec<_> = if let Some(tasks) = &self.room_tasks {
            anyhow::ensure!(
                tasks.len() == self.rooms.len()
                    && tasks
                        .iter()
                        .zip(&self.rooms)
                        .all(|(task, room)| task.room == *room && task.valid()),
                "invalid room settings or order"
            );
            tasks.iter().map(RoomSettings::new_task).collect()
        } else {
            self.rooms
                .iter()
                .map(|&id| RoomTask::new(id, self.passes, self.suction, self.mode, self.wetness))
                .collect()
        };
        let mut slot =
            ScheduleSlot::new_rooms(id, time, &schedule::mask_from_days(&self.days), &tasks);
        if !self.weekly {
            slot.repeat = "0".into();
        }
        Ok(slot)
    }
}

pub struct ScheduleList {
    raw: String,
    slots: Vec<ScheduleSlot>,
}

impl ScheduleList {
    pub(crate) fn has_enabled(&self) -> bool {
        self.slots.iter().any(|slot| slot.enabled())
    }
    pub fn value(&self) -> Value {
        json!({"revision": self.revision(), "items": self.slots.iter().filter(|s| !s.invalid()).map(|s| json!({
            "id": s.id, "time": s.time.to_string(), "days": s.days(), "weekly": !s.once(),
            "enabled": s.enabled(), "timingEditable": self.timing_record(s.id).is_ok(),
            "roomTasks": self.editable_rooms(s.id).ok().map(|(_, _, tasks)| tasks.iter().map(RoomSettings::from_task).collect::<Vec<_>>()),
            "rooms": s.room_tasks().map(|tasks| tasks.iter().map(|task| task.room).collect::<Vec<_>>()),
        })).collect::<Vec<_>>()})
    }

    pub fn next_id(&self) -> Option<i64> {
        self.slots
            .iter()
            .map(|slot| slot.id)
            .max()
            .unwrap_or(0)
            .checked_add(1)
    }

    pub fn revision(&self) -> Uuid {
        revision(&self.raw)
    }

    fn contains_equivalent(&self, expected: &ScheduleSlot) -> bool {
        self.slots.iter().any(|slot| {
            !slot.invalid()
                && slot.time == expected.time
                && slot.days() == expected.days()
                && slot.once() == expected.once()
                && slot
                    .room_tasks()
                    .zip(expected.room_tasks())
                    .is_some_and(|(a, b)| a.iter().map(room_options).eq(b.iter().map(room_options)))
        })
    }

    pub fn add(&self, slot: &ScheduleSlot) -> Command {
        let RawValue::Str(encoded) = schedule::encode(std::slice::from_ref(slot)) else {
            unreachable!()
        };
        let previous = self.raw.trim_end_matches(';');
        Command::write(
            PROPERTY,
            RawValue::Str(if previous.is_empty() {
                encoded
            } else {
                format!("{previous};{encoded}")
            }),
        )
    }

    pub fn toggle(&self, id: i64, enabled: bool) -> Command {
        let updated = self
            .raw
            .split(';')
            .map(|record| {
                let mut fields = record.splitn(3, '-');
                let name = fields.next().unwrap_or_default();
                if name.parse::<i64>().ok() == Some(id)
                    && let (Some(_), Some(tail)) = (fields.next(), fields.next())
                {
                    return format!("{name}-{}-{tail}", u8::from(enabled));
                }
                record.to_owned()
            })
            .collect::<Vec<_>>()
            .join(";");
        Command::write(PROPERTY, RawValue::Str(updated))
    }

    // Preserve the original record byte-for-byte except for the requested time
    // and weekday fields. The pinned codec documents the last four fields as
    // disputed across firmware; never reconstruct them for a timing edit.
    fn timing_record(&self, id: i64) -> anyhow::Result<(usize, Vec<&str>)> {
        let slot = self.target(id)?;
        let mut records = self
            .raw
            .split(';')
            .enumerate()
            .filter_map(|(index, record)| {
                let fields: Vec<_> = record.splitn(6, '-').collect();
                (fields.first().and_then(|key| key.parse::<i64>().ok()) == Some(id))
                    .then_some((index, fields))
            });
        let (index, fields) = records.next().ok_or(Failure(StatusCode::NOT_FOUND))?;
        anyhow::ensure!(
            records.next().is_none() && fields.len() == 6,
            "ambiguous schedule record"
        );
        anyhow::ensure!(
            matches!(fields[1], "0" | "1" | "2")
                && matches!(fields[4], "0" | "1")
                && fields[3].len() <= 7
                && !fields[3].is_empty()
                && fields[3].bytes().all(|byte| matches!(byte, b'0' | b'1'))
                && fields[2] == slot.time.to_string(),
            "unsupported schedule timing format"
        );
        Ok((index, fields))
    }

    fn edit_timing(
        &self,
        id: i64,
        time: &str,
        days: &[bool; 7],
    ) -> anyhow::Result<Option<Command>> {
        let slot = self.target(id)?;
        let (index, fields) = self.timing_record(id)?;
        let parsed = HhMm::parse(time)?;
        anyhow::ensure!(parsed.to_string() == time, "expected HH:MM");
        let changed_days = slot.days() != *days;
        anyhow::ensure!(
            !changed_days || !slot.once() && days.iter().any(|day| *day),
            "invalid weekdays for this schedule"
        );
        if !changed_days && slot.time == parsed {
            return Ok(None);
        }
        let mask = if changed_days {
            schedule::mask_from_days(days)
        } else {
            fields[3].to_owned()
        };
        let record = format!(
            "{}-{}-{}-{}-{}-{}",
            fields[0], fields[1], time, mask, fields[4], fields[5]
        );
        let mut records: Vec<_> = self.raw.split(';').collect();
        records[index] = &record;
        Ok(Some(Command::write(
            PROPERTY,
            RawValue::Str(records.join(";")),
        )))
    }

    // Only the observed 1-0-0 room scope is editable. Preserve all record fields
    // and the undecoded bits of each room; never reconstruct an opaque scope.
    fn editable_rooms(&self, id: i64) -> anyhow::Result<(usize, Vec<&str>, Vec<RoomTask>)> {
        let (index, fields) = self.timing_record(id)?;
        let tail: Vec<_> = fields[5].split('-').collect();
        anyhow::ensure!(
            tail.len() == 4 && tail.starts_with(&["1", "0", "0"]),
            "unknown room schedule scope"
        );
        let tasks = self
            .target(id)?
            .room_tasks()
            .ok_or_else(|| anyhow::anyhow!("unknown room tasks"))?;
        let mut seen = HashSet::new();
        anyhow::ensure!(
            !tasks.is_empty()
                && tasks.len() <= 63
                && tasks
                    .iter()
                    .all(|task| RoomSettings::from_task(task).valid() && seen.insert(task.room)),
            "invalid room tasks"
        );
        anyhow::ensure!(
            tail[3]
                == tasks
                    .iter()
                    .map(|task| task.raw.to_string())
                    .collect::<Vec<_>>()
                    .join(","),
            "ambiguous room encoding"
        );
        Ok((index, fields, tasks))
    }

    fn edit_rooms(&self, id: i64, requested: &[RoomSettings]) -> anyhow::Result<Option<Command>> {
        let (index, fields, mut tasks) = self.editable_rooms(id)?;
        anyhow::ensure!(
            requested.len() == tasks.len()
                && requested
                    .iter()
                    .zip(&tasks)
                    .all(|(settings, task)| settings.valid() && settings.room == task.room),
            "room selection or order changed"
        );
        if requested
            .iter()
            .zip(&tasks)
            .all(|(settings, task)| settings == &RoomSettings::from_task(task))
        {
            return Ok(None);
        }
        for (task, settings) in tasks.iter_mut().zip(requested) {
            task.passes = settings.passes;
            task.suction = settings.suction;
            task.mode = settings.mode;
            task.wetness = settings.wetness;
        }
        let encoded = tasks
            .iter()
            .map(|task| task.encode().to_string())
            .collect::<Vec<_>>()
            .join(",");
        let record = format!(
            "{}-{}-{}-{}-{}-1-0-0-{}",
            fields[0], fields[1], fields[2], fields[3], fields[4], encoded
        );
        let mut records: Vec<_> = self.raw.split(';').collect();
        records[index] = &record;
        Ok(Some(Command::write(
            PROPERTY,
            RawValue::Str(records.join(";")),
        )))
    }

    fn target(&self, id: i64) -> anyhow::Result<&ScheduleSlot> {
        let mut matches = self.slots.iter().filter(|slot| slot.id == id);
        let slot = matches
            .next()
            .filter(|slot| !slot.invalid())
            .ok_or(Failure(StatusCode::NOT_FOUND))?;
        if matches.next().is_some() {
            return Err(Failure(StatusCode::CONFLICT).into());
        }
        Ok(slot)
    }
}

#[derive(Clone, Debug, Deserialize, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoomSettings {
    room: u8,
    passes: u8,
    suction: u8,
    mode: u8,
    wetness: u8,
}

impl RoomSettings {
    fn valid(&self) -> bool {
        (1..=63).contains(&self.room)
            && (1..=3).contains(&self.passes)
            && self.suction <= 3
            && self.mode <= 2
            && (1..=32).contains(&self.wetness)
    }
    fn new_task(&self) -> RoomTask {
        RoomTask::new(
            self.room,
            self.passes,
            self.suction,
            self.mode,
            self.wetness,
        )
    }
    fn from_task(task: &RoomTask) -> Self {
        Self {
            room: task.room,
            passes: task.passes,
            suction: task.suction,
            mode: task.mode,
            wetness: task.wetness,
        }
    }
}

fn room_options(task: &RoomTask) -> (u8, u8, u8, u8, u8) {
    (
        task.room,
        task.passes,
        task.suction,
        task.mode,
        task.wetness,
    )
}

fn revision(raw: &str) -> Uuid {
    Uuid::new_v5(&Uuid::NAMESPACE_OID, raw.trim_matches(';').as_bytes())
}

fn without_record(raw: &str, id: i64) -> String {
    raw.split(';')
        .filter(|record| {
            record
                .split_once('-')
                .and_then(|(key, _)| key.parse::<i64>().ok())
                != Some(id)
        })
        .collect::<Vec<_>>()
        .join(";")
}

pub async fn execute(
    robot: &Robot,
    base: Uuid,
    change: &Change,
    mut stop: watch::Receiver<u64>,
    dispatch: &mut Dispatch<'_>,
) -> anyhow::Result<Outcome> {
    let plan = tokio::select! {
        biased;
        _ = stop.changed() => return Err(Failure(StatusCode::CONFLICT).into()),
        result = tokio::time::timeout_at(dispatch.deadline, prepare(robot, change, dispatch)) => {
            result.map_err(|_| Failure(StatusCode::REQUEST_TIMEOUT))??
        }
    };
    let Some((command, expected, removed_id)) = plan.plan(base, change)? else {
        return Ok(Outcome::Verified);
    };
    dispatch.entry.schedule_revision = Some(expected);
    dispatch.entry.schedule_removed_id = removed_id;
    dispatch.before_send(Some(&stop))?;
    let reply = tokio::time::timeout(Duration::from_secs(10), send_once(robot, &command)).await;
    if matches!(reply, Ok(Ok(Some(code))) if code != 0) {
        return Err(Failure(StatusCode::UNPROCESSABLE_ENTITY).into());
    }
    let verified = tokio::select! {
        biased;
        _ = stop.changed() => false,
        result = tokio::time::timeout(Duration::from_secs(6), async {
            for delay in [300, 800, 1200] {
                tokio::time::sleep(Duration::from_millis(delay)).await;
                if let Ok(Some(list)) = read(robot).await
                    && list.verifies(expected, removed_id)
                {
                    return true;
                }
            }
            false
        }) => result.unwrap_or(false),
    };
    Ok(if verified {
        Outcome::Verified
    } else if matches!(reply, Ok(Ok(Some(0)))) {
        Outcome::Accepted
    } else {
        Outcome::Unknown
    })
}

impl ScheduleList {
    pub fn verifies(&self, expected: Uuid, removed_id: Option<i64>) -> bool {
        match removed_id {
            Some(id) => {
                !self
                    .slots
                    .iter()
                    .any(|slot| slot.id == id && !slot.invalid())
                    && revision(&without_record(&self.raw, id)) == expected
            }
            None => self.revision() == expected,
        }
    }
}

async fn prepare(
    robot: &Robot,
    change: &Change,
    dispatch: &Dispatch<'_>,
) -> anyhow::Result<ScheduleList> {
    if let Change::Add { draft } = change {
        let id = draft.floor.parse::<i64>()?;
        let (map, status) = tokio::try_join!(
            async {
                crate::maps::read_target(robot, id, &draft.map_revision)
                    .await
                    .map_err(|_| anyhow::Error::from(Failure(StatusCode::CONFLICT)))
            },
            crate::commands::fresh(robot, &[crate::commands::WETNESS]),
        )?;
        anyhow::ensure!(
            draft.rooms.iter().all(|&id| map
                .rooms
                .get(&u32::from(id))
                .is_some_and(|room| !room.hidden)),
            "invalid rooms"
        );
        anyhow::ensure!(
            crate::commands::wetness_level(robot, &status).is_some(),
            "room schedules unavailable"
        );
    }
    if matches!(change, Change::EditRooms { .. }) {
        let status = crate::commands::fresh(robot, &[crate::commands::WETNESS]).await?;
        anyhow::ensure!(
            crate::commands::wetness_level(robot, &status).is_some(),
            "room schedules unavailable"
        );
    }
    // Read last, after the slower floor lookup, to shrink the window for a
    // concurrent change in the original app. The wire protocol has no CAS.
    let list = read(robot)
        .await
        .map_err(|_| Failure(StatusCode::BAD_GATEWAY))?
        .ok_or(Failure(StatusCode::UNPROCESSABLE_ENTITY))?;
    check_previous(&list, dispatch)?;
    Ok(list)
}

fn check_previous(list: &ScheduleList, dispatch: &Dispatch<'_>) -> anyhow::Result<()> {
    let entries = dispatch
        .journal
        .for_device(dispatch.entry.device_id)
        .map_err(|_| Failure(StatusCode::SERVICE_UNAVAILABLE))?;
    for (id, mut entry) in entries {
        if id == dispatch.id || !entry.blocks_schedule() {
            continue;
        }
        if !entry
            .schedule_revision
            .is_some_and(|expected| list.verifies(expected, entry.schedule_removed_id))
        {
            return Err(Failure(StatusCode::LOCKED).into());
        }
        entry.schedule_resolved = true;
        dispatch
            .journal
            .finish(id, &entry)
            .map_err(|_| Failure(StatusCode::SERVICE_UNAVAILABLE))?;
    }
    Ok(())
}

impl ScheduleList {
    fn plan(
        &self,
        base: Uuid,
        change: &Change,
    ) -> anyhow::Result<Option<(Command, Uuid, Option<i64>)>> {
        if self.revision() != base {
            return Err(Failure(StatusCode::CONFLICT).into());
        }
        let command = match change {
            Change::Add { draft } => {
                let slot = draft.slot(
                    self.next_id()
                        .ok_or_else(|| anyhow::anyhow!("schedule id overflow"))?,
                )?;
                if self.contains_equivalent(&slot) {
                    return Err(Failure(StatusCode::CONFLICT).into());
                }
                self.add(&slot)
            }
            Change::Toggle { id, enabled } => {
                if self.target(*id)?.enabled() == *enabled {
                    return Ok(None);
                }
                self.toggle(*id, *enabled)
            }
            Change::EditTiming { id, time, days } => {
                let Some(command) = self.edit_timing(*id, time, days)? else {
                    return Ok(None);
                };
                command
            }
            Change::EditRooms { id, tasks } => {
                let Some(command) = self.edit_rooms(*id, tasks)? else {
                    return Ok(None);
                };
                command
            }
            Change::Delete { id } => {
                self.target(*id)?;
                return Ok(Some((
                    commands::delete_schedule(*id),
                    revision(&without_record(&self.raw, *id)),
                    Some(*id),
                )));
            }
        };
        let Command::SetProperty {
            value: RawValue::Str(expected),
            ..
        } = &command
        else {
            unreachable!()
        };
        let expected = revision(expected);
        Ok(Some((command, expected, None)))
    }
}

pub async fn read(robot: &Robot) -> anyhow::Result<Option<ScheduleList>> {
    use dreame::robot::Link;
    let result = robot.link().read(&[PROPERTY]).await?;
    let value = result
        .into_iter()
        .find(|p| p.id == PROPERTY && p.code == 0)
        .and_then(|p| p.value);
    let raw = match value {
        Some(RawValue::Str(text)) if text.trim() != "0" => text,
        Some(RawValue::Str(_)) | Some(RawValue::Int(0)) => String::new(),
        _ => return Ok(None),
    };
    let slots = schedule::decode(&RawValue::Str(raw.clone()))?;
    Ok(Some(ScheduleList { raw, slots }))
}
use crate::commands::{Dispatch, Failure, Outcome, send_once};

#[cfg(test)]
mod tests {
    use super::*;

    fn list(raw: &str) -> ScheduleList {
        ScheduleList {
            slots: schedule::decode(&RawValue::Str(raw.to_owned())).unwrap(),
            raw: raw.to_owned(),
        }
    }

    #[test]
    fn stale_revision_and_duplicate_add_are_rejected() {
        let draft: Draft = serde_json::from_value(json!({
            "floor":"5", "mapRevision":"floor", "rooms":[2], "time":"12:15",
            "days":[false,false,false,true,false,false,false], "weekly":true,
            "passes":3, "suction":2, "mode":1, "wetness":32
        }))
        .unwrap();
        let before = list("");
        let change = Change::Add { draft };
        let (
            Command::SetProperty {
                value: RawValue::Str(after),
                ..
            },
            expected,
            _,
        ) = before.plan(before.revision(), &change).unwrap().unwrap()
        else {
            panic!()
        };
        let after = list(&after);
        assert!(after.verifies(expected, None));
        assert!(after.plan(before.revision(), &change).is_err());
        assert!(after.plan(after.revision(), &change).is_err());
    }

    #[test]
    fn add_individual_room_settings_in_one_verified_list_write() {
        let input = json!({
            "floor":"5", "mapRevision":"floor", "rooms":[4,2], "time":"12:15",
            "days":[false,false,false,true,false,false,false], "weekly":true,
            "passes":1, "suction":1, "mode":2, "wetness":16,
            "roomTasks":[{"room":4,"passes":3,"suction":3,"mode":0,"wetness":16},
                         {"room":2,"passes":2,"suction":1,"mode":1,"wetness":24}]
        });
        let draft: Draft = serde_json::from_value(input.clone()).unwrap();
        let before = list("6-0-18:00-0000011-0-1-1-3-0");
        let change = Change::Add { draft };
        let (
            Command::SetProperty {
                value: RawValue::Str(updated),
                ..
            },
            expected,
            removed,
        ) = before.plan(before.revision(), &change).unwrap().unwrap()
        else {
            panic!()
        };
        assert!(updated.starts_with("6-0-18:00-0000011-0-1-1-3-0;"));
        assert!(removed.is_none());
        let after = list(&updated);
        assert!(after.verifies(expected, None));
        let value = after.value();
        let item = &value["items"][1];
        assert_eq!(item["rooms"], json!([4, 2]));
        assert_eq!(item["roomTasks"], input["roomTasks"]);
        assert!(after.plan(before.revision(), &change).is_err());
        assert!(after.plan(after.revision(), &change).is_err());
        assert!(!list(&updated.replace("18:00", "19:00")).verifies(expected, None));

        for bad in [
            json!([]),
            json!([input["roomTasks"][0].clone()]),
            json!([input["roomTasks"][1].clone(), input["roomTasks"][0].clone()]),
            json!([input["roomTasks"][0].clone(), input["roomTasks"][0].clone()]),
            json!([input["roomTasks"][0].clone(), {"room":2,"passes":4,"suction":1,"mode":1,"wetness":24}]),
            json!([input["roomTasks"][0].clone(), {"room":2,"passes":2,"suction":1,"mode":1,"wetness":0}]),
        ] {
            let mut invalid = input.clone();
            invalid["roomTasks"] = bad;
            let draft: Draft = serde_json::from_value(invalid).unwrap();
            assert!(draft.slot(1).is_err());
        }
        let mut legacy = input;
        legacy.as_object_mut().unwrap().remove("roomTasks");
        let draft: Draft = serde_json::from_value(legacy).unwrap();
        let tasks = draft.slot(1).unwrap().room_tasks().unwrap();
        assert_eq!(
            tasks.iter().map(room_options).collect::<Vec<_>>(),
            vec![(4, 1, 1, 2, 16), (2, 1, 1, 2, 16)]
        );
    }

    #[test]
    fn timing_edit_preserves_state_scope_opaque_fields_and_other_records() {
        let original = ";4-2-09:00-1111100-1-0-2-2-opaque-with-dashes;6-0-18:00-0000011-0-1-1-3-0;";
        let before = list(original);
        let change = Change::EditTiming {
            id: 4,
            time: "10:15".into(),
            days: [false, false, false, true, false, false, false],
        };
        let (
            Command::SetProperty {
                value: RawValue::Str(updated),
                ..
            },
            expected,
            removed,
        ) = before.plan(before.revision(), &change).unwrap().unwrap()
        else {
            panic!()
        };
        assert_eq!(updated, original.replace("09:00-1111100", "10:15-0000100"));
        assert!(removed.is_none());
        let after = list(&updated);
        assert!(after.verifies(expected, None));
        assert!(!list(&updated.replace("18:00", "19:00")).verifies(expected, None));
        assert!(after.plan(before.revision(), &change).is_err());
        assert!(after.plan(after.revision(), &change).unwrap().is_none());
        assert_eq!(after.value()["items"][0]["timingEditable"], true);
    }

    #[test]
    fn room_edit_matches_observed_codec_and_preserves_other_records() {
        // r2579a samples in the pinned codec: room 10 -> 3 passes, room 12 -> max suction.
        let raw = ";1-1-22:00-1111111-1-1-0-0-1126240522,1126240524;6-0-18:00-0000011-0-1-1-3-0;";
        let before = list(raw);
        let (_, _, original) = before.editable_rooms(1).unwrap();
        let mut tasks: Vec<_> = original.iter().map(RoomSettings::from_task).collect();
        assert_eq!(before.value()["items"][0]["roomTasks"], json!(tasks));
        tasks[0].passes = 3;
        tasks[1].suction = 3;
        let change = Change::EditRooms {
            id: 1,
            tasks: tasks.clone(),
        };
        let (
            Command::SetProperty {
                value: RawValue::Str(updated),
                ..
            },
            expected,
            removed,
        ) = before.plan(before.revision(), &change).unwrap().unwrap()
        else {
            panic!()
        };
        assert_eq!(
            updated,
            raw.replace("1126240522,1126240524", "1126241034,1126371596")
        );
        assert!(removed.is_none());
        let after = list(&updated);
        assert!(after.verifies(expected, None));
        assert!(!list(&updated.replace("18:00", "19:00")).verifies(expected, None));
        assert!(after.plan(before.revision(), &change).is_err());
        assert!(after.plan(after.revision(), &change).unwrap().is_none());
        assert!(after.value()["items"][1]["roomTasks"].is_null());
    }

    #[test]
    fn room_edit_preserves_opaque_bits_and_rejects_invalid_or_changed_rooms() {
        let raw = format!(
            "1-2-22:00-1111111-1-1-0-0-{},1126240524",
            1126240522u32 ^ (1 << 12)
        );
        let before = list(&raw);
        let (_, _, original) = before.editable_rooms(1).unwrap();
        let mut tasks: Vec<_> = original.iter().map(RoomSettings::from_task).collect();
        tasks[0].mode = 0;
        let Command::SetProperty {
            value: RawValue::Str(updated),
            ..
        } = before.edit_rooms(1, &tasks).unwrap().unwrap()
        else {
            panic!()
        };
        let after = list(&updated);
        let (_, _, decoded) = after.editable_rooms(1).unwrap();
        assert_eq!(
            decoded[0].raw & !(0xf << 20),
            original[0].raw & !(0xf << 20)
        );
        assert_eq!(decoded[0].mode, 0);
        assert_eq!(decoded[1].raw, original[1].raw);
        assert_eq!(after.slots[0].state, 2);
        assert!(before.edit_rooms(1, &tasks[..1]).is_err());
        tasks.swap(0, 1);
        assert!(before.edit_rooms(1, &tasks).is_err());
        tasks.swap(0, 1);
        tasks[0].wetness = 0;
        assert!(before.edit_rooms(1, &tasks).is_err());
        for raw in [
            "1-1-22:00-1111111-1-0-0-0-1126240522",
            "1-1-22:00-1111111-1-1-1-0-1126240522",
            "1-1-22:00-1111111-1-1-0-0-1126240522,1126240522",
            "1-1-22:00-1111111-1-1-0-0-0",
            "1-1-22:00-1111111-1-1-0-0-01126240522",
        ] {
            let before = list(raw);
            assert!(before.editable_rooms(1).is_err(), "{raw}");
            assert!(before.value()["items"][0]["roomTasks"].is_null());
        }
    }

    #[test]
    fn timing_edit_rejects_invalid_or_ambiguous_input_and_preserves_once_mask() {
        let before = list("4-0-09:00-1-0-0-2-2-opaque");
        let days = before.slots[0].days();
        let Command::SetProperty {
            value: RawValue::Str(updated),
            ..
        } = before.edit_timing(4, "10:15", &days).unwrap().unwrap()
        else {
            panic!()
        };
        assert_eq!(updated, "4-0-10:15-1-0-0-2-2-opaque");
        assert!(before.edit_timing(4, "10:15", &[true; 7]).is_err());
        assert!(before.edit_timing(4, "9:15", &days).is_err());
        for raw in [
            "4-3-09:00-1-1-0-2-2-opaque",
            "4-1-09:00-12-1-0-2-2-opaque",
            "4-1-09:00-1-2-0-2-2-opaque",
            "4-1-09:00-1-1-0-2-2-opaque;4-0-09:00-1-1-0-2-2-opaque",
        ] {
            assert!(list(raw).edit_timing(4, "10:15", &days).is_err(), "{raw}");
        }
        let weekly = list("4-1-09:00-1111100-1-0-2-2-opaque");
        assert!(weekly.edit_timing(4, "10:15", &[false; 7]).is_err());
    }

    #[tokio::test]
    async fn lost_write_reply_is_verified_by_reading_the_entire_list_without_resending() {
        use dreame_cloud::http::BoxFuture;
        use dreame_cloud::{
            CloudClient, CloudConfig, DeviceInfo, HttpRequest, HttpResponse, HttpTransport, Region,
        };
        use std::sync::{
            Arc, Mutex,
            atomic::{AtomicUsize, Ordering},
        };

        const ORIGINAL: &str = "4-0-09:00-1111100-1-0-2-2-opaque;6-1-18:00-0000011-1-0-1-3-0";
        struct Transport {
            raw: Mutex<String>,
            writes: AtomicUsize,
            hold_read: tokio::sync::Notify,
            interrupt_read: bool,
        }
        impl HttpTransport for Transport {
            fn send(&self, req: HttpRequest) -> BoxFuture<'_, dreame_cloud::Result<HttpResponse>> {
                Box::pin(async move {
                    let reply = if req.path().ends_with("/oauth/token") {
                        json!({"access_token":"test","refresh_token":"test"})
                    } else {
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        let data = &payload["data"];
                        let result = match data["method"].as_str().unwrap() {
                            "get_properties" => {
                                if self.interrupt_read {
                                    self.hold_read.notify_one();
                                    std::future::pending::<()>().await;
                                }
                                json!([{"siid":8,"piid":2,"code":0,"value":*self.raw.lock().unwrap()}])
                            }
                            "set_properties" => {
                                self.writes.fetch_add(1, Ordering::Relaxed);
                                *self.raw.lock().unwrap() =
                                    data["params"][0]["value"].as_str().unwrap().into();
                                return Err(dreame_cloud::Error::NoAck);
                            }
                            method => panic!("unexpected method: {method}"),
                        };
                        json!({"code":0,"success":true,"data":{"result":result}})
                    };
                    Ok(HttpResponse {
                        status: 200,
                        body: serde_json::to_vec(&reply).unwrap(),
                    })
                })
            }
        }
        for interrupt_read in [false, true] {
            let transport = Arc::new(Transport {
                raw: Mutex::new(ORIGINAL.into()),
                writes: Default::default(),
                hold_read: Default::default(),
                interrupt_read,
            });
            let client = CloudClient::login_with(
                CloudConfig::default().with_transport(transport.clone()),
                Region::Eu,
                "test@example.invalid",
                "test",
            )
            .await
            .unwrap();
            let robot = Robot::cloud(
                Arc::new(client),
                DeviceInfo {
                    did: "test".into(),
                    ..Default::default()
                },
            );
            let (signal, stop) = watch::channel(0);
            let id = Uuid::new_v4();
            let dir = std::env::temp_dir().join(format!("dreame-test-{id}"));
            let journal = crate::journal::Journal::new(&dir);
            let mut entry = crate::journal::Entry {
                device_id: Uuid::new_v4(),
                outcome: None,
                rejected: false,
                kind: Some("scheduleToggle".into()),
                issued_at: 0,
                dispatched: Some(false),
                ..crate::journal::Entry::default()
            };
            journal.reserve(id, &entry).unwrap();
            let mut dispatch = Dispatch {
                routes: None,
                authorize: None,
                id,
                deadline: tokio::time::Instant::now() + Duration::from_secs(2),
                journal: &journal,
                entry: &mut entry,
            };
            let change = Change::Toggle {
                id: 4,
                enabled: true,
            };
            let run = execute(&robot, revision(ORIGINAL), &change, stop, &mut dispatch);
            if interrupt_read {
                let (result, _) = tokio::join!(run, async {
                    tokio::time::timeout(Duration::from_secs(1), transport.hold_read.notified())
                        .await
                        .unwrap();
                    signal.send_replace(1);
                });
                assert_eq!(
                    result.unwrap_err().downcast_ref::<Failure>().unwrap().0,
                    StatusCode::CONFLICT
                );
                assert_eq!(transport.writes.load(Ordering::Relaxed), 0);
            } else {
                assert!(matches!(run.await.unwrap(), Outcome::Verified));
                assert_eq!(transport.writes.load(Ordering::Relaxed), 1);
                assert_eq!(
                    *transport.raw.lock().unwrap(),
                    ORIGINAL.replacen("4-0-", "4-1-", 1)
                );
            }
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn an_unresolved_write_blocks_a_different_plan_until_the_current_list_matches() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let journal = crate::journal::Journal::new(&dir);
        let previous = Uuid::new_v4();
        let device = Uuid::new_v4();
        let new_list = "4-1-09:00-1111100-1-0-2-2-opaque;6-0-18:00-0000011-1-0-1-3-0";
        journal
            .reserve(
                previous,
                &crate::journal::Entry {
                    device_id: device,
                    outcome: Some(Outcome::Unknown),
                    dispatched: Some(true),
                    schedule_revision: Some(revision(new_list)),
                    ..Default::default()
                },
            )
            .unwrap();
        let mut entry = crate::journal::Entry {
            device_id: device,
            ..Default::default()
        };
        let dispatch = Dispatch {
            routes: None,
            authorize: None,
            id: Uuid::new_v4(),
            journal: &journal,
            entry: &mut entry,
            deadline: tokio::time::Instant::now() + Duration::from_secs(2),
        };
        let list = |raw: &str| ScheduleList {
            raw: raw.into(),
            slots: schedule::decode(&RawValue::Str(raw.into())).unwrap(),
        };
        let external = new_list.replacen("18:00", "20:00", 1);
        let error = check_previous(&list(&external), &dispatch).unwrap_err();
        assert_eq!(
            error.downcast_ref::<Failure>().unwrap().0,
            StatusCode::LOCKED
        );
        check_previous(&list(new_list), &dispatch).unwrap();
        let recorded = journal.get(previous).unwrap().unwrap();
        assert!(!recorded.blocks_schedule());
        assert!(matches!(recorded.outcome, Some(Outcome::Unknown)));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn adding_and_enabling_preserve_the_other_slots_on_the_robot() {
        let raw =
            "4-1-09:00-1111100-1-0-2-2-opaque-with-dashes;6-0-18:00-0000011-1-0-1-3-0".to_string();
        let list = ScheduleList {
            slots: schedule::decode(&RawValue::Str(raw.clone())).unwrap(),
            raw: raw.clone(),
        };
        let draft: Draft = serde_json::from_value(json!({
            "floor": "5", "mapRevision": "map", "rooms": [2,3], "time": "12:15", "days": [false,false,false,true,false,false,false],
            "weekly": true, "passes": 3, "suction": 2, "mode": 1, "wetness":32,
        })).unwrap();
        let slot = draft.slot(list.next_id().unwrap()).unwrap();
        assert_eq!(slot.weekdays, "0000100");
        let tasks = slot.room_tasks().unwrap();
        assert_eq!(tasks[0].passes, 3);
        assert_eq!(tasks[0].wetness, 32);
        let Command::SetProperty {
            value: RawValue::Str(updated),
            ..
        } = list.add(&slot)
        else {
            panic!()
        };
        assert!(updated.starts_with(&format!("{raw};7-1-12:15-0000100-1-")));
        let Command::SetProperty {
            value: RawValue::Str(toggled),
            ..
        } = list.toggle(6, true)
        else {
            panic!()
        };
        assert_eq!(toggled, raw.replace(";6-0-", ";6-1-"));
    }
}
