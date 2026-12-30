//! The floors of the home, and the live map of the floor that the robot is on.
use super::super::{project_dock, update_freshness};
use super::{ScopedJob, Worker, idle};
use crate::bridge::Live;
use crate::fault::Intact;
use crate::{maps, timestamp};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, atomic::Ordering};
use std::time::{Duration, Instant};

/// The floors, and the generation and the request that asked for them.
pub(super) struct FloorRead {
    generation: u64,
    request: u64,
    floors: Option<maps::Floors>,
}

/// One frame of a floor, and the job and floor generations that asked for it.
pub(super) struct FrameRead {
    floor: i64,
    generation: (u64, u64),
    frame: maps::LiveFrame,
}

/// What the page that shows the map has of the robot.
#[derive(Clone, Copy)]
struct Seen {
    /// The robot works or drives.
    moving: bool,
    /// It is driven from here or is on its way to a point.
    steering: bool,
    /// The frames that arrived do not follow each other.
    gap: bool,
    frame_age: Option<Duration>,
    request_age: Option<Duration>,
}

/// Whether to read a frame now for somebody who looks at the map, and whether to ask the robot for a new one.
///
/// A moving robot sends its position by itself every three seconds. When that stops, only a request brings a
/// newer one: the frame in the cloud changes only when the robot uploads it. A steered robot is not asked.
fn visible_pose_read(seen: Seen) -> Option<bool> {
    let since =
        |age: Option<Duration>, seconds| age.is_none_or(|age| age >= Duration::from_secs(seconds));
    if !seen.moving {
        None
    } else if seen.steering {
        since(seen.frame_age, 2).then_some(false)
    } else {
        ((seen.gap || since(seen.frame_age, 4)) && since(seen.request_age, 4)).then_some(true)
    }
}

/// The floor whose frames are followed, whether it is confirmed, and by what.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Followed {
    tracked: Option<i64>,
    confirmed: Option<i64>,
    authority: Option<maps::FloorAuthority>,
}

/// In the station the robot often answers without the floor, or with the log of an earlier cleaning. While
/// a program runs that is no news about where it is: only a report of another floor is.
fn followed(
    before: Followed,
    read: Followed,
    running: bool,
    known: impl Fn(i64) -> bool,
) -> Followed {
    match before.tracked {
        Some(id) if running && known(id) && read.tracked.is_none_or(|read| read == id) => {
            Followed {
                tracked: Some(id),
                confirmed: before.confirmed.or(read.confirmed),
                authority: before.authority.or(read.authority),
            }
        }
        _ => read,
    }
}

