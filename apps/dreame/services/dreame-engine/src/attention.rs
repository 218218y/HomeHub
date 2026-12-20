//! Durable attention notices belong to a robot, not to a page or a command.
use crate::{Api, App, telemetry::ROBOT_MAX_AGE, timestamp, views};
use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use dreame_model::enums::TaskStatus;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs;
use std::io;
use std::path;
use std::time::Instant;
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Notice {
    id: Uuid,
    since: u64,
    // A notice without a fault code describes an interrupted return. The
    // firmware may report this state without asserting a hardware fault.
    code: Option<i64>,
    meaning: Option<i64>,
    primary: bool,
    extended: bool,
    acknowledged: bool,
}

#[derive(Default)]
pub(super) struct Attention {
    notices: Vec<Notice>,
    dirty: bool,
    returning_at: Option<Instant>,
    docking_paused: bool,
}

pub(super) struct Observation<'a> {
    pub at: Instant,
    pub phase: &'a str,
    pub state_reported: bool,
    pub task: Option<TaskStatus>,
    pub charging: Option<bool>,
    pub primary: Option<i64>,
    pub extended: Option<&'a [i64]>,
    pub visible: &'a Value,
}

fn dock_fault(code: i64) -> bool {
    matches!(code, 19 | 21 | 22 | 28 | 29 | 47 | 63 | 64 | 117 | 1000)
}

impl Attention {
    pub fn load(root: &path::Path, device: Uuid) -> Self {
        let notices: Vec<Notice> = fs::read(root.join("attention").join(format!("{device}.json")))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            notices,
            ..Self::default()
        }
    }

    fn persist(&mut self, root: &path::Path, device: Uuid) -> io::Result<()> {
        if self.dirty {
            let dir = root.join("attention");
            fs::create_dir_all(&dir)?;
            views::write_json(&dir, &format!("{device}.json"), &self.notices)?;
            self.dirty = false;
        }
        Ok(())
    }

    pub fn visible(&self) -> Value {
        let items: Vec<_> = self
            .notices
            .iter()
            .filter(|notice| !notice.acknowledged)
            .map(|notice| {
                let mut item = json!({
                    "id": notice.id, "since": notice.since,
                    "kind": if notice.code.is_some() { "fault" } else { "dockingInterrupted" },
                });
                if let Some(code) = notice.code {
                    item["fault"] =
                        json!({"code": code, "meaning": notice.meaning.unwrap_or(code)});
                }
                item
            })
            .collect();
        json!(items)
    }

    pub fn docking_paused(&self) -> bool {
        self.docking_paused
    }

    fn observe(&mut self, input: Observation<'_>) {
        let new_faults = input
            .visible
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|fault| {
                let code = fault["code"].as_i64()?;
                let meaning = fault["meaning"].as_i64()?;
                (!matches!(meaning, 68 | 114) || input.phase == "error").then_some((code, meaning))
            });
        for (code, meaning) in new_faults {
            let primary = input.primary == Some(code);
            let extended = input.extended.is_some_and(|codes| codes.contains(&code));
            if !primary && !extended {
                continue;
            }
            if let Some(notice) = self
                .notices
                .iter_mut()
                .find(|notice| notice.code == Some(code))
            {
                self.dirty |= primary && !notice.primary || extended && !notice.extended;
                notice.primary |= primary;
                notice.extended |= extended;
            } else {
                self.notices.push(Notice {
                    id: Uuid::new_v4(),
                    since: timestamp(),
                    code: Some(code),
                    meaning: Some(meaning),
                    primary,
                    extended,
                    acknowledged: false,
                });
                self.dirty = true;
            }
        }
        for notice in &mut self.notices {
            if let Some(code) = notice.code {
                if notice.primary && input.primary.is_some_and(|current| current != code) {
                    notice.primary = false;
                    self.dirty = true;
                }
                if notice.extended && input.extended.is_some_and(|codes| !codes.contains(&code)) {
                    notice.extended = false;
                    self.dirty = true;
                }
            }
        }
        let docked = input.charging == Some(true);
        let operating = input.state_reported
            && matches!(input.phase, "idle" | "cleaning" | "returning" | "docked");
        let before = self.notices.len();
        self.notices.retain(|notice| match notice.code {
            None => !docked,
            Some(code) => {
                notice.primary
                    || notice.extended
                    || if dock_fault(code) {
                        !docked
                    } else {
                        !operating
                    }
            }
        });
        let reported_dock_fault = self
            .notices
            .iter()
            .any(|notice| notice.code.is_some_and(dock_fault));
        // Prefer a real fault code to the observation that docking was interrupted.
        if reported_dock_fault {
            self.notices.retain(|notice| notice.code.is_some());
        }
        self.dirty |= self.notices.len() != before;
        let docking_task = matches!(
            input.task,
            Some(
                TaskStatus::DockingPaused
                    | TaskStatus::AutoDockingPaused
                    | TaskStatus::SegmentDockingPaused
                    | TaskStatus::ZoneDockingPaused
            )
        );
        if input.state_reported || docking_task || docked {
            let recently_returning = self.returning_at.is_some_and(|at| {
                input
                    .at
                    .checked_duration_since(at)
                    .is_some_and(|age| age < ROBOT_MAX_AGE)
            });
            let interrupted = input.phase == "paused" && docking_task
                || recently_returning && matches!(input.phase, "paused" | "error");
            if docked || (input.state_reported && !interrupted && input.phase != "paused") {
                self.docking_paused = false;
                self.returning_at = (input.phase == "returning").then_some(input.at);
            } else if interrupted {
                if !self.docking_paused && recently_returning {
                    let before = self.notices.len();
                    self.notices
                        .retain(|notice| notice.code.is_some() || !notice.acknowledged);
                    self.dirty |= self.notices.len() != before;
                }
                self.docking_paused = true;
                self.returning_at = None;
                if !reported_dock_fault && !self.notices.iter().any(|notice| notice.code.is_none())
                {
                    self.notices.push(Notice {
                        id: Uuid::new_v4(),
                        since: timestamp(),
                        code: None,
                        meaning: None,
                        primary: false,
                        extended: false,
                        acknowledged: false,
                    });
                    self.dirty = true;
                }
            }
        }
    }

    pub fn record(&mut self, root: &path::Path, device: Uuid, input: Observation<'_>) {
        self.observe(input);
        let _ = self.persist(root, device);
    }

    fn acknowledge(&mut self, root: &path::Path, device: Uuid, id: Uuid) -> io::Result<()> {
        if let Some(notice) = self
            .notices
            .iter_mut()
            .find(|notice| notice.id == id && !notice.acknowledged)
        {
            notice.acknowledged = true;
            self.dirty = true;
            if let Err(error) = self.persist(root, device) {
                self.notices
                    .iter_mut()
                    .find(|notice| notice.id == id)
                    .unwrap()
                    .acknowledged = false;
                return Err(error);
            }
        }
        Ok(())
    }
}

