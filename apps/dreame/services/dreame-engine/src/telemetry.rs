use crate::device_settings;
use dreame::Robot;
use dreame::robot::MAP_FRAMES;
use dreame_cloud::{CachedProp, PropId};
use dreame_model::{Feature, Status};
use std::collections::HashMap;
use std::time::{Duration, Instant};

const STATE: PropId = PropId::new(2, 1);
const STATION: PropId = PropId::new(4, 25);
pub(crate) const TASK: PropId = PropId::new(4, 7);
pub(crate) const CLEANING_PROGRESS: PropId = PropId::new(4, 63);
pub const ROBOT_MAX_AGE: Duration = Duration::from_secs(90);

#[derive(Default)]
pub struct Telemetry {
    pub status: Status,
    observed: HashMap<PropId, Instant>,
    pub robot_at: Option<Instant>,
}

impl Telemetry {
    pub fn accepted_report(
        &self,
        report: &Status,
        at: Instant,
        changed: Option<&[PropId]>,
        id: PropId,
    ) -> bool {
        at.elapsed() < ROBOT_MAX_AGE
            && self.observed.get(&id) == Some(&at)
            && changed.is_none_or(|ids| ids.contains(&id))
            && report.raw.contains_key(&id)
    }

    pub fn is_stale(&self, id: PropId) -> bool {
        self.observed
            .get(&id)
            .is_none_or(|at| at.elapsed() >= ROBOT_MAX_AGE)
    }

    pub fn merge(&mut self, report: &Status, observed: Instant, changed: Option<&[PropId]>) {
        if self.status.ctx != report.ctx {
            self.status = Status::from_values(self.status.raw.iter(), report.ctx);
        }
        // Progress is a notification belonging to the current physical task,
        // not a persistent counter. Invalidate it at task/mode transitions.
        let task_fields = [STATE, TASK, crate::commands::MODE];
        if task_fields.iter().any(|id| {
            changed.is_none_or(|ids| ids.contains(id))
                && self.observed.get(id).is_none_or(|last| *last <= observed)
                && report
                    .raw
                    .get(id)
                    .is_some_and(|value| self.status.raw.get(id) != Some(value))
        }) {
            self.observed.remove(&CLEANING_PROGRESS);
            self.status.raw.remove(&CLEANING_PROGRESS);
        }
        // A new station cycle must not inherit progress from its predecessor.
        // Reject late station observations just as we do below for each field.
        if changed.is_none_or(|ids| ids.contains(&STATION))
            && self
                .observed
                .get(&STATION)
                .is_none_or(|last| *last <= observed)
            && let Some(value) = report.raw.get(&STATION)
            && self.status.raw.get(&STATION) != Some(value)
        {
            let progress = crate::commands::DRYING_PROGRESS;
            self.observed.remove(&progress);
            self.status.raw.remove(&progress);
        }
        for (id, value) in &report.raw {
            if *id == CLEANING_PROGRESS
                && (changed.is_none()
                    || task_fields.iter().any(|field| {
                        self.observed
                            .get(field)
                            .is_some_and(|last| *last > observed)
                    }))
            {
                continue;
            }
            if *id == crate::commands::DRYING_PROGRESS
                && (changed.is_none()
                    || self
                        .observed
                        .get(&STATION)
                        .is_some_and(|last| *last > observed))
            {
                continue;
            }
            if *id != MAP_FRAMES
                && changed.is_none_or(|ids| ids.contains(id))
                && self.observed.get(id).is_none_or(|last| *last <= observed)
            {
                self.status.update(*id, value);
                self.observed.insert(*id, observed);
            }
        }
    }

    pub fn merge_cache(&mut self, properties: &[CachedProp], started: Instant) {
        let now = Instant::now();
        let wall_now = crate::timestamp();
        for property in properties {
            // 4:64 is push-only. Cached progress can belong to a prior cycle.
            if [
                crate::commands::DRYING_PROGRESS,
                crate::commands::DRAINAGE_STATUS,
                CLEANING_PROGRESS,
            ]
            .contains(&property.id)
                || device_settings::requires_direct_observation(property.id)
            {
                continue;
            }
            let at = property
                .updated_ms
                .and_then(|time| u64::try_from(time).ok())
                .and_then(|time| {
                    now.checked_sub(Duration::from_millis(wall_now.saturating_sub(time)))
                })
                .map(|at| at.min(started));
            if self
                .observed
                .get(&property.id)
                .is_some_and(|last| at.is_none_or(|at| at <= *last))
            {
                continue;
            }
            if [STATE, TASK, crate::commands::MODE].contains(&property.id)
                && self.status.raw.get(&property.id) != Some(&property.value)
            {
                self.observed.remove(&CLEANING_PROGRESS);
                self.status.raw.remove(&CLEANING_PROGRESS);
            }
            self.status.update(property.id, &property.value);
            if let Some(at) = at {
                self.observed.insert(property.id, at);
            }
        }
    }

