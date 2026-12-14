use dreame::Setting;
use dreame_cloud::{PropId, RawValue};
use dreame_model::{Command, Status, codec::auto_switch::AutoSwitchSettings};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum DeviceSetting {
    Volume { value: u8 },
    ChildLock { value: bool },
    CarpetBoost { value: bool },
    ResumeCleaning { value: bool },
    CustomizedCleaning { value: bool },
    SelfClean { value: bool },
    AutoEmptyFrequency { value: u8 },
    AutoDry { value: bool },
    MopExtend { value: bool },
    SideReach { value: bool },
    CollisionAvoidance { value: bool },
    FloorDirection { value: bool },
    IntensiveCarpet { value: bool },
    GapCleaning { value: bool },
    MopUnderFurniture { value: bool },
    SmartDrying { value: bool },
}

// Auto-switch keys are individual fields in property 4:50, not separate
// MIoT properties. Keep their mapping in one place and never write a whole blob.
const AUTO_DRY: &str = "AutoDry";
const MOP_EXTEND: &str = "MopExtrSwitch";
const SIDE_REACH: &str = "SbrushExtrSwitch";
const COLLISION_AVOIDANCE: &str = "LessColl";
const FLOOR_DIRECTION: &str = "MaterialDirectionClean";
const INTENSIVE_CARPET: &str = "CarpetFineClean";
const GAP_CLEANING: &str = "LacuneMopScalable";
const MOP_UNDER_FURNITURE: &str = "MopScalable2";
const SMART_DRYING: &str = "SmartDrying";

enum SettingTarget {
    Property(Setting),
    AutoSwitch(&'static str, bool),
}

fn auto_switch_value(status: &Status, key: &str) -> Option<bool> {
    match status.settings.as_ref()?.get(key)? {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    }
}

pub const AUTO_EMPTY_FREQUENCY: PropId = PropId::new(15, 2);

pub fn auto_empty_frequency(status: &Status) -> Option<i64> {
    status
        .raw
        .get(&AUTO_EMPTY_FREQUENCY)
        .and_then(RawValue::as_i64)
        .filter(|count| (0..=10).contains(count))
}

impl DeviceSetting {
    fn target(&self) -> SettingTarget {
        use SettingTarget::{AutoSwitch, Property};
        match *self {
            Self::Volume { value } => Property(Setting::Volume(value)),
            Self::ChildLock { value } => Property(Setting::ChildLock(value)),
            Self::CarpetBoost { value } => Property(Setting::CarpetBoost(value)),
            Self::ResumeCleaning { value } => Property(Setting::ResumeCleaning(value)),
            Self::CustomizedCleaning { value } => Property(Setting::CustomizedCleaning(value)),
            Self::SelfClean { value } => Property(Setting::SelfClean(value)),
            Self::AutoEmptyFrequency { value } => Property(Setting::AutoEmptyFrequency(value)),
            Self::AutoDry { value } => AutoSwitch(AUTO_DRY, value),
            Self::MopExtend { value } => AutoSwitch(MOP_EXTEND, value),
            Self::SideReach { value } => AutoSwitch(SIDE_REACH, value),
            Self::CollisionAvoidance { value } => AutoSwitch(COLLISION_AVOIDANCE, value),
            Self::FloorDirection { value } => AutoSwitch(FLOOR_DIRECTION, value),
            Self::IntensiveCarpet { value } => AutoSwitch(INTENSIVE_CARPET, value),
            Self::GapCleaning { value } => AutoSwitch(GAP_CLEANING, value),
            Self::MopUnderFurniture { value } => AutoSwitch(MOP_UNDER_FURNITURE, value),
            Self::SmartDrying { value } => AutoSwitch(SMART_DRYING, value),
        }
    }

    pub fn auto_switch(&self) -> Option<(&'static str, i64)> {
        match self.target() {
            SettingTarget::AutoSwitch(key, value) => Some((key, if value { 1 } else { 0 })),
            SettingTarget::Property(_) => None,
        }
    }

    pub fn property(&self) -> PropId {
        match self.target() {
            SettingTarget::Property(setting) => setting.properties()[0],
            SettingTarget::AutoSwitch(..) => crate::commands::ROUTE,
        }
    }

    pub fn can_set_while_busy(&self) -> bool {
        matches!(self, Self::Volume { .. } | Self::ChildLock { .. })
    }

