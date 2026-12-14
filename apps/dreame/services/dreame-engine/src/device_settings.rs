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
    FillLight { value: bool },
    PetFocusedCleaning { value: bool },
    MopExtendFrequency { value: MopExtendFrequency },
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
const FILL_LIGHT: &str = "FillinLight";
const PET_FOCUSED_CLEANING: &str = "PetPartClean";
const MOP_EXTEND_FREQUENCY: &str = "ExtrFreq";

// The public API uses semantic names, never arbitrary vendor codes.
#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MopExtendFrequency {
    Standard,
    Intelligent,
    High,
}

impl MopExtendFrequency {
    fn code(self) -> i64 {
        match self {
            Self::Standard => 7,
            Self::Intelligent => 1,
            Self::High => 2,
        }
    }

    fn from_code(code: i64) -> Option<Self> {
        match code {
            7 => Some(Self::Standard),
            1 => Some(Self::Intelligent),
            2 => Some(Self::High),
            _ => None,
        }
    }
}

// Separate binary settings from the typed multi-value setting. Each shares
// the same single-key write and existing read-back verification.
enum SettingTarget {
    Property(Setting),
    AutoSwitch(&'static str, bool),
    MopExtendFrequency(MopExtendFrequency),
}

fn mop_extend_frequency(status: &Status) -> Option<MopExtendFrequency> {
    // A known frequency alone is not proof that this device can extend its mop.
    // Only permit configuration while extension is reported enabled.
    if auto_switch_value(status, MOP_EXTEND) != Some(true) {
        return None;
    }
    MopExtendFrequency::from_code(status.settings.as_ref()?.get(MOP_EXTEND_FREQUENCY)?)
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
            Self::FillLight { value } => AutoSwitch(FILL_LIGHT, value),
            Self::PetFocusedCleaning { value } => AutoSwitch(PET_FOCUSED_CLEANING, value),
            Self::MopExtendFrequency { value } => SettingTarget::MopExtendFrequency(value),
        }
    }

    pub fn auto_switch(&self) -> Option<(&'static str, i64)> {
        match self.target() {
            SettingTarget::AutoSwitch(key, value) => Some((key, if value { 1 } else { 0 })),
            SettingTarget::MopExtendFrequency(value) => Some((MOP_EXTEND_FREQUENCY, value.code())),
            SettingTarget::Property(_) => None,
        }
    }

    pub fn property(&self) -> PropId {
        match self.target() {
            SettingTarget::Property(setting) => setting.properties()[0],
            SettingTarget::AutoSwitch(..) | SettingTarget::MopExtendFrequency(_) => crate::commands::ROUTE,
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
            SettingTarget::MopExtendFrequency(value) => {
                anyhow::ensure!(mop_extend_frequency(status).is_some(), "mop extension frequency unavailable");
                return Ok(Command::write(crate::commands::ROUTE,
                    AutoSwitchSettings::encode_single(MOP_EXTEND_FREQUENCY, value.code())));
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
        "fillLight": auto_switch_value(status, FILL_LIGHT),
        "petFocusedCleaning": auto_switch_value(status, PET_FOCUSED_CLEANING),
        "mopExtendFrequency": mop_extend_frequency(status),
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
            (DeviceSetting::FillLight { value: true }, FILL_LIGHT, "fillLight"),
            (DeviceSetting::PetFocusedCleaning { value: true }, PET_FOCUSED_CLEANING, "petFocusedCleaning"),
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
    fn mop_extend_frequency_requires_enabled_extension_and_known_codes() {
        let mut status = Status::default();
        let id = crate::commands::ROUTE;
        for (name, expected) in [("standard", 7), ("intelligent", 1), ("high", 2)] {
            let request: DeviceSetting = serde_json::from_value(json!({"kind":"mopExtendFrequency", "value":name})).unwrap();
            assert_eq!(request.property(), id);
            assert_eq!(request.auto_switch(), Some((MOP_EXTEND_FREQUENCY, expected)));
            assert!(!request.can_set_while_busy());
            for (extend, current) in [(None, Some(1)), (Some(0), Some(1)), (Some(2), Some(1)),
                (Some(1), None), (Some(1), Some(-1)), (Some(1), Some(0)), (Some(1), Some(3))] {
                let mut entries = vec![json!({"k":"CleanRoute", "v":4})];
                if let Some(v) = extend { entries.push(json!({"k":MOP_EXTEND, "v":v})); }
                if let Some(v) = current { entries.push(json!({"k":MOP_EXTEND_FREQUENCY, "v":v})); }
                status.update(id, &RawValue::Str(json!(entries).to_string()));
                assert!(values(&status)["mopExtendFrequency"].is_null());
                assert!(request.command(&status).is_err());
            }
            for (current, current_name) in [(7, "standard"), (1, "intelligent"), (2, "high")] {
                status.update(id, &RawValue::Str(json!([
                    {"k":MOP_EXTEND,"v":1}, {"k":MOP_EXTEND_FREQUENCY,"v":current}, {"k":"CleanRoute","v":4}
                ]).to_string()));
                assert_eq!(values(&status)["mopExtendFrequency"], json!(current_name));
                assert_eq!(request.command(&status).unwrap(), Command::write(id,
                    RawValue::Str(json!({"k":MOP_EXTEND_FREQUENCY,"v":expected}).to_string())));
            }
        }
        for invalid in [json!(1), json!(false), json!("unknown"), json!(null)] {
            assert!(serde_json::from_value::<DeviceSetting>(json!({"kind":"mopExtendFrequency", "value":invalid})).is_err());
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