    pub fn cleaning_progress(&self) -> Option<i64> {
        if self.is_stale(CLEANING_PROGRESS) || self.is_stale(TASK) {
            return None;
        }
        self.status
            .cleaning_progress
            .filter(|value| (0..=100).contains(value))
    }

    pub fn observe_robot(&mut self, at: Instant) -> bool {
        if self.robot_at.is_some_and(|last| last > at) || at.elapsed() >= ROBOT_MAX_AGE {
            return false;
        }
        self.robot_at = Some(at);
        true
    }
}

pub fn mqtt_reports_state(status: &Status, changed: &[PropId]) -> bool {
    (changed.contains(&STATE) && status.state.is_some())
        || (changed.contains(&TASK) && status.task_status.is_some())
}

pub async fn read(robot: &Robot) -> anyhow::Result<(Status, Vec<CachedProp>)> {
    let ids = robot.profile().prop_ids();
    let core: Vec<_> = ids
        .iter()
        .copied()
        .filter(|id| {
            matches!(id.siid, 2..=4)
                || (robot.has(Feature::AutoEmptyBase) == Some(true)
                    && [
                        crate::commands::DUST_COLLECTION,
                        crate::commands::AUTO_EMPTY_STATUS,
                    ]
                    .contains(id))
        })
        .filter(|id| {
            robot
                .profile()
                .prop(*id)
                .is_none_or(|prop| !prop.access.documented_unreadable())
        })
        .filter(|id| robot.capabilities().is_none_or(|caps| caps.present(*id)))
        .collect();
    // These settings are outside services 2–4. Read them from the robot, not
    // solely the cloud cache. Isolate the optional read from core telemetry.
    let mut cleaning_settings = Vec::new();
    if crate::commands::robot_supports_wetness(robot) {
        cleaning_settings.push(crate::commands::WETNESS);
    }
    let genius = crate::commands::GENIUS_MODE;
    if ids.contains(&genius)
        && robot
            .profile()
            .prop(genius)
            .is_none_or(|prop| !prop.access.documented_unreadable())
        && robot.capabilities().is_none_or(|caps| caps.present(genius))
    {
        cleaning_settings.push(genius);
    }
    // A dedicated optional group keeps unsupported extended levels isolated
    // from core telemetry and never promotes a cloud-cache value to a control.
    let advanced_levels: Vec<_> = device_settings::ADVANCED_CLEANING_SETTINGS
        .iter()
        .copied()
        .filter(|id| {
            ids.contains(id)
                && robot
                    .profile()
                    .prop(*id)
                    .is_none_or(|prop| !prop.access.documented_unreadable())
                && robot.capabilities().is_none_or(|caps| caps.present(*id))
        })
        .collect();
    // Keep new optional station reads separate so an unsupported property or
    // slow station reply cannot take down core telemetry or other settings.
    let station_settings: Vec<_> = device_settings::ADVANCED_STATION_SETTINGS
        .iter()
        .copied()
        .filter(|id| {
            ids.contains(id)
                && robot
                    .profile()
                    .prop(*id)
                    .is_none_or(|prop| !prop.access.documented_unreadable())
                && robot.capabilities().is_none_or(|caps| caps.present(*id))
        })
        .collect();
    let carpet_settings: Vec<_> = device_settings::ADVANCED_CARPET_SETTINGS
        .iter()
        .copied()
        .filter(|id| {
            ids.contains(id)
                && robot
                    .profile()
                    .prop(*id)
                    .is_none_or(|prop| !prop.access.documented_unreadable())
                && robot.capabilities().is_none_or(|caps| caps.present(*id))
        })
        .collect();
    // DND is readable on both the legacy and task-list protocols. Discovery
    // presence is not a negative capability: a missing/failed initial probe
    // must not permanently exclude a documented setting. The fresh reader
    // accepts only successful, explicitly addressed values; cache is excluded.
    let dnd_settings = device_settings::DND_SETTINGS;
    let link = robot.cloud_link();
    let (cache, direct, settings, advanced_station, advanced_carpet, dnd, levels) = tokio::join!(
        link.client.cached_properties(&link.device.did, &ids),
        crate::commands::fresh(robot, &core),
        async {
            if cleaning_settings.is_empty() {
                return None;
            }
            tokio::time::timeout(
                Duration::from_secs(3),
                crate::commands::fresh(robot, &cleaning_settings),
            )
            .await
            .ok()
            .and_then(Result::ok)
        },
        async {
            if station_settings.is_empty() {
                return None;
            }
            tokio::time::timeout(
                Duration::from_secs(3),
                crate::commands::fresh(robot, &station_settings),
            )
            .await
            .ok()
            .and_then(Result::ok)
        },
        async {
            if carpet_settings.is_empty() {
                return None;
            }
            tokio::time::timeout(
                Duration::from_secs(3),
                crate::commands::fresh(robot, &carpet_settings),
            )
            .await
            .ok()
            .and_then(Result::ok)
        },
        async {
            tokio::time::timeout(
                Duration::from_secs(5),
                crate::commands::fresh(robot, dnd_settings),
            )
            .await
            .ok()
            .and_then(Result::ok)
        },
        async {
            if advanced_levels.is_empty() {
                return None;
            }
            tokio::time::timeout(
                Duration::from_secs(3),
                crate::commands::fresh(robot, &advanced_levels),
            )
            .await
            .ok()
            .and_then(Result::ok)
        },
    );
    let mut status = direct?;
    for report in [settings, advanced_station, advanced_carpet, dnd, levels]
        .into_iter()
        .flatten()
    {
        for (id, value) in report.raw {
            status.update(id, &value);
        }
    }
    let mut cache = cache.unwrap_or_default();
    cache.retain(|property| {
        property.id != MAP_FRAMES
            && !core.contains(&property.id)
            && ![
                device_settings::DRYING_TIME,
                crate::commands::DRYING_PROGRESS,
                crate::commands::DRAINAGE_STATUS,
                crate::commands::MODE,
                crate::commands::ROUTE,
                PropId::new(4, 34),
                PropId::new(4, 37),
                STATION,
            ]
            .contains(&property.id)
            && !device_settings::requires_direct_observation(property.id)
            && !device_settings::ADVANCED_STATION_SETTINGS.contains(&property.id)
            && !device_settings::ADVANCED_CARPET_SETTINGS.contains(&property.id)
            && !device_settings::DND_SETTINGS.contains(&property.id)
            && !(cleaning_settings.contains(&property.id) && status.raw.contains_key(&property.id))
    });
    if device_settings::auto_empty_frequency(&status).is_none()
        && !cache
            .iter()
            .any(|property| property.id == device_settings::AUTO_EMPTY_FREQUENCY)
        && robot.has(Feature::AutoEmptyBase) == Some(true)
        && let Ok(Ok(updated)) = tokio::time::timeout(
            Duration::from_secs(2),
            crate::commands::fresh(robot, &[device_settings::AUTO_EMPTY_FREQUENCY]),
        )
        .await
    {
        for (id, value) in updated.raw {
            status.update(id, &value);
        }
    }
    Ok((status, cache))
}

