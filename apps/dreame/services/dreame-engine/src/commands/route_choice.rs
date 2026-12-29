//! The route that a person last chose in each mode that mops after or without vacuuming, kept for each robot.
//!
//! The robot has one route for all its modes, so it cannot tell which one belongs to which mode. A mode that
//! is chosen again begins with the route that was chosen in it before.
use crate::activity;
use crate::exclusion_run::durable_json;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// The modes that offer the thorough routes, and so have a choice worth keeping.
const KEPT: [&str; 2] = ["mop", "sweepThenMop"];

pub(crate) struct RouteChoices {
    directory: PathBuf,
    file: String,
}

impl RouteChoices {
    pub(crate) fn of(data_dir: &Path, device: Uuid) -> Self {
        Self {
            directory: data_dir.join("route-choices"),
            file: format!("{device}.json"),
        }
    }

    // A file that cannot be read counts as no choice: the mode then begins with its ordinary route, and the
    // next choice replaces the file.
    fn all(&self) -> BTreeMap<String, String> {
        std::fs::read(self.directory.join(&self.file))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub(super) fn last(&self, mode: &str) -> Option<String> {
        self.all().remove(mode)
    }

    pub(super) fn keep(&self, mode: &str, route: &str) {
        let mut choices = self.all();
        if !KEPT.contains(&mode) || choices.get(mode).is_some_and(|kept| kept == route) {
            return;
        }
        choices.insert(mode.into(), route.into());
        let kept = std::fs::create_dir_all(&self.directory)
            .map_err(anyhow::Error::from)
            .and_then(|()| durable_json(&self.directory, &self.file, &choices));
        if let Err(error) = kept {
            activity::failed("route-choice", error.as_ref());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_mode_and_each_robot_keeps_its_own_last_route() {
        let folder = std::env::temp_dir().join(format!("dreame-routes-{}", Uuid::new_v4()));
        let choices = RouteChoices::of(&folder, Uuid::from_u128(1));
        assert_eq!(choices.last("mop"), None);
        choices.keep("mop", "slow");
        choices.keep("sweepThenMop", "quick");
        choices.keep("mop", "intensive");
        // Vacuuming, alone or with mopping, has no thorough routes to come back to.
        choices.keep("both", "quick");
        choices.keep("sweep", "quick");
        assert_eq!(choices.last("mop").as_deref(), Some("intensive"));
        assert_eq!(choices.last("sweepThenMop").as_deref(), Some("quick"));
        assert_eq!((choices.last("both"), choices.last("sweep")), (None, None));
        assert_eq!(
            RouteChoices::of(&folder, Uuid::from_u128(2)).last("mop"),
            None
        );
        std::fs::remove_dir_all(folder).unwrap();
    }
}
