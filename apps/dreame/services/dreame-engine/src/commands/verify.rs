use super::fresh;
use super::status::{
    ACTIVITY, CUSTOMIZED_CLEANING, JobControl, MODE, ROUTE, STATION, SUCTION, SUCTION_MAX_KEY,
    WATER, WETNESS, cleaning_scope, customized_cleaning_off, genius, job_control, phase,
    station_state,
};
use crate::device_settings::dnd_task_json;
use crate::device_settings::{OFF_PEAK_CHARGING, StationGuard, off_peak_charging};
use crate::{maintenance, maps};
use dreame::Robot;
use dreame_cloud::{PropId, RawValue};
use dreame_model::codec::consumables::{Consumable, ConsumableLife};
use dreame_model::codec::{HhMm, dnd::DND_TASK, off_peak::OffPeakCharging};
use dreame_model::enums::SelfWashBaseStatus;
use dreame_model::{Command, Status};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::time::Duration;

pub(super) enum Verify {
    State(&'static str),
    /// The job got paused, or it goes on: what a person can do with it next.
    Job(JobControl),
    /// Cleaning goes on, in the scope of the paused task when the task names one.
    Resumed(Option<&'static str>),
    /// Cleaning of rooms. `order`: the write that comes first, when the robot has another order saved.
    Rooms {
        order: Option<Box<(Command, maps::VerifyEdit)>>,
    },
    Station(SelfWashBaseStatus),
    Property(PropId, RawValue),
    GuardedStation {
        guard: StationGuard,
        expected: i64,
        digest: String,
    },
    OffPeak(OffPeakCharging),
    Clock(PropId, HhMm),
    DndTask(serde_json::Value, i64),
    Composite {
        control: CompositeControl,
        expected: RawValue,
        switch: Option<i64>,
        before: Status,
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
    // Expected complete observation, not just the packed cleaning mode.
    CompositeFull {
        digest: Option<String>,
        fields: [Option<i64>; 4],
    },
    GuardedStation {
        guard: StationGuard,
        expected: i64,
        digest: String,
    },
    OffPeak {
        expected: OffPeakCharging,
    },
    OffPeakProof {
        digest: String,
    },
    Clock {
        siid: u32,
        piid: u32,
        expected: HhMm,
    },
    DndTask {
        expected: serde_json::Value,
    },
    DndTaskProof {
        digest: String,
    },
    Route {
        key: String,
        expected: i64,
    },
    // A bounded proof of the entire expected store plus observed packed settings.
    // Keep the old Route variant readable for journal compatibility.
    RouteFull {
        digest: String,
        fields: [Option<i64>; 3],
    },
    MaximumSuctionProof {
        digest: String,
        fields: [Option<i64>; 3],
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
            Self::Composite {
                control,
                expected,
                switch,
                before,
            } => {
                return composite_check(*control, expected, *switch, before);
            }
            Self::GuardedStation {
                guard,
                expected,
                digest,
            } => {
                return Some(Check::GuardedStation {
                    guard: *guard,
                    expected: *expected,
                    digest: digest.clone(),
                });
            }
            Self::OffPeak(expected) => {
                return Some(Check::OffPeakProof {
                    digest: json_proof(&serde_json::json!(expected)),
                });
            }
            Self::Clock(id, expected) => {
                return Some(Check::Clock {
                    siid: id.siid,
                    piid: id.piid,
                    expected: *expected,
                });
            }
            Self::DndTask(expected, _) => {
                return Some(Check::DndTaskProof {
                    digest: json_proof(expected),
                });
            }
            Self::Route(key, code, before) => {
                let mut expected = before.settings.as_ref()?.clone();
                expected.values.insert((*key).to_string(), *code);
                let digest = route_proof(&expected);
                let fields = route_fields(before);
                return Some(if *key == SUCTION_MAX_KEY {
                    Check::MaximumSuctionProof { digest, fields }
                } else {
                    Check::RouteFull { digest, fields }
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
            Self::GuardedStation {
                guard,
                expected,
                digest,
            } => {
                let status = fresh(robot, guard.properties()).await?;
                station_receipt_matches(*guard, *expected, digest, &status)
            }
            Self::CompositeFull { digest, fields } => {
                let status = fresh(robot, COMPOSITE_PROPERTIES).await?;
                composite_receipt_matches(digest.as_deref(), fields, &status)
            }
            Self::Clock {
                siid,
                piid,
                expected,
            } => {
                let id = PropId::new(*siid, *piid);
                fresh(robot, &[id])
                    .await?
                    .raw
                    .get(&id)
                    .and_then(|raw| HhMm::decode(raw).ok())
                    .map(|actual| actual == *expected)
            }
            Self::DndTask { expected } => fresh(robot, &[DND_TASK])
                .await?
                .raw
                .get(&DND_TASK)
                .and_then(dnd_task_json)
                .map(|actual| actual == *expected),
            Self::DndTaskProof { digest } => fresh(robot, &[DND_TASK])
                .await?
                .raw
                .get(&DND_TASK)
                .and_then(dnd_task_json)
                .map(|actual| json_proof(&actual) == *digest),
            Self::OffPeak { expected } => {
                off_peak_charging(&fresh(robot, &[OFF_PEAK_CHARGING]).await?)
                    .map(|observed| observed == *expected)
            }
            Self::OffPeakProof { digest } => {
                off_peak_charging(&fresh(robot, &[OFF_PEAK_CHARGING]).await?)
                    .map(|observed| json_proof(&serde_json::json!(observed)) == *digest)
            }
            Self::Route { key, expected } => fresh(robot, &[ROUTE])
                .await?
                .settings
                .and_then(|settings| settings.get(key))
                // Legacy journals cannot prove preservation of other settings.
                .and_then(|value| (value != *expected).then_some(false)),
            Self::RouteFull { digest, fields } => {
                let status = fresh(robot, &[ROUTE, MODE, WATER, WETNESS]).await?;
                route_receipt_matches(digest, fields, &status)
            }
            Self::MaximumSuctionProof { digest, fields } => {
                let status =
                    fresh(robot, &[ROUTE, MODE, WATER, WETNESS, CUSTOMIZED_CLEANING]).await?;
                route_receipt_matches(digest, fields, &status)
                    .zip(customized_cleaning_off(&status))
                    .map(|(matches, off)| matches && off)
            }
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
        Verify::NativeShortcut(id) => {
            // Starting from the dock may take several seconds to appear in
            // the catalogue. Poll read-only within execute's overall deadline.
            let mut observed = false;
            for attempt in 0..3 {
                if crate::native_shortcuts::start_activity_observed(robot, id)
                    .await
                    .is_ok_and(|value| value)
                {
                    observed = true;
                    break;
                }
                if attempt < 2 {
                    tokio::time::sleep(std::time::Duration::from_millis(700)).await;
                }
            }
            observed
        }
        Verify::Property(id, value) => fresh(robot, &[id])
            .await?
            .raw
            .get(&id)
            .is_some_and(|actual| numeric_property_matches(actual, &value)),
        Verify::GuardedStation {
            guard,
            expected,
            digest,
        } => {
            let status = fresh(robot, guard.properties()).await?;
            return Ok(station_verification(guard, expected, &digest, &status));
        }
        Verify::Clock(id, expected) => fresh(robot, &[id])
            .await?
            .raw
            .get(&id)
            .and_then(|raw| HhMm::decode(raw).ok())
            .is_some_and(|actual| actual == expected),
        Verify::DndTask(expected, task_id) => {
            let status = fresh(robot, &[DND_TASK]).await?;
            return Ok(dnd_task_verification(&expected, task_id, &status));
        }
        Verify::OffPeak(expected) => {
            let status = fresh(robot, &[OFF_PEAK_CHARGING]).await?;
            return Ok(off_peak_verification(&expected, &status));
        }
        Verify::Composite {
            control,
            expected,
            switch,
            before,
        } => {
            let status = fresh(robot, COMPOSITE_PROPERTIES).await?;
            return Ok(composite_verification(
                control, &expected, switch, &before, &status,
            ));
        }
        Verify::State(expected) => {
            let status = fresh(robot, ACTIVITY).await?;
            phase(&status) == expected || expected == "returning" && phase(&status) == "docked"
        }
        Verify::Job(expected) => job_control(&fresh(robot, ACTIVITY).await?) == Some(expected),
        Verify::Rooms { .. } => phase(&fresh(robot, ACTIVITY).await?) == "cleaning",
        Verify::Resumed(scope) => {
            let status = fresh(robot, ACTIVITY).await?;
            phase(&status) == "cleaning"
                && scope.is_none_or(|scope| cleaning_scope(&status) == Some(scope))
        }
        Verify::Station(expected) => {
            station_state(&fresh(robot, &[STATION]).await?) == Some(expected)
        }
        Verify::Route(key, code, before) => {
            let ids: &[PropId] = if key == SUCTION_MAX_KEY {
                &[ROUTE, MODE, WATER, WETNESS, CUSTOMIZED_CLEANING]
            } else {
                &[ROUTE, MODE, WATER, WETNESS]
            };
            let after = fresh(robot, ids).await?;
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
    actual
        .as_i64()
        .zip(expected.as_i64())
        .is_some_and(|(a, b)| a == b)
}

fn dnd_task_verification(
    expected: &serde_json::Value,
    task_id: i64,
    status: &Status,
) -> Verification {
    let Some(actual) = status.raw.get(&DND_TASK).and_then(dnd_task_json) else {
        return Verification::Incomplete;
    };
    if actual == *expected {
        return Verification::Passed;
    }
    // Full equality is the only success. When a target was deleted, an absent
    // ID with a differing list means another setting changed, not success.
    let Some(expected_tasks) = expected.as_array() else {
        return Verification::Incomplete;
    };
    let Some(actual_tasks) = actual.as_array() else {
        return Verification::Incomplete;
    };
    let task_id_matches = |task: &serde_json::Value| {
        task.get("id").and_then(serde_json::Value::as_i64) == Some(task_id)
    };
    let mut matches = actual_tasks.iter().filter(|task| task_id_matches(task));
    let actual_task = matches.next();
    if matches.next().is_some() {
        return Verification::Incomplete;
    }
    let same_task = match (
        expected_tasks.iter().find(|task| task_id_matches(task)),
        actual_task,
    ) {
        (None, None) => true,
        (Some(expected_task), Some(actual_task)) => ["id", "en", "st", "et", "wk"]
            .iter()
            .all(|key| actual_task.get(*key) == expected_task.get(*key)),
        _ => false,
    };
    if same_task {
        Verification::OtherSettingsChanged
    } else {
        Verification::Incomplete
    }
}

fn off_peak_verification(expected: &OffPeakCharging, status: &Status) -> Verification {
    let Some(actual) = off_peak_charging(status) else {
        return Verification::Incomplete;
    };
    if actual.enable != expected.enable
        || actual.start != expected.start
        || actual.end != expected.end
    {
        Verification::Incomplete
    } else if actual.extra != expected.extra {
        Verification::OtherSettingsChanged
    } else {
        Verification::Passed
    }
}

fn route_fields(status: &Status) -> [Option<i64>; 3] {
    [MODE, WATER, WETNESS].map(|id| status.raw.get(&id).and_then(RawValue::as_i64))
}

// Canonicalize object keys recursively, preserving list order. The proof
// must not depend on firmware JSON formatting or map insertion order.
fn canonical_json(value: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::Object(map) => {
            let sorted: std::collections::BTreeMap<_, _> = map
                .iter()
                .map(|(key, value)| (key.clone(), canonical_json(value)))
                .collect();
            Value::Object(sorted.into_iter().collect())
        }
        Value::Array(list) => Value::Array(list.iter().map(canonical_json).collect()),
        _ => value.clone(),
    }
}

fn json_proof(value: &serde_json::Value) -> String {
    format!(
        "{:x}",
        Sha256::digest(canonical_json(value).to_string().as_bytes())
    )
}

pub(super) fn station_proof(guard: StationGuard, status: &Status) -> Option<String> {
    guard.dependencies(status).map(|value| json_proof(&value))
}

fn station_receipt_matches(
    guard: StationGuard,
    expected: i64,
    digest: &str,
    status: &Status,
) -> Option<bool> {
    let RawValue::Int(observed) = status.raw.get(&guard.properties()[0])? else {
        return None;
    };
    if *observed != expected {
        return Some(false);
    }
    Some(station_proof(guard, status)? == digest)
}

fn station_verification(
    guard: StationGuard,
    expected: i64,
    digest: &str,
    status: &Status,
) -> Verification {
    if !matches!(status.raw.get(&guard.properties()[0]), Some(RawValue::Int(value)) if *value == expected)
    {
        return Verification::Incomplete;
    }
    match station_receipt_matches(guard, expected, digest, status) {
        Some(true) => Verification::Passed,
        Some(false) => Verification::OtherSettingsChanged,
        None => Verification::Incomplete,
    }
}

fn route_proof(settings: &dreame_model::codec::auto_switch::AutoSwitchSettings) -> String {
    json_proof(&serde_json::json!({"values":settings.values,"other":settings.other}))
}

// The order is part of the durable receipt schema. Do not reorder it.
pub(super) const COMPOSITE_PROPERTIES: &[PropId] = &[MODE, WATER, WETNESS, SUCTION, ROUTE];
const COMPOSITE_FIELDS: [PropId; 4] = [MODE, WATER, WETNESS, SUCTION];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CompositeControl {
    Mode,
    Suction,
}
impl CompositeControl {
    pub(super) fn key(self) -> &'static str {
        match self {
            Self::Mode => dreame_model::codec::auto_switch::keys::SMART_HOST,
            Self::Suction => super::status::SUCTION_MAX_KEY,
        }
    }
    fn primary(self) -> usize {
        match self {
            Self::Mode => 0,
            Self::Suction => 3,
        }
    }
    fn valid_switch(self, value: i64) -> bool {
        match self {
            Self::Mode => (0..=2).contains(&value),
            Self::Suction => (0..=1).contains(&value),
        }
    }
    pub(super) fn observed_switch(
        self,
        before: &Status,
        cached: &Status,
    ) -> anyhow::Result<Option<i64>> {
        let current = before.settings.as_ref().and_then(|s| s.get(self.key()));
        let prior = cached.settings.as_ref().and_then(|s| s.get(self.key()));
        let prior_other = cached
            .settings
            .as_ref()
            .is_some_and(|s| s.other.contains_key(self.key()));
        anyhow::ensure!(
            !before
                .settings
                .as_ref()
                .is_some_and(|s| s.other.contains_key(self.key())),
            "dependent switch has an unsupported representation"
        );
        anyhow::ensure!(
            before.settings.is_some()
                || (!before.raw.contains_key(&ROUTE)
                    && cached.settings.is_none()
                    && !cached.raw.contains_key(&ROUTE)),
            "Auto-switch observation missing or malformed"
        );
        anyhow::ensure!(
            current.is_some_and(|v| self.valid_switch(v))
                || current.is_none() && prior.is_none() && !prior_other,
            "dependent switch unavailable"
        );
        Ok(current)
    }
    pub(super) fn disable(self) -> dreame_model::Command {
        dreame_model::Command::write(
            ROUTE,
            dreame_model::codec::auto_switch::AutoSwitchSettings::encode_single(self.key(), 0),
        )
    }
}

fn composite_fields(status: &Status) -> [Option<i64>; 4] {
    COMPOSITE_FIELDS.map(|id| status.raw.get(&id).and_then(RawValue::as_i64))
}

fn composite_check(
    control: CompositeControl,
    expected: &RawValue,
    switch: Option<i64>,
    before: &Status,
) -> Option<Check> {
    let mut fields = composite_fields(before);
    fields[control.primary()] = Some(expected.as_i64()?);
    let digest = before.settings.as_ref().map(|settings| {
        let mut expected = settings.clone();
        if switch.is_some() {
            expected.values.insert(control.key().to_string(), 0);
        }
        route_proof(&expected)
    });
    if switch.is_some() && digest.is_none() {
        return None;
    }
    Some(Check::CompositeFull { digest, fields })
}

fn composite_receipt_matches(
    digest: Option<&str>,
    fields: &[Option<i64>; 4],
    status: &Status,
) -> Option<bool> {
    let observed = composite_fields(status);
    if fields
        .iter()
        .zip(observed)
        .any(|(before, after)| before.is_some() && after.is_none())
    {
        return None;
    }
    let actual_digest = status.settings.as_ref().map(route_proof);
    if digest.is_some() && actual_digest.is_none() {
        return None;
    }
    Some(*fields == observed && digest == actual_digest.as_deref())
}

pub(super) fn composite_verification(
    control: CompositeControl,
    expected: &RawValue,
    switch: Option<i64>,
    before: &Status,
    after: &Status,
) -> Verification {
    let Some(Check::CompositeFull { digest, fields }) =
        composite_check(control, expected, switch, before)
    else {
        return Verification::Incomplete;
    };
    if composite_fields(after)[control.primary()] != fields[control.primary()]
        || (switch.is_some()
            && after.settings.as_ref().and_then(|s| s.get(control.key())) != Some(0))
    {
        return Verification::Incomplete;
    }
    match composite_receipt_matches(digest.as_deref(), &fields, after) {
        Some(true) => Verification::Passed,
        Some(false) => Verification::OtherSettingsChanged,
        None => Verification::Incomplete,
    }
}

// A dependent switch may change its primary field. Rebuild that field from
// the confirmed observation, never adopt an unrelated setting as our own.
pub(super) fn composite_switch_preserved(
    control: CompositeControl,
    before: &Status,
    after: &Status,
) -> bool {
    let (Some(old), Some(new)) = (&before.settings, &after.settings) else {
        return false;
    };
    let mut expected = old.clone();
    expected.values.insert(control.key().to_string(), 0);
    &expected == new
        && composite_fields(before)
            .iter()
            .zip(composite_fields(after))
            .enumerate()
            .all(|(index, (old, new))| index == control.primary() || *old == new)
}

fn route_receipt_matches(digest: &str, fields: &[Option<i64>; 3], status: &Status) -> Option<bool> {
    let actual = status.settings.as_ref()?;
    let observed = route_fields(status);
    if fields
        .iter()
        .zip(observed)
        .any(|(before, after)| before.is_some() && after.is_none())
    {
        return None;
    }
    Some(route_proof(actual) == digest && *fields == observed)
}

fn route_verification(key: &str, code: i64, before: &Status, after: &Status) -> Verification {
    let (Some(before_settings), Some(after_settings)) = (&before.settings, &after.settings) else {
        return Verification::Incomplete;
    };
    if after_settings.get(key) != Some(code) {
        return Verification::Incomplete;
    }
    if key == SUCTION_MAX_KEY {
        match customized_cleaning_off(after) {
            Some(true) => (),
            Some(false) => return Verification::OtherSettingsChanged,
            None => return Verification::Incomplete,
        }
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
        || expected.other.iter().any(|(key, value)| {
            after_settings
                .other
                .get(key)
                .is_some_and(|actual| actual != value)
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
    use super::super::status::{GENIUS_MODE, genius_mode, route_options};
    use super::*;
    use dreame_model::DecodeContext;
    use dreame_model::codec::auto_switch::{AutoSwitchSettings, keys};
    use serde_json::json;

    #[test]
    fn station_duration_proof_checks_neighbors_and_survives_serialization() {
        let guard = StationGuard::DryingTime;
        let mut status = Status::new(DecodeContext {
            self_wash_base: true,
            ..Default::default()
        });
        status.update(guard.properties()[0], &RawValue::Int(2));
        status.update(
            guard.properties()[1],
            &RawValue::Str(
                r#"[{"k":"AutoDry","v":1},{"k":"SmartDrying","v":0},{"k":"Vendor","v":7}]"#.into(),
            ),
        );
        status.update(guard.properties()[2], &RawValue::Int(0));
        let digest = station_proof(guard, &status).unwrap();
        let check = Verify::GuardedStation {
            guard,
            expected: 4,
            digest: digest.clone(),
        }
        .check()
        .unwrap();
        assert!(matches!(
            serde_json::from_value::<Check>(serde_json::to_value(check).unwrap()).unwrap(),
            Check::GuardedStation { expected: 4, .. }
        ));
        assert_eq!(
            station_verification(guard, 4, &digest, &status),
            Verification::Incomplete
        );
        status.update(guard.properties()[0], &RawValue::Int(4));
        assert_eq!(
            station_verification(guard, 4, &digest, &status),
            Verification::Passed
        );
        status.update(guard.properties()[2], &RawValue::Int(1));
        assert_eq!(
            station_verification(guard, 4, &digest, &status),
            Verification::OtherSettingsChanged
        );
        status.update(guard.properties()[2], &RawValue::Int(9));
        assert_eq!(
            station_verification(guard, 4, &digest, &status),
            Verification::Incomplete
        );
    }

    #[test]
    fn station_temperature_proof_rejects_changed_or_missing_washing_modes() {
        let guard = StationGuard::WaterTemperature;
        let mut status = Status::default();
        status.update(guard.properties()[0], &RawValue::Int(2));
        status.update(guard.properties()[1], &RawValue::Int(1));
        status.update(guard.properties()[2], &RawValue::Int(0));
        let digest = station_proof(guard, &status).unwrap();
        status.update(guard.properties()[0], &RawValue::Int(3));
        assert_eq!(
            station_verification(guard, 3, &digest, &status),
            Verification::Passed
        );
        status.update(guard.properties()[2], &RawValue::Int(1));
        assert_eq!(
            station_verification(guard, 3, &digest, &status),
            Verification::OtherSettingsChanged
        );
        status.raw.remove(&guard.properties()[1]);
        assert_eq!(station_receipt_matches(guard, 3, &digest, &status), None);
    }

    #[test]
    fn floor_detergent_proof_preserves_station_dose_and_cartridge() {
        let guard = StationGuard::FloorDetergent;
        let mut status = Status::new(DecodeContext {
            self_wash_base: true,
            ..Default::default()
        });
        for id in guard.properties() {
            status.update(*id, &RawValue::Int(0));
        }
        let digest = station_proof(guard, &status).unwrap();
        let check = Verify::GuardedStation {
            guard,
            expected: 1,
            digest: digest.clone(),
        }
        .check()
        .unwrap();
        assert!(matches!(
            serde_json::from_value::<Check>(serde_json::to_value(check).unwrap()).unwrap(),
            Check::GuardedStation {
                guard: StationGuard::FloorDetergent,
                expected: 1,
                ..
            }
        ));
        status.update(guard.properties()[0], &RawValue::Int(1));
        assert_eq!(
            station_verification(guard, 1, &digest, &status),
            Verification::Passed
        );
        status.update(guard.properties()[1], &RawValue::Int(1));
        assert_eq!(
            station_verification(guard, 1, &digest, &status),
            Verification::OtherSettingsChanged
        );
        status.raw.remove(&guard.properties()[2]);
        assert_eq!(station_receipt_matches(guard, 1, &digest, &status), None);
    }

    #[test]
    fn mop_level_proofs_check_manual_context_and_strict_readback() {
        for (guard, initial, expected) in [
            (StationGuard::MopPressure, 0, 2),
            (StationGuard::MopTemperature, 0, 1),
        ] {
            let mut status = Status::new(DecodeContext {
                self_wash_base: true,
                ..Default::default()
            });
            let ids = guard.properties();
            status.update(ids[0], &RawValue::Int(initial));
            status.update(ids[1], &RawValue::Int(0x02_0a_01));
            status.update(
                ids[2],
                &RawValue::Str(serde_json::json!([{"k":keys::SMART_HOST,"v":0}]).to_string()),
            );
            status.update(ids[3], &RawValue::Int(0));
            status.update(ids[4], &RawValue::Int(1));
            let digest = station_proof(guard, &status).unwrap();
            let check = Verify::GuardedStation {
                guard,
                expected,
                digest: digest.clone(),
            }
            .check()
            .unwrap();
            assert!(matches!(
                serde_json::from_value::<Check>(serde_json::to_value(check).unwrap()).unwrap(),
                Check::GuardedStation { .. }
            ));
            assert_eq!(
                station_verification(guard, expected, &digest, &status),
                Verification::Incomplete
            );
            status.update(ids[0], &RawValue::Int(expected));
            assert_eq!(
                station_verification(guard, expected, &digest, &status),
                Verification::Passed
            );
            status.update(ids[4], &RawValue::Int(2));
            assert_eq!(
                station_verification(guard, expected, &digest, &status),
                Verification::OtherSettingsChanged
            );
            status.raw.remove(&ids[4]);
            assert_eq!(
                station_receipt_matches(guard, expected, &digest, &status),
                None
            );
        }
        let guard = StationGuard::BatteryChargeLimit;
        let mut status = Status::default();
        let id = guard.properties()[0];
        status.update(id, &RawValue::Int(100));
        let digest = station_proof(guard, &status).unwrap();
        status.update(id, &RawValue::Str("80".into()));
        assert_eq!(station_receipt_matches(guard, 80, &digest, &status), None);
        status.update(id, &RawValue::Int(80));
        assert_eq!(
            station_receipt_matches(guard, 80, &digest, &status),
            Some(true)
        );
    }

    #[test]
    fn maximum_suction_proof_requires_preserved_customization_and_neighbors() {
        let mut before = Status::default();
        before.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"SuctionMax","v":0},{"k":"CleanRoute","v":1}]"#.into()),
        );
        before.update(CUSTOMIZED_CLEANING, &RawValue::Int(0));
        let mut after = before.clone();
        after.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"SuctionMax","v":1},{"k":"CleanRoute","v":1}]"#.into()),
        );
        assert_eq!(
            route_verification(SUCTION_MAX_KEY, 1, &before, &after),
            Verification::Passed
        );
        let check = Verify::Route(SUCTION_MAX_KEY, 1, before.clone())
            .check()
            .unwrap();
        let serialized = serde_json::to_value(check).unwrap();
        assert!(matches!(
            serde_json::from_value::<Check>(serialized).unwrap(),
            Check::MaximumSuctionProof { .. }
        ));
        after.update(CUSTOMIZED_CLEANING, &RawValue::Int(1));
        assert_eq!(
            route_verification(SUCTION_MAX_KEY, 1, &before, &after),
            Verification::OtherSettingsChanged
        );
        after.update(CUSTOMIZED_CLEANING, &RawValue::Int(9));
        assert_eq!(
            route_verification(SUCTION_MAX_KEY, 1, &before, &after),
            Verification::Incomplete
        );
        after.update(CUSTOMIZED_CLEANING, &RawValue::Int(0));
        after.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"SuctionMax","v":1},{"k":"CleanRoute","v":4}]"#.into()),
        );
        assert_eq!(
            route_verification(SUCTION_MAX_KEY, 1, &before, &after),
            Verification::OtherSettingsChanged
        );
    }

