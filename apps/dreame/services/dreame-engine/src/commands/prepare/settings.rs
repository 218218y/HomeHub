//! Settings of the robot, its consumable counters, and the sound that locates it.
use super::property;
use crate::commands::fresh;
use crate::commands::status::{ACTIVITY, MODE, ROUTE, WATER, WETNESS, free_for_work};
use crate::commands::verify::{Verify, station_proof};
use crate::device_settings::{DeviceSetting, OFF_PEAK_CHARGING, dnd_task_json};
use dreame::Robot;
use dreame_cloud::PropId;
use dreame_model::codec::consumables::Consumable;
use dreame_model::codec::{HhMm, dnd, off_peak};
use dreame_model::{Command, Status, commands as wire};
use serde_json::Value;

type Prepared = anyhow::Result<(Command, Verify)>;

pub(super) fn preflight_properties(setting: &DeviceSetting) -> Vec<PropId> {
    let mut ids = setting.read_properties();
    if setting.property() == ROUTE {
        for id in [MODE, ROUTE, WATER, WETNESS] {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
    }
    ids
}

pub(super) const LOCATE_VOLUME: PropId = PropId::new(7, 1);

pub(super) fn locate(status: &Status) -> Prepared {
    // A fresh response from the speaker service is a conservative prerequisite,
    // not proof the sound was played. There is no observable playback state.
    anyhow::ensure!(
        status.volume.is_some_and(|n| (0..=100).contains(&n)),
        "speaker unavailable"
    );
    Ok((wire::locate(), Verify::Ack))
}

pub(super) fn write(robot: &Robot, status: Status, setting: &DeviceSetting) -> Prepared {
    setting.validate_observation(robot, &status)?;
    let command = setting.command(&status)?;
    if let Some((key, code)) = setting.auto_switch_write(&status)? {
        Ok((command, Verify::Route(key, code, status)))
    } else if let Some(guard) = setting.station_guard() {
        let Command::SetProperty { value, .. } = &command else {
            anyhow::bail!("expected station property write")
        };
        let expected = value
            .as_i64()
            .ok_or_else(|| anyhow::anyhow!("invalid station property value"))?;
        let digest = station_proof(guard, &status)
            .ok_or_else(|| anyhow::anyhow!("station dependencies unavailable"))?;
        Ok((
            command,
            Verify::GuardedStation {
                guard,
                expected,
                digest,
            },
        ))
    } else if setting.property() == OFF_PEAK_CHARGING {
        let Command::SetProperty { value, .. } = &command else {
            anyhow::bail!("expected charging window write")
        };
        let expected = off_peak::OffPeakCharging::decode(value)?;
        Ok((command, Verify::OffPeak(expected)))
    } else if setting.property() == dnd::DND_TASK {
        let Command::SetProperty { value, .. } = &command else {
            anyhow::bail!("expected DND task write")
        };
        let expected =
            dnd_task_json(value).ok_or_else(|| anyhow::anyhow!("invalid DND task write"))?;
        let task_id = dnd_task_id(setting, &expected)?;
        Ok((command, Verify::DndTask(expected, task_id)))
    } else if [dnd::DND_START, dnd::DND_END].contains(&setting.property()) {
        let Command::SetProperty { id, value } = &command else {
            anyhow::bail!("expected DND clock write")
        };
        let verify = Verify::Clock(*id, HhMm::decode(value)?);
        Ok((command, verify))
    } else {
        Ok(property(command))
    }
}

/// The task of the quiet hours that this write is about; the others must stay as they were.
fn dnd_task_id(setting: &DeviceSetting, expected: &Value) -> anyhow::Result<i64> {
    Ok(match setting {
        DeviceSetting::DndTaskEdit { value } => i64::from(value.id),
        DeviceSetting::DndTaskDelete { value } => i64::from(value.id),
        DeviceSetting::DndTaskAdd { .. } => expected
            .as_array()
            .and_then(|tasks| tasks.last())
            .and_then(|task| task.get("id"))
            .and_then(Value::as_i64)
            .ok_or_else(|| anyhow::anyhow!("missing new DND task identity"))?,
        _ => expected[0]["id"]
            .as_i64()
            .ok_or_else(|| anyhow::anyhow!("missing DND task identity"))?,
    })
}

pub(super) async fn reset_consumable(robot: &Robot, id: u32) -> Prepared {
    let part = Consumable::from_siid(id).ok_or_else(|| anyhow::anyhow!("unknown consumable"))?;
    let properties = [ACTIVITY, &[part.percent_prop(), part.time_prop()]].concat();
    let current = fresh(robot, &properties).await?;
    anyhow::ensure!(free_for_work(&current), "robot is busy");
    let before = *current
        .consumables
        .get(&part)
        .ok_or_else(|| anyhow::anyhow!("counter unavailable"))?;
    anyhow::ensure!(
        before.percent.is_some_and(|n| (0..=100).contains(&n))
            || before.time_left.is_some_and(|n| n >= 0),
        "counter unavailable"
    );
    Ok((
        wire::reset_consumable(part),
        Verify::Consumable(part, before),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::Request;
    use dreame_cloud::RawValue;
    use serde_json::json;

    #[test]
    fn setting_preflight_keeps_dependencies_and_route_verification_context() {
        for setting in [
            DeviceSetting::StainAvoidance { value: true },
            DeviceSetting::HotWashing { value: false },
            DeviceSetting::UltraCleanMode { value: true },
            DeviceSetting::AutoDry { value: true },
            DeviceSetting::IntensiveCarpet { value: true },
            DeviceSetting::MopPadSwing {
                value: crate::device_settings::MopPadSwing::Weekly,
            },
        ] {
            let ids = preflight_properties(&setting);
            for id in setting
                .read_properties()
                .into_iter()
                .chain([MODE, ROUTE, WATER, WETNESS])
            {
                assert_eq!(ids.iter().filter(|candidate| **candidate == id).count(), 1);
            }
        }
        let volume = DeviceSetting::Volume { value: 30 };
        assert_eq!(preflight_properties(&volume), volume.read_properties());
    }

    #[test]
    fn locate_is_sound_only_and_cannot_replace_work() {
        let request: Request = serde_json::from_value(json!({"kind":"locate"})).unwrap();
        assert_eq!(request, Request::Locate {});
        assert_eq!(request.kind(), "locate");
        assert!(!request.can_replace_work());
        assert!(!request.can_initiate_motion());
        let mut status = Status::default();
        assert!(locate(&status).is_err());
        status.update(LOCATE_VOLUME, &RawValue::Int(55));
        let (command, verify) = locate(&status).unwrap();
        let Command::Action { id, input } = command else {
            panic!("not an action")
        };
        assert_eq!((id.siid, id.aiid), (7, 1));
        assert!(input.is_empty());
        assert!(matches!(verify, Verify::Ack));
        assert!(serde_json::from_value::<Request>(json!({"kind":"locate","value":1})).is_err());
    }
}
