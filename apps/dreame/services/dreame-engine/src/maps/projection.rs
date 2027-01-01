use super::{Floor, Floors, map_revision, overlay_revision};
use dreame_map::grid::PixelClass;
use dreame_map::model::{CarpetShape, Furniture, Rect, WorldPose};
use dreame_map::path::{Path, PathMode};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fmt::Write;

pub(crate) fn pose(p: WorldPose) -> Value {
    json!({ "x": p.x, "y": p.y, "angle": p.angle })
}

pub(super) fn coordinates(rect: Rect) -> [f64; 4] {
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
        "overlayRevision": overlay_revision(&floor.map),
    })).collect()
}

// Saved floor dimensions already describe the footprint along the map axes.
// The heading turns the drawing inside it, not the measured footprint again.
fn furniture_pose(item: &Furniture) -> Option<Value> {
    let (width, height) = (item.width * item.scale, item.height * item.scale);
    let center = [item.center.x, item.center.y];
    if width <= 0.
        || height <= 0.
        || ![width, height, center[0], center[1], item.angle]
            .iter()
            .all(|n| n.is_finite())
    {
        return None;
    }
    Some(json!({ "kind": item.kind, "center": center, "width": width,
        "height": height, "angle": item.angle }))
}

#[test]
fn saved_furniture_keeps_the_map_axes_and_heading_separate() {
    use dreame_map::model::Point;
    for (kind, width, height, angle) in [(6, 800., 1500., 90.), (1, 2000., 1000., 270.)] {
        let mut item = Furniture {
            id: 1,
            kind,
            segment: 1,
            width,
            height,
            angle,
            scale: 1.,
            center: Point::new(-120., 30.),
            edit_type: 0,
            modified: 0,
            stored: Default::default(),
        };
        assert_eq!(
            furniture_pose(&item),
            Some(json!({
                "kind": kind, "center": [-120.,30.], "width":width, "height":height, "angle":angle
            }))
        );
        item.width = 0.;
        assert!(furniture_pose(&item).is_none());
        item.width = width;
        item.angle = f64::NAN;
        assert!(furniture_pose(&item).is_none());
    }
}

