use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Mode {
    Sweep = 0,
    Mop = 1,
    Both = 2,
    SweepThenMop = 3,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Suction {
    Quiet = 0,
    Standard = 1,
    Strong = 2,
    Turbo = 3,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Route {
    Standard = 1,
    Intensive = 2,
    Slow = 3,
    Quick = 4,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Task {
    pub(super) room_id: i32,
    mode: Mode,
    pub(super) passes: u8,
    suction: Suction,
    wetness: Option<u8>,
    route: Option<Route>,
}

pub(super) const WHOLE_HOME: i32 = -1;

impl Task {
    pub(super) fn room_number(&self) -> Option<u32> {
        u32::try_from(self.room_id)
            .ok()
            .filter(|n| (1..=63).contains(n))
    }
}

fn read_room(row: &Value, unique: &mut HashSet<i32>) -> Option<Task> {
    let [room, power, water, repeats, mode, packed] = row.as_array()?.as_slice() else {
        return None;
    };
    let room_id = i32::try_from(room.as_i64()?)
        .ok()
        .filter(|id| (*id == WHOLE_HOME || (1..=63).contains(id)) && unique.insert(*id))?;
    let passes = u8::try_from(repeats.as_u64()?)
        .ok()
        .filter(|count| (1..=3).contains(count))?;
    let mode = *[Mode::Sweep, Mode::Mop, Mode::Both, Mode::SweepThenMop]
        .get(usize::try_from(mode.as_u64()?).ok()?)?;
    let suction = *[
        Suction::Quiet,
        Suction::Standard,
        Suction::Strong,
        Suction::Turbo,
    ]
    .get(usize::try_from(power.as_u64()?).ok()?)?;
    let (wetness, route) = if mode == Mode::Sweep {
        (None, None)
    } else {
        let (wetness, route) = read_mop_settings(water, packed.as_u64()?)?;
        (Some(wetness), Some(route))
    };
    Some(Task {
        room_id,
        mode,
        passes,
        suction,
        wetness,
        route,
    })
}

fn read_mop_settings(water: &Value, packed: u64) -> Option<(u8, Route)> {
    // The app packs route, legacy water preset, and recommended effect into
    // three nibbles, starting with the least significant nibble.
    let route = match packed & 15 {
        1 => Route::Standard,
        2 => Route::Intensive,
        3 => Route::Slow,
        4 => Route::Quick,
        _ => return None,
    };
    match (packed >> 8, (packed >> 4) & 15) {
        (0, 0) => {
            let level = u8::try_from(water.as_u64()?)
                .ok()
                .filter(|level| (1..=32).contains(level))?;
            Some((level, route))
        }
        (0, 1) => Some((5, route)),
        (0, 2) => Some((16, route)),
        (0, 3) => Some((27, route)),
        (1, 0..=3) => Some((5, Route::Standard)),
        (2, 0..=3) => Some((16, Route::Standard)),
        (3, 0..=3) => Some((27, Route::Slow)),
        _ => None,
    }
}

/// The mode that all the rooms of each stage share, under the name of the general mode.
pub(super) fn stage_modes(stages: &[Vec<Task>]) -> Vec<Option<&'static str>> {
    stages
        .iter()
        .map(|rooms| {
            let mode = rooms.first()?.mode;
            rooms
                .iter()
                .all(|room| room.mode == mode)
                .then_some(match mode {
                    Mode::Sweep => "sweep",
                    Mode::Mop => "mop",
                    Mode::Both => "both",
                    Mode::SweepThenMop => "sweepThenMop",
                })
        })
        .collect()
}

pub(super) fn tasks(raw: &Value) -> Option<Vec<Vec<Task>>> {
    raw.as_array()
        .filter(|stages| (1..=16).contains(&stages.len()))?
        .iter()
        .map(|stage| {
            let rooms = stage
                .as_array()
                .filter(|rooms| (1..=63).contains(&rooms.len()))?;
            if rooms.len() > 1
                && rooms
                    .iter()
                    .any(|r| r[0].as_i64() == Some(i64::from(WHOLE_HOME)))
            {
                return None;
            }
            let mut unique = HashSet::new();
            rooms
                .iter()
                .map(|row| read_room(row, &mut unique))
                .collect()
        })
        .collect()
}

// Canonical rows for the native shortcut editor. Existing vendor rows may
// carry presets or extra fields and should be preserved when left unedited.
pub(super) fn encode_room_stages(stages: &[Vec<Task>]) -> anyhow::Result<Value> {
    use anyhow::{Context, ensure};

    ensure!(
        (1..=6).contains(&stages.len()),
        "the room plan needs 1–6 stages"
    );
    let encoded: Vec<Vec<[i64; 6]>> = stages
        .iter()
        .map(|stage| {
            ensure!(
                (1..=63).contains(&stage.len()),
                "the stage needs at least one room"
            );
            let mut unique = HashSet::new();
            stage
                .iter()
                .map(|task| {
                    ensure!(
                        ((stage.len() == 1 && task.room_id == WHOLE_HOME)
                            || (1..=63).contains(&task.room_id))
                            && unique.insert(task.room_id),
                        "room IDs must be unique within the stage and in range"
                    );
                    ensure!((1..=3).contains(&task.passes), "passes must be in 1–3");
                    let (water, packed) = if task.mode == Mode::Sweep {
                        ensure!(
                            task.wetness.is_none() && task.route.is_none(),
                            "vacuum-only rooms have no mop settings"
                        );
                        (3, 33)
                    } else {
                        let level = task
                            .wetness
                            .filter(|level| (1..=32).contains(level))
                            .context("mop wetness must be in 1–32")?;
                        let route = task.route.unwrap_or(Route::Standard);
                        ensure!(
                            task.mode != Mode::Both || route == Route::Standard,
                            "combined room cleaning uses the standard route"
                        );
                        (i64::from(level), route as i64)
                    };
                    Ok([
                        i64::from(task.room_id),
                        task.suction as i64,
                        water,
                        i64::from(task.passes),
                        task.mode as i64,
                        packed,
                    ])
                })
                .collect::<anyhow::Result<Vec<_>>>()
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    Ok(serde_json::to_value(encoded)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_water_presets_and_all_four_room_modes() {
        let raw = json!([[
            [1, 1, 3, 1, 1, 33],
            [2, 1, 1, 1, 1, 50],
            [3, 0, 2, 1, 1, 802],
            [4, 2, 22, 2, 2, 1],
            [5, 3, 17, 3, 3, 1],
            [6, 1, 32, 1, 1, 4],
            [7, 1, 3, 1, 0, 33]
        ]]);
        let decoded = tasks(&raw).unwrap();
        let settings: Vec<_> = decoded[0]
            .iter()
            .map(|task| (task.mode, task.wetness, task.route))
            .collect();
        assert_eq!(
            settings,
            [
                (Mode::Mop, Some(16), Some(Route::Standard)),
                (Mode::Mop, Some(27), Some(Route::Intensive)),
                (Mode::Mop, Some(27), Some(Route::Slow)),
                (Mode::Both, Some(22), Some(Route::Standard)),
                (Mode::SweepThenMop, Some(17), Some(Route::Standard)),
                (Mode::Mop, Some(32), Some(Route::Quick)),
                (Mode::Sweep, None, None)
            ]
        );
        assert!(tasks(&json!([[[1, 1, 33, 1, 1, 1]]])).is_none());
        assert!(tasks(&json!([[[1, 1, 3, 1, 1, 49], [1, 1, 3, 1, 0, 33]]])).is_none());
    }
}
