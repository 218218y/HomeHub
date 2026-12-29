//! How far the station is in drying the pads.
//!
//! The robot sends a percentage (4:64) in notifications only, and they do not reach every network. The
//! cloud keeps the last one, and the time at which it received every value. Where no percentage of this
//! drying is known, its beginning and the chosen duration tell about how much is left.
use super::{ROBOT_MAX_AGE, STATE, STATION, Telemetry};
use crate::commands::DRYING_PROGRESS;
use dreame_cloud::{CachedProp, RawValue};
use dreame_model::enums::{CodeEnum, SelfWashBaseStatus, State};
use serde_json::{Value, json};
use std::time::Instant;

const MINUTE: u64 = 60_000;
/// A beginning between two reports that are further apart than this is not known well enough.
const REPORT_GAP: u64 = 5 * MINUTE;
/// Drying that goes on this long after its expected end is not the drying that was estimated.
const LATE: u64 = 30 * MINUTE;

/// When the cloud received the report that the station dries.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum CloudStart {
    #[default]
    Unknown,
    /// Read once. The same time in the next answer shows that reading does not renew it.
    Read(u64),
    Kept(u64),
    /// The time moved while the station went on drying, so it is not the beginning.
    Renewed,
}

impl CloudStart {
    fn next(self, at: u64) -> Self {
        match self {
            Self::Unknown => Self::Read(at),
            Self::Read(known) | Self::Kept(known) if known == at => Self::Kept(at),
            _ => Self::Renewed,
        }
    }
}

/// All times are of the clock on the wall: drying can have begun before this computer started.
#[derive(Default)]
pub(super) struct DryingCycle {
    running: bool,
    /// The station last reported something else here.
    other_at: Option<u64>,
    /// The beginning was seen here.
    began: Option<u64>,
    cloud: CloudStart,
    /// The percentage that the cloud keeps for this drying, and when it was last asked.
    cloud_percent: Option<(i64, Instant)>,
    /// The chosen duration. A read of the settings that failed does not make it unknown again.
    hours: Option<u64>,
}

impl DryingCycle {
    /// `false`: nothing changed.
    pub(super) fn follow(&mut self, drying: bool, at: u64) -> bool {
        if drying == self.running {
            if !drying {
                self.other_at = Some(at);
            }
            return false;
        }
        *self = Self {
            running: drying,
            other_at: if drying { self.other_at } else { Some(at) },
            began: self
                .other_at
                .filter(|other| drying && at.saturating_sub(*other) <= REPORT_GAP)
                .map(|_| at),
            ..Self::default()
        };
        true
    }

    /// Both times are the cloud's, so a percentage that it received after the drying began belongs to it.
    pub(super) fn read_cloud(&mut self, properties: &[CachedProp], asked: Instant) {
        if !self.running {
            return;
        }
        let cached = |id, wanted: Option<i64>| {
            let property = properties.iter().find(|property| property.id == id)?;
            let value = property.value.as_i64()?;
            let at = u64::try_from(property.updated_ms?).ok()?;
            wanted
                .is_none_or(|wanted| wanted == value)
                .then_some((value, at))
        };
        let Some((_, begun)) = cached(STATION, Some(SelfWashBaseStatus::Drying.code()))
            .or_else(|| cached(STATE, Some(State::Drying.code())))
            .filter(|(_, at)| self.other_at.is_none_or(|other| *at >= other))
        else {
            return;
        };
        self.cloud = self.cloud.next(begun);
        if let Some((percent, _)) = cached(DRYING_PROGRESS, None)
            .filter(|(percent, at)| (0..=100).contains(percent) && *at >= begun)
        {
            self.cloud_percent = Some((percent, asked));
        }
    }

    fn percent(&self) -> Option<i64> {
        self.cloud_percent
            .filter(|(_, asked)| asked.elapsed() < ROBOT_MAX_AGE)
            .map(|(percent, _)| percent)
    }

    fn start(&self) -> Option<u64> {
        self.began.or(match self.cloud {
            CloudStart::Kept(at) => Some(at),
            _ => None,
        })
    }

    /// The percentage and the minutes that are left, by the time that passed.
    fn elapsed(&self, total: u64, now: u64) -> Option<(i64, u64)> {
        let elapsed = now.saturating_sub(self.start()?);
        (elapsed <= total + LATE).then(|| {
            let percent = (elapsed * 100 / total).min(99);
            (
                percent as i64,
                total.saturating_sub(elapsed).div_ceil(MINUTE),
            )
        })
    }
}

