use dreame::Robot;
use dreame_cloud::{PropId, RawValue};
use dreame_model::codec::{
    HhMm,
    schedule::{self, RoomTask, ScheduleSlot},
};
use dreame_model::{Command, commands};
use serde::Deserialize;
use serde_json::{Value, json};

const PROPERTY: PropId = PropId::new(8, 2);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    pub floor: String,
    pub rooms: Vec<u8>,
    time: String,
    days: [bool; 7],
    weekly: bool,
    passes: u8,
    suction: u8,
    mode: u8,
    wetness: u8,
}

impl Draft {
    pub fn slot(&self, id: i64) -> anyhow::Result<ScheduleSlot> {
        anyhow::ensure!(
            !self.rooms.is_empty() && self.rooms.len() <= 63 && self.rooms.iter().all(|id| *id > 0),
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
        let tasks: Vec<_> = self
            .rooms
            .iter()
            .map(|&id| RoomTask::new(id, self.passes, self.suction, self.mode, self.wetness))
            .collect();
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
    pub fn value(&self) -> Value {
        json!({"items": self.slots.iter().filter(|s| !s.invalid()).map(|s| json!({
            "id": s.id, "time": s.time.to_string(), "days": s.days(), "weekly": !s.once(),
            "enabled": s.enabled(),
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

    pub fn has(&self, id: i64) -> bool {
        self.slots
            .iter()
            .any(|slot| slot.id == id && !slot.invalid())
    }

    pub fn matches(&self, expected: &ScheduleSlot) -> bool {
        self.slots.iter().any(|slot| {
            slot.id == expected.id
                && slot.enabled()
                && slot.time == expected.time
                && slot.days() == expected.days()
                && slot.once() == expected.once()
                && slot.room_tasks() == expected.room_tasks()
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

    pub fn enabled(&self, id: i64) -> Option<bool> {
        self.slots
            .iter()
            .find(|slot| slot.id == id && !slot.invalid())
            .map(ScheduleSlot::enabled)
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

pub fn delete(id: i64) -> Command {
    commands::delete_schedule(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adding_and_enabling_preserve_the_other_slots_on_the_robot() {
        let raw =
            "4-1-09:00-1111100-1-0-2-2-opaque-with-dashes;6-0-18:00-0000011-1-0-1-3-0".to_string();
        let list = ScheduleList {
            slots: schedule::decode(&RawValue::Str(raw.clone())).unwrap(),
            raw: raw.clone(),
        };
        let draft: Draft = serde_json::from_value(json!({
            "floor": "5", "rooms": [2,3], "time": "12:15", "days": [false,false,false,true,false,false,false],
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
