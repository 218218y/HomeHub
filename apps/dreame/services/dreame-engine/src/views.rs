use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::Path;
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct View {
    zoom: f64,
    rotation: u16,
    offset: [f64; 2],
    #[serde(default, rename = "changedAt")]
    changed_at: u64,
}

impl View {
    pub fn valid(&self) -> bool {
        (0.65..=4.0).contains(&self.zoom)
            && matches!(self.rotation, 0 | 90 | 180 | 270)
            && self.offset.iter().all(|value| (-2.0..=2.0).contains(value))
    }

    pub fn is_obsolete(&self, previous: &Self) -> bool {
        (self.changed_at != 0 || previous.changed_at != 0)
            && self.changed_at <= previous.changed_at
            && self != previous
    }
}

pub fn read(root: &Path, device: Uuid, map: i64) -> io::Result<Option<View>> {
    match fs::read(
        root.join("map-views")
            .join(device.to_string())
            .join(format!("{map}.json")),
    ) {
        Ok(bytes) if bytes.len() <= 1024 => {
            let view: View = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
            Ok(view.valid().then_some(view))
        }
        Ok(_) => Ok(None),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn save(root: &Path, device: Uuid, map: i64, view: &View) -> io::Result<()> {
    let dir = root.join("map-views").join(device.to_string());
    fs::create_dir_all(&dir)?;
    write_json(&dir, &format!("{map}.json"), view)
}

pub(crate) fn write_json(dir: &Path, name: &str, value: &impl Serialize) -> io::Result<()> {
    let draft = dir.join(format!("{}.pending", Uuid::new_v4()));
    let bytes = serde_json::to_vec(value).map_err(io::Error::other)?;
    let result = fs::write(&draft, bytes).and_then(|()| fs::rename(&draft, dir.join(name)));
    if result.is_err() {
        let _ = fs::remove_file(draft);
    }
    result
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Shortcut {
    id: Uuid,
    name: String,
    revision: String,
    rooms: Vec<u32>,
    passes: u8,
    signature: Option<String>,
}

impl Shortcut {
    fn valid(&self) -> bool {
        !self.name.trim().is_empty()
            && self.name.chars().count() <= 40
            && !self.name.chars().any(char::is_control)
            && self.revision.len() <= 80
            && self.passes <= 3
            && (1..=63).contains(&self.rooms.len())
            && self.rooms.iter().all(|room| *room > 0)
            && self.rooms.iter().collect::<HashSet<_>>().len() == self.rooms.len()
            && self.signature.as_ref().is_none_or(|value| {
                value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum ShortcutChange {
    Save { shortcut: Shortcut },
    Import { shortcut: Shortcut },
    Remove { id: Uuid },
}

fn shortcut_dir(root: &Path, device: Uuid) -> std::path::PathBuf {
    root.join("room-shortcuts").join(device.to_string())
}

pub fn shortcuts(root: &Path, device: Uuid, map: i64) -> io::Result<Vec<Shortcut>> {
    match fs::read(shortcut_dir(root, device).join(format!("{map}.json"))) {
        Ok(bytes) if bytes.len() <= 32_768 => {
            serde_json::from_slice(&bytes).map_err(io::Error::other)
        }
        Ok(_) => Err(io::Error::other("invalid shortcut file")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

pub fn update_shortcuts(
    root: &Path,
    device: Uuid,
    map: i64,
    change: ShortcutChange,
) -> io::Result<Vec<Shortcut>> {
    let mut entries = shortcuts(root, device, map)?;
    match change {
        ShortcutChange::Remove { id } => entries.retain(|entry| entry.id != id),
        ShortcutChange::Save { shortcut } | ShortcutChange::Import { shortcut }
            if !shortcut.valid() =>
        {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        ShortcutChange::Import { shortcut }
            if entries.len() >= 12 || entries.iter().any(|entry| entry.name == shortcut.name) =>
        {
            return Ok(entries);
        }
        ShortcutChange::Save { shortcut } | ShortcutChange::Import { shortcut } => {
            entries.retain(|entry| entry.id != shortcut.id && entry.name != shortcut.name);
            if entries.len() >= 12 {
                return Err(io::Error::from(io::ErrorKind::InvalidInput));
            }
            entries.insert(0, shortcut);
        }
    }
    let dir = shortcut_dir(root, device);
    fs::create_dir_all(&dir)?;
    write_json(&dir, &format!("{map}.json"), &entries)?;
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn map_view_json_round_trips_browser_fractional_coordinates_exactly() {
        // Browser zoom/pan values are binary64, not rounded decimal settings.
        let wire = r#"{"zoom":1.1051709180756477,"rotation":90,"offset":[0.9215686321258545,-0.12345678901234567],"changedAt":1797330000123456}"#;
        let view: View = serde_json::from_str(wire).unwrap();
        assert_eq!(view.zoom.to_bits(), 1.1051709180756477_f64.to_bits());
        assert_eq!(view.offset[0].to_bits(), 0.9215686321258545_f64.to_bits());
        assert_eq!(
            view.offset[1].to_bits(),
            (-0.12345678901234567_f64).to_bits()
        );
        let dir = std::env::temp_dir().join(format!("dreame-view-test-{}", Uuid::new_v4()));
        let device = Uuid::new_v4();
        save(&dir, device, 1, &view).unwrap();
        let stored = read(&dir, device, 1).unwrap().unwrap();
        assert_eq!(stored, view);
        assert!(!view.is_obsolete(&stored));
        // A retry with the same timestamp and geometry must be idempotent.
        save(&dir, device, 1, &view).unwrap();
        assert_eq!(read(&dir, device, 1).unwrap(), Some(view));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn older_map_views_cannot_replace_a_newer_view_regardless_of_arrival_order() {
        let newer = View {
            zoom: 1.0,
            rotation: 270,
            offset: [0.0; 2],
            changed_at: 30,
        };
        let older = View {
            rotation: 90,
            changed_at: 29,
            ..newer.clone()
        };
        let legacy = View {
            changed_at: 0,
            ..older.clone()
        };
        assert!(older.is_obsolete(&newer));
        assert!(legacy.is_obsolete(&newer));
        assert!(!newer.is_obsolete(&older));
        assert!(!newer.is_obsolete(&newer));
    }
}
