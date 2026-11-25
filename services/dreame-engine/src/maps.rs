use dreame::Robot;
use dreame::mapedit::MapAccess;
use dreame_map::grid::PixelClass;
use dreame_map::model::{CarpetShape, Rect, WorldPose};
use dreame_map::{Frame, Map};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fmt::Write;
use std::hash::{DefaultHasher, Hash, Hasher};

pub struct Floor {
    pub id: i64,
    pub name: String,
    pub map: Map,
}

pub struct Floors {
    pub active: Option<i64>,
    pub entries: Vec<Floor>,
    pub current: Option<Map>,
}

pub fn map_version(robot: &Robot) -> u8 {
    if robot
        .capabilities()
        .is_some_and(|caps| caps.has_flag("MAP_V2"))
    {
        3
    } else {
        dreame::mapedit::MAP_VERSION
    }
}

async fn live_frame(robot: &Robot) -> anyhow::Result<Frame> {
    let link = robot.cloud_link();
    let pointer = link.live_pointer().await?;
    Ok(Frame::decode(
        &link.live_envelope(&pointer).await?,
        None,
        None,
    )?)
}

pub async fn read_floors(robot: &Robot) -> anyhow::Result<Floors> {
    let (saved, live) = tokio::join!(robot.saved_maps(), live_frame(robot));
    let saved = saved?;
    let live = live.ok();
    let mut active = live
        .as_ref()
        .and_then(|f| f.trailer.curid.as_ref().map(|id| id.value))
        .or_else(|| saved.current_map().map(|map| map.map_id));
    let version = map_version(robot);
    let entries: Vec<_> = saved
        .maps
        .into_iter()
        .filter_map(|entry| {
            let frame = Frame::decode(&entry.envelope, None, None).ok()?;
            let mut map = Map::from_frame(&frame, version, true).ok()?;
            map.rotation = entry.angle;
            Some(Floor {
                id: entry.map_id,
                name: entry.name,
                map,
            })
        })
        .collect();
    if !entries.iter().any(|map| Some(map.id) == active) {
        active = None;
    }
    let current = live.and_then(|frame| Map::from_frame(&frame, version, false).ok());
    Ok(Floors {
        active,
        entries,
        current,
    })
}

/// Read the active floor and room settings together immediately before a targeted command.
pub async fn read_target(robot: &Robot, id: i64, revision: &str) -> anyhow::Result<Map> {
    let (saved, live) = tokio::try_join!(robot.saved_maps(), live_frame(robot))?;
    let active = live
        .trailer
        .curid
        .as_ref()
        .map(|v| v.value)
        .or_else(|| saved.current_map().map(|map| map.map_id));
    anyhow::ensure!(active == Some(id), "map is not active");
    let frame = Frame::decode(
        &saved
            .by_id(id)
            .ok_or_else(|| anyhow::anyhow!("map missing"))?
            .envelope,
        None,
        None,
    )?;
    let mut map = Map::from_frame(&frame, map_version(robot), true)?;
    anyhow::ensure!(map_revision(&map) == revision, "map changed");
    if let Some(settings) = &live.trailer.cleanset {
        for room in map.rooms.values_mut() {
            if let Some(values) = settings.value.get(&room.id) {
                room.settings = Some(values.clone());
            }
        }
    }
    Ok(map)
}

pub fn map_revision(map: &Map) -> String {
    let mut hash = DefaultHasher::new();
    (
        map.grid.width,
        map.grid.height,
        map.grid.left,
        map.grid.top,
        map.grid.grid_size,
    )
        .hash(&mut hash);
    for pixel in &map.grid.pixels {
        pixel.class.code().hash(&mut hash);
        pixel.carpet.hash(&mut hash);
    }
    for room in map.rooms.values() {
        (room.id, room.hidden).hash(&mut hash);
    }
    for rect in &map.restrictions.no_go {
        rect.to_quad().hash(&mut hash);
    }
    format!("{:016x}", hash.finish())
}

fn pose(p: WorldPose) -> Value {
    json!({ "x": p.x, "y": p.y, "angle": p.angle })
}

fn coordinates(rect: Rect) -> [f64; 4] {
    [rect.x0, rect.y0, rect.x1, rect.y1]
}

fn name(floor: &Floor) -> String {
    if floor.name.trim().is_empty() {
        format!("#{}", floor.id)
    } else {
        floor.name.clone()
    }
}

pub fn listing(floors: &Floors) -> Vec<Value> {
    floors.entries.iter().map(|floor| json!({
        "id": floor.id.to_string(), "name": name(floor), "revision": map_revision(&floor.map),
    })).collect()
}

pub fn geometry(floor: Floor) -> Value {
    let name = name(&floor);
    let map = floor.map;
    let grid = &map.grid;
    let tf = grid.transform();
    let mut paths = BTreeMap::<u32, String>::new();
    let mut carpets = Vec::new();
    for y in 0..grid.height {
        let mut x = 0;
        while x < grid.width {
            let start = x;
            let pixel = grid.get(x, y);
            x += 1;
            while x < grid.width && grid.get(x, y) == pixel {
                x += 1;
            }
            let id = match pixel.class {
                PixelClass::Floor(id) => u32::from(id),
                PixelClass::Outside | PixelClass::HiddenWall(_) => continue,
                _ => 0,
            };
            let (left, bottom) = tf.grid_to_world(start as f64, y as f64);
            let width = (x - start) as f64 * tf.grid_size;
            let height = tf.grid_size;
            let path = paths.entry(id).or_default();
            let _ = write!(path, "M{left} {bottom}h{width}v{height}h{}Z", -width);
            if pixel.carpet {
                carpets.push([left, bottom, left + width, bottom + height]);
            }
        }
    }
    for area in &map.carpet_areas {
        if let CarpetShape::Rect(rect) = &area.shape {
            carpets.push(coordinates(*rect));
        }
    }
    let labels = map.label_points();
    let rooms: Vec<_> = map
        .rooms
        .values()
        .filter_map(|room| {
            if room.hidden {
                return None;
            }
            let center = labels.get(&room.id)?;
            Some(
                json!({ "id": room.id, "name": room.display_name(), "type": room.room_type,
            "nameIndex": room.index, "center": [center.x, center.y], "order": room.order }),
            )
        })
        .collect();
    let mut no_go: Vec<_> = map
        .restrictions
        .no_go
        .iter()
        .copied()
        .map(coordinates)
        .collect();
    no_go.extend(map.restrictions.no_mop.iter().copied().map(coordinates));
    json!({
        "id": floor.id.to_string(), "name": name, "rotation": map.rotation,
        "revision": map_revision(&map), "bounds": tf.bounds(), "rooms": rooms,
        "shapes": paths.into_iter().map(|(id, d)| json!({"id":id,"d":d})).collect::<Vec<_>>(),
        "carpet": carpets, "noGo": no_go,
        "walls": map.restrictions.virtual_walls.iter().map(|line| [line.a.x, line.a.y, line.b.x, line.b.y]).collect::<Vec<_>>(),
        "dock": map.dock.map(pose), "savedRobot": map.robot.map(pose),
    })
}

pub fn live(
    id: i64,
    robot: Option<WorldPose>,
    path: &dreame_map::path::Path,
    rooms: &[u32],
) -> Value {
    let mut data = String::new();
    for point in &path.points {
        let tag = if point.connected && !data.is_empty() {
            'L'
        } else {
            'M'
        };
        let _ = write!(data, "{tag}{} {}", point.x, point.y);
    }
    json!({ "id": id.to_string(), "robot": robot.map(pose), "path": data, "activeRooms": rooms })
}
