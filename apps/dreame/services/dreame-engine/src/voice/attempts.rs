//! The last voice-pack install request for each robot, kept on disk.
//!
//! The install command is sent once and the robot downloads the pack on its own
//! time. A lost reply followed by an engine restart must not look like "nothing
//! was ever sent", so the attempt is recorded before dispatch and stays
//! unresolved until the robot reports the pack or the download window has passed.
//! The record never holds the download URL.
use crate::exclusion_run::durable_json;
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use uuid::Uuid;

/// Minimum time between two requests to the same robot, whatever the reply was.
const COOLDOWN_MS: u64 = 90_000;
/// How long a request without a reply may still be running on the robot. A custom
/// pack is served for five minutes; the rest is time for the robot to finish.
const UNRESOLVED_MS: u64 = 600_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Delivery {
    Sending,
    Accepted,
    Rejected,
    Unknown,
    Verified,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Attempt {
    device: Uuid,
    request: Uuid,
    model: String,
    pack: String,
    md5: String,
    before: String,
    issued: u64,
    delivery: Delivery,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Hold {
    Clear,
    Cooldown,
    Unresolved,
}

/// Written by HomeHub when data was restored without this computer's own records.
/// A request may have been sent that no record here describes, so the absence of
/// a record proves nothing until a full download window has passed.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HistoryUnknown {
    since: u64,
}
const HISTORY_UNKNOWN: &str = "history-unknown.json";

fn history_unknown(data: &Path, now: u64) -> anyhow::Result<bool> {
    let directory = directory(data);
    let bytes = match fs::read(directory.join(HISTORY_UNKNOWN)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    match serde_json::from_slice::<HistoryUnknown>(&bytes) {
        Ok(mark) if mark.since <= now => Ok(now - mark.since < UNRESOLVED_MS),
        // An unreadable mark, or a clock that moved back, restarts the window.
        _ => {
            durable_json(&directory, HISTORY_UNKNOWN, &HistoryUnknown { since: now })?;
            Ok(true)
        }
    }
}

fn directory(data: &Path) -> PathBuf {
    data.join("voice-attempts")
}
fn name(device: Uuid) -> String {
    format!("{device}.json")
}
fn save(data: &Path, attempt: &Attempt) -> anyhow::Result<()> {
    let directory = directory(data);
    fs::create_dir_all(&directory)?;
    durable_json(&directory, &name(attempt.device), attempt)
}
/// `Ok(None)` is a robot with no record. A record that exists but cannot be
/// trusted is `Err(InvalidData)`; other I/O failures keep their own kind.
fn load(data: &Path, device: Uuid) -> io::Result<Option<Attempt>> {
    let bytes = match fs::read(directory(data).join(name(device))) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    match serde_json::from_slice::<Attempt>(&bytes) {
        Ok(attempt) if attempt.device == device => Ok(Some(attempt)),
        _ => Err(io::ErrorKind::InvalidData.into()),
    }
}

/// Whether a new install may be sent to this robot. `current` is the pack the
/// robot reports now; only that report can settle a request that got no reply.
pub(super) fn hold(
    data: &Path,
    device: Uuid,
    current: Option<&str>,
    now: u64,
) -> anyhow::Result<Hold> {
    // Settle the robot's own record first: a readback is worth keeping either way.
    let recorded = recorded_hold(data, device, current, now)?;
    Ok(if history_unknown(data, now)? {
        Hold::Unresolved
    } else {
        recorded
    })
}

fn recorded_hold(
    data: &Path,
    device: Uuid,
    current: Option<&str>,
    now: u64,
) -> anyhow::Result<Hold> {
    let mut attempt = match load(data, device) {
        Ok(None) => return Ok(Hold::Clear),
        Ok(Some(attempt)) => attempt,
        Err(error) if error.kind() == io::ErrorKind::InvalidData => {
            // Assume the worst about an unreadable record: a request went out just now.
            let attempt = Attempt {
                device,
                request: Uuid::new_v4(),
                model: String::new(),
                pack: String::new(),
                md5: String::new(),
                before: String::new(),
                issued: now,
                delivery: Delivery::Unknown,
            };
            save(data, &attempt)?;
            return Ok(Hold::Unresolved);
        }
        Err(error) => return Err(error.into()),
    };
    let mut changed = false;
    if attempt.issued > now {
        // The clock moved back. Restart the window rather than wait for it to catch up.
        attempt.issued = now;
        changed = true;
    }
    let open = matches!(attempt.delivery, Delivery::Sending | Delivery::Unknown);
    // Reinstalling the pack that was already active proves nothing by being reported.
    if open && current == Some(attempt.pack.as_str()) && attempt.before != attempt.pack {
        attempt.delivery = Delivery::Verified;
        changed = true;
    }
    if changed {
        save(data, &attempt)?;
    }
    let elapsed = now - attempt.issued;
    Ok(match attempt.delivery {
        Delivery::Sending | Delivery::Unknown if elapsed < UNRESOLVED_MS => Hold::Unresolved,
        _ if elapsed < COOLDOWN_MS => Hold::Cooldown,
        _ => Hold::Clear,
    })
}

/// Records a request that is about to be sent. The caller must not dispatch if this fails.
pub(super) fn begin(
    data: &Path,
    device: Uuid,
    model: &str,
    pack: &str,
    md5: &str,
    before: &str,
    now: u64,
) -> anyhow::Result<Uuid> {
    let request = Uuid::new_v4();
    save(
        data,
        &Attempt {
            device,
            request,
            model: model.into(),
            pack: pack.into(),
            md5: md5.into(),
            before: before.into(),
            issued: now,
            delivery: Delivery::Sending,
        },
    )?;
    Ok(request)
}

/// Records what the robot answered. If this cannot be stored the request stays unresolved.
pub(super) fn settle(
    data: &Path,
    device: Uuid,
    request: Uuid,
    delivery: Delivery,
) -> anyhow::Result<()> {
    let mut attempt =
        load(data, device)?.ok_or_else(|| anyhow::anyhow!("voice attempt is missing"))?;
    anyhow::ensure!(attempt.request == request, "voice attempt was replaced");
    attempt.delivery = delivery;
    save(data, &attempt)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(PathBuf);
    impl Folder {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("dreame-voice-attempt-{}", Uuid::new_v4())))
        }
        // A restart keeps nothing but the folder, so every call reads it again.
        fn hold(&self, device: Uuid, current: &str, now: u64) -> Hold {
            hold(&self.0, device, Some(current), now).unwrap()
        }
        fn begin(&self, device: Uuid, pack: &str, before: &str, now: u64) -> Uuid {
            begin(
                &self.0,
                device,
                "dreame.vacuum.r2253w",
                pack,
                "0123",
                before,
                now,
            )
            .unwrap()
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    const T: u64 = 1_800_000_000_000;

    #[test]
    fn a_request_interrupted_before_its_reply_stays_unresolved() {
        let folder = Folder::new();
        let device = Uuid::new_v4();
        folder.begin(device, "HE", "EN", T);
        assert_eq!(
            folder.hold(device, "EN", T + COOLDOWN_MS + 1),
            Hold::Unresolved
        );
        assert_eq!(
            folder.hold(device, "EN", T + UNRESOLVED_MS - 1),
            Hold::Unresolved
        );
        assert_eq!(folder.hold(device, "EN", T + UNRESOLVED_MS), Hold::Clear);
    }

    #[test]
    fn a_lost_reply_is_settled_by_the_robot_reporting_the_new_pack() {
        let folder = Folder::new();
        let device = Uuid::new_v4();
        let request = folder.begin(device, "HE", "EN", T);
        settle(&folder.0, device, request, Delivery::Unknown).unwrap();
        assert_eq!(folder.hold(device, "HE", T + 10_000), Hold::Cooldown);
        // The proof is stored: a later report of another pack does not reopen it.
        assert_eq!(folder.hold(device, "EN", T + COOLDOWN_MS), Hold::Clear);
    }

    #[test]
    fn reinstalling_the_active_pack_cannot_be_settled_by_its_name() {
        let folder = Folder::new();
        let device = Uuid::new_v4();
        folder.begin(device, "HE", "HE", T);
        assert_eq!(
            folder.hold(device, "HE", T + COOLDOWN_MS + 1),
            Hold::Unresolved
        );
    }

    #[test]
    fn an_answered_request_only_holds_for_the_cooldown() {
        for delivery in [Delivery::Accepted, Delivery::Rejected] {
            let folder = Folder::new();
            let device = Uuid::new_v4();
            let request = folder.begin(device, "HE", "EN", T);
            settle(&folder.0, device, request, delivery).unwrap();
            assert_eq!(
                folder.hold(device, "EN", T + COOLDOWN_MS - 1),
                Hold::Cooldown
            );
            assert_eq!(folder.hold(device, "EN", T + COOLDOWN_MS), Hold::Clear);
        }
    }

    #[test]
    fn robots_are_independent() {
        let folder = Folder::new();
        let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
        folder.begin(first, "HE", "EN", T);
        assert_eq!(folder.hold(second, "EN", T), Hold::Clear);
    }

    #[test]
    fn a_reply_for_a_replaced_request_is_not_recorded() {
        let folder = Folder::new();
        let device = Uuid::new_v4();
        let old = folder.begin(device, "HE", "EN", T);
        folder.begin(device, "FR", "EN", T + UNRESOLVED_MS);
        assert!(settle(&folder.0, device, old, Delivery::Rejected).is_err());
        assert_eq!(
            folder.hold(device, "EN", T + UNRESOLVED_MS + COOLDOWN_MS),
            Hold::Unresolved
        );
    }

    #[test]
    fn an_unreadable_record_holds_for_a_full_window() {
        let folder = Folder::new();
        let device = Uuid::new_v4();
        fs::create_dir_all(directory(&folder.0)).unwrap();
        let other = Uuid::new_v4();
        let foreign = format!(
            r#"{{"device":"{other}","request":"{other}","model":"","pack":"","md5":"","before":"","issued":0,"delivery":"verified"}}"#
        );
        for broken in ["", "{", "null", foreign.as_str()] {
            fs::write(directory(&folder.0).join(name(device)), broken).unwrap();
            assert_eq!(folder.hold(device, "EN", T), Hold::Unresolved, "{broken}");
            assert_eq!(folder.hold(device, "EN", T + UNRESOLVED_MS), Hold::Clear);
        }
    }

    #[test]
    fn a_clock_that_moved_back_restarts_the_window_once() {
        let folder = Folder::new();
        let device = Uuid::new_v4();
        folder.begin(device, "HE", "EN", T);
        let earlier = T - 86_400_000;
        assert_eq!(folder.hold(device, "EN", earlier), Hold::Unresolved);
        assert_eq!(
            folder.hold(device, "EN", earlier + UNRESOLVED_MS),
            Hold::Clear
        );
    }

    #[test]
    fn restored_data_holds_every_robot_for_a_full_window() {
        let folder = Folder::new();
        let device = Uuid::new_v4();
        fs::create_dir_all(directory(&folder.0)).unwrap();
        let mark = directory(&folder.0).join(HISTORY_UNKNOWN);
        // The shape HomeHub writes.
        fs::write(&mark, format!("{{\n  \"since\": {T}\n}}\n")).unwrap();
        assert_eq!(folder.hold(device, "EN", T), Hold::Unresolved);
        assert_eq!(
            folder.hold(Uuid::new_v4(), "EN", T + UNRESOLVED_MS - 1),
            Hold::Unresolved
        );
        assert_eq!(folder.hold(device, "EN", T + UNRESOLVED_MS), Hold::Clear);
    }

    #[test]
    fn a_settled_record_from_a_backup_does_not_end_the_restore_hold() {
        let folder = Folder::new();
        let device = Uuid::new_v4();
        let request = folder.begin(device, "HE", "EN", T - UNRESOLVED_MS);
        settle(&folder.0, device, request, Delivery::Accepted).unwrap();
        assert_eq!(folder.hold(device, "EN", T), Hold::Clear);
        fs::write(
            directory(&folder.0).join(HISTORY_UNKNOWN),
            format!("{{\"since\":{T}}}"),
        )
        .unwrap();
        assert_eq!(folder.hold(device, "EN", T), Hold::Unresolved);
    }

    #[test]
    fn an_unreadable_restore_mark_or_a_clock_moved_back_restarts_the_window() {
        let folder = Folder::new();
        let device = Uuid::new_v4();
        fs::create_dir_all(directory(&folder.0)).unwrap();
        let mark = directory(&folder.0).join(HISTORY_UNKNOWN);
        for stored in [
            String::new(),
            "null".into(),
            format!("{{\"since\":{}}}", T + 1),
        ] {
            fs::write(&mark, &stored).unwrap();
            assert_eq!(folder.hold(device, "EN", T), Hold::Unresolved, "{stored}");
            assert_eq!(
                folder.hold(device, "EN", T + UNRESOLVED_MS),
                Hold::Clear,
                "{stored}"
            );
        }
    }

    #[test]
    fn nothing_but_the_pack_identity_is_stored() {
        let folder = Folder::new();
        let device = Uuid::new_v4();
        folder.begin(device, "HE", "EN", T);
        let stored: serde_json::Value =
            serde_json::from_slice(&fs::read(directory(&folder.0).join(name(device))).unwrap())
                .unwrap();
        let mut keys: Vec<_> = stored
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "before", "delivery", "device", "issued", "md5", "model", "pack", "request"
            ]
        );
    }
}