pub fn geometry(floor: Floor) -> Value {
    let name = name(&floor);
    let map = floor.map;
    let grid = &map.grid;
    let tf = grid.transform();
    let mut paths = BTreeMap::<u32, String>::new();
    let mut carpets = Vec::new();
    let mut content = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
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
            content[0] = content[0].min(left);
            content[1] = content[1].min(bottom);
            content[2] = content[2].max(left + width);
            content[3] = content[3].max(bottom + height);
            let path = paths.entry(id).or_default();
            let _ = write!(path, "M{left} {bottom}h{width}v{height}h{}Z", -width);
            if pixel.carpet {
                carpets.push([left, bottom, left + width, bottom + height]);
            }
        }
    }
    let mut saved_carpet = Vec::new();
    let mut ellipses = Vec::new();
    for area in &map.carpet_areas {
        if let CarpetShape::Rect(rect) = &area.shape {
            saved_carpet.push(coordinates(*rect));
            carpets.push(coordinates(*rect));
        } else if let CarpetShape::Ellipse {
            center,
            size: (w, h),
        } = &area.shape
        {
            let tuple = [center.x, center.y, *w, *h];
            if tuple.iter().all(|v| v.is_finite()) && *w > 0. && *h > 0. {
                ellipses.push(tuple);
            }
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
            "nameIndex": room.index, "center": [center.x, center.y], "order": room.order,
            "neighbours": map.rooms.values().filter(|other| other.id != room.id && !other.hidden
                && map.are_neighbours(room.id, other.id)).map(|other| other.id).collect::<Vec<_>>() }),
            )
        })
        .collect();
    let no_go: Vec<_> = map
        .restrictions
        .no_go
        .iter()
        .copied()
        .map(coordinates)
        .collect();
    let no_mop: Vec<_> = map
        .restrictions
        .no_mop
        .iter()
        .copied()
        .map(coordinates)
        .collect();
    let mut output = json!({
        "id": floor.id.to_string(), "name": name, "rotation": map.rotation,
        "revision": map_revision(&map), "overlayRevision": overlay_revision(&map), "bounds": tf.bounds(), "rooms": rooms,
        "gridSize": tf.grid_size,
        "contentBounds": content.iter().all(|n| n.is_finite()).then_some(content),
        "shapes": paths.into_iter().map(|(id, d)| json!({"id":id,"d":d})).collect::<Vec<_>>(),
        "carpetEllipses":ellipses,"savedCarpet": saved_carpet, "ignoredCarpet": map.ignored_carpet.iter().copied().map(coordinates).collect::<Vec<_>>(),
        "carpet": carpets, "noGo": no_go, "noMop": no_mop,
        "walls": map.restrictions.virtual_walls.iter().map(|line| [line.a.x, line.a.y, line.b.x, line.b.y]).collect::<Vec<_>>(),
        "thresholds": map.restrictions.thresholds.iter().map(|line| [line.a.x, line.a.y, line.b.x, line.b.y]).collect::<Vec<_>>(),
        "impassableThresholds": map.restrictions.impassable_thresholds.iter().map(|line| [line.a.x, line.a.y, line.b.x, line.b.y]).collect::<Vec<_>>(),
        "ramps": map.restrictions.ramps.iter().filter_map(|ramp| {
            let bounds = coordinates(ramp.rect);
            (bounds.iter().all(|value| value.is_finite()) && bounds[0] < bounds[2] && bounds[1] < bounds[3])
                .then(|| json!({ "bounds": bounds, "angle": ramp.angle }))
        }).collect::<Vec<_>>(),
        "furnitureItems": map.furniture.iter().filter_map(furniture_pose).collect::<Vec<_>>(),
        "dock": map.dock.map(pose), "savedRobot": map.robot.map(pose),
    });
    output["layerRevision"] = json!(super::edits::layer_revision(&map));
    if floor.furniture_layer
        && map
            .furniture
            .iter()
            .all(|item| furniture_pose(item).is_some())
    {
        output["furnitureRevision"] = json!(super::edits::furniture_revision(&map));
    }
    output
}

#[derive(Default, serde::Serialize)]
pub struct Coverage {
    sweep: String,
    mop: String,
}

pub fn coverage(path: &Path) -> Coverage {
    let mut result = Coverage::default();
    for stroke in path
        .strokes()
        .into_iter()
        .filter(|stroke| stroke.len() >= 2)
    {
        let mut svg = String::new();
        for (index, point) in stroke.iter().enumerate() {
            let tag = if index == 0 { 'M' } else { 'L' };
            let _ = write!(svg, "{tag}{} {}", point.x, point.y);
        }
        match stroke[0].mode {
            PathMode::Sweep => result.sweep.push_str(&svg),
            PathMode::Mop => result.mop.push_str(&svg),
            PathMode::SweepAndMop => {
                result.sweep.push_str(&svg);
                result.mop.push_str(&svg);
            }
        }
    }
    result
}

/// The type of the newest stroke the robot drew.
pub(super) fn newest_mode(path: &Path) -> Option<PathMode> {
    let strokes = path.strokes();
    let stroke = strokes.iter().rfind(|stroke| stroke.len() >= 2)?;
    Some(stroke[0].mode)
}

pub fn activity(path: &Path) -> Option<&'static str> {
    Some(match newest_mode(path)? {
        PathMode::Sweep => "sweep",
        PathMode::Mop => "mop",
        PathMode::SweepAndMop => "both",
    })
}

pub fn path_svg(path: &dreame_map::path::Path) -> String {
    let mut data = String::new();
    for point in &path.points {
        let tag = if point.connected && !data.is_empty() {
            'L'
        } else {
            'M'
        };
        let _ = write!(data, "{tag}{} {}", point.x, point.y);
    }
    data
}
