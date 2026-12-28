use crate::activity::{self, Level};
use crate::commands::{Check, Outcome};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use uuid::Uuid;

#[derive(Default, Serialize, Deserialize)]
pub struct Entry {
    pub device_id: Uuid,
    pub outcome: Option<Outcome>,
    pub rejected: bool,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload_proof: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control_run: Option<Uuid>,
    #[serde(default)]
    pub issued_at: u64,
    // None represents a legacy receipt, whose dispatch stage is unknown.
    #[serde(default)]
    pub dispatched: Option<bool>,
    #[serde(default)]
    pub schedule_revision: Option<Uuid>,
    #[serde(default)]
    pub schedule_removed_id: Option<i64>,
    #[serde(default)]
    pub schedule_resolved: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub native_resolved_by_stop: bool,
    #[serde(default)]
    pub reviewed: bool,
    #[serde(default)]
    pub check: Option<Check>,
}

impl Entry {
    pub fn blocks_native_shortcut(&self) -> bool {
        self.kind.as_deref() == Some("startNativeShortcut")
            && self.dispatched == Some(true)
            && !self.rejected
            && !self.native_resolved_by_stop
            && !matches!(self.outcome, Some(Outcome::Verified))
    }

    pub fn blocks_schedule(&self) -> bool {
        self.schedule_revision.is_some()
            && self.dispatched == Some(true)
            && !self.rejected
            && !self.schedule_resolved
            && !matches!(self.outcome, Some(Outcome::Verified))
    }

    /// What the activity log says when this receipt is saved.
    fn activity(&self) -> (Level, String) {
        if self.rejected {
            return (Level::Warn, "rejected".into());
        }
        match self.outcome {
            Some(
                outcome @ (Outcome::Accepted
                | Outcome::Verified
                | Outcome::Submitted
                | Outcome::SettingsChanged),
            ) => (Level::Info, format!("{outcome:?}")),
            Some(outcome) => (Level::Warn, format!("{outcome:?}")),
            None if self.schedule_resolved || self.native_resolved_by_stop => {
                (Level::Info, "resolved".into())
            }
            // Saved just before it is sent. The result has a line of its own.
            None if self.dispatched == Some(true) => (Level::Info, "dispatched".into()),
            None => (Level::Warn, "unknown".into()),
        }
    }
}

// Keep the established receipt size and format; enforce the bound on both
// reads and writes. One lock serializes publication, scans and retention.
const MAX_RECEIPT_BYTES: usize = 1024;
const RETENTION: Duration = Duration::from_secs(7 * 86_400);

pub struct Journal(PathBuf, Mutex<()>);

impl Journal {
    pub fn new(data_dir: &Path) -> Self {
        Self(data_dir.join("command-receipts"), Mutex::new(()))
    }

    pub fn poisoned(&self) -> bool {
        self.1.is_poisoned()
    }

