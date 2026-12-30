use super::covered::{Cleaned, RoomFloor};
use super::projection::{activity, coverage, path_svg, pose};
use dreame_map::Frame;
use dreame_map::header::{FrameType, Pose};
use dreame_map::merge::{MapState, PushOutcome};
use dreame_map::model::WorldPose;
use dreame_map::path::Path;
use serde_json::{Value, json};

/// An omitted charger in a delta is distinct from a report of no charger.
pub(crate) fn dock_pose(frame: &Frame) -> Option<Option<WorldPose>> {
    if super::unusable_live_map(frame)
        || !matches!(frame.header.frame_type, FrameType::I | FrameType::P)
    {
        return None;
    }
    if frame.trailer.nc == Some(1) {
        return Some(None);
    }
    if let Some(charger) = frame.header.charger.present() {
        return Some(Some(WorldPose {
            x: charger.x.into(),
            y: charger.y.into(),
            angle: charger.angle.into(),
        }));
    }
    let coords = &frame.trailer.charger.as_ref()?.value;
    Some(Some(WorldPose {
        x: *coords.first()? as f64,
        y: *coords.get(1)? as f64,
        angle: coords.get(2).copied().unwrap_or(0) as f64,
    }))
}

pub struct LiveMap {
    merged: MapState,
    /// What the task before this one drew.
    finished: Path,
    needs_full_frame: bool,
    rooms: Vec<u32>,
    zones: Vec<[f64; 4]>,
}

impl LiveMap {
    pub fn new(version: u8) -> Self {
        Self {
            merged: MapState::new(version),
            finished: Path::default(),
            needs_full_frame: true,
            rooms: Vec::new(),
            zones: Vec::new(),
        }
    }

    /// Forgets the frames, to read them anew. The task goes on.
    pub fn forget(&mut self, version: u8) {
        let finished = std::mem::take(&mut self.finished);
        *self = Self::new(version);
        self.finished = finished;
    }

    /// Another task begins, and what is drawn so far is not its own.
    pub fn next_task(&mut self) {
        if !self.merged.path().is_empty() {
            self.finished = self.merged.path().clone();
        }
    }

    pub fn needs_full_frame(&self) -> bool {
        self.needs_full_frame || self.merged.path().len() < 2
    }

    /// Whether the robot, when asked, answered that it is where the last frame showed it. A robot
    /// at rest can answer with the frame that is already known, which adds nothing to draw.
    pub fn confirms(&self, frame: &Frame) -> bool {
        self.merged.current().is_some_and(|known| {
            known.header.map_id == frame.header.map_id
                && known.header.robot == frame.header.robot
                && known.header.robot != Pose::ABSENT
        })
    }

    /// A cloud snapshot was read for this floor. Pushed frames must identify
    /// the current floor or belong to the running frame sequence.
    pub fn push(&mut self, floor: i64, mut frame: Frame, cloud_snapshot: bool) -> bool {
        if frame.trailer.iscleanlog == Some(true)
            || !matches!(frame.header.frame_type, FrameType::I | FrameType::P)
        {
            return false;
        }
        let reported = frame.trailer.curid.as_ref().map(|id| id.value);
        let previous = self
            .merged
            .current()
            .filter(|base| base.header.map_id == frame.header.map_id);
        if reported.is_some_and(|id| id != floor) {
            return false;
        }
        if !cloud_snapshot && reported.is_none() && previous.is_none() {
            self.needs_full_frame = true;
            return false;
        }
        if frame.header.frame_type == FrameType::I {
            if previous.is_some_and(|base| {
                frame.header.frame_id < base.header.frame_id
                    || (frame.header.frame_id == base.header.frame_id
                        && (!self.merged.path().is_empty()
                            || frame.trailer.tr.as_deref().is_none_or(str::is_empty)))
            }) {
                return false;
            }
        } else if previous.is_none() || self.merged.queued() >= 32 {
            self.needs_full_frame = true;
            return false;
        }

        // Without a preceding stroke marker, a continuation does not tell us
        // whether it was sweeping or washing. Start at the first typed stroke.
        if (frame.header.frame_type == FrameType::I || self.merged.path().is_empty())
            && let Some(trace) = frame.trailer.tr.as_deref()
        {
            frame.trailer.tr = trace
                .find(['S', 'M', 'W'])
                .map(|start| trace[start..].to_owned());
        }
        let new_sequence = previous.is_none();
        match self.merged.push(frame) {
            Ok(PushOutcome::Applied { .. }) => {
                self.needs_full_frame = self.merged.queued() > 0;
                if new_sequence {
                    self.rooms.clear();
                    self.zones.clear();
                }
                if let Some(areas) = self
                    .merged
                    .current()
                    .and_then(|frame| frame.trailer.extra.get("da2"))
                {
                    self.zones = active_zones(areas);
                }
                if let Some(rooms) = self
                    .merged
                    .current()
                    .and_then(|frame| frame.trailer.sa.as_ref())
                {
                    self.rooms = rooms
                        .iter()
                        .filter_map(|entry| {
                            u32::try_from(*entry.first()?).ok().filter(|id| *id > 0)
                        })
                        .collect();
                }
                true
            }
            Ok(PushOutcome::Queued) | Err(_) => {
                self.needs_full_frame = true;
                false
            }
            _ => false,
        }
    }

