use super::{attach_profiles, map_version, read_active};
use dreame::Robot;
use dreame::mapedit::{self, Edit, MapAccess};
use dreame_cloud::ActionId;
use dreame_map::edit::RoomSettings;
use dreame_map::grid::PixelClass;
use dreame_map::model::{Line, Point, Rect};
use dreame_map::{Frame, Map};
use dreame_model::Command;
use serde::Deserialize;
use serde_json::{Value, json};
use std::hash::{DefaultHasher, Hash, Hasher};

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum MapEdit {
    FloorLayer {
        layer_revision: String,
        change: layers::LayerChange,
    },
    RenameRoom {
        room_id: u32,
        name: String,
    },
    NoGo {
        bounds: [f64; 4],
    },
    NoMop {
        bounds: [f64; 4],
    },
    Wall {
        points: [f64; 4],
    },
    RemoveRestriction {
        restriction: RestrictionKind,
        index: usize,
    },
    MergeRooms {
        room_id: u32,
        other_room_id: u32,
    },
    SplitRoom {
        room_id: u32,
        points: [f64; 4],
    },
    Furniture {
        furniture_revision: String,
        change: FurnitureChange,
    },
    RoomProfile {
        room_id: u32,
        profile_revision: String,
        values: ProfileValues,
    },
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProfileValues {
    suction: i64,
    water: i64,
    passes: i64,
    route: Option<i64>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum RestrictionKind {
    NoGo,
    NoMop,
    Wall,
}

impl RestrictionKind {
    fn shapes(self, map: &Map) -> Vec<[i64; 4]> {
        match self {
            Self::NoGo => map.restrictions.no_go.iter().map(Rect::to_quad).collect(),
            Self::NoMop => map.restrictions.no_mop.iter().map(Rect::to_quad).collect(),
            Self::Wall => map
                .restrictions
                .virtual_walls
                .iter()
                .map(Line::to_quad)
                .collect(),
        }
    }
}

pub enum VerifyEdit {
    Layer {
        carpets: bool,
        expected: Value,
    },
    Applied(Edit),
    Furniture(String),
    Removed(RestrictionKind, Vec<[i64; 4]>),
    Topology {
        count: usize,
        samples: [Point; 2],
        merged: bool,
    },
    Profiles(Vec<(u32, Vec<i64>)>),
}

#[derive(Deserialize, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CheckEdit {
    Furniture { revision: String },
    Profiles { revision: String },
    RoomName { room: u32, hash: uuid::Uuid },
}

fn room_name_hash(name: &str) -> uuid::Uuid {
    uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_OID, name.as_bytes())
}

fn profile_check_revision(mut profiles: Vec<(u32, Vec<i64>)>) -> String {
    profiles.sort_unstable_by_key(|(id, _)| *id);
    // The cloud clears the deprecated cleaning mode slot in the cleanset.
    for (_, values) in &mut profiles {
        if let Some(mode) = values.get_mut(3) {
            *mode = 0;
        }
    }
    profile_revision(&profiles)
}

impl VerifyEdit {
    pub fn check(&self) -> Option<CheckEdit> {
        match self {
            Self::Furniture(revision) => Some(CheckEdit::Furniture {
                revision: revision.clone(),
            }),
            Self::Profiles(profiles) => Some(CheckEdit::Profiles {
                revision: profile_check_revision(profiles.clone()),
            }),
            Self::Applied(Edit::RenameRoom { id, name }) => Some(CheckEdit::RoomName {
                room: *id,
                hash: room_name_hash(name),
            }),
            _ => None,
        }
    }
}

