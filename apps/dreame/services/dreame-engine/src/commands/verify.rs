use super::fresh;
use super::status::{MODE, ROUTE, STATE, STATION, WATER, WETNESS, genius, phase, station_state};
use crate::{maintenance, maps};
use crate::device_settings::{OFF_PEAK_CHARGING, off_peak_charging};
use dreame_model::codec::{off_peak::OffPeakCharging, HhMm, dnd::DND_TASK};
use crate::device_settings::dnd_task_json;
use dreame::Robot;
use dreame_cloud::{PropId, RawValue};
use dreame_model::Status;
use dreame_model::codec::consumables::{Consumable, ConsumableLife};
use dreame_model::enums::SelfWashBaseStatus;
use serde::Deserialize;
use std::time::Duration;

pub(super) enum Verify {
    State(&'static str),
    Station(SelfWashBaseStatus),
    Property(PropId, RawValue),
    OffPeak(OffPeakCharging),
    Clock(PropId, HhMm),
    DndTask(serde_json::Value),
    Mode {
        expected: RawValue,
        genius: Option<i64>,
        already_set: bool,
    },
    Route(&'static str, i64, Status),
    MapEdit(i64, maps::VerifyEdit),
    Consumable(Consumable, ConsumableLife),
    Ack,
    NativeShortcut(u32),
}

#[derive(Deserialize, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Check {
    Property {
        siid: u32,
        piid: u32,
        expected: i64,
        manual: bool,
    },
    OffPeak { expected: OffPeakCharging },
    Clock { siid: u32, piid: u32, expected: HhMm },
    DndTask { expected: serde_json::Value },
    Route {
        key: String,
        expected: i64,
    },
    Map {
        id: i64,
        expected: maps::CheckEdit,
    },
}

impl Verify {
    pub(super) fn check(&self) -> Option<Check> {
        let (id, value, manual) = match self {
            Self::Property(id, value) => (*id, value, false),
            Self::Mode {
                expected, genius, ..
            } => (MODE, expected, *genius == Some(0)),
            Self::OffPeak(expected) => return Some(Check::OffPeak { expected: expected.clone() }),
            Self::Clock(id, expected) => return Some(Check::Clock { siid: id.siid, piid: id.piid, expected: *expected }),
            Self::DndTask(expected) => return Some(Check::DndTask { expected: expected.clone() }),
            Self::Route(key, code, _) => {
                return Some(Check::Route {
                    key: (*key).into(),
                    expected: *code,
                });
            }
            Self::MapEdit(id, edit) => {
                return edit
                    .check()
                    .map(|expected| Check::Map { id: *id, expected });
            }
            _ => return None,
        };
        Some(Check::Property {
            siid: id.siid,
            piid: id.piid,
            expected: value.as_i64()?,
            manual,
        })
    }
}

impl Check {
    pub async fn observe(&self, robot: &Robot) -> anyhow::Result<Option<bool>> {
        Ok(match self {
            Self::Property {
                siid,
                piid,
                expected,
                manual,
            } => {
                let id = PropId::new(*siid, *piid);
                let ids = if *manual { vec![id, ROUTE] } else { vec![id] };
                let status = fresh(robot, &ids).await?;
                status
                    .raw
                    .get(&id)
                    .and_then(RawValue::as_i64)
                    .and_then(|value| {
                        let mode_matches = if *manual { genius(&status)? == 0 } else { true };
                        Some(value == *expected && mode_matches)
                    })
            }
            Self::Clock { siid, piid, expected } => {
                let id = PropId::new(*siid, *piid);
                fresh(robot, &[id]).await?.raw.get(&id).and_then(|raw| HhMm::decode(raw).ok()).map(|actual| actual == *expected)
            }
            Self::DndTask { expected } => fresh(robot, &[DND_TASK]).await?.raw.get(&DND_TASK)
                .and_then(dnd_task_json).map(|actual| actual == *expected),
            Self::OffPeak { expected } => off_peak_charging(&fresh(robot, &[OFF_PEAK_CHARGING]).await?)
                .map(|observed| observed == *expected),
            Self::Route { key, expected } => fresh(robot, &[ROUTE])
                .await?
                .settings
                .and_then(|settings| settings.get(key))
                .map(|value| value == *expected),
            Self::Map { id, expected } => expected.observe(robot, *id).await?,
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Verification {
    Passed,
    Incomplete,
    OtherSettingsChanged,
}

pub(super) async fn verify_after(robot: &Robot, verify: Verify) -> anyhow::Result<Verification> {
    let verified = match verify {
        Verify::Ack => false,
        Verify::NativeShortcut(id) => crate::native_shortcuts::running(robot, id).await?,
        Verify::Property(id, value) => fresh(robot, &[id])
            .await?
            .raw
            .get(&id)
            .is_some_and(|actual| numeric_property_matches(actual, &value)),
        Verify::Clock(id, expected) => fresh(robot, &[id]).await?.raw.get(&id)
            .and_then(|raw| HhMm::decode(raw).ok()).is_some_and(|actual| actual == expected),
        Verify::DndTask(expected) => {
            let status = fresh(robot, &[DND_TASK]).await?;
            return Ok(dnd_task_verification(&expected, &status));
        }
        Verify::OffPeak(expected) => {
            let status = fresh(robot, &[OFF_PEAK_CHARGING]).await?;
            return Ok(off_peak_verification(&expected, &status));
        }
        Verify::Mode {
            expected,
            genius: old_genius,
            ..
        } => {
            let status = fresh(robot, &[MODE, ROUTE]).await?;
            status
                .raw
                .get(&MODE)
                .is_some_and(|actual| actual.as_i64() == expected.as_i64())
                && (old_genius != Some(0) || genius(&status) == Some(0))
        }
        Verify::State(expected) => {
            let status = fresh(robot, &[STATE]).await?;
            phase(&status) == expected || expected == "returning" && phase(&status) == "docked"
        }
        Verify::Station(expected) => {
            station_state(&fresh(robot, &[STATION]).await?) == Some(expected)
        }
        Verify::Route(key, code, before) => {
            let after = fresh(robot, &[ROUTE, MODE, WATER, WETNESS]).await?;
            return Ok(route_verification(key, code, &before, &after));
        }
        Verify::MapEdit(id, edit) => {
            let mut verified = false;
            for pause in [0, 500, 1000] {
                tokio::time::sleep(Duration::from_millis(pause)).await;
                if maps::verify_edit(robot, id, &edit).await.unwrap_or(false) {
                    verified = true;
                    break;
                }
            }
            verified
        }
        Verify::Consumable(part, before) => {
            let current = fresh(robot, &[part.percent_prop(), part.time_prop()]).await?;
            current
                .consumables
                .get(&part)
                .is_some_and(|after| maintenance::counter_refreshed(before, *after))
        }
    };
    Ok(if verified {
        Verification::Passed
    } else {
        Verification::Incomplete
    })
}

fn numeric_property_matches(actual: &RawValue, expected: &RawValue) -> bool {
    actual.as_i64().zip(expected.as_i64()).is_some_and(|(a, b)| a == b)
}

fn dnd_task_verification(expected: &serde_json::Value, status: &Status) -> Verification {
    let Some(actual) = status.raw.get(&DND_TASK).and_then(dnd_task_json) else { return Verification::Incomplete; };
    if actual == *expected { return Verification::Passed; }
    // A write changes only one daily task. If its requested fields match but
    // any other part of the list differs, report the side effect distinctly.
    let expected_task = &expected[0];
    let same_task = actual.as_array().is_some_and(|list| list.iter().any(|task|
        ["id", "en", "st", "et"].iter().all(|key| task.get(*key) == expected_task.get(*key))));
    if same_task { Verification::OtherSettingsChanged } else { Verification::Incomplete }
}

fn off_peak_verification(expected: &OffPeakCharging, status: &Status) -> Verification {
    let Some(actual) = off_peak_charging(status) else { return Verification::Incomplete; };
    if actual.enable != expected.enable || actual.start != expected.start || actual.end != expected.end {
        Verification::Incomplete
    } else if actual.extra != expected.extra {
        Verification::OtherSettingsChanged
    } else {
        Verification::Passed
    }
}

fn route_verification(key: &str, code: i64, before: &Status, after: &Status) -> Verification {
    let (Some(before_settings), Some(after_settings)) = (&before.settings, &after.settings) else {
        return Verification::Incomplete;
    };
    if after_settings.get(key) != Some(code) {
        return Verification::Incomplete;
    }
    let mut expected = before_settings.clone();
    expected.values.insert(key.to_string(), code);
    let fields = [MODE, WATER, WETNESS].map(|id| {
        (
            before.raw.get(&id).and_then(RawValue::as_i64),
            after.raw.get(&id).and_then(RawValue::as_i64),
        )
    });
    if fields
        .iter()
        .any(|(before, after)| matches!((before, after), (Some(a), Some(b)) if a != b))
        || expected.values.iter().any(|(key, before)| {
            after_settings
                .get(key)
                .is_some_and(|after| after != *before)
        })
    {
        Verification::OtherSettingsChanged
    } else if &expected == after_settings && fields.iter().all(|(before, after)| before == after) {
        Verification::Passed
    } else {
        Verification::Incomplete
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::status::{genius_mode, route_options, GENIUS_MODE};
    use dreame_model::DecodeContext;
    use dreame_model::codec::auto_switch::{AutoSwitchSettings, keys};
    use serde_json::json;

    #[test]
    fn dnd_receipt_checks_preserve_clock_and_complete_task_list() {
        let clock = HhMm::new(23, 30).unwrap();
        let id = dreame_model::codec::dnd::DND_START;
        let saved = serde_json::to_value(Verify::Clock(id, clock).check().unwrap()).unwrap();
        assert!(matches!(serde_json::from_value::<Check>(saved).unwrap(), Check::Clock { siid: 5, piid: 2, expected } if expected == clock));
        let expected = json!([{"id":1,"en":true,"st":"23:30","et":"06:15","wk":127,"ss":0,"vendor":2}]);
        let saved = serde_json::to_value(Verify::DndTask(expected.clone()).check().unwrap()).unwrap();
        assert!(matches!(serde_json::from_value::<Check>(saved).unwrap(), Check::DndTask { expected: actual } if actual == expected));
        assert_eq!(dnd_task_json(&RawValue::Str(expected.to_string())), Some(expected.clone()));
        let mut changed = expected.clone();
        changed[0]["vendor"] = json!(3);
        let mut status = Status::default();
        assert_eq!(dnd_task_verification(&expected, &status), Verification::Incomplete);
        status.update(DND_TASK, &RawValue::Str(expected.to_string()));
        assert_eq!(dnd_task_verification(&expected, &status), Verification::Passed);
        status.update(DND_TASK, &RawValue::Str(changed.to_string()));
        assert_eq!(dnd_task_verification(&expected, &status), Verification::OtherSettingsChanged);
        changed[0]["en"] = json!(false);
        status.update(DND_TASK, &RawValue::Str(changed.to_string()));
        assert_eq!(dnd_task_verification(&expected, &status), Verification::Incomplete);
    }

    #[test]
    fn charging_window_verifies_all_fields_and_survives_receipt_reload() {
        let expected = OffPeakCharging::decode(&RawValue::Str(r#"{"enable":true,"startTime":"23:30","endTime":"06:15","vendor":2}"#.into())).unwrap();
        let check = Verify::OffPeak(expected.clone()).check().unwrap();
        let decoded: Check = serde_json::from_value(serde_json::to_value(check).unwrap()).unwrap();
        assert!(matches!(decoded, Check::OffPeak { expected: value } if value == expected));
        assert_eq!(off_peak_verification(&expected, &Status::default()), Verification::Incomplete);
        for (raw, result) in [
            (r#"{"vendor":2,"endTime":"06:15","startTime":"23:30","enable":true}"#, Verification::Passed),
            (r#"{"enable":false,"startTime":"23:30","endTime":"06:15","vendor":2}"#, Verification::Incomplete),
            (r#"{"enable":true,"startTime":"23:30","endTime":"06:16","vendor":2}"#, Verification::Incomplete),
            (r#"{"enable":true,"startTime":"23:30","endTime":"06:15","vendor":3}"#, Verification::OtherSettingsChanged),
            (r#"{"enable":true,"startTime":"23:30","endTime":"06:15"}"#, Verification::OtherSettingsChanged),
            (r#"{"enable":true}"#, Verification::Incomplete),
        ] {
            let mut status = Status::default();
            status.update(OFF_PEAK_CHARGING, &RawValue::Str(raw.into()));
            assert_eq!(off_peak_verification(&expected, &status), result);
        }
        assert!(!numeric_property_matches(&RawValue::Str("bad".into()), &RawValue::Str("bad".into())));
        assert!(numeric_property_matches(&RawValue::Int(1), &RawValue::Bool(true)));
    }

    #[test]
    fn clean_genius_requires_known_reported_values_and_verifies_the_setting() {
        let mut before = Status::default();
        before.update(ROUTE, &RawValue::Str(r#"[{"k":"SmartHost","v":0}]"#.into()));
        before.update(GENIUS_MODE, &RawValue::Int(3));
        assert_eq!(genius(&before), Some(0));
        assert_eq!(genius_mode(&before), Some(3));
        let mut after = before.clone();
        after.update(ROUTE, &RawValue::Str(r#"[{"k":"SmartHost","v":2}]"#.into()));
        assert_eq!(
            route_verification(keys::SMART_HOST, 2, &before, &after),
            Verification::Passed
        );
        after.update(ROUTE, &RawValue::Str(r#"[{"k":"SmartHost","v":8}]"#.into()));
        assert_eq!(genius(&after), None);
    }

#[test]
    fn auto_switch_verification_detects_unrelated_route_changes() {
        let mut before = Status::new(DecodeContext::default());
        before.update(MODE, &RawValue::Int(0x020a00));
        before.update(ROUTE, &RawValue::Str(r#"[{"k":"AutoDry","v":0},{"k":"CleanRoute","v":4}]"#.into()));
        let mut after = before.clone();
        after.update(ROUTE, &RawValue::Str(r#"[{"k":"AutoDry","v":1},{"k":"CleanRoute","v":4}]"#.into()));
        assert_eq!(route_verification("AutoDry", 1, &before, &after), Verification::Passed);
        after.update(ROUTE, &RawValue::Str(r#"[{"k":"AutoDry","v":1},{"k":"CleanRoute","v":1}]"#.into()));
        assert_eq!(route_verification("AutoDry", 1, &before, &after), Verification::OtherSettingsChanged);
    }

#[test]
    fn intensive_station_wash_verification_preserves_other_settings() {
        let mut before = Status::default();
        before.update(ROUTE, &RawValue::Str(r#"[{"k":"SuperWash","v":0},{"k":"HotWash","v":1},{"k":"CleanRoute","v":4}]"#.into()));
        let mut after = before.clone();
        assert_eq!(route_verification(keys::SUPER_WASH, 1, &before, &after), Verification::Incomplete);
        after.update(ROUTE, &RawValue::Str(r#"[{"k":"SuperWash","v":1},{"k":"HotWash","v":1},{"k":"CleanRoute","v":4}]"#.into()));
        assert_eq!(route_verification(keys::SUPER_WASH, 1, &before, &after), Verification::Passed);
        after.update(ROUTE, &RawValue::Str(r#"[{"k":"SuperWash","v":1},{"k":"HotWash","v":0},{"k":"CleanRoute","v":4}]"#.into()));
        assert_eq!(route_verification(keys::SUPER_WASH, 1, &before, &after), Verification::OtherSettingsChanged);
    }

#[test]
    fn extension_frequency_requires_exact_readback_and_preserves_extension() {
        let mut before = Status::default();
        before.update(ROUTE, &RawValue::Str(r#"[{"k":"MopExtrSwitch","v":1},{"k":"ExtrFreq","v":7},{"k":"CleanRoute","v":4}]"#.into()));
        let mut after = before.clone();
        assert_eq!(route_verification("ExtrFreq", 2, &before, &after), Verification::Incomplete);
        after.update(ROUTE, &RawValue::Str(r#"[{"k":"MopExtrSwitch","v":1},{"k":"ExtrFreq","v":2},{"k":"CleanRoute","v":4}]"#.into()));
        assert_eq!(route_verification("ExtrFreq", 2, &before, &after), Verification::Passed);
        after.update(ROUTE, &RawValue::Str(r#"[{"k":"MopExtrSwitch","v":0},{"k":"ExtrFreq","v":2},{"k":"CleanRoute","v":4}]"#.into()));
        assert_eq!(route_verification("ExtrFreq", 2, &before, &after), Verification::OtherSettingsChanged);
    }

#[test]
    fn second_cleaning_verification_requires_exact_signed_value_and_preserves_other_settings() {
        for key in [keys::SMART_AUTO_MOP, keys::SMART_AUTO_WASH] {
            let mut before = Status::default();
            before.update(ROUTE, &RawValue::Str(json!([{"k":key,"v":2},{"k":"CleanRoute","v":4}]).to_string()));
            let mut after = before.clone();
            for (raw, route, expected) in [(0, 4, Verification::Incomplete), (-1, 4, Verification::Incomplete),
                (-2, 4, Verification::Passed), (-2, 1, Verification::OtherSettingsChanged)] {
                after.update(ROUTE, &RawValue::Str(json!([{"k":key,"v":raw},{"k":"CleanRoute","v":route}]).to_string()));
                assert_eq!(route_verification(key, -2, &before, &after), expected);
            }
        }
    }

#[test]
    fn route_uses_one_key_and_water_is_part_of_verification() {
        let mut before = Status::new(DecodeContext::default());
        before.update(MODE, &RawValue::Int(0x020a01));
        before.update(WATER, &RawValue::Int(2));
        before.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"CleanRoute","v":1},{"k":"AutoDry","v":1}]"#.into()),
        );
        let choices = route_options(&before).unwrap();
        assert_eq!(choices.property_key, "CleanRoute");
        assert_eq!(
            serde_json::to_value(AutoSwitchSettings::encode_single(choices.property_key, 3))
                .unwrap(),
            json!(r#"{"k":"CleanRoute","v":3}"#)
        );
        let mut after = before.clone();
        after.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"CleanRoute","v":3},{"k":"AutoDry","v":1}]"#.into()),
        );
        assert_eq!(
            route_verification("CleanRoute", 3, &before, &after),
            Verification::Passed
        );
        after.update(WATER, &RawValue::Int(3));
        assert_eq!(
            route_verification("CleanRoute", 3, &before, &after),
            Verification::OtherSettingsChanged
        );
    }
}