    fn lock(&self) -> io::Result<MutexGuard<'_, ()>> {
        self.1
            .lock()
            .map_err(|_| io::Error::other("command journal unavailable"))
    }

    fn path(&self, id: Uuid) -> PathBuf {
        self.0.join(format!("{id}.json"))
    }

    fn read_entry(&self, id: Uuid) -> io::Result<Option<Entry>> {
        let path = self.path(id);
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        if !metadata.is_file() || metadata.len() > MAX_RECEIPT_BYTES as u64 {
            return Err(io::Error::other("invalid command receipt"));
        }
        let mut bytes = Vec::new();
        let file = fs::File::open(path)?;
        file.take((MAX_RECEIPT_BYTES + 1) as u64)
            .read_to_end(&mut bytes)?;
        if bytes.len() > MAX_RECEIPT_BYTES {
            return Err(io::Error::other("invalid command receipt"));
        }
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(io::Error::other)
    }

    pub fn get(&self, id: Uuid) -> io::Result<Option<Entry>> {
        let _guard = self.lock()?;
        self.read_entry(id)
    }

    pub fn reserve(&self, id: Uuid, entry: &Entry) -> io::Result<()> {
        let _guard = self.lock()?;
        fs::create_dir_all(&self.0)?;
        write_new(&self.path(id), entry)
    }

    fn save(&self, id: Uuid, entry: &Entry) -> io::Result<()> {
        let _guard = self.lock()?;
        let previous = self
            .read_entry(id)?
            .ok_or_else(|| io::Error::other("missing command receipt"))?;
        if previous.device_id != entry.device_id
            || previous.issued_at != entry.issued_at
            || previous.kind != entry.kind
            || previous.payload_proof != entry.payload_proof
            || previous.control_run != entry.control_run
            || (previous.dispatched == Some(true) && entry.dispatched != Some(true))
            || (previous.native_resolved_by_stop && !entry.native_resolved_by_stop)
        {
            return Err(io::Error::other(
                "command receipt identity or dispatch stage changed",
            ));
        }
        let draft = self.0.join(format!("{}.pending", Uuid::new_v4()));
        let result = write_new(&draft, entry).and_then(|()| fs::rename(&draft, self.path(id)));
        if result.is_err() {
            let _ = fs::remove_file(&draft);
        }
        result
    }

    /// The receipt is the evidence; the activity log only leads to it.
    pub fn finish(&self, id: Uuid, entry: &Entry) -> io::Result<()> {
        let action = format!("command:{}", entry.kind.as_deref().unwrap_or("unknown"));
        let (level, code) = entry.activity();
        activity::record(level, &action, &code, Some(id));
        self.save(id, entry)
            .inspect_err(|error| activity::failed("command-receipt", error))
    }

    pub fn prune(&self) {
        let Ok(_guard) = self.lock() else {
            return;
        };
        let Ok(files) = fs::read_dir(&self.0) else {
            return;
        };
        for file in files.flatten() {
            let path = file.path();
            let Some(ext) = path.extension().and_then(|value| value.to_str()) else {
                continue;
            };
            if !matches!(ext, "json" | "pending")
                || !file.file_type().is_ok_and(|kind| kind.is_file())
            {
                continue;
            }
            let Ok(id) = receipt_id(&path) else {
                continue;
            };
            if !file
                .metadata()
                .and_then(|meta| meta.modified())
                .is_ok_and(|modified| modified.elapsed().is_ok_and(|age| age >= RETENTION))
            {
                continue;
            }
            // An unreadable receipt may be an unresolved schedule dispatch.
            // Never delete it automatically, nor unrelated files.
            if ext == "pending"
                || self.read_entry(id).is_ok_and(|entry| {
                    entry.is_some_and(|entry| {
                        !entry.blocks_schedule() && !entry.blocks_native_shortcut()
                    })
                })
            {
                let _ = fs::remove_file(path);
            }
        }
    }

    pub fn for_device(&self, device_id: Uuid) -> io::Result<Vec<(Uuid, Entry)>> {
        let _guard = self.lock()?;
        let files = match fs::read_dir(&self.0) {
            Ok(files) => files,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        let mut entries = Vec::new();
        for file in files {
            let path = file?.path();
            if !path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
            {
                continue;
            }
            let id = receipt_id(&path)?;
            if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                return Err(io::Error::other("invalid command receipt filename"));
            }
            // A corrupt receipt cannot be attributed to a particular device.
            // Fail the entire scan rather than silently lifting its interlock.
            let entry = self
                .read_entry(id)?
                .ok_or_else(|| io::Error::other("missing command receipt"))?;
            if entry.device_id == device_id {
                entries.push((id, entry));
            }
        }
        entries.sort_unstable_by_key(|(_, entry)| std::cmp::Reverse(entry.issued_at));
        Ok(entries)
    }
}

fn receipt_id(path: &Path) -> io::Result<Uuid> {
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or_else(|| io::Error::other("invalid command receipt filename"))?;
    let id = Uuid::parse_str(stem).map_err(io::Error::other)?;
    if stem != id.to_string() {
        return Err(io::Error::other("invalid command receipt filename"));
    }
    Ok(id)
}

