use serde::{Deserialize, Serialize};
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
}

impl View {
    pub fn valid(&self) -> bool {
        (0.65..=4.0).contains(&self.zoom)
            && matches!(self.rotation, 0 | 90 | 180 | 270)
            && self.offset.iter().all(|value| (-2.0..=2.0).contains(value))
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
    let draft = dir.join(format!("{}.pending", Uuid::new_v4()));
    let bytes = serde_json::to_vec(view).map_err(io::Error::other)?;
    let result =
        fs::write(&draft, bytes).and_then(|()| fs::rename(&draft, dir.join(format!("{map}.json"))));
    if result.is_err() {
        let _ = fs::remove_file(draft);
    }
    result
}