impl Telemetry {
    /// Percent of the present drying, as the robot reported it. Like the cleaning percentage it is sent only
    /// when the number changes, so it holds while the station goes on drying.
    pub fn drying_progress(&self) -> Option<i64> {
        if self.is_stale(STATION) {
            return None;
        }
        let notified =
            crate::commands::drying_progress(&self.status).filter(|_| !self.notifications_missed());
        // It only grows, so the higher one is the later one.
        notified.max(self.drying.percent())
    }

    /// `hours`: the duration that was chosen for the drying. `null`: neither a percentage nor the beginning is known.
    pub fn drying_estimate(&mut self, hours: Option<u64>) -> Value {
        if !self.drying.running || self.is_stale(STATION) {
            return Value::Null;
        }
        self.drying.hours = hours.or(self.drying.hours);
        let Some(total) = self.drying.hours.map(|hours| hours * 60 * MINUTE) else {
            return Value::Null;
        };
        let estimate = match self.drying_progress() {
            Some(percent) => {
                let left = u64::try_from(100 - percent).unwrap_or(0) * total / 100;
                Some((percent, left.div_ceil(MINUTE)))
            }
            None => self.drying.elapsed(total, crate::timestamp()),
        };
        json!(
            estimate.map(|(percent, minutes)| json!({"percent": percent, "minutesLeft": minutes}))
        )
    }

    /// For support: what is known about the present drying, and from where.
    pub fn drying_probe(&self) -> Value {
        let cloud = match self.drying.cloud {
            CloudStart::Unknown => "unknown",
            CloudStart::Read(_) => "read",
            CloudStart::Kept(_) => "kept",
            CloudStart::Renewed => "renewed",
        };
        json!({
            "station": self.status.raw.get(&STATION).and_then(RawValue::as_i64),
            "notified": crate::commands::drying_progress(&self.status),
            "cloudPercent": self.drying.percent(),
            "cloudStart": cloud, "startedAt": self.drying.start(),
        })
    }

    pub(super) fn follow_drying(&mut self, observed: Instant) {
        let known = [STATION, STATE]
            .iter()
            .any(|id| self.status.raw.contains_key(id));
        let at = crate::timestamp()
            .saturating_sub(u64::try_from(observed.elapsed().as_millis()).unwrap_or(u64::MAX));
        if known
            && self
                .drying
                .follow(crate::commands::drying(&self.status), at)
            && !self.drying.running
        {
            self.forget_drying_progress();
        }
    }

