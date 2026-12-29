//! How much of the floor that a task cleans the robot has already driven over.
use super::projection::{coordinates, newest_mode};
use dreame_map::Map;
use dreame_map::grid::GridTransform;
use dreame_map::path::Path;

/// Half the width of the robot. Neighbouring lanes are closer to one another than its whole width.
const REACH_MM: f64 = 175.0;
/// Under furniture and along the walls some of the floor stays out of reach, so a task that has
/// driven over this part of it is about to end.
const REACHABLE: f64 = 0.9;
/// Only the robot knows that a task has ended.
const ALMOST: f64 = 99.0;

/// The floor of the rooms of one saved map.
pub struct RoomFloor {
    grid: GridTransform,
    /// The room of every cell. `None`: no floor of a visible room, or the robot may not enter.
    rooms: Vec<Option<u32>>,
}

/// What a task cleans.
pub enum Cleaned<'a> {
    WholeHome,
    Rooms(&'a [u32]),
    Zones(&'a [[f64; 4]]),
}

impl RoomFloor {
    pub fn new(map: &Map) -> Self {
        let grid = map.grid.transform();
        let cells = (0..grid.height).flat_map(|row| (0..grid.width).map(move |col| (col, row)));
        let rooms = cells
            .map(|(col, row)| {
                let room = u32::from(map.grid.get(col, row).class.segment()?);
                let (x, y) = grid.cell_center(col, row);
                let closed = |area: &[f64; 4]| inside(*area, x, y);
                (map.rooms.get(&room).is_some_and(|room| !room.hidden)
                    && !map
                        .restrictions
                        .no_go
                        .iter()
                        .any(|area| closed(&coordinates(*area))))
                .then_some(room)
            })
            .collect();
        Self { grid, rooms }
    }

    /// Percent of the floor that the newest activity of the robot has covered. An estimate: it does not
    /// know how often the robot cleans the same floor.
    pub fn covered(&self, trace: &Path, task: &Cleaned<'_>) -> Option<u8> {
        let mode = newest_mode(trace)?;
        let mut left: Vec<bool> = self
            .rooms
            .iter()
            .enumerate()
            .map(|(cell, room)| match (room, task) {
                (None, _) => false,
                (Some(_), Cleaned::WholeHome) => true,
                (Some(room), Cleaned::Rooms(rooms)) => rooms.contains(room),
                (Some(_), Cleaned::Zones(zones)) => {
                    let width = self.grid.width;
                    let (x, y) = self.grid.cell_center(cell % width, cell / width);
                    zones.iter().any(|zone| inside(*zone, x, y))
                }
            })
            .collect();
        let all = left.iter().filter(|cell| **cell).count();
        if all == 0 {
            return None;
        }
        let strokes = trace.strokes();
        for stroke in strokes.iter().filter(|stroke| stroke[0].mode == mode) {
            for (from, to) in stroke.iter().zip(&stroke[1..]) {
                self.drive(
                    (from.x as f64, from.y as f64),
                    (to.x as f64, to.y as f64),
                    &mut left,
                );
            }
        }
        let done = all - left.iter().filter(|cell| **cell).count();
        Some((done as f64 / (all as f64 * REACHABLE) * 100.0).min(ALMOST) as u8)
    }

    /// Takes away what the robot covers on one straight line.
    fn drive(&self, from: (f64, f64), to: (f64, f64), left: &mut [bool]) {
        let (dx, dy) = (to.0 - from.0, to.1 - from.1);
        let steps = (dx.hypot(dy) / self.grid.grid_size).ceil().max(1.0);
        let reach = REACH_MM / self.grid.grid_size;
        for step in 0..=steps as u32 {
            let part = f64::from(step) / steps;
            let (col, row) = self
                .grid
                .world_to_grid(from.0 + dx * part, from.1 + dy * part);
            let cells = |centre: f64, count: usize| {
                ((centre - reach).max(0.0) as usize)
                    ..((centre + reach).max(0.0) as usize + 1).min(count)
            };
            for y in cells(row, self.grid.height) {
                for x in cells(col, self.grid.width) {
                    if (x as f64 + 0.5 - col).hypot(y as f64 + 0.5 - row) <= reach {
                        left[y * self.grid.width + x] = false;
                    }
                }
            }
        }
    }
}

fn inside([x0, y0, x1, y1]: [f64; 4], x: f64, y: f64) -> bool {
    (x0..=x1).contains(&x) && (y0..=y1).contains(&y)
}

#[cfg(test)]
mod tests {
    use super::*;
    use dreame_map::{
        Frame, Trailer,
        header::{FrameType, Header, Pose},
    };

    /// Two rooms of 2 by 2 metres beside one another; a part of the second one is closed.
    fn floor(trailer: serde_json::Value) -> RoomFloor {
        let pixels = (0..40 * 80)
            .map(|cell| if cell % 80 < 40 { 1 } else { 2 })
            .collect();
        let frame = Frame {
            header: Header {
                map_id: 1,
                frame_id: 0,
                frame_type: FrameType::I,
                robot: Pose::new(0, 0, 0),
                charger: Pose::new(0, 0, 0),
                grid_size: 50,
                width: 80,
                height: 40,
                left: 25,
                top: 25,
            },
            pixels,
            aes: None,
            trailer: Trailer::from_value(trailer).unwrap(),
        };
        RoomFloor::new(&Map::from_frame(&frame, 2, true).unwrap())
    }

    /// Lanes 300 mm apart over the whole height of a room that begins at `x`.
    fn lanes(stroke: char, x: i32, count: i32) -> String {
        (0..count)
            .map(|lane| format!("{stroke}{},150L0,1700", x + 150 + lane * 300))
            .collect()
    }

    fn path(tokens: &str) -> Path {
        let mut path = Path::default();
        path.append_tr(tokens).unwrap();
        path
    }

    #[test]
    fn the_part_of_the_chosen_rooms_that_was_driven_over_is_the_progress() {
        let floor = floor(serde_json::json!({}));
        let one = path(&lanes('S', 0, 7));
        let half = path(&lanes('S', 0, 3));
        let covered = |path: &Path, rooms: &[u32]| floor.covered(path, &Cleaned::Rooms(rooms));
        assert_eq!(covered(&one, &[1]), Some(99));
        assert!((45..=60).contains(&covered(&half, &[1]).unwrap()));
        assert!((50..=60).contains(&covered(&one, &[1, 2]).unwrap()));
        assert_eq!(
            covered(&one, &[1, 2]),
            floor.covered(&one, &Cleaned::WholeHome)
        );
        assert_eq!(covered(&one, &[9]), None, "no such room");
        assert_eq!(covered(&path(""), &[1]), None, "nothing was drawn yet");
        let zone = [[0.0, 0.0, 500.0, 2000.0], [3000.0, 0.0, 3500.0, 2000.0]];
        let zones = floor.covered(&one, &Cleaned::Zones(&zone)).unwrap();
        assert!((50..=60).contains(&zones), "{zones}");
    }

    #[test]
    fn mopping_after_vacuuming_starts_over() {
        let floor = floor(serde_json::json!({}));
        let trace = path(&(lanes('S', 0, 7) + &lanes('M', 0, 1)));
        let mopped = floor.covered(&trace, &Cleaned::Rooms(&[1])).unwrap();
        assert!((10..=25).contains(&mopped), "{mopped}");
    }

    #[test]
    fn driving_over_the_same_floor_again_and_closed_floor_do_not_count() {
        let open = floor(serde_json::json!({}));
        let once = path(&lanes('S', 0, 2));
        let twice = path(&(lanes('S', 0, 2) + &lanes('S', 0, 2)));
        let rooms = Cleaned::Rooms(&[1]);
        assert_eq!(open.covered(&once, &rooms), open.covered(&twice, &rooms));
        let closed = floor(serde_json::json!({"vw": {"rect": [[1000, 0, 2000, 2000, 0]]}}));
        assert!(closed.covered(&once, &rooms) > open.covered(&once, &rooms));
    }
}
