use crate::commands::Outcome;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
pub struct Entry {
    pub device_id: Uuid,
    pub outcome: Option<Outcome>,
    pub rejected: bool,
}

pub struct Journal(PathBuf);

impl Journal {
    pub fn new(data_dir: &Path) -> Self {
        Self(data_dir.join("command-receipts"))
    }

    fn path(&self, id: Uuid) -> PathBuf {
        self.0.join(format!("{id}.json"))
    }

    pub fn get(&self, id: Uuid) -> io::Result<Option<Entry>> {
        match fs::read(self.path(id)) {
            Ok(bytes) if bytes.len() <= 1024 => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(io::Error::other),
            Ok(_) => Err(io::Error::other("invalid command receipt")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub fn reserve(&self, id: Uuid, entry: &Entry) -> io::Result<()> {
        fs::create_dir_all(&self.0)?;
        write_new(&self.path(id), entry)
    }

    pub fn finish(&self, id: Uuid, entry: &Entry) -> io::Result<()> {
        let draft = self.0.join(format!("{}.pending", Uuid::new_v4()));
        let result = write_new(&draft, entry).and_then(|()| fs::rename(&draft, self.path(id)));
        if result.is_err() {
            let _ = fs::remove_file(&draft);
        }
        result
    }

    pub fn prune(&self) {
        let Ok(files) = fs::read_dir(&self.0) else {
            return;
        };
        for file in files.flatten() {
            if file
                .path()
                .extension()
                .is_some_and(|ext| ext == "json" || ext == "pending")
                && file.file_type().is_ok_and(|kind| kind.is_file())
                && file
                    .metadata()
                    .and_then(|meta| meta.modified())
                    .is_ok_and(|modified| {
                        modified
                            .elapsed()
                            .is_ok_and(|age| age >= Duration::from_secs(7 * 86_400))
                    })
            {
                let _ = fs::remove_file(file.path());
            }
        }
    }
}

fn write_new(path: &Path, entry: &Entry) -> io::Result<()> {
    let bytes = serde_json::to_vec(entry).map_err(io::Error::other)?;
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(&bytes)?;
    file.sync_all()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_process_can_lookup_but_cannot_reserve_the_same_command() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let id = Uuid::new_v4();
        let mut entry = Entry {
            device_id: Uuid::new_v4(),
            outcome: None,
            rejected: false,
        };
        Journal::new(&dir).reserve(id, &entry).unwrap();
        let reopened = Journal::new(&dir);
        assert!(reopened.get(id).unwrap().unwrap().outcome.is_none());
        assert_eq!(
            reopened.reserve(id, &entry).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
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