    pub fn command(&self, status: &Status) -> anyhow::Result<Command> {
        let upstream = match self.target() {
            SettingTarget::AutoSwitch(key, value) => {
                anyhow::ensure!(auto_switch_value(status, key).is_some(), "setting unavailable");
                return Ok(Command::write(crate::commands::ROUTE,
                    AutoSwitchSettings::encode_single(key, if value { 1 } else { 0 })));
            }
            SettingTarget::Property(setting) => setting,
        };
        let id = self.property();
        let reported = status.raw.get(&id).and_then(RawValue::as_i64);
        let range = if matches!(self, Self::Volume { .. }) {
            0..=100
        } else if matches!(self, Self::AutoEmptyFrequency { .. }) {
            0..=10
        } else {
            0..=1
        };
        anyhow::ensure!(
            reported.is_some_and(|n| range.contains(&n)),
            "setting unavailable"
        );
        let mut commands = upstream.commands(status)?;
        anyhow::ensure!(commands.len() == 1, "expected a single setting write");
        Ok(commands.remove(0))
    }
}

pub fn values(status: &Status) -> Value {
    let reported_bool = |siid, piid| {
        status
            .raw
            .get(&PropId::new(siid, piid))
            .and_then(RawValue::as_i64)
            .and_then(|value| match value {
                0 => Some(false),
                1 => Some(true),
                _ => None,
            })
    };
    json!({
        "volume": status.volume.filter(|n| (0..=100).contains(n)),
        "childLock": reported_bool(4, 27),
        "carpetBoost": reported_bool(4, 12),
        "resumeCleaning": reported_bool(4, 11),
        "customizedCleaning": reported_bool(4, 26),
        "selfClean": reported_bool(4, 34),
        "autoDry": auto_switch_value(status, AUTO_DRY),
        "mopExtend": auto_switch_value(status, MOP_EXTEND),
        "sideReach": auto_switch_value(status, SIDE_REACH),
        "collisionAvoidance": auto_switch_value(status, COLLISION_AVOIDANCE),
        "floorDirection": auto_switch_value(status, FLOOR_DIRECTION),
        "intensiveCarpet": auto_switch_value(status, INTENSIVE_CARPET),
        "gapCleaning": auto_switch_value(status, GAP_CLEANING),
        "mopUnderFurniture": auto_switch_value(status, MOP_UNDER_FURNITURE),
        "smartDrying": auto_switch_value(status, SMART_DRYING),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_switch_settings_require_a_reported_boolean_and_write_only_one_key() {
        for (request, key, field) in [
            (DeviceSetting::AutoDry { value: true }, AUTO_DRY, "autoDry"),
            (DeviceSetting::MopExtend { value: true }, MOP_EXTEND, "mopExtend"),
            (DeviceSetting::SideReach { value: true }, SIDE_REACH, "sideReach"),
            (DeviceSetting::CollisionAvoidance { value: true }, COLLISION_AVOIDANCE, "collisionAvoidance"),
            (DeviceSetting::FloorDirection { value: true }, FLOOR_DIRECTION, "floorDirection"),
            (DeviceSetting::IntensiveCarpet { value: true }, INTENSIVE_CARPET, "intensiveCarpet"),
            (DeviceSetting::GapCleaning { value: true }, GAP_CLEANING, "gapCleaning"),
            (DeviceSetting::MopUnderFurniture { value: true }, MOP_UNDER_FURNITURE, "mopUnderFurniture"),
            (DeviceSetting::SmartDrying { value: true }, SMART_DRYING, "smartDrying"),
        ] {
            let mut status = Status::default();
            // The JSON boundary must recognize the public camelCase name and both values.
            let disable: DeviceSetting = serde_json::from_value(json!({"kind": field, "value": false})).unwrap();
            assert_eq!(serde_json::from_value::<DeviceSetting>(json!({"kind": field, "value": true})).unwrap(), request);
            assert!(serde_json::from_value::<DeviceSetting>(json!({"kind": field, "value": 1})).is_err());
            assert_eq!(disable.auto_switch(), Some((key, 0)));
            assert_eq!(request.property(), crate::commands::ROUTE);
            assert_eq!(request.auto_switch(), Some((key, 1)));
            assert!(!request.can_set_while_busy());
            assert!(request.command(&status).is_err());
            assert!(disable.command(&status).is_err());
            assert!(values(&status)[field].is_null());
            for raw in [0, 1, 2, -1] {
                status.update(crate::commands::ROUTE, &RawValue::Str(format!(
                    r#"[{{"k":"{key}","v":{raw}}},{{"k":"CleanRoute","v":4}}]"#)));
                if !matches!(raw, 0 | 1) {
                    assert!(request.command(&status).is_err());
                    assert!(disable.command(&status).is_err());
                    assert!(values(&status)[field].is_null());
                } else {
                    assert_eq!(values(&status)[field], json!(raw == 1));
                    assert_eq!(request.command(&status).unwrap(), Command::write(crate::commands::ROUTE,
                        RawValue::Str(json!({"k": key, "v": 1}).to_string())));
                    assert_eq!(disable.command(&status).unwrap(), Command::write(crate::commands::ROUTE,
                        RawValue::Str(json!({"k": key, "v": 0}).to_string())));
                }
            }
        }
    }

    #[test]
    fn setting_writes_use_the_reported_type_and_refuse_unread_values() {
        let request = DeviceSetting::ChildLock { value: true };
        let id = request.property();
        let mut status = Status::default();
        assert!(request.command(&status).is_err());
        status.update(id, &RawValue::Bool(false));
        assert_eq!(
            request.command(&status).unwrap(),
            Command::write(id, RawValue::Bool(true))
        );
        status.update(id, &RawValue::Int(0));
        assert_eq!(
            request.command(&status).unwrap(),
            Command::write(id, RawValue::Int(1))
        );
        assert!(!DeviceSetting::SelfClean { value: true }.can_set_while_busy());
    }
}