impl Worker<'_> {
    /// Frames of another job or floor must not be drawn on this one.
    pub(super) fn forget_frames(&mut self) {
        self.tracker.forget(self.version);
        self.last_frame = None;
        self.pending_progress = None;
    }

    /// Also refuses the answers that are still on their way.
    pub(super) fn leave_floor(&mut self) {
        self.floor_generation += 1;
        self.forget_frames();
    }

    fn navigating(&self) -> bool {
        crate::drive::NavigationRecord::blocked(&self.app.data_dir, self.id)
    }

    /// The robot is not asked for a whole map while it is driven or on its way.
    fn steering(&self) -> bool {
        self.app.drive.steered(self.id, self.epoch) || self.navigating()
    }

    pub(super) fn read_floors(&mut self) {
        if !idle(self.pending_map.as_ref()) {
            if self.map_refresh_pending || self.refresh_after_transition {
                self.timers.maps.reset_after(Duration::from_secs(1));
            }
            return;
        }
        let request = *self.requested_maps.borrow();
        let force = request > self.last_map_request
            || self.refresh_after_transition
            || self.last_floor_read.is_none();
        self.map_refresh_pending = false;
        self.refresh_after_transition = false;
        self.last_floor_read = Some(Instant::now());
        let full = !self.steering()
            && (force
                || self
                    .last_full_request
                    .is_none_or(|time| time.elapsed() >= Duration::from_secs(12)));
        if full && (force || self.active_id.is_none()) {
            self.last_full_request = Some(Instant::now());
        }
        let robot = Arc::clone(&self.robot);
        let send = self.floors.0.clone();
        let generation = self.floor_generation;
        self.pending_map = ScopedJob::spawn(async move {
            let floors = tokio::time::timeout(
                Duration::from_secs(20),
                maps::read_floors_with_refresh(&robot, full, full && force),
            )
            .await
            .ok()
            .and_then(Result::ok);
            let _ = send
                .send(FloorRead {
                    generation,
                    request,
                    floors,
                })
                .await;
        });
    }

    /// Follows a drive, a navigation, or a return to the dock outside a cleaning job.
    pub(super) fn follow_drive(&mut self) {
        let outside_job = !self.activity.job
            && (self.activity.returning || self.app.drive.tracking_pose(self.id, self.epoch));
        if let Some(floor) = self.active_id
            && (outside_job || self.navigating())
            && idle(self.pending_progress.as_ref())
            && self
                .last_frame
                .is_none_or(|time| time.elapsed() >= Duration::from_secs(3))
        {
            self.read_frame(floor, false, Duration::from_secs(4));
        }
    }

    /// Follows the robot closely while somebody looks at the map.
    pub(super) fn follow_for_viewers(&mut self) {
        let watched = self.app.maps.viewers.load(Ordering::Relaxed) > 0;
        if watched && !self.watched {
            // The page opens on the state that was last read. Without reports that can be a while ago.
            self.timers.refresh.reset_immediately();
        }
        self.watched = watched;
        if !watched || !idle(self.pending_progress.as_ref()) {
            return;
        }
        let steering = self.steering();
        if let Some(floor) = self.active_id
            && let Some(full) = visible_pose_read(Seen {
                moving: self.activity.moving_cleaner
                    || self.activity.returning
                    || steering
                    || self.app.drive.tracking_pose(self.id, self.epoch),
                steering,
                gap: self.tracker.needs_full_frame(),
                frame_age: self.last_frame.map(|at| at.elapsed()),
                request_age: self.last_full_request.map(|at| at.elapsed()),
            })
        {
            if full {
                self.last_full_request = Some(Instant::now());
                self.timers.progress.reset_after(Duration::from_secs(20));
            }
            self.read_frame(floor, full, Duration::from_secs(if full { 8 } else { 4 }));
        }
    }

    pub(super) fn follow_job(&mut self) {
        if let Some(floor) = self.active_id
            && (self.activity.moving_cleaner || self.activity.returning)
            && idle(self.pending_progress.as_ref())
            && (self.tracker.needs_full_frame()
                || self
                    .last_frame
                    .is_none_or(|time| time.elapsed() > Duration::from_secs(45)))
        {
            self.last_full_request = Some(Instant::now());
            self.read_frame(floor, true, Duration::from_secs(14));
        }
    }

    /// `full`: asks the robot for a new frame. Otherwise reads the one it last sent to the cloud.
    fn read_frame(&mut self, floor: i64, full: bool, limit: Duration) {
        let robot = Arc::clone(&self.robot);
        let send = self.frames.0.clone();
        let generation = (self.job_generation, self.floor_generation);
        self.pending_progress = ScopedJob::spawn(async move {
            let read = async {
                if full {
                    maps::refresh_live_frame(&robot).await
                } else {
                    maps::live_frame(&robot).await.map(maps::LiveFrame::cached)
                }
            };
            if let Ok(Ok(frame)) = tokio::time::timeout(limit, read).await {
                let _ = send
                    .send(FrameRead {
                        floor,
                        generation,
                        frame,
                    })
                    .await;
            }
        });
    }

    fn refresh_result(&self, request: u64, status: &'static str) {
        self.app
            .maps
            .refresh_result
            .send_replace(Some(crate::map_api::RefreshResult {
                epoch: self.epoch,
                request,
                status,
            }));
    }

    /// Publishes the floors that were read. `false`: another robot was selected.
    pub(super) fn floors_read(&mut self, read: FloorRead) -> bool {
        if read.generation != self.floor_generation {
            return true;
        }
        let request = read.request;
        self.last_map_request = request;
        if read
            .floors
            .as_ref()
            .is_some_and(|floors| floors.active.is_some())
        {
            self.map_retries = 0;
        } else if !self.map_refresh_pending && self.map_retries < 2 {
            // Firmware can publish the map catalogue before the active floor again.
            // Recover quickly without guessing its ID or polling indefinitely.
            self.map_retries += 1;
            self.timers
                .maps
                .reset_after(Duration::from_secs(2 * self.map_retries));
        }
        let Some(floors) = read.floors else {
            self.refresh_result(request, "unavailable");
            return true;
        };
        let confirmed = floors.active;
        if !self.publish_floors(floors) {
            return false;
        }
        self.refresh_result(
            request,
            if confirmed.is_some() {
                "confirmed"
            } else {
                "unconfirmed"
            },
        );
        true
    }

    fn publish_floors(&mut self, floors: maps::Floors) -> bool {
        // Track live pose against the resolved navigation floor even
        // when the firmware omits curid. Keep activeMap explicit for
        // cleaning, map editing and room settings.
        let before = Followed {
            tracked: self.active_id,
            confirmed: self.active_id.filter(|_| self.active_authority.is_some()),
            authority: self.active_authority,
        };
        let read = Followed {
            tracked: floors.active.or(floors.navigation),
            confirmed: floors.active,
            authority: floors.authority,
        };
        let running = super::super::program_running(&self.app.live.read().intact().snapshot);
        let now = followed(before, read, running, |id| {
            floors.entries.iter().any(|floor| floor.id == id)
        });
        let changed_floor = self.active_id != now.tracked || self.active_authority != now.authority;
        if changed_floor {
            self.leave_floor();
            self.timers.progress.reset_immediately();
        }
        self.active_id = now.tracked;
        self.active_authority = now.authority;
        let Followed {
            confirmed,
            authority,
            ..
        } = now;
        let navigation = floors.navigation.or(confirmed);
        let listing = maps::listing(&floors);
        let dock = floors.current.as_ref().and_then(|read| {
            Some((
                confirmed?,
                read.requested_at?,
                maps::dock_pose(&read.frame)?,
            ))
        });
        let applied = self
            .active_id
            .zip(floors.current)
            .is_some_and(|(id, read)| {
                if maps::temporary_map(&read.frame) {
                    return false;
                }
                let unchanged = read.requested_at.is_some() && self.tracker.confirms(&read.frame);
                self.tracker.push(id, read.frame, true) || unchanged
            });
        if applied {
            self.last_frame = Some(Instant::now());
        }
        self.room_floor = floors
            .entries
            .iter()
            .find(|floor| Some(floor.id) == self.active_id)
            .map(|floor| maps::RoomFloor::new(&floor.map));
        let (geometry, new_dock_floor) = self.geometry(floors.entries, &listing, confirmed);
        let changed_dock_context = changed_floor || new_dock_floor;
        if changed_dock_context && !changed_floor {
            self.floor_generation += 1;
            self.pending_progress = None;
        }
        self.app.update(self.epoch, |live| {
            live.geometry = geometry;
            live.snapshot["maps"] = json!(listing);
            live.snapshot["freshness"]["geometryAt"] = json!(timestamp());
            if changed_floor || applied {
                self.show_drawing(live);
                live.snapshot["freshness"]["progressAt"] = if applied {
                    json!(timestamp())
                } else {
                    Value::Null
                };
            }
            live.snapshot["activeMap"] = json!(confirmed.map(|n| n.to_string()));
            live.snapshot["activeMapSource"] = json!(authority);
            live.snapshot["navigationMap"] = json!(navigation.map(|n| n.to_string()));
            if changed_dock_context || confirmed.is_none() {
                live.snapshot["liveDock"] = Value::Null;
                live.dock_observed_at = None;
            }
            if let Some((floor, at, dock)) = dock {
                project_dock(live, floor, at, dock);
            }
        })
    }

    /// Publishes what the live frames of the followed floor show.
    fn show_drawing(&self, live: &mut Live) {
        let shown = self.active_id.and_then(|id| self.tracker.view(id));
        // Without the path: it can still be the one of the stage before.
        let task = live.telemetry.cleaning_task(None);
        let covered = self.room_floor.as_ref().and_then(|floor| {
            let scope = self.job_scope.as_deref();
            self.tracker
                .covered(floor, scope, task["activity"].as_str())
        });
        let kept = self
            .active_id
            .filter(|_| super::super::program_running(&live.snapshot))
            .and_then(|id| maps::keep_strokes(id, shown.as_ref(), &live.snapshot["live"]));
        if kept.is_none() {
            live.covered = covered;
        }
        live.snapshot["live"] = kept.unwrap_or_else(|| json!(shown));
        update_freshness(live);
    }

    /// The drawing of each floor; one that did not change is kept. Also says whether the floor of the
    /// dock was drawn anew.
    fn geometry(
        &self,
        entries: Vec<maps::Floor>,
        listing: &[Value],
        confirmed: Option<i64>,
    ) -> (HashMap<i64, Value>, bool) {
        let live = self.app.live.read().intact();
        let mut geometry = HashMap::new();
        let mut new_dock_floor = false;
        for (floor, item) in entries.into_iter().zip(listing) {
            let saved = live.geometry.get(&floor.id).filter(|saved| {
                saved["revision"] == item["revision"]
                    && saved["name"] == item["name"]
                    && saved["rotation"] == floor.map.rotation
            });
            if let Some(saved) =
                saved.filter(|saved| saved["overlayRevision"] == item["overlayRevision"])
            {
                geometry.insert(floor.id, saved.clone());
            } else {
                new_dock_floor |= saved.is_none() && confirmed == Some(floor.id);
                geometry.insert(floor.id, maps::geometry(floor));
            }
        }
        (geometry, new_dock_floor)
    }

    pub(super) fn frame_read(&mut self, read: FrameRead) {
        let FrameRead {
            floor,
            generation,
            frame: read,
        } = read;
        let named = |floor| {
            read.frame
                .trailer
                .curid
                .as_ref()
                .is_some_and(|id| id.value == floor)
        };
        if generation != (self.job_generation, self.floor_generation)
            || self.active_id != Some(floor)
            || maps::temporary_map(&read.frame)
            || (self.active_authority == Some(maps::FloorAuthority::SavedCatalogue)
                && !named(floor))
        {
            return;
        }
        let dock = read
            .requested_at
            .zip(maps::dock_pose(&read.frame))
            .filter(|_| named(floor));
        let applied = self.tracker.push(floor, read.frame, true);
        if applied {
            self.last_frame = Some(Instant::now());
        }
        self.app.update(self.epoch, |live| {
            if applied {
                self.show_drawing(live);
                live.snapshot["freshness"]["progressAt"] = json!(timestamp());
            }
            if let Some((at, dock)) = dock {
                project_dock(live, floor, at, dock);
            }
        });
    }

    /// A frame that the robot sent by itself.
    pub(super) fn frame_reported(&mut self, frame: dreame_map::Frame) {
        if frame.trailer.iscleanlog == Some(true) {
            return;
        }
        let temporary = maps::temporary_map(&frame);
        let named = frame.trailer.curid.as_ref().map(|id| id.value);
        if self.active_id.is_some()
            && (temporary || named.is_some_and(|id| Some(id) != self.active_id))
        {
            self.active_floor_left();
        }
        if temporary
            || (self.active_authority == Some(maps::FloorAuthority::SavedCatalogue)
                && (named.is_none() || named != self.active_id))
        {
            return;
        }
        if self.active_id.is_none()
            && named.is_some()
            && (self.pending_map.is_none()
                || self
                    .last_floor_read
                    .is_none_or(|time| time.elapsed() > Duration::from_secs(12)))
        {
            self.timers.maps.reset_immediately();
        }
        let dock = maps::dock_pose(&frame);
        if let Some(id) = self.active_id
            && self.tracker.push(id, frame, false)
        {
            self.last_frame = Some(Instant::now());
            self.app.update(self.epoch, |live| {
                self.show_drawing(live);
                live.snapshot["freshness"]["progressAt"] = json!(timestamp());
                if let Some(dock) = dock {
                    project_dock(live, id, Instant::now(), dock);
                }
            });
        }
    }

    /// The robot reports another floor: nothing is shown as current until the floors are read again.
    fn active_floor_left(&mut self) {
        self.active_id = None;
        self.active_authority = None;
        self.leave_floor();
        self.pending_map = None;
        self.timers.maps.reset_immediately();
        self.app.update(self.epoch, |live| {
            live.snapshot["activeMap"] = Value::Null;
            live.snapshot["activeMapSource"] = Value::Null;
            live.snapshot["navigationMap"] = Value::Null;
            live.snapshot["live"] = Value::Null;
            live.snapshot["liveDock"] = Value::Null;
            live.dock_observed_at = None;
            live.covered = None;
            live.snapshot["freshness"]["progressAt"] = Value::Null;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_running_program_keeps_its_floor_until_the_robot_names_another() {
        use maps::FloorAuthority::{LiveFrame, SavedCatalogue};
        let floor = |id: Option<i64>, authority: Option<maps::FloorAuthority>| Followed {
            tracked: id,
            confirmed: id.filter(|_| authority.is_some()),
            authority,
        };
        let cleaning = floor(Some(5), Some(LiveFrame));
        let known = |id| id == 5 || id == 7;
        for read in [
            floor(None, None),
            floor(Some(5), None),
            floor(Some(5), Some(SavedCatalogue)),
        ] {
            assert_eq!(followed(cleaning, read, true, known), cleaning, "{read:?}");
            assert_eq!(followed(cleaning, read, false, known), read, "{read:?}");
        }
        let other = floor(Some(7), Some(LiveFrame));
        assert_eq!(followed(cleaning, other, true, known), other);
        let removed = floor(None, None);
        assert_eq!(followed(cleaning, removed, true, |id| id == 7), removed);
        // A floor that was only guessed is confirmed as soon as the robot names it.
        assert_eq!(
            followed(floor(Some(5), None), cleaning, true, known),
            cleaning
        );
        assert_eq!(followed(floor(None, None), cleaning, true, known), cleaning);
    }

    #[test]
    fn a_visible_map_waits_for_the_reports_and_asks_the_robot_when_they_stop() {
        let age = |seconds| Some(Duration::from_secs(seconds));
        let seen = |frame_age, request_age| Seen {
            moving: true,
            steering: false,
            gap: false,
            frame_age,
            request_age,
        };
        // The robot reports every three seconds: nothing is read and nothing is asked.
        assert_eq!(visible_pose_read(seen(age(3), None)), None);
        // It stopped, or never began.
        assert_eq!(visible_pose_read(seen(age(4), age(4))), Some(true));
        assert_eq!(visible_pose_read(seen(None, None)), Some(true));
        assert_eq!(visible_pose_read(seen(age(9), age(3))), None);
        // A new task: its first reports have nothing to continue from.
        let gap = |request_age| Seen {
            gap: true,
            ..seen(age(1), request_age)
        };
        assert_eq!(visible_pose_read(gap(age(4))), Some(true));
        assert_eq!(visible_pose_read(gap(age(3))), None);

        let steered = |frame_age| Seen {
            steering: true,
            gap: true,
            ..seen(frame_age, None)
        };
        assert_eq!(visible_pose_read(steered(age(1))), None);
        assert_eq!(visible_pose_read(steered(age(30))), Some(false));
        let resting = Seen {
            moving: false,
            ..gap(None)
        };
        assert_eq!(visible_pose_read(resting), None);
    }
}