impl CheckEdit {
    pub async fn observe(&self, robot: &Robot, map_id: i64) -> anyhow::Result<Option<bool>> {
        match self {
            Self::Furniture { revision } => {
                let floors = robot.saved_maps().await?;
                let Some(floor) = floors.by_id(map_id) else {
                    return Ok(None);
                };
                let frame = Frame::decode(&floor.envelope, None, None)?;
                let map = Map::from_frame(&frame, map_version(robot), true)?;
                Ok(frame
                    .trailer
                    .funiture_info
                    .as_ref()
                    .map(|_| furniture_revision(&map) == *revision))
            }
            Self::Profiles { revision } => {
                let (_, frame) = super::read_active_current(robot, map_id).await?;
                let Some(frame) = frame else {
                    return Ok(None);
                };
                if frame.trailer.curid.as_ref().map(|value| value.value) != Some(map_id) {
                    return Ok(None);
                }
                Ok(frame.trailer.cleanset.map(|values| {
                    profile_check_revision(values.value.into_iter().collect()) == *revision
                }))
            }
            Self::RoomName { room, hash } => {
                let floors = robot.saved_maps().await?;
                let Some(floor) = floors.by_id(map_id) else {
                    return Ok(None);
                };
                let frame = Frame::decode(&floor.envelope, None, None)?;
                let map = Map::from_frame(&frame, map_version(robot), true)?;
                Ok(map
                    .rooms
                    .get(room)
                    .and_then(|room| room.name.as_deref())
                    .map(|name| room_name_hash(name) == *hash))
            }
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum FurnitureChange {
    Add { item: Placement },
    Update { index: usize, item: Placement },
    Remove { index: usize },
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Placement {
    kind: i64,
    center: [f64; 2],
    width: u32,
    height: u32,
    angle: u16,
}

// Index is scoped to the complete ordered wire list. Furniture IDs can all be zero.
pub(super) fn furniture_revision(map: &Map) -> String {
    let entries: Vec<_> = map
        .furniture
        .iter()
        .map(|item| item.to_entry().to_values())
        .collect();
    uuid::Uuid::new_v5(
        &uuid::Uuid::NAMESPACE_OID,
        json!(entries).to_string().as_bytes(),
    )
    .to_string()
}

impl FurnitureChange {
    fn prepare(&self, map: &Map, revision: &str) -> anyhow::Result<(Edit, String)> {
        anyhow::ensure!(
            revision == furniture_revision(map),
            "saved furniture changed"
        );
        let mut expected = map.clone();
        let edit = match self {
            Self::Remove { index } => {
                anyhow::ensure!(*index < map.furniture.len(), "unknown furniture");
                expected.furniture.remove(*index);
                Edit::RemoveFurniture(*index)
            }
            Self::Add { item } | Self::Update { item, .. } => {
                let [x, y] = item.center;
                let (w, h) = (f64::from(item.width), f64::from(item.height));
                let center = Point::new(x, y);
                anyhow::ensure!(
                    x.is_finite()
                        && y.is_finite()
                        && (100..=5000).contains(&item.width)
                        && (100..=5000).contains(&item.height)
                        && matches!(item.angle, 0 | 90 | 180 | 270)
                        && map.bounds().contains_rect(&Rect::new(
                            x - w / 2.,
                            y - h / 2.,
                            x + w / 2.,
                            y + h / 2.
                        )),
                    "invalid furniture placement"
                );
                let room = map
                    .room_at(center)
                    .filter(|id| map.rooms.get(id).is_some_and(|room| !room.hidden))
                    .ok_or_else(|| {
                        anyhow::anyhow!("place the furniture centre in a visible room")
                    })?;
                let mut next = match self {
                    Self::Update { index, .. } => {
                        let old = map
                            .furniture
                            .get(*index)
                            .ok_or_else(|| anyhow::anyhow!("unknown furniture"))?;
                        anyhow::ensure!(
                            old.kind == item.kind && old.scale == 1.0 && old.angle % 90. == 0.,
                            "unsupported furniture"
                        );
                        old.clone()
                    }
                    _ => {
                        anyhow::ensure!(
                            matches!(item.kind, 1..=7 | 9 | 18) && map.furniture.len() < 128,
                            "unsupported furniture"
                        );
                        mapedit::new_furniture(item.kind, center, w, h)
                    }
                };
                next.segment = i64::from(room);
                next.center = center;
                next.width = w;
                next.height = h;
                next.angle = f64::from(item.angle);
                if let Self::Update { index, .. } = self {
                    expected.furniture[*index] = next.clone();
                    Edit::SetFurniture(*index, Box::new(next))
                } else {
                    expected.furniture.push(next.clone());
                    Edit::AddFurniture(Box::new(next))
                }
            }
        };
        let after = furniture_revision(&expected);
        anyhow::ensure!(after != revision, "unchanged furniture");
        Ok((edit, after))
    }
}
impl MapEdit {
    fn normalized(&self, map: &Map) -> anyhow::Result<Edit> {
        let rect = |[x0, y0, x1, y1]: [f64; 4]| -> anyhow::Result<Rect> {
            let rect = Rect::new(x0, y0, x1, y1);
            anyhow::ensure!(
                [x0, y0, x1, y1].iter().all(|n| n.is_finite())
                    && rect.width() >= 100.0
                    && rect.height() >= 100.0
                    && map.bounds().contains_rect(&rect),
                "invalid restriction area"
            );
            Ok(rect)
        };
        let edit = match self {
            Self::RenameRoom { room_id, name } => {
                let name = name.trim();
                anyhow::ensure!(
                    !name.is_empty()
                        && name.chars().count() <= 32
                        && !name.chars().any(char::is_control)
                        && map.rooms.get(room_id).is_some_and(|room| !room.hidden),
                    "invalid room name or room"
                );
                Edit::RenameRoom {
                    id: *room_id,
                    name: name.to_owned(),
                }
            }
            Self::NoGo { bounds } => Edit::AddNoGo(rect(*bounds)?),
            Self::NoMop { bounds } => Edit::AddNoMop(rect(*bounds)?),
            Self::Wall {
                points: [x0, y0, x1, y1],
            } => {
                let line = Line::new(*x0, *y0, *x1, *y1);
                anyhow::ensure!(
                    line.length() >= 100.0
                        && map.bounds().contains(line.a)
                        && map.bounds().contains(line.b),
                    "invalid virtual wall"
                );
                Edit::AddWall(line)
            }
            Self::RemoveRestriction { restriction, index } => match restriction {
                RestrictionKind::NoGo => Edit::RemoveNoGo(*index),
                RestrictionKind::NoMop => Edit::RemoveNoMop(*index),
                RestrictionKind::Wall => Edit::RemoveWall(*index),
            },
            Self::MergeRooms {
                room_id,
                other_room_id,
            } => {
                anyhow::ensure!(
                    [room_id, other_room_id]
                        .into_iter()
                        .all(|id| map.rooms.get(id).is_some_and(|room| !room.hidden)),
                    "rooms must be visible"
                );
                Edit::MergeRooms(*room_id, *other_room_id)
            }
            Self::SplitRoom {
                room_id,
                points: [x0, y0, x1, y1],
            } => {
                let line = Line::new(*x0, *y0, *x1, *y1);
                anyhow::ensure!(
                    [x0, y0, x1, y1].iter().all(|n| n.is_finite())
                        && line.length() >= 100.0
                        && map.bounds().contains(line.a)
                        && map.bounds().contains(line.b)
                        && map.rooms.get(room_id).is_some_and(|room| !room.hidden),
                    "invalid split line"
                );
                Edit::SplitRoom { id: *room_id, line }
            }
            Self::FloorLayer { .. } => anyhow::bail!("layer requires revision"),
            Self::Furniture { .. } => anyhow::bail!("furniture requires a complete layer"),
            Self::RoomProfile { .. } => {
                anyhow::bail!("room profiles require a live settings frame")
            }
        };
        Ok(edit)
    }
}

fn raw_profiles(map: &Map) -> anyhow::Result<Vec<(u32, Vec<i64>)>> {
    let profiles: Vec<_> = map
        .rooms
        .values()
        .filter_map(|room| {
            room.settings
                .as_ref()
                .map(|settings| (room.id, settings.clone()))
        })
        .collect();
    anyhow::ensure!(
        !profiles.is_empty()
            && map
                .rooms
                .values()
                .all(|room| room.hidden || room.settings.is_some())
            && profiles
                .iter()
                .all(|(_, values)| (3..=7).contains(&values.len())),
        "unsupported room settings"
    );
    let _ = dreame_map::edit::room_settings(map, &RoomSettings::current(map))?;
    Ok(profiles)
}

fn has_matching_profiles(map: &Map, live: &Frame) -> bool {
    live.trailer
        .cleanset
        .as_ref()
        .is_some_and(|profiles| profiles.value.keys().all(|id| map.rooms.contains_key(id)))
}

fn profile_revision(profiles: &[(u32, Vec<i64>)]) -> String {
    let mut hash = DefaultHasher::new();
    profiles.hash(&mut hash);
    format!("{:016x}", hash.finish())
}

fn route_choices(status: &dreame_model::Status, settings: &RoomSettings) -> &'static [i64] {
    if !status
        .settings
        .as_ref()
        .is_some_and(|status| status.get("CleanRoute").is_some())
        || !settings
            .mop_effect
            .is_some_and(|effect| (0..=255).contains(&effect) && (1..=4).contains(&(effect & 15)))
    {
        return &[];
    }
    match settings.clean_type {
        Some(1) => &[1, 2, 3, 4],
        Some(2) => &[1, 4],
        _ => &[],
    }
}

fn water_bounds(robot: &Robot, status: &dreame_model::Status) -> (i64, i64) {
    if crate::commands::wetness_level(robot, status).is_some() {
        (1, 32)
    } else {
        (2, 4)
    }
}

pub async fn room_profiles(robot: &Robot, id: i64, revision: &str) -> anyhow::Result<Value> {
    let (mut map, live) = read_active(robot, id, revision).await?;
    let Some(live) = live else {
        return Ok(json!({ "profiles": [] }));
    };
    if !has_matching_profiles(&map, &live) {
        return Ok(json!({ "profiles": [] }));
    }
    attach_profiles(&mut map, &live);
    let Ok(all) = raw_profiles(&map) else {
        return Ok(json!({ "profiles": [] }));
    };
    let status = profile_capabilities(robot).await?;
    let (minimum, maximum) = water_bounds(robot, &status);
    let profiles: Vec<_> = all.iter().filter_map(|(id, values)| {
        let settings = RoomSettings::from_cleanset(*id, values)?;
        if map.rooms[id].hidden || !(0..=3).contains(&settings.suction) || !(1..=3).contains(&settings.times)
            || !(minimum..=maximum).contains(&settings.water) { return None }
        let routes = route_choices(&status, &settings);
        let route = settings.mop_effect.map(|effect| effect & 15).filter(|value| routes.contains(value));
        Some(json!({
            "roomId": id, "suction": settings.suction, "water": settings.water,
            "passes": settings.times, "route": route, "routes": if route.is_some() { routes } else { &[] },
        }))
    }).collect();
    Ok(
        json!({ "profileRevision": profile_revision(&all), "waterMin": minimum, "waterMax": maximum, "profiles": profiles }),
    )
}

fn apply_profile(
    robot: &Robot,
    status: &dreame_model::Status,
    map: &Map,
    room: u32,
    token: &str,
    values: &ProfileValues,
) -> anyhow::Result<(Edit, VerifyEdit)> {
    let mut all = raw_profiles(map)?;
    anyhow::ensure!(profile_revision(&all) == token, "room profiles changed");
    anyhow::ensure!(
        map.rooms.get(&room).is_some_and(|room| !room.hidden),
        "room is not visible"
    );
    let entry = &mut all
        .iter_mut()
        .find(|(id, _)| *id == room)
        .ok_or_else(|| anyhow::anyhow!("room missing"))?
        .1;
    let recorded = RoomSettings::from_cleanset(room, entry)
        .ok_or_else(|| anyhow::anyhow!("room settings missing"))?;
    let (minimum, maximum) = water_bounds(robot, status);
    anyhow::ensure!(
        (0..=3).contains(&values.suction)
            && (minimum..=maximum).contains(&values.water)
            && (minimum..=maximum).contains(&recorded.water)
            && (1..=3).contains(&values.passes),
        "invalid room profile"
    );
    let mop_effect = if let Some(route) = values.route {
        anyhow::ensure!(
            route_choices(status, &recorded).contains(&route),
            "route unavailable"
        );
        let current = recorded
            .mop_effect
            .ok_or_else(|| anyhow::anyhow!("route unavailable"))?;
        let effect = (current & !15) | route;
        entry[5] = effect;
        Some(effect)
    } else {
        None
    };
    entry[..3].copy_from_slice(&[values.suction, values.water, values.passes]);
    Ok((
        Edit::RoomSettings {
            id: room,
            suction: Some(values.suction),
            water: Some(values.water),
            times: Some(values.passes),
            clean_type: None,
            mop_effect,
        },
        VerifyEdit::Profiles(all),
    ))
}

async fn profile_capabilities(robot: &Robot) -> anyhow::Result<dreame_model::Status> {
    crate::commands::fresh(robot, &[crate::commands::WETNESS, crate::commands::ROUTE]).await
}

fn split_samples(map: &Map, room: u32, line: Line) -> anyhow::Result<[Point; 2]> {
    let tf = map.transform();
    let (mut left, mut right) = (None, None);
    for y in 0..tf.height {
        for x in 0..tf.width {
            if !matches!(map.grid.get(x, y).class, PixelClass::Floor(id) if u32::from(id) == room) {
                continue;
            }
            let (x, y) = tf.grid_to_world(x as f64 + 0.5, y as f64 + 0.5);
            let side =
                (line.b.x - line.a.x) * (y - line.a.y) - (line.b.y - line.a.y) * (x - line.a.x);
            let slot = if side > 0.0 { &mut left } else { &mut right };
            if side != 0.0
                && slot
                    .as_ref()
                    .is_none_or(|(distance, _)| side.abs() > *distance)
            {
                *slot = Some((side.abs(), Point::new(x, y)));
            }
        }
    }
    let [Some((_, a)), Some((_, b))] = [left, right] else {
        anyhow::bail!("line must cross the room")
    };
    Ok([a, b])
}

mod layers;
pub(super) use layers::layer_revision;
pub async fn prepare_edit(
    robot: &Robot,
    id: i64,
    revision: &str,
    change: &MapEdit,
) -> anyhow::Result<(Command, VerifyEdit)> {
    if let MapEdit::FloorLayer {
        layer_revision,
        change,
    } = change
    {
        let (map, live) = super::read_active_current_impl(robot, id, true, false).await?;
        anyhow::ensure!(super::map_revision(&map) == revision, "map changed");
        let (input, verify) = change.prepare(&map, live.as_ref(), layer_revision)?;
        anyhow::ensure!(
            robot.cloud_link().busy().await?.is_none(),
            "robot task is active"
        );
        return Ok((
            Command::Action {
                id: ActionId::new(6, 2),
                input: vec![input],
            },
            verify,
        ));
    }
    if let MapEdit::Furniture {
        furniture_revision,
        change,
    } = change
    {
        let (map, _) = super::read_active_current_impl(robot, id, true, true).await?;
        anyhow::ensure!(super::map_revision(&map) == revision, "map changed");
        let (edit, expected) = change.prepare(&map, furniture_revision)?;
        let payload = mapedit::build(&map, &edit)?;
        anyhow::ensure!(
            robot.cloud_link().busy().await?.is_none(),
            "robot task is active"
        );
        return Ok((
            Command::Action {
                id: ActionId::new(6, 2),
                input: vec![payload.action_in()],
            },
            VerifyEdit::Furniture(expected),
        ));
    }
    let (mut map, live) = read_active(robot, id, revision).await?;
    if matches!(
        change,
        MapEdit::MergeRooms { .. } | MapEdit::SplitRoom { .. }
    ) {
        anyhow::ensure!(live.is_some(), "current room topology settings unavailable");
    }
    let (edit, profile_verification) = if let MapEdit::RoomProfile {
        room_id,
        profile_revision,
        values,
    } = change
    {
        let live = live
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("current room settings unavailable"))?;
        anyhow::ensure!(has_matching_profiles(&map, live), "unknown room profile");
        attach_profiles(&mut map, live);
        let status = profile_capabilities(robot).await?;
        let (edit, verify) =
            apply_profile(robot, &status, &map, *room_id, profile_revision, values)?;
        (edit, Some(verify))
    } else {
        (change.normalized(&map)?, None)
    };
    if matches!(
        change,
        MapEdit::NoGo { .. }
            | MapEdit::NoMop { .. }
            | MapEdit::Wall { .. }
            | MapEdit::RemoveRestriction { .. }
    ) {
        // The upstream command resends the whole restriction group. Refuse if the live map
        // contains a different group so that a cached floor cannot wipe a newer edit.
        anyhow::ensure!(
            (live.is_some() || map.stored_vw.is_some())
                && live
                    .as_ref()
                    .and_then(|frame| frame.trailer.vw.as_ref())
                    .is_none_or(|walls| map.stored_vw.as_ref() == Some(walls)),
            "map restrictions changed"
        );
        anyhow::ensure!(!edit_is_present(&map, &edit), "restriction already exists");
    }
    let payload = mapedit::build(&map, &edit)?;
    let count = map.rooms.values().filter(|room| !room.hidden).count();
    let verification = match change {
        MapEdit::RemoveRestriction { restriction, index } => {
            let mut expected = restriction.shapes(&map);
            anyhow::ensure!(*index < expected.len(), "unknown restriction");
            expected.remove(*index);
            VerifyEdit::Removed(*restriction, expected)
        }
        MapEdit::MergeRooms {
            room_id,
            other_room_id,
        } => {
            let labels = map.label_points();
            let points = (
                *labels
                    .get(room_id)
                    .ok_or_else(|| anyhow::anyhow!("room missing"))?,
                *labels
                    .get(other_room_id)
                    .ok_or_else(|| anyhow::anyhow!("room missing"))?,
            );
            VerifyEdit::Topology {
                count: count - 1,
                samples: [points.0, points.1],
                merged: true,
            }
        }
        MapEdit::SplitRoom { room_id, .. } => {
            let Edit::SplitRoom { line, .. } = edit else {
                unreachable!()
            };
            VerifyEdit::Topology {
                count: count + 1,
                samples: split_samples(&map, *room_id, line)?,
                merged: false,
            }
        }
        MapEdit::RoomProfile { .. } => {
            profile_verification.ok_or_else(|| anyhow::anyhow!("room profile check missing"))?
        }
        _ => VerifyEdit::Applied(edit),
    };
    anyhow::ensure!(
        robot.cloud_link().busy().await?.is_none(),
        "robot task is active"
    );
    Ok((
        Command::Action {
            id: ActionId::new(6, 2),
            input: vec![payload.action_in()],
        },
        verification,
    ))
}

fn visible_order(map: &Map) -> Vec<u32> {
    let mut order = map.cleaning_order();
    order.retain(|id| map.rooms.get(id).is_some_and(|room| !room.hidden));
    order
}

/// The saved order of the map in which the chosen rooms follow one another as they were chosen. They trade
/// places among themselves only. `None`: the map already has them in this order, or the robot keeps no order.
fn order_for(map: &Map, chosen: &[u32]) -> Option<Vec<u32>> {
    let saved = visible_order(map);
    if saved.is_empty()
        || chosen.len() < 2
        || saved
            .iter()
            .filter(|id| chosen.contains(id))
            .eq(chosen.iter())
    {
        return None;
    }
    let unlisted = map
        .rooms
        .values()
        .filter(|room| !room.hidden && !saved.contains(&room.id))
        .map(|room| room.id);
    let mut next = chosen.iter().copied();
    saved
        .iter()
        .copied()
        .chain(unlisted)
        .map(|id| {
            if chosen.contains(&id) {
                next.next()
            } else {
                Some(id)
            }
        })
        .collect()
}

/// The write that makes the robot clean the chosen rooms in the order in which they were chosen.
/// A robot with a saved room order follows that order, whatever order a cleaning command lists. A map
/// without one belongs to a robot that chooses the order by itself, and nothing is written to it.
pub fn room_order(map: &Map, chosen: &[u32]) -> anyhow::Result<Option<(Command, VerifyEdit)>> {
    let Some(order) = order_for(map, chosen) else {
        return Ok(None);
    };
    let edit = Edit::CleaningOrder(order);
    let payload = mapedit::build(map, &edit)?;
    Ok(Some((
        Command::Action {
            id: ActionId::new(6, 2),
            input: vec![payload.action_in()],
        },
        VerifyEdit::Applied(edit),
    )))
}

fn edit_is_present(map: &Map, edit: &Edit) -> bool {
    let rect_matches =
        |areas: &[Rect], target: &Rect| areas.iter().any(|rect| rect.to_quad() == target.to_quad());
    match edit {
        Edit::RenameRoom { id, name } => {
            map.rooms.get(id).and_then(|room| room.name.as_deref()) == Some(name)
        }
        Edit::AddNoGo(rect) => rect_matches(&map.restrictions.no_go, rect),
        Edit::AddNoMop(rect) => rect_matches(&map.restrictions.no_mop, rect),
        Edit::AddWall(line) => {
            let [x0, y0, x1, y1] = line.to_quad();
            map.restrictions.virtual_walls.iter().any(|wall| {
                let quad = wall.to_quad();
                quad == [x0, y0, x1, y1] || quad == [x1, y1, x0, y0]
            })
        }
        Edit::CleaningOrder(order) => visible_order(map) == *order,
        _ => false,
    }
}

pub async fn verify_edit(robot: &Robot, id: i64, edit: &VerifyEdit) -> anyhow::Result<bool> {
    if let VerifyEdit::Profiles(expected) = edit {
        let (_, frame) = super::read_active_current(robot, id).await?;
        let Some(frame) = frame else {
            return Ok(false);
        };
        if frame
            .trailer
            .curid
            .as_ref()
            .is_some_and(|value| value.value != id)
        {
            return Ok(false);
        }
        let Some(actual) = frame.trailer.cleanset else {
            return Ok(false);
        };
        return Ok(expected.iter().all(|(id, want)| {
            actual.value.get(id).is_some_and(|value| {
                value.len() == want.len()
                    && value
                        .iter()
                        .zip(want)
                        .enumerate()
                        .all(|(i, (a, b))| i == 3 || a == b)
            })
        }));
    }
    let saved = robot.saved_maps().await?;
    let map = saved
        .by_id(id)
        .ok_or_else(|| anyhow::anyhow!("map missing after edit"))?;
    let frame = Frame::decode(&map.envelope, None, None)?;
    let map = Map::from_frame(&frame, map_version(robot), true)?;
    Ok(match edit {
        VerifyEdit::Layer { carpets, expected } => {
            layers::matches(&map, &frame, *carpets, expected)
        }
        VerifyEdit::Furniture(expected) => {
            frame.trailer.funiture_info.is_some() && furniture_revision(&map) == *expected
        }
        VerifyEdit::Applied(edit) => edit_is_present(&map, edit),
        VerifyEdit::Removed(kind, expected) => kind.shapes(&map) == *expected,
        VerifyEdit::Topology {
            count,
            samples,
            merged,
        } => {
            map.rooms.values().filter(|room| !room.hidden).count() == *count
                && map
                    .room_at(samples[0])
                    .zip(map.room_at(samples[1]))
                    .is_some_and(|(a, b)| (a == b) == *merged)
        }
        VerifyEdit::Profiles(_) => unreachable!(),
    })
}

#[cfg(test)]
mod tests {
    use super::super::map_revision;
    use super::*;
    use dreame_map::{
        Trailer,
        header::{FrameType, Header, Pose},
    };

    fn map_with_order(order: &serde_json::Value, hidden: &[u32]) -> Map {
        let rooms: serde_json::Map<_, _> = (1..=4)
            .map(|id| (id.to_string(), json!({"type": 0})))
            .collect();
        Map::from_frame(
            &Frame {
                header: Header {
                    map_id: 1,
                    frame_id: 0,
                    frame_type: FrameType::I,
                    robot: Pose::new(0, 0, 0),
                    charger: Pose::new(0, 0, 0),
                    grid_size: 50,
                    width: 4,
                    height: 1,
                    left: 25,
                    top: 25,
                },
                pixels: vec![1, 2, 3, 4],
                aes: None,
                trailer: Trailer::from_value(
                    json!({"seg_inf": rooms, "cleanareaorder": order, "delsr": hidden}),
                )
                .unwrap(),
            },
            2,
            true,
        )
        .unwrap()
    }

    #[test]
    fn layer_edits_keep_other_entries_and_fence_stale_revisions() {
        use layers::{Layer, LayerChange};
        let map = Map::from_frame(
            &Frame {
                header: Header {
                    map_id: 1,
                    frame_id: 0,
                    frame_type: FrameType::I,
                    robot: Pose::new(0, 0, 0),
                    charger: Pose::new(0, 0, 0),
                    grid_size: 50,
                    width: 20,
                    height: 20,
                    left: 25,
                    top: 25,
                },
                pixels: vec![1; 400],
                aes: None,
                trailer: Trailer::from_value(
                    json!({"seg_inf":{"1":{"type":0}},"vw":{"rect":[[50,50,200,200,0]],"vendorSetting":9,"addcpt":[[500,500,200,200,1,1,7],[250,250,400,400,2,0,7,90]]},"vws":{"vwsl":[[100,100,300,300,4]],"vendorSetting":7}}),
                )
                .unwrap(),
            },
            2,
            true,
        )
        .unwrap();

        let rev = layer_revision(&map);
        let remove = LayerChange::Remove {
            layer: Layer::SavedCarpet,
            index: 0,
        };
        assert!(remove.prepare(&map, None, "stale").is_err());
        let (_, VerifyEdit::Layer { expected, .. }) = remove.prepare(&map, None, &rev).unwrap()
        else {
            panic!()
        };
        assert_eq!(expected["cpt"]["addcpt"].as_array().unwrap().len(), 1);
        assert_eq!(expected["cpt"]["addcpt"][0][5], 1);
        for layer in [
            Layer::Thresholds,
            Layer::ImpassableThresholds,
            Layer::Ramps,
            Layer::SavedCarpet,
            Layer::IgnoredCarpet,
        ] {
            let add = LayerChange::Add {
                layer,
                points: [450., 450., 800., 800.],
                angle: (layer == Layer::Ramps).then_some(90),
            };
            let (_, VerifyEdit::Layer { expected, carpets }) =
                add.prepare(&map, None, &rev).unwrap()
            else {
                panic!()
            };
            if carpets {
                assert_eq!(expected["cpt"]["addcpt"][1][7], 90)
            } else {
                assert_eq!(expected["vws"]["vendorSetting"], 7);
                assert_eq!(expected["vws"]["vwsl"][0][4], 4)
            }
        }
    }
    #[test]
    fn furniture_writes_preserve_unrelated_entries_and_reject_stale_or_outside_placements() {
        let mut map = Map::from_frame(
            &Frame {
                header: Header {
                    map_id: 1,
                    frame_id: 0,
                    frame_type: FrameType::I,
                    robot: Pose::new(0, 0, 0),
                    charger: Pose::new(0, 0, 0),
                    grid_size: 50,
                    width: 20,
                    height: 20,
                    left: 25,
                    top: 25,
                },
                pixels: vec![1; 400],
                aes: None,
                trailer: Trailer::from_value(
                    json!({"seg_inf":{"1":{"type":0}},"vw":{"rect":[[50,50,200,200,0]],"vendorSetting":9}}),
                )
                .unwrap(),
            },
            2,
            true,
        )
        .unwrap();

        let mut existing = mapedit::new_furniture(7, Point::new(200., 200.), 200., 200.);
        existing.stored.fields[5] = 42.;
        map.furniture.push(existing);
        let before = furniture_revision(&map);
        let item = Placement {
            kind: 9,
            center: [500., 500.],
            width: 400,
            height: 600,
            angle: 180,
        };
        let (add, expected) = FurnitureChange::Add { item: item.clone() }
            .prepare(&map, &before)
            .unwrap();
        let payload = mapedit::build(&map, &add).unwrap().to_json();
        let rows: Value = serde_json::from_str(&payload).unwrap();
        let entries = &rows["mapfurniture_v2"];
        assert_eq!(entries[0][5], 42);
        assert_eq!(entries[1][1], 9);
        assert_eq!(entries[1][2], 1);
        assert_eq!(entries[1][9], 180.0);
        let Edit::AddFurniture(new) = add else {
            panic!()
        };
        map.furniture.push(*new);
        assert_eq!(furniture_revision(&map), expected);
        let change = FurnitureChange::Update {
            index: 1,
            item: Placement {
                angle: 270,
                width: 600,
                height: 400,
                ..item.clone()
            },
        };
        assert!(change.prepare(&map, &before).is_err());
        let (update, _) = change.prepare(&map, &expected).unwrap();
        let updated: Value =
            serde_json::from_str(&mapedit::build(&map, &update).unwrap().to_json()).unwrap();
        assert_eq!(updated["mapfurniture_v2"][0], entries[0]);
        assert_eq!(updated["mapfurniture_v2"][1][9], 270.0);
        assert!(
            FurnitureChange::Add {
                item: Placement {
                    center: [0., 0.],
                    ..item
                }
            }
            .prepare(&map, &expected)
            .is_err()
        );
    }

    #[test]
    fn furniture_is_indexed_against_the_entire_saved_list() {
        let mut map = map_with_order(&json!([]), &[]);
        let item = mapedit::new_furniture(9, Point::new(50., 30.), 20., 20.);
        map.furniture = vec![item.clone(), item];
        let revision = furniture_revision(&map);
        let remove = FurnitureChange::Remove { index: 1 };
        let (action, expected) = remove.prepare(&map, &revision).unwrap();
        assert!(matches!(action, Edit::RemoveFurniture(1)));
        assert!(
            FurnitureChange::Remove { index: 2 }
                .prepare(&map, &revision)
                .is_err()
        );
        map.furniture.pop();
        assert_eq!(expected, furniture_revision(&map));
        assert!(remove.prepare(&map, &revision).is_err());
        map.furniture[0].angle = 90.;
        assert_ne!(expected, furniture_revision(&map));
    }

    #[test]
    fn chosen_rooms_trade_only_the_places_that_they_already_have() {
        let map = map_with_order(&json!([{"4":1},{"2":2},{"1":3},{"3":4}]), &[]);
        assert_eq!(order_for(&map, &[1, 4]), Some(vec![1, 2, 4, 3]));
        assert_eq!(order_for(&map, &[3, 1, 2, 4]), Some(vec![3, 1, 2, 4]));
        assert_eq!(order_for(&map, &[4, 1]), None);
        assert_eq!(order_for(&map, &[1]), None);
        // A room that the robot has not placed yet comes last, and a hidden one has no place.
        let map = map_with_order(&json!([{"4":1},{"2":2},{"1":3}]), &[2]);
        assert_eq!(order_for(&map, &[1, 4]), Some(vec![1, 4, 3]));
        assert_eq!(order_for(&map, &[3, 4]), Some(vec![3, 1, 4]));
        // A robot without a saved order is not given one.
        assert_eq!(order_for(&map_with_order(&json!([]), &[]), &[2, 1]), None);
    }

    #[test]
    fn the_order_of_the_rooms_is_read_back_and_is_not_a_change_of_the_map() {
        let before = map_with_order(&json!([{"4":1},{"2":2},{"1":3},{"3":4}]), &[]);
        let (_, VerifyEdit::Applied(edit)) = room_order(&before, &[1, 4]).unwrap().unwrap() else {
            panic!("an order is an edit that can be read back");
        };
        let after = map_with_order(&json!([{"1":1},{"2":2},{"4":3},{"3":4}]), &[]);
        assert!(!edit_is_present(&before, &edit));
        assert!(edit_is_present(&after, &edit));
        assert_eq!(map_revision(&before), map_revision(&after));
    }

    #[test]
    fn restrictions_preserve_existing_vendor_fields_and_change_the_revision() {
        let map = Map::from_frame(
            &Frame {
                header: Header {
                    map_id: 1,
                    frame_id: 0,
                    frame_type: FrameType::I,
                    robot: Pose::new(0, 0, 0),
                    charger: Pose::new(0, 0, 0),
                    grid_size: 50,
                    width: 20,
                    height: 20,
                    left: 25,
                    top: 25,
                },
                pixels: vec![1; 400],
                aes: None,
                trailer: Trailer::from_value(
                    json!({"vw":{"rect":[[50,50,200,200,0]],"vendorSetting":9}}),
                )
                .unwrap(),
            },
            2,
            true,
        )
        .unwrap();
        let new_area = MapEdit::NoMop {
            bounds: [650.0, 650.0, 400.0, 400.0],
        }
        .normalized(&map)
        .unwrap();
        let command = mapedit::build(&map, &new_area).unwrap();
        assert_eq!(command.value()["vw"]["mop"], json!([[400, 400, 650, 650]]));
        assert_eq!(
            command.value()["vw"]["rect"],
            json!([[50, 50, 200, 200, 0]])
        );
        assert_eq!(command.value()["vw"]["vendorSetting"], 9);
        assert!(!edit_is_present(&map, &new_area));
        let mut after = map.clone();
        after
            .restrictions
            .no_mop
            .push(Rect::new(400., 400., 650., 650.));
        assert!(edit_is_present(&after, &new_area));
        assert_ne!(map_revision(&map), map_revision(&after));
        assert!(
            MapEdit::NoGo {
                bounds: [-10., 0., 200., 200.]
            }
            .normalized(&map)
            .is_err()
        );
    }
}
