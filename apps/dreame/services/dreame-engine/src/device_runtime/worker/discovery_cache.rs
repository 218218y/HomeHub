//! Persist property presence only. Robot::set_capabilities also seeds live status,
//! so saved values must never enter it. Re-read the inputs of Capabilities::derive.
use crate::vault::{read_protected, write_protected};
use dreame::Robot;
use dreame_cloud::PropId;
use dreame_model::{Capabilities, KnownCapabilities, PropertyReader, discovery::CloudReader};
use serde::{Deserialize, Serialize};
use std::{path::Path, time::Duration};
use uuid::Uuid;

const STATE: PropId = PropId::new(2, 1);
const INPUTS: [PropId; 3] = [PropId::new(15, 3), PropId::new(28, 1), PropId::new(4, 50)];
// Bump when discovery or the inputs used by derive change.
const VERSION: u32 = 1;
#[derive(Serialize, Deserialize)]
struct Saved {
    version: u32,
    binding: Uuid,
    known: KnownCapabilities,
}

fn binding(robot: &Robot, id: Uuid) -> Option<Uuid> {
    let client = &robot.cloud_link().client;
    let uid = client.uid();
    if uid.is_empty() {
        return None;
    }
    let key =
        serde_json::to_vec(&(format!("{:?}", client.region()), client.tenant_id(), uid)).ok()?;
    Some(Uuid::new_v5(&id, &key))
}

impl Saved {
    fn capture(caps: &Capabilities, firmware: &str, binding: Uuid) -> Option<Self> {
        if firmware.is_empty()
            || caps.model.is_empty()
            || !caps.complete()
            || !caps.present(STATE)
            || caps.counts().2 != 0
        {
            return None;
        }
        let mut known = caps.known(firmware);
        known.values.clear();
        Some(Self {
            version: VERSION,
            binding,
            known,
        })
    }
    fn matches(&self, binding: Uuid, model: &str, firmware: &str) -> bool {
        self.version == VERSION
            && self.binding == binding
            && self.known.fits(model, firmware)
            && !firmware.is_empty()
            && !model.is_empty()
            && self.known.values.is_empty()
            && self.known.present.contains(&STATE)
            && self.known.present.windows(2).all(|p| p[0] < p[1])
    }
}

pub(super) fn save(dir: &Path, id: Uuid, robot: &Robot) {
    let Some(binding) = binding(robot, id) else {
        return;
    };
    let Some(saved) = robot
        .capabilities()
        .and_then(|caps| Saved::capture(caps, &robot.cloud_link().device.firmware, binding))
    else {
        return;
    };
    if let Ok(data) = serde_json::to_vec(&saved) {
        let _ = write_protected(&dir.join(format!("capabilities-{id}.dpapi")), &data);
    }
}

pub(super) async fn load(dir: &Path, id: Uuid, robot: &Robot) -> Option<Capabilities> {
    let path = dir.join(format!("capabilities-{id}.dpapi"));
    if std::fs::metadata(&path).ok()?.len() > 65536 {
        return None;
    }
    let mut saved: Saved = serde_json::from_slice(&read_protected(&path).ok()?).ok()?;
    let link = robot.cloud_link();
    if !saved.matches(
        binding(robot, id)?,
        &link.device.model,
        &link.device.firmware,
    ) || saved
        .known
        .present
        .iter()
        .any(|p| robot.profile().prop(*p).is_none())
    {
        return None;
    }
    let ids: Vec<_> = INPUTS
        .into_iter()
        .filter(|p| saved.known.present.contains(p))
        .collect();
    if !ids.is_empty() {
        let reader = CloudReader::new(&link.client, &link.device);
        let replies = tokio::time::timeout(Duration::from_secs(4), reader.read(&ids))
            .await
            .ok()?
            .ok()?;
        if !reader.issues().is_empty() || replies.len() != ids.len() {
            return None;
        }
        for id in ids {
            let item = replies.iter().find(|r| r.id == id && r.code == 0)?;
            saved.known.values.push((id, item.value.clone()?));
        }
    }
    Some(Capabilities::from_known(&saved.known))
}

#[cfg(test)]
mod tests {
    use super::*;
    use dreame_model::Probe;
    #[test]
    fn remembered_properties_never_restore_live_values() {
        let id = Uuid::new_v4();
        let mut caps = Capabilities {
            model: "test".into(),
            ..Default::default()
        };
        caps.probes
            .insert(STATE, Probe::Value(dreame_cloud::RawValue::Int(8)));
        let mut saved = Saved::capture(&caps, "fw", id).unwrap();
        assert!(saved.matches(id, "test", "fw"));
        assert!(Capabilities::from_known(&saved.known).values().is_empty());
        assert!(!saved.matches(id, "test", "changed"));
        assert!(!saved.matches(id, "other", "fw"));
        assert!(!saved.matches(Uuid::new_v4(), "test", "fw"));
        saved.version += 1;
        assert!(!saved.matches(id, "test", "fw"));
        caps.probes
            .insert(INPUTS[0], Probe::NoAnswer("timeout".into()));
        assert!(Saved::capture(&caps, "fw", id).is_none());
    }
}