    /// Percent of the floor of the running task that the drawn path covers. `None`: nothing is drawn, or the
    /// frame does not say what the task cleans.
    pub fn covered(
        &self,
        floor: &RoomFloor,
        scope: Option<&str>,
        activity: Option<&str>,
    ) -> Option<u8> {
        let task = match scope {
            Some("all") => Cleaned::WholeHome,
            Some("zone") => Cleaned::Zones(&self.zones),
            _ => Cleaned::Rooms(&self.rooms),
        };
        floor.covered(self.merged.path(), &self.finished, &task, activity)
    }

    pub fn view(&self, floor: i64) -> Option<Value> {
        let frame = self.merged.current()?;
        let position = frame.header.robot;
        let robot = (position != Pose::ABSENT).then(|| WorldPose {
            x: position.x.into(),
            y: position.y.into(),
            angle: position.angle.into(),
        });
        let trace = self.merged.path();
        Some(json!({ "id": floor.to_string(), "robot": robot.map(pose),
            "path": path_svg(trace), "coverage": coverage(trace), "activity": activity(trace),
            "activeRooms": self.rooms,
            "activeZones": self.zones }))
    }
}

/// A frame of a robot that stands in the station can come without any stroke. It takes nothing away from
/// what was drawn on the same floor. `None`: the new drawing stands by itself.
pub(crate) fn keep_strokes(floor: i64, shown: Option<&Value>, drawn: &Value) -> Option<Value> {
    // A path of one point is where the robot stands, not something that it cleaned.
    let has_strokes = |view: &Value| {
        ["sweep", "mop"].iter().any(|kind| {
            view["coverage"][kind]
                .as_str()
                .is_some_and(|path| !path.is_empty())
        })
    };
    if !has_strokes(drawn) || drawn["id"].as_str() != Some(floor.to_string().as_str()) {
        return None;
    }
    let Some(shown) = shown else {
        return Some(drawn.clone());
    };
    if has_strokes(shown) {
        return None;
    }
    let mut kept = shown.clone();
    for field in ["path", "coverage"] {
        kept[field] = drawn[field].clone();
    }
    for field in ["activeRooms", "activeZones"] {
        if kept[field].as_array().is_none_or(Vec::is_empty) {
            kept[field] = drawn[field].clone();
        }
    }
    Some(kept)
}