    #[test]
    fn dnd_receipt_checks_preserve_clock_and_complete_task_list() {
        let clock = HhMm::new(23, 30).unwrap();
        let id = dreame_model::codec::dnd::DND_START;
        let saved = serde_json::to_value(Verify::Clock(id, clock).check().unwrap()).unwrap();
        assert!(
            matches!(serde_json::from_value::<Check>(saved).unwrap(), Check::Clock { siid: 5, piid: 2, expected } if expected == clock)
        );
        let expected =
            json!([{"id":1,"en":true,"st":"23:30","et":"06:15","wk":127,"ss":0,"vendor":2}]);
        let saved =
            serde_json::to_value(Verify::DndTask(expected.clone(), 1).check().unwrap()).unwrap();
        assert!(
            matches!(serde_json::from_value::<Check>(saved).unwrap(), Check::DndTaskProof { digest } if digest == json_proof(&expected))
        );
        // Existing receipts remain readable after upgrading.
        assert!(matches!(
            serde_json::from_value::<Check>(json!({"kind":"dndTask","expected":expected})).unwrap(),
            Check::DndTask { .. }
        ));
        assert_eq!(
            dnd_task_json(&RawValue::Str(expected.to_string())),
            Some(expected.clone())
        );
        let mut changed = expected.clone();
        changed[0]["vendor"] = json!(3);
        let mut status = Status::default();
        assert_eq!(
            dnd_task_verification(&expected, 1, &status),
            Verification::Incomplete
        );
        status.update(DND_TASK, &RawValue::Str(expected.to_string()));
        assert_eq!(
            dnd_task_verification(&expected, 1, &status),
            Verification::Passed
        );
        status.update(DND_TASK, &RawValue::Str(changed.to_string()));
        assert_eq!(
            dnd_task_verification(&expected, 1, &status),
            Verification::OtherSettingsChanged
        );
        changed[0]["en"] = json!(false);
        status.update(DND_TASK, &RawValue::Str(changed.to_string()));
        assert_eq!(
            dnd_task_verification(&expected, 1, &status),
            Verification::Incomplete
        );
    }