fn write_new(path: &Path, entry: &Entry) -> io::Result<()> {
    let bytes = serde_json::to_vec(entry).map_err(io::Error::other)?;
    if bytes.len() > MAX_RECEIPT_BYTES {
        return Err(io::Error::other("command receipt too large"));
    }
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(&bytes)?;
    file.sync_all()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sending_a_command_is_no_warning_and_a_missing_result_is_one() {
        let entry = |dispatched, outcome, rejected| {
            let (level, code) = Entry {
                dispatched: Some(dispatched),
                outcome,
                rejected,
                ..Entry::default()
            }
            .activity();
            (matches!(level, Level::Info), code)
        };
        assert_eq!(entry(true, None, false), (true, "dispatched".into()));
        assert_eq!(
            entry(true, Some(Outcome::Verified), false),
            (true, "Verified".into())
        );
        assert_eq!(
            entry(true, Some(Outcome::Unknown), false),
            (false, "Unknown".into())
        );
        assert_eq!(entry(true, None, true), (false, "rejected".into()));
        assert_eq!(entry(false, None, false), (false, "unknown".into()));
    }

    #[test]
    fn reviewing_a_native_start_keeps_its_unresolved_dispatch_blocked_after_restart() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let journal = Journal::new(&dir);
        let id = Uuid::new_v4();
        let mut entry = Entry {
            device_id: Uuid::new_v4(),
            kind: Some("startNativeShortcut".into()),
            dispatched: Some(false),
            ..Entry::default()
        };
        journal.reserve(id, &entry).unwrap();
        assert!(!entry.blocks_native_shortcut());
        entry.dispatched = Some(true);
        entry.outcome = Some(Outcome::Unknown);
        entry.reviewed = true;
        journal.finish(id, &entry).unwrap();
        assert!(
            Journal::new(&dir)
                .get(id)
                .unwrap()
                .unwrap()
                .blocks_native_shortcut()
        );
        entry.native_resolved_by_stop = true;
        journal.finish(id, &entry).unwrap();
        let recovered = Journal::new(&dir).get(id).unwrap().unwrap();
        assert!(!recovered.blocks_native_shortcut());
        assert!(matches!(recovered.outcome, Some(Outcome::Unknown)));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn corrupt_receipts_never_disappear_from_schedule_interlock_scans() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let journal = Journal::new(&dir);
        let id = Uuid::new_v4();
        let entry = Entry {
            device_id: Uuid::new_v4(),
            dispatched: Some(true),
            schedule_revision: Some(Uuid::new_v4()),
            ..Entry::default()
        };
        journal.reserve(id, &entry).unwrap();
        assert!(
            journal.for_device(entry.device_id).unwrap()[0]
                .1
                .blocks_schedule()
        );
        fs::write(journal.path(id), b"{truncated").unwrap();
        assert!(journal.for_device(entry.device_id).is_err());
        assert!(journal.for_device(Uuid::new_v4()).is_err());
        assert!(journal.finish(id, &entry).is_err());
        assert_eq!(fs::read(journal.path(id)).unwrap(), b"{truncated");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn receipt_size_is_bounded_before_publication_and_during_reads() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let journal = Journal::new(&dir);
        let id = Uuid::new_v4();
        let mut entry = Entry {
            device_id: Uuid::new_v4(),
            kind: Some("x".repeat(MAX_RECEIPT_BYTES)),
            ..Entry::default()
        };
        assert!(journal.reserve(id, &entry).is_err());
        assert!(journal.get(id).unwrap().is_none());
        entry.kind = Some("start".into());
        journal.reserve(id, &entry).unwrap();
        fs::write(journal.path(id), vec![b' '; MAX_RECEIPT_BYTES + 1]).unwrap();
        assert!(journal.get(id).is_err());
        assert!(journal.for_device(entry.device_id).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn compact_setting_proofs_survive_real_journal_publication_and_reload() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let journal = Journal::new(&dir);
        for check in [
            Check::RouteFull {
                digest: "a".repeat(64),
                fields: [Some(0x020a00), Some(2), Some(16)],
            },
            Check::MaximumSuctionProof {
                digest: "f".repeat(64),
                fields: [Some(0x020a02), Some(2), Some(16)],
            },
            Check::GuardedStation {
                guard: crate::device_settings::StationGuard::DryingTime,
                expected: 4,
                digest: "9".repeat(64),
            },
            Check::DndTaskProof {
                digest: "b".repeat(64),
            },
            Check::OffPeakProof {
                digest: "c".repeat(64),
            },
            Check::CompositeFull {
                digest: Some("e".repeat(64)),
                fields: [Some(0x020a00), Some(2), Some(16), Some(3)],
            },
        ] {
            let id = Uuid::new_v4();
            let mut entry = Entry {
                device_id: Uuid::new_v4(),
                kind: Some("setting".into()),
                payload_proof: Some("d".repeat(64)),
                dispatched: Some(false),
                issued_at: 123,
                ..Entry::default()
            };
            journal.reserve(id, &entry).unwrap();
            let expected = serde_json::to_value(&check).unwrap();
            entry.check = Some(check);
            entry.dispatched = Some(true);
            journal.finish(id, &entry).unwrap();
            let reopened = Journal::new(&dir).get(id).unwrap().unwrap();
            assert_eq!(
                serde_json::to_value(reopened.check.unwrap()).unwrap(),
                expected
            );
            assert!(fs::metadata(journal.path(id)).unwrap().len() <= MAX_RECEIPT_BYTES as u64);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn receipt_updates_require_existing_identity_and_cannot_rewind_dispatch() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let journal = Journal::new(&dir);
        let id = Uuid::new_v4();
        let device_id = Uuid::new_v4();
        let mut entry = Entry {
            device_id,
            kind: Some("start".into()),
            issued_at: 12,
            dispatched: Some(false),
            ..Entry::default()
        };
        assert!(journal.finish(id, &entry).is_err());
        journal.reserve(id, &entry).unwrap();
        entry.dispatched = Some(true);
        journal.finish(id, &entry).unwrap();
        entry.dispatched = Some(false);
        assert!(journal.finish(id, &entry).is_err());
        entry.dispatched = Some(true);
        entry.device_id = Uuid::new_v4();
        assert!(journal.finish(id, &entry).is_err());
        entry.device_id = device_id;
        entry.issued_at += 1;
        assert!(journal.finish(id, &entry).is_err());
        let saved = journal.get(id).unwrap().unwrap();
        assert_eq!(saved.device_id, device_id);
        assert_eq!(saved.issued_at, 12);
        assert_eq!(saved.dispatched, Some(true));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn noncanonical_receipt_names_fail_closed_but_navigation_and_drafts_are_ignored() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let journal = Journal::new(&dir);
        let id = Uuid::new_v4();
        let entry = Entry {
            device_id: Uuid::new_v4(),
            ..Entry::default()
        };
        journal.reserve(id, &entry).unwrap();
        fs::create_dir(journal.0.join("navigation-interlocks")).unwrap();
        fs::write(
            journal.0.join(format!("{}.pending", Uuid::new_v4())),
            b"incomplete",
        )
        .unwrap();
        assert_eq!(journal.for_device(entry.device_id).unwrap().len(), 1);
        fs::write(journal.0.join("not-a-command.json"), b"{}").unwrap();
        assert!(journal.for_device(entry.device_id).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_new_process_can_lookup_but_cannot_reserve_the_same_command() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let id = Uuid::new_v4();
        let mut entry = Entry {
            device_id: Uuid::new_v4(),
            outcome: None,
            rejected: false,
            kind: Some("start".into()),
            issued_at: 1,
            dispatched: Some(false),
            ..Entry::default()
        };
        Journal::new(&dir).reserve(id, &entry).unwrap();
        let reopened = Journal::new(&dir);
        assert!(reopened.get(id).unwrap().unwrap().outcome.is_none());
        assert_eq!(
            reopened.reserve(id, &entry).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(reopened.for_device(entry.device_id).unwrap().len(), 1);
        entry.dispatched = Some(true);
        entry.outcome = Some(Outcome::Verified);
        reopened.finish(id, &entry).unwrap();
        assert!(matches!(
            reopened.get(id).unwrap().unwrap().outcome,
            Some(Outcome::Verified)
        ));
        fs::remove_file(reopened.path(id)).unwrap();
        fs::remove_dir(reopened.0).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