    pub(super) fn forget_drying_progress(&mut self) {
        self.observed.remove(&DRYING_PROGRESS);
        self.status.raw.remove(&DRYING_PROGRESS);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dreame_cloud::PropId;
    use dreame_model::Status;
    use std::time::Duration;

    const DRYING: i64 = 2;
    const WASHING: i64 = 1;
    const HOUR: u64 = 60 * MINUTE;

    fn report(telemetry: &mut Telemetry, seconds_ago: u64, values: &[(PropId, i64)]) {
        let mut status = Status::default();
        for (id, value) in values {
            status.update(*id, &RawValue::Int(*value));
        }
        let changed: Vec<_> = values.iter().map(|(id, _)| *id).collect();
        let at = Instant::now() - Duration::from_secs(seconds_ago);
        telemetry.merge(&status, at, Some(&changed));
    }

    /// What the cloud keeps, with the minutes since it received each value.
    fn cloud(telemetry: &mut Telemetry, values: &[(PropId, i64, u64)]) {
        let now = 1_000 * MINUTE * 1_000;
        let shift = crate::timestamp() - now;
        let cached: Vec<_> = values
            .iter()
            .map(|(id, value, age)| CachedProp {
                id: *id,
                value: RawValue::Int(*value),
                // The same moment in every answer, to the millisecond.
                updated_ms: Some(((now + shift) / MINUTE * MINUTE - age * MINUTE) as i64),
            })
            .collect();
        telemetry.merge_cache(&cached, Instant::now());
    }

    fn minutes(telemetry: &mut Telemetry, hours: u64) -> Option<u64> {
        telemetry.drying_estimate(Some(hours))["minutesLeft"].as_u64()
    }

    #[test]
    fn a_beginning_that_was_seen_here_tells_how_much_is_left() {
        let mut telemetry = Telemetry::default();
        report(&mut telemetry, 80, &[(STATION, WASHING)]);
        report(&mut telemetry, 60, &[(STATION, DRYING)]);
        assert_eq!(telemetry.drying_progress(), None);
        assert!(telemetry.drying_estimate(None).is_null(), "no duration yet");
        assert_eq!(
            telemetry.drying_estimate(Some(3)),
            json!({"percent": 0, "minutesLeft": 179})
        );
        assert_eq!(telemetry.drying_estimate(None)["minutesLeft"], 179);
        // The percentage of the robot is the better one.
        report(&mut telemetry, 0, &[(DRYING_PROGRESS, 50)]);
        assert_eq!(
            telemetry.drying_estimate(Some(3)),
            json!({"percent": 50, "minutesLeft": 90})
        );
        report(&mut telemetry, 0, &[(STATION, 0)]);
        assert!(telemetry.drying_estimate(Some(3)).is_null());
    }

    #[test]
    fn a_drying_that_was_already_running_is_dated_by_the_cloud_only_when_the_time_stays() {
        let mut telemetry = Telemetry::default();
        report(&mut telemetry, 0, &[(STATION, DRYING)]);
        assert_eq!(
            minutes(&mut telemetry, 3),
            None,
            "the beginning was not seen"
        );
        cloud(&mut telemetry, &[(STATION, DRYING, 60)]);
        assert_eq!(
            minutes(&mut telemetry, 3),
            None,
            "one answer proves nothing"
        );
        cloud(&mut telemetry, &[(STATION, DRYING, 60)]);
        let left = minutes(&mut telemetry, 3).unwrap();
        assert!((119..=120).contains(&left), "{left}");
        cloud(&mut telemetry, &[(STATION, DRYING, 1)]);
        assert_eq!(
            minutes(&mut telemetry, 3),
            None,
            "the cloud renews the time"
        );
        cloud(&mut telemetry, &[(STATION, DRYING, 1)]);
        assert_eq!(minutes(&mut telemetry, 3), None);
    }

    #[test]
    fn a_percentage_that_reached_only_the_cloud_is_shown_for_its_own_drying() {
        let mut telemetry = Telemetry::default();
        report(&mut telemetry, 0, &[(STATION, DRYING)]);
        cloud(
            &mut telemetry,
            &[(STATION, DRYING, 60), (DRYING_PROGRESS, 90, 300)],
        );
        assert_eq!(telemetry.drying_progress(), None, "of an earlier drying");
        cloud(
            &mut telemetry,
            &[(STATION, 0, 60), (DRYING_PROGRESS, 33, 1)],
        );
        assert_eq!(telemetry.drying_progress(), None, "the cloud is behind");
        cloud(
            &mut telemetry,
            &[(STATION, DRYING, 60), (DRYING_PROGRESS, 33, 1)],
        );
        assert_eq!(telemetry.drying_progress(), Some(33));
        // Notifications that do not arrive take nothing away while the cloud answers.
        telemetry.notifications(false);
        telemetry.notifications_lost = Some(Instant::now() - ROBOT_MAX_AGE);
        assert_eq!(telemetry.drying_progress(), Some(33));
        report(&mut telemetry, 0, &[(STATION, WASHING)]);
        assert_eq!(telemetry.drying_progress(), None);
    }

    #[test]
    fn a_robot_that_tells_of_the_drying_in_its_state_alone_is_followed_too() {
        let mut telemetry = Telemetry::default();
        let state = State::Drying.code();
        report(&mut telemetry, 10, &[(STATION, 0), (STATE, 6)]);
        report(&mut telemetry, 5, &[(STATE, state)]);
        report(&mut telemetry, 5, &[(DRYING_PROGRESS, 4)]);
        assert_eq!(telemetry.drying_progress(), Some(4));
        report(&mut telemetry, 0, &[(STATE, 6)]);
        assert_eq!(telemetry.drying_progress(), None);
        report(&mut telemetry, 0, &[(STATE, state)]);
        assert_eq!(telemetry.drying_progress(), None, "a new drying");
        assert_eq!(minutes(&mut telemetry, 2), Some(120));
    }

    #[test]
    fn time_alone_does_not_end_the_drying_and_an_impossible_time_is_not_shown() {
        let mut cycle = DryingCycle::default();
        let begun = 100 * HOUR;
        cycle.follow(false, begun - MINUTE);
        cycle.follow(true, begun);
        let at = |minutes| cycle.elapsed(2 * HOUR, begun + minutes * MINUTE);
        assert_eq!(at(30), Some((25, 90)));
        assert_eq!(at(120), Some((99, 0)));
        assert_eq!(at(150), Some((99, 0)));
        assert_eq!(at(151), None);
        let mut unseen = DryingCycle::default();
        unseen.follow(false, begun - HOUR);
        unseen.follow(true, begun);
        assert_eq!(
            unseen.start(),
            None,
            "nobody saw when it began within the hour"
        );
    }
}