// Dreame live-map `da2.areas` entries start with opposite corners in world mm.
// Do not infer a zone from the robot path, map boundaries or saved restrictions.
pub(crate) fn active_zones(data: &Value) -> Vec<[f64; 4]> {
    data.get("areas")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let coords = entry.as_array()?;
            let [x0, y0, x1, y1] = [
                coords.first()?.as_f64()?,
                coords.get(1)?.as_f64()?,
                coords.get(2)?.as_f64()?,
                coords.get(3)?.as_f64()?,
            ];
            (x0 != x1 && y0 != y1 && [x0, y0, x1, y1].iter().all(|n| n.is_finite())).then_some([
                x0.min(x1),
                y0.min(y1),
                x0.max(x1),
                y0.max(y1),
            ])
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use dreame_map::{Trailer, header::Header};

    #[test]
    fn dock_pose_uses_the_live_charger_and_ignores_history_and_temporary_frames() {
        let frame = |trailer| Frame {
            header: Header {
                frame_type: FrameType::I,
                charger: Pose::ABSENT,
                ..Header::default()
            },
            pixels: vec![],
            trailer: Trailer::from_value(trailer).unwrap(),
            aes: None,
        };
        let reported = dock_pose(&frame(json!({"charger":[50,-75,180]})))
            .unwrap()
            .unwrap();
        assert_eq!((reported.x, reported.y, reported.angle), (50., -75., 180.));
        assert!(matches!(
            dock_pose(&frame(json!({"nc":1,"charger":[50,-75,180]}))),
            Some(None)
        ));
        for trailer in [
            json!({}),
            json!({"suw":5,"charger":[50,-75,180]}),
            json!({"iscleanlog":true,"charger":[50,-75,180]}),
        ] {
            assert!(dock_pose(&frame(trailer)).is_none());
        }
    }

    #[test]
    fn a_frame_without_strokes_takes_nothing_away_from_the_same_floor() {
        let view = |id: &str, path: &str, rooms: &[u32]| json!({"id":id,"robot":{"x":1},"path":path,"coverage":{"sweep":path,"mop":""},"activity":null,"activeRooms":rooms,"activeZones":[]});
        let drawn = view("5", "M0 0L9 9", &[3, 1]);
        let mut kept = drawn.clone();
        kept["robot"]["x"] = json!(2);
        let mut resting = view("5", "", &[]);
        resting["robot"]["x"] = json!(2);
        assert_eq!(keep_strokes(5, Some(&resting), &drawn), Some(kept));
        assert_eq!(keep_strokes(5, None, &drawn), Some(drawn.clone()));
        let rooms = keep_strokes(5, Some(&view("5", "", &[7])), &drawn).unwrap();
        assert_eq!(rooms["activeRooms"], json!([7]));
        let newer = view("5", "M1 1L2 2", &[]);
        assert_eq!(keep_strokes(5, Some(&newer), &drawn), None);
        assert_eq!(keep_strokes(7, None, &drawn), None, "another floor");
        assert_eq!(keep_strokes(5, Some(&resting), &json!(null)), None);
        assert_eq!(keep_strokes(5, Some(&resting), &view("5", "", &[3])), None);
    }

    #[test]
    fn active_zone_coordinates_are_only_read_from_reported_areas() {
        assert_eq!(
            active_zones(&json!({"areas":[[30,50,10,20,2], [1,2,3,4], [1,1,1,2], ["bad",0,4,5]]})),
            vec![[10.0, 20.0, 30.0, 50.0], [1.0, 2.0, 3.0, 4.0]]
        );
        assert!(active_zones(&json!({"areas":[]})).is_empty());
        assert!(active_zones(&json!(null)).is_empty());
    }

    #[test]
    fn live_map_resumes_at_the_cached_frame_and_keeps_cleaning_modes_separate() {
        let frame = |kind, number, trailer| Frame {
            header: Header {
                map_id: 14,
                frame_id: number,
                frame_type: kind,
                grid_size: 50,
                robot: Pose::new(50, 100, 90),
                ..Header::default()
            },
            pixels: vec![],
            trailer: Trailer::from_value(trailer).unwrap(),
            aes: None,
        };
        let mut live = LiveMap::new(2);
        assert!(live.push(
            5,
            frame(
                FrameType::I,
                42,
                json!({"curid":5,"sa":[[3],[1]],"da2":{"areas":[[100,100,200,200]]},"tr":"M0,0L75,50"})
            ),
            true
        ));
        assert!(live.push(
            5,
            frame(
                FrameType::P,
                43,
                json!({"tr":"l100,50W0,100L75,50S0,200L120,0"})
            ),
            false
        ));
        let view = live.view(5).unwrap();
        assert_eq!(view["activeRooms"], json!([3, 1]));
        assert_eq!(view["activeZones"], json!([[100.0, 100.0, 200.0, 200.0]]));
        assert_eq!(view["coverage"]["mop"], "M0 0L75 50L100 50M0 100L75 150");
        assert_eq!(view["coverage"]["sweep"], "M0 100L75 150M0 200L120 200");
        let known = frame(FrameType::I, 42, json!({"curid":5}));
        assert!(live.confirms(&known), "the robot stands where it was");
        assert!(!live.push(5, known, true));
        let mut elsewhere = frame(FrameType::I, 42, json!({"curid":5}));
        elsewhere.header.robot = Pose::new(50, 101, 90);
        assert!(!live.confirms(&elsewhere));
        elsewhere.header = Header {
            map_id: 15,
            robot: Pose::new(50, 100, 90),
            ..elsewhere.header
        };
        assert!(!live.confirms(&elsewhere), "another floor");
        assert!(!live.push(
            5,
            frame(FrameType::P, 44, json!({"curid":6,"tr":"S10,10L25,25"})),
            false
        ));
        assert_eq!(live.view(5).unwrap(), view);

        let mut missing_baseline = LiveMap::new(2);
        assert!(!missing_baseline.confirms(&frame(FrameType::I, 1, json!({}))));
        assert!(!missing_baseline.push(
            5,
            frame(FrameType::P, 40, json!({"curid":5,"tr":"l100,200L20,25"})),
            false
        ));
        assert!(missing_baseline.needs_full_frame());
        assert!(missing_baseline.push(
            5,
            frame(
                FrameType::I,
                41,
                json!({"curid":5,"tr":"l100,200L20,25M0,0L50,0"})
            ),
            true
        ));
        let view = missing_baseline.view(5).unwrap();
        assert_eq!(view["coverage"]["sweep"], "");
        assert_eq!(view["coverage"]["mop"], "M0 0L50 0");
    }
}