pub(super) async fn acknowledge(
    State(app): State<App>,
    Path((device, id)): Path<(Uuid, Uuid)>,
) -> Api<Value> {
    let epoch = {
        let live = app.live.read().unwrap();
        if live.selected_device() != Some(device) {
            return Err(StatusCode::CONFLICT);
        }
        live.epoch
    };
    let mut result = Ok(());
    if !app.update(epoch, |live| {
        result = live.attention.acknowledge(&app.data_dir, device, id);
        if result.is_ok() {
            live.snapshot["attention"] = live.attention.visible();
        }
    }) {
        return Err(StatusCode::CONFLICT);
    }
    result.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(json!({"acknowledged": true})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn observation<'a>(phase: &'a str, visible: &'a Value) -> Observation<'a> {
        Observation {
            at: Instant::now(),
            phase,
            state_reported: true,
            task: None,
            charging: None,
            primary: None,
            extended: None,
            visible,
        }
    }

    #[test]
    fn ordinary_pause_and_stale_return_do_not_create_docking_alerts() {
        let no_faults = json!([]);
        let mut state = Attention::default();
        state.observe(observation("paused", &no_faults));
        assert!(!state.docking_paused());
        assert_eq!(state.visible(), no_faults);
        state.observe(Observation {
            at: Instant::now() - Duration::from_secs(91),
            ..observation("returning", &no_faults)
        });
        state.observe(observation("paused", &no_faults));
        assert_eq!(state.visible(), no_faults);
        state.observe(Observation {
            task: Some(TaskStatus::AutoDockingPaused),
            ..observation("paused", &no_faults)
        });
        assert!(state.docking_paused());
        assert_eq!(state.visible()[0]["kind"], "dockingInterrupted");
    }

    #[test]
    fn an_interrupted_return_persists_until_acknowledged_or_charging() {
        let no_faults = json!([]);
        let device = Uuid::new_v4();
        let root = std::env::temp_dir().join(format!("dreame-attention-{}", Uuid::new_v4()));
        let mut state = Attention::default();
        state.record(&root, device, observation("returning", &no_faults));
        state.record(&root, device, observation("paused", &no_faults));
        let id = state.notices[0].id;
        let mut state = Attention::load(&root, device);
        assert_eq!(state.notices[0].id, id);
        assert_eq!(Attention::load(&root, Uuid::new_v4()).visible(), no_faults);
        state.record(
            &root,
            device,
            Observation {
                state_reported: false,
                ..observation("unknown", &no_faults)
            },
        );
        state.record(
            &root,
            device,
            Observation {
                charging: Some(false),
                ..observation("idle", &no_faults)
            },
        );
        assert_eq!(state.notices[0].id, id);
        state.acknowledge(&root, device, id).unwrap();
        assert_eq!(Attention::load(&root, device).visible(), no_faults);
        state.record(&root, device, observation("returning", &no_faults));
        state.record(&root, device, observation("paused", &no_faults));
        assert_ne!(state.notices[0].id, id);
        state.record(
            &root,
            device,
            Observation {
                charging: Some(true),
                ..observation("docked", &no_faults)
            },
        );
        assert!(Attention::load(&root, device).notices.is_empty());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn explicit_dock_fault_requires_fresh_clear_and_charging_other_faults_can_resolve_independently()
     {
        let mut state = Attention::default();
        let no_faults = json!([]);
        state.observe(observation("returning", &no_faults));
        state.observe(observation("paused", &no_faults));
        let faults = json!([{"code": 1000, "meaning": 1000}, {"code": 12, "meaning": 12}]);
        state.observe(Observation {
            primary: Some(1000),
            extended: Some(&[1000, 12]),
            ..observation("paused", &faults)
        });
        assert_eq!(state.notices.len(), 2);
        assert!(state.notices.iter().all(|notice| notice.code.is_some()));
        state.observe(Observation {
            primary: Some(0),
            charging: Some(true),
            ..observation("docked", &no_faults)
        });
        assert_eq!(
            state.notices.len(),
            2,
            "a missing extended report must not resolve either fault"
        );
        state.observe(Observation {
            extended: Some(&[]),
            charging: Some(false),
            ..observation("idle", &no_faults)
        });
        assert_eq!(state.notices.len(), 1);
        assert_eq!(state.notices[0].code, Some(1000));
        state.observe(Observation {
            charging: Some(true),
            ..observation("docked", &no_faults)
        });
        assert!(state.notices.is_empty());
    }
}