#[cfg(test)]
mod tests {
    use super::*;
    use dreame_cloud::RawValue;

    #[test]
    fn a_late_http_read_cannot_overwrite_a_newer_push() {
        let mut telemetry = Telemetry::default();
        let started = Instant::now() - Duration::from_secs(2);
        let mut report = Status::default();
        report.update(STATE, &RawValue::Int(5));
        telemetry.merge(&report, Instant::now(), Some(&[STATE]));
        report.update(STATE, &RawValue::Int(1));
        let battery = PropId::new(3, 1);
        report.update(battery, &RawValue::Int(84));
        telemetry.merge(&report, started, None);
        assert_eq!(telemetry.status.raw[&STATE], RawValue::Int(5));
        assert_eq!(telemetry.status.battery, Some(84));
    }

    #[test]
    fn drying_progress_does_not_survive_a_station_transition_or_come_from_cache() {
        use dreame_model::enums::{CodeEnum, SelfWashBaseStatus};
        let progress = crate::commands::DRYING_PROGRESS;
        let mut telemetry = Telemetry::default();
        let mut report = Status::default();
        report.update(STATION, &RawValue::Int(SelfWashBaseStatus::Drying.code()));
        report.update(progress, &RawValue::Int(60));
        telemetry.merge(&report, Instant::now(), Some(&[STATION, progress]));
        assert_eq!(
            crate::commands::drying_progress(&telemetry.status),
            Some(60)
        );
        report.update(STATION, &RawValue::Int(SelfWashBaseStatus::Idle.code()));
        telemetry.merge(&report, Instant::now(), Some(&[STATION]));
        report.update(STATION, &RawValue::Int(SelfWashBaseStatus::Drying.code()));
        telemetry.merge(&report, Instant::now(), Some(&[STATION]));
        assert!(telemetry.is_stale(progress));
        telemetry.merge_cache(
            &[CachedProp {
                id: progress,
                value: RawValue::Int(60),
                updated_ms: Some(crate::timestamp() as i64),
            }],
            Instant::now(),
        );
        assert!(crate::commands::drying_progress(&telemetry.status).is_none());
        report.update(progress, &RawValue::Int(0));
        telemetry.merge(&report, Instant::now(), Some(&[progress]));
        assert_eq!(crate::commands::drying_progress(&telemetry.status), Some(0));
    }

