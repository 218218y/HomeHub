use dreame::Setting;
use dreame_cloud::{PropId, RawValue};
use dreame_model::{Command, Status};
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
    fn upstream(&self) -> Setting {
        match *self {
            Self::Volume { value } => Setting::Volume(value),
            Self::ChildLock { value } => Setting::ChildLock(value),
            Self::CarpetBoost { value } => Setting::CarpetBoost(value),
            Self::ResumeCleaning { value } => Setting::ResumeCleaning(value),
            Self::CustomizedCleaning { value } => Setting::CustomizedCleaning(value),
            Self::SelfClean { value } => Setting::SelfClean(value),
            Self::AutoEmptyFrequency { value } => Setting::AutoEmptyFrequency(value),
        }
    }

    pub fn property(&self) -> PropId {
        self.upstream().properties()[0]
    }

    pub fn can_set_while_busy(&self) -> bool {
        matches!(self, Self::Volume { .. } | Self::ChildLock { .. })
    }

    pub fn command(&self, status: &Status) -> anyhow::Result<Command> {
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
        let mut commands = self.upstream().commands(status)?;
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
    })
}

#[cfg(test)]
mod tests {
    use super::*;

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