    #[test]
    fn durable_route_receipt_verifies_full_store_and_packed_fields() {
        let mut before = Status::default();
        before.update(MODE, &RawValue::Int(0x020a00));
        before.update(
            ROUTE,
            &RawValue::Str(
                r#"[{"k":"AutoDry","v":0},{"k":"CleanRoute","v":4},{"k":"Vendor","v":"x"}]"#.into(),
            ),
        );
        let check = Verify::Route("AutoDry", 1, before.clone()).check().unwrap();
        let Check::RouteFull { digest, fields } =
            serde_json::from_value::<Check>(serde_json::to_value(check).unwrap()).unwrap()
        else {
            panic!("full receipt")
        };
        let mut after = before.clone();
        after.update(
            ROUTE,
            &RawValue::Str(
                r#"[{"k":"AutoDry","v":1},{"k":"CleanRoute","v":4},{"k":"Vendor","v":"x"}]"#.into(),
            ),
        );
        assert_eq!(route_receipt_matches(&digest, &fields, &after), Some(true));
        after.update(
            ROUTE,
            &RawValue::Str(
                r#"[{"k":"AutoDry","v":1},{"k":"CleanRoute","v":1},{"k":"Vendor","v":"x"}]"#.into(),
            ),
        );
        assert_eq!(route_receipt_matches(&digest, &fields, &after), Some(false));
        assert_eq!(
            route_receipt_matches(&digest, &fields, &Status::default()),
            None
        );
    }