    #[test]
    fn cleaning_progress_requires_a_current_notification_for_the_current_task() {
        let mut telemetry = Telemetry::default();
        let mut report = Status::default();
        let progress = CLEANING_PROGRESS;
        report.update(TASK, &RawValue::Int(1));
        report.update(progress, &RawValue::Int(48));
        let before_transition = Instant::now() - Duration::from_secs(1);
        telemetry.merge(&report, before_transition, Some(&[TASK, progress]));
        assert_eq!(telemetry.cleaning_progress(), Some(48));
        report.update(TASK, &RawValue::Int(2));
        telemetry.merge(&report, Instant::now(), Some(&[TASK]));
        assert_eq!(telemetry.cleaning_progress(), None);
        telemetry.merge(&report, before_transition, Some(&[progress]));
        assert_eq!(telemetry.cleaning_progress(), None);
        telemetry.merge_cache(
            &[CachedProp {
                id: progress,
                value: RawValue::Int(99),
                updated_ms: Some(crate::timestamp() as i64),
            }],
            Instant::now(),
        );
        assert_eq!(telemetry.cleaning_progress(), None);
        report.update(progress, &RawValue::Int(0));
        telemetry.merge(&report, Instant::now(), Some(&[progress]));
        assert_eq!(telemetry.cleaning_progress(), Some(0));
    }

    #[test]
    fn extended_settings_and_ai_dependencies_never_use_cloud_cache() {
        let mut telemetry = Telemetry::default();
        let ids = [
            device_settings::ADVANCED_CLEANING_SETTINGS,
            &[
                device_settings::AI_OBSTACLE,
                crate::commands::WATER_TANK,
                crate::commands::DRAINAGE_STATUS,
                crate::commands::CUSTOMIZED_CLEANING,
                crate::commands::MODE,
                crate::commands::ROUTE,
            ],
        ]
        .concat();
        let now = Instant::now();
        let cache: Vec<_> = ids
            .iter()
            .copied()
            .map(|id| CachedProp {
                id,
                value: RawValue::Int(0),
                updated_ms: Some(crate::timestamp() as i64),
            })
            .collect();
        telemetry.merge_cache(&cache, now);
        for id in ids {
            assert!(telemetry.is_stale(id));
            assert!(!telemetry.status.raw.contains_key(&id));
        }
    }

    #[test]
    fn an_old_cloud_cache_entry_cannot_overwrite_a_fresh_setting() {
        let key = crate::commands::WETNESS;
        let mut telemetry = Telemetry::default();
        let mut report = Status::default();
        report.update(key, &RawValue::Int(24));
        telemetry.merge(&report, Instant::now(), None);
        for updated_ms in [None, Some(crate::timestamp() as i64 - 60_000)] {
            telemetry.merge_cache(
                &[CachedProp {
                    id: key,
                    value: RawValue::Int(12),
                    updated_ms,
                }],
                Instant::now(),
            );
            assert_eq!(telemetry.status.wetness, Some(24));
        }
    }
}