    #[test]
    fn composite_receipt_requires_complete_observation_and_known_switch() {
        let control = CompositeControl::Suction;
        let mut before = Status::default();
        before.update(MODE, &RawValue::Int(0x020a00));
        before.update(SUCTION, &RawValue::Int(1));
        before.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"SuctionMax","v":1},{"k":"CleanRoute","v":4}]"#.into()),
        );
        assert_eq!(
            control
                .observed_switch(&before, &Status::default())
                .unwrap(),
            Some(1)
        );
        assert!(
            control
                .observed_switch(&Status::default(), &before)
                .is_err()
        );
        let mut after = before.clone();
        after.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"SuctionMax","v":9}]"#.into()),
        );
        assert!(control.observed_switch(&after, &before).is_err());
        after.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"SuctionMax","v":"unexpected"}]"#.into()),
        );
        assert!(control.observed_switch(&after, &Status::default()).is_err());
        assert!(control.observed_switch(&Status::default(), &after).is_err());
        let mut malformed = Status::default();
        malformed.raw.insert(ROUTE, RawValue::Int(3));
        assert!(
            control
                .observed_switch(&malformed, &Status::default())
                .is_err()
        );
        after.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"SuctionMax","v":0},{"k":"CleanRoute","v":4}]"#.into()),
        );
        assert!(composite_switch_preserved(control, &before, &after));
        let target = RawValue::Int(2);
        assert_eq!(
            composite_verification(control, &target, Some(1), &before, &after),
            Verification::Incomplete
        );
        after.update(SUCTION, &target);
        let check = composite_check(control, &target, Some(1), &before).unwrap();
        let Check::CompositeFull { digest, fields } =
            serde_json::from_value::<Check>(serde_json::to_value(check).unwrap()).unwrap()
        else {
            panic!("composite proof")
        };
        assert_eq!(
            composite_receipt_matches(digest.as_deref(), &fields, &after),
            Some(true)
        );
        assert_eq!(
            composite_verification(control, &target, Some(1), &before, &after),
            Verification::Passed
        );
        assert_eq!(
            composite_receipt_matches(digest.as_deref(), &fields, &Status::default()),
            None
        );
        after.update(MODE, &RawValue::Int(0x020b00));
        assert!(!composite_switch_preserved(control, &before, &after));
        assert_eq!(
            composite_verification(control, &target, Some(1), &before, &after),
            Verification::OtherSettingsChanged
        );
        assert_eq!(
            composite_receipt_matches(digest.as_deref(), &fields, &after),
            Some(false)
        );
        assert!(matches!(
            serde_json::from_value::<Check>(
                json!({"kind":"property","siid":4,"piid":23,"expected":1,"manual":true})
            )
            .unwrap(),
            Check::Property { manual: true, .. }
        ));
    }

    #[test]
    fn full_setting_proofs_remain_bounded_even_for_large_firmware_payloads() {
        let mut status = Status::default();
        let values = (0..200)
            .map(|i| json!({"k":format!("Vendor{i}"),"v":i}))
            .collect::<Vec<_>>();
        status.update(ROUTE, &RawValue::Str(json!(values).to_string()));
        let check = Verify::Route("Vendor1", 0, status).check().unwrap();
        assert!(serde_json::to_vec(&check).unwrap().len() < 200);
        let tasks = json!((1..=128).map(|id| json!({"id":id,"en":true,"st":"22:00","et":"08:00","wk":127,"vendor":"extra"})).collect::<Vec<_>>());
        let check = Verify::DndTask(tasks, 1).check().unwrap();
        assert!(serde_json::to_vec(&check).unwrap().len() < 200);
        let large_window = OffPeakCharging::decode(&RawValue::Str(
            json!({"enable":true,"startTime":"22:00","endTime":"08:00","vendor":"x".repeat(8192)})
                .to_string(),
        ))
        .unwrap();
        let check = Verify::OffPeak(large_window).check().unwrap();
        assert!(serde_json::to_vec(&check).unwrap().len() < 200);
        assert_eq!(
            json_proof(&json!({"b":2,"a":{"y":2,"x":1}})),
            json_proof(&json!({"a":{"x":1,"y":2},"b":2}))
        );
        assert_ne!(json_proof(&json!([1, 2])), json_proof(&json!([2, 1])));
        assert!(matches!(
            serde_json::from_value::<Check>(json!({"kind":"route","key":"AutoDry","expected":1}))
                .unwrap(),
            Check::Route { .. }
        ));
    }

    #[test]
    fn multi_dnd_verification_checks_the_edited_task_not_the_first() {
        let expected = json!([{"id":1,"en":true,"st":"22:00","et":"08:00","wk":31},
            {"id":2,"en":true,"st":"13:00","et":"15:00","wk":127}]);
        let mut changed = expected.clone();
        changed[1]["st"] = json!("14:00");
        let mut status = Status::default();
        status.update(DND_TASK, &RawValue::Str(changed.to_string()));
        assert_eq!(
            dnd_task_verification(&expected, 2, &status),
            Verification::Incomplete
        );
        changed = expected.clone();
        changed[0]["wk"] = json!(127);
        status.update(DND_TASK, &RawValue::Str(changed.to_string()));
        assert_eq!(
            dnd_task_verification(&expected, 2, &status),
            Verification::OtherSettingsChanged
        );
        status.update(DND_TASK, &RawValue::Str(expected.to_string()));
        assert_eq!(
            dnd_task_verification(&expected, 2, &status),
            Verification::Passed
        );
    }

    #[test]
    fn dnd_deletion_requires_the_complete_remaining_list_and_verifies_empty() {
        let expected = json!([{"id":1,"en":true,"st":"22:00","et":"08:00","wk":31}]);
        let original = json!([expected[0], {"id":2,"en":true,"st":"13:00","et":"15:00","wk":127}]);
        let mut status = Status::default();
        status.update(DND_TASK, &RawValue::Str(original.to_string()));
        assert_eq!(
            dnd_task_verification(&expected, 2, &status),
            Verification::Incomplete
        );
        let mut changed = expected.clone();
        changed[0]["wk"] = json!(127);
        status.update(DND_TASK, &RawValue::Str(changed.to_string()));
        assert_eq!(
            dnd_task_verification(&expected, 2, &status),
            Verification::OtherSettingsChanged
        );
        assert_eq!(
            dnd_task_verification(&expected, 1, &status),
            Verification::Incomplete
        );
        status.update(DND_TASK, &RawValue::Str(expected.to_string()));
        assert_eq!(
            dnd_task_verification(&expected, 2, &status),
            Verification::Passed
        );
        status.update(DND_TASK, &RawValue::Str("[]".into()));
        assert_eq!(
            dnd_task_verification(&json!([]), 1, &status),
            Verification::Passed
        );
        let check = Verify::DndTask(json!([]), 1).check().unwrap();
        assert!(
            matches!(check, Check::DndTaskProof { digest } if digest == json_proof(&json!([])))
        );
    }

    #[test]
    fn charging_window_verifies_all_fields_and_survives_receipt_reload() {
        let expected = OffPeakCharging::decode(&RawValue::Str(
            r#"{"enable":true,"startTime":"23:30","endTime":"06:15","vendor":2}"#.into(),
        ))
        .unwrap();
        let check = Verify::OffPeak(expected.clone()).check().unwrap();
        let decoded: Check = serde_json::from_value(serde_json::to_value(check).unwrap()).unwrap();
        assert!(
            matches!(decoded, Check::OffPeakProof { digest } if digest == json_proof(&json!(expected)))
        );
        assert!(matches!(
            serde_json::from_value::<Check>(json!({"kind":"offPeak","expected":expected})).unwrap(),
            Check::OffPeak { .. }
        ));
        assert_eq!(
            off_peak_verification(&expected, &Status::default()),
            Verification::Incomplete
        );
        for (raw, result) in [
            (
                r#"{"vendor":2,"endTime":"06:15","startTime":"23:30","enable":true}"#,
                Verification::Passed,
            ),
            (
                r#"{"enable":false,"startTime":"23:30","endTime":"06:15","vendor":2}"#,
                Verification::Incomplete,
            ),
            (
                r#"{"enable":true,"startTime":"23:30","endTime":"06:16","vendor":2}"#,
                Verification::Incomplete,
            ),
            (
                r#"{"enable":true,"startTime":"23:30","endTime":"06:15","vendor":3}"#,
                Verification::OtherSettingsChanged,
            ),
            (
                r#"{"enable":true,"startTime":"23:30","endTime":"06:15"}"#,
                Verification::OtherSettingsChanged,
            ),
            (r#"{"enable":true}"#, Verification::Incomplete),
        ] {
            let mut status = Status::default();
            status.update(OFF_PEAK_CHARGING, &RawValue::Str(raw.into()));
            assert_eq!(off_peak_verification(&expected, &status), result);
        }
        assert!(!numeric_property_matches(
            &RawValue::Str("bad".into()),
            &RawValue::Str("bad".into())
        ));
        assert!(numeric_property_matches(
            &RawValue::Int(1),
            &RawValue::Bool(true)
        ));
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
        before.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"AutoDry","v":0},{"k":"CleanRoute","v":4}]"#.into()),
        );
        let mut after = before.clone();
        after.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"AutoDry","v":1},{"k":"CleanRoute","v":4}]"#.into()),
        );
        assert_eq!(
            route_verification("AutoDry", 1, &before, &after),
            Verification::Passed
        );
        after.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"AutoDry","v":1},{"k":"CleanRoute","v":1}]"#.into()),
        );
        assert_eq!(
            route_verification("AutoDry", 1, &before, &after),
            Verification::OtherSettingsChanged
        );
    }

    #[test]
    fn intensive_station_wash_verification_preserves_other_settings() {
        let mut before = Status::default();
        before.update(
            ROUTE,
            &RawValue::Str(
                r#"[{"k":"SuperWash","v":0},{"k":"HotWash","v":1},{"k":"CleanRoute","v":4}]"#
                    .into(),
            ),
        );
        let mut after = before.clone();
        assert_eq!(
            route_verification(keys::SUPER_WASH, 1, &before, &after),
            Verification::Incomplete
        );
        after.update(
            ROUTE,
            &RawValue::Str(
                r#"[{"k":"SuperWash","v":1},{"k":"HotWash","v":1},{"k":"CleanRoute","v":4}]"#
                    .into(),
            ),
        );
        assert_eq!(
            route_verification(keys::SUPER_WASH, 1, &before, &after),
            Verification::Passed
        );
        after.update(
            ROUTE,
            &RawValue::Str(
                r#"[{"k":"SuperWash","v":1},{"k":"HotWash","v":0},{"k":"CleanRoute","v":4}]"#
                    .into(),
            ),
        );
        assert_eq!(
            route_verification(keys::SUPER_WASH, 1, &before, &after),
            Verification::OtherSettingsChanged
        );
    }

    #[test]
    fn extension_frequency_requires_exact_readback_and_preserves_extension() {
        let mut before = Status::default();
        before.update(
            ROUTE,
            &RawValue::Str(
                r#"[{"k":"MopExtrSwitch","v":1},{"k":"ExtrFreq","v":7},{"k":"CleanRoute","v":4}]"#
                    .into(),
            ),
        );
        let mut after = before.clone();
        assert_eq!(
            route_verification("ExtrFreq", 2, &before, &after),
            Verification::Incomplete
        );
        after.update(
            ROUTE,
            &RawValue::Str(
                r#"[{"k":"MopExtrSwitch","v":1},{"k":"ExtrFreq","v":2},{"k":"CleanRoute","v":4}]"#
                    .into(),
            ),
        );
        assert_eq!(
            route_verification("ExtrFreq", 2, &before, &after),
            Verification::Passed
        );
        after.update(
            ROUTE,
            &RawValue::Str(
                r#"[{"k":"MopExtrSwitch","v":0},{"k":"ExtrFreq","v":2},{"k":"CleanRoute","v":4}]"#
                    .into(),
            ),
        );
        assert_eq!(
            route_verification("ExtrFreq", 2, &before, &after),
            Verification::OtherSettingsChanged
        );
    }

    #[test]
    fn second_cleaning_verification_requires_exact_signed_value_and_preserves_other_settings() {
        for key in [keys::SMART_AUTO_MOP, keys::SMART_AUTO_WASH] {
            let mut before = Status::default();
            before.update(
                ROUTE,
                &RawValue::Str(json!([{"k":key,"v":2},{"k":"CleanRoute","v":4}]).to_string()),
            );
            let mut after = before.clone();
            for (raw, route, expected) in [
                (0, 4, Verification::Incomplete),
                (-1, 4, Verification::Incomplete),
                (-2, 4, Verification::Passed),
                (-2, 1, Verification::OtherSettingsChanged),
            ] {
                after.update(
                    ROUTE,
                    &RawValue::Str(
                        json!([{"k":key,"v":raw},{"k":"CleanRoute","v":route}]).to_string(),
                    ),
                );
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
