mod edits;
mod live;
mod projection;

pub use edits::{CheckEdit, MapEdit, VerifyEdit, prepare_edit, room_profiles, verify_edit};
pub use live::LiveMap;
pub(crate) use live::active_zones;
pub(super) use live::dock_pose;
pub(super) use projection::pose;
pub use projection::{coverage, geometry, listing, path_svg};

use dreame::Robot;
use dreame::mapedit::{self, MapAccess};
use dreame::maplist::SavedMaps;
use dreame_map::model::CarpetShape;
use dreame_map::{Frame, Map};
use serde_json::json;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::time::{Duration, Instant};

pub struct Floor {
    pub id: i64,
    pub name: String,
    pub map: Map,
}

pub struct Floors {
    pub active: Option<i64>,
    pub navigation: Option<i64>,
    pub entries: Vec<Floor>,
    pub current: Option<LiveFrame>,
}

pub(super) struct LiveFrame {
    pub frame: Frame,
    // A cached pointer can refer to an older position even when read today.
    pub requested_at: Option<Instant>,
}

impl LiveFrame {
    pub fn cached(frame: Frame) -> Self {
        Self {
            frame,
            requested_at: None,
        }
    }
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

pub async fn historical_map(
    robot: &Robot,
    job: &dreame::history::Job,
) -> anyhow::Result<Option<Map>> {
    let version = map_version(robot);
    let link = robot.cloud_link();
    if version == mapedit::MAP_VERSION {
        return dreame::history::job_map(link, job).await;
    }
    let Some(object) = &job.record.log_object else {
        return Ok(None);
    };
    let text = dreame::cloud::download_object(&link.client, &link.device, &object.object).await?;
    let frame = Frame::decode(&text, object.key.as_deref(), None)?;
    Ok(Some(Map::from_frame(&frame, version, false)?))
}

pub(super) async fn live_frame(robot: &Robot) -> anyhow::Result<Frame> {
    let link = robot.cloud_link();
    let pointer = link.live_pointer().await?;
    Ok(Frame::decode(
        &link.live_envelope(&pointer).await?,
        None,
        None,
    )?)
}

pub(super) async fn refresh_live_frame(robot: &Robot) -> anyhow::Result<LiveFrame> {
    // The map request reads the full live frame, including work done before
    // this client opened. It does not start or change a cleaning task.
    let at = Instant::now();
    let command = dreame_model::commands::request_map_with(json!({
        "req_type": 1, "frame_type": "I", "force_type": 1
    }));
    if let Ok(result) = robot.send(&command).await
        && result["code"].as_i64() == Some(0)
        && let Some(output) = result["out"].as_array()
    {
        let field = |id| {
            output.iter().find_map(|entry| {
                (entry["piid"].as_i64() == Some(id))
                    .then(|| entry["value"].as_str())
                    .flatten()
                    .filter(|text| !text.trim().is_empty())
            })
        };
        let legacy = field(13);
        let object = field(3).or_else(|| legacy.and_then(|text| text.strip_prefix("1,")));
        let inline = field(1).or_else(|| legacy.and_then(|text| text.strip_prefix("0,")));
        if let Some(text) = inline
            && let Ok(frame) = Frame::decode(text, None, None)
        {
            return Ok(LiveFrame {
                frame,
                requested_at: Some(at),
            });
        }
        if let Some(pointer) = object
            && let Ok(text) = robot.cloud_link().live_envelope(pointer).await
            && let Ok(frame) = Frame::decode(&text, None, None)
        {
            return Ok(LiveFrame {
                frame,
                requested_at: Some(at),
            });
        }
    }
    live_frame(robot).await.map(LiveFrame::cached)
}

// The raw saved catalog matters: a second undecodable floor must not turn
// a multi-floor home into a single-floor home. Explicit IDs take precedence,
// including unknown IDs (never silently replace them with a saved floor).
fn navigation_floor_id(
    reported: Option<i64>,
    saved_current: Option<i64>,
    saved_ids: &[i64],
    live_available: bool,
    temporary: bool,
) -> Option<i64> {
    if temporary || (!live_available && saved_ids.len() != 1) {
        return None;
    }
    let candidate = reported.or(saved_current).or(match saved_ids {
        [only] => Some(*only),
        _ => None,
    })?;
    saved_ids.contains(&candidate).then_some(candidate)
}

pub(super) fn temporary_map(frame: &Frame) -> bool {
    frame.trailer.fsm.is_none() && matches!(frame.trailer.suw, Some(5 | 6))
}

fn unusable_live_map(frame: &Frame) -> bool {
    temporary_map(frame) || frame.trailer.iscleanlog == Some(true)
}

fn active_floor_id(saved: &SavedMaps, frame: &Frame) -> Option<i64> {
    if unusable_live_map(frame) {
        return None;
    }
    // current_map() in the vendor library substitutes the first map for a
    // missing or invalid curr_id. That is suitable for display, not dispatch.
    let explicit = frame
        .trailer
        .curid
        .as_ref()
        .map(|id| id.value)
        .or(saved.current);
    let id = explicit.or_else(|| match saved.maps.as_slice() {
        [only] if frame.trailer.ris == Some(2) => Some(only.map_id),
        _ => None,
    })?;
    saved.by_id(id).map(|entry| entry.map_id)
}

async fn resolve_live_frame(
    robot: &Robot,
    saved: &SavedMaps,
    live: Option<Frame>,
    request_full: bool,
    force_full: bool,
) -> Option<LiveFrame> {
    if request_full
        && !saved.maps.is_empty()
        && (force_full
            || live
                .as_ref()
                .and_then(|frame| active_floor_id(saved, frame))
                .is_none())
        && let Ok(Ok(frame)) =
            tokio::time::timeout(Duration::from_secs(8), refresh_live_frame(robot)).await
    {
        return Some(frame);
    }
    live.map(LiveFrame::cached)
}

pub async fn read_floors(robot: &Robot) -> anyhow::Result<Floors> {
    read_floors_with_refresh(robot, false, false).await
}

pub(super) async fn read_floors_with_refresh(
    robot: &Robot,
    request_full: bool,
    force_full: bool,
) -> anyhow::Result<Floors> {
    let (saved, live) = tokio::join!(
        robot.saved_maps(),
        tokio::time::timeout(Duration::from_secs(5), live_frame(robot))
    );
    let saved = saved?;
    let live = resolve_live_frame(
        robot,
        &saved,
        live.ok().and_then(Result::ok),
        request_full,
        force_full,
    )
    .await;
    let reported = live
        .as_ref()
        .and_then(|f| f.frame.trailer.curid.as_ref().map(|id| id.value));
    let saved_current = saved.current;
    let raw_ids: Vec<_> = saved.maps.iter().map(|map| map.map_id).collect();
    let mut active = live
        .as_ref()
        .and_then(|frame| active_floor_id(&saved, &frame.frame));
    let mut navigation = navigation_floor_id(
        reported,
        saved_current,
        &raw_ids,
        live.is_some(),
        live.as_ref()
            .is_some_and(|read| unusable_live_map(&read.frame)),
    );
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
    if !entries.iter().any(|map| Some(map.id) == navigation) {
        navigation = None;
    }
    Ok(Floors {
        active,
        navigation,
        entries,
        current: live,
    })
}

/// Read the active floor and room settings together immediately before a targeted command.
pub async fn read_target(robot: &Robot, id: i64, revision: &str) -> anyhow::Result<Map> {
    let (mut map, live) = read_active(robot, id, revision).await?;
    attach_profiles(&mut map, &live);
    Ok(map)
}

/// Read saved geometry, room profiles and live restriction evidence together.
/// The freshly fetched saved map is the restriction source (as for map-edit
/// verification). An explicitly contradictory live group always blocks native cleaning.
pub(crate) async fn read_exclusion_target(
    robot: &Robot,
    id: i64,
    revision: &str,
) -> anyhow::Result<(Map, bool)> {
    let (mut map, live) = read_active(robot, id, revision).await?;
    let restrictions_verified = map.stored_vw.is_some()
        && live
            .trailer
            .vw
            .as_ref()
            .is_none_or(|walls| map.stored_vw.as_ref() == Some(walls));
    attach_profiles(&mut map, &live);
    Ok((map, restrictions_verified))
}

/// Point navigation uses saved world coordinates, not the live robot pose
/// or room cleaning profiles. Re-read the complete catalog at dispatch, even
/// if the UI already has the map. An unavailable live frame is not a reason
/// to reject a uniquely identified saved map; contradictory IDs still reject.
pub async fn read_navigation_target(robot: &Robot, id: i64, revision: &str) -> anyhow::Result<Map> {
    let (saved, live) = tokio::join!(
        robot.saved_maps(),
        tokio::time::timeout(std::time::Duration::from_secs(5), live_frame(robot))
    );
    let saved = saved?;
    let live = live.ok().and_then(Result::ok);
    let raw_ids: Vec<_> = saved.maps.iter().map(|map| map.map_id).collect();
    let reported = live
        .as_ref()
        .and_then(|frame| frame.trailer.curid.as_ref().map(|v| v.value));
    let active = navigation_floor_id(
        reported,
        saved.current,
        &raw_ids,
        live.is_some(),
        live.as_ref().is_some_and(unusable_live_map),
    );
    anyhow::ensure!(active == Some(id), "navigation map is not identified");
    let entry = saved
        .by_id(id)
        .ok_or_else(|| anyhow::anyhow!("map missing"))?;
    let frame = Frame::decode(&entry.envelope, None, None)?;
    let mut map = Map::from_frame(&frame, map_version(robot), true)?;
    map.rotation = entry.angle;
    anyhow::ensure!(map_revision(&map) == revision, "map changed");
    Ok(map)
}

fn attach_profiles(map: &mut Map, live: &Frame) {
    if let Some(settings) = &live.trailer.cleanset {
        for room in map.rooms.values_mut() {
            if let Some(values) = settings.value.get(&room.id) {
                room.settings = Some(values.clone());
            }
        }
    }
}

async fn read_active(robot: &Robot, id: i64, revision: &str) -> anyhow::Result<(Map, Frame)> {
    let (map, live) = read_active_current_impl(robot, id, false).await?;
    anyhow::ensure!(map_revision(&map) == revision, "map changed");
    Ok((map, live))
}

pub(crate) async fn read_active_current(robot: &Robot, id: i64) -> anyhow::Result<(Map, Frame)> {
    read_active_current_impl(robot, id, true).await
}

async fn read_active_current_impl(
    robot: &Robot,
    id: i64,
    strict: bool,
) -> anyhow::Result<(Map, Frame)> {
    let (saved, live) = tokio::join!(
        robot.saved_maps(),
        tokio::time::timeout(Duration::from_secs(5), live_frame(robot))
    );
    let saved = saved?;
    let live = resolve_live_frame(robot, &saved, live.ok().and_then(Result::ok), true, false)
        .await
        .ok_or_else(|| anyhow::anyhow!("live map unavailable"))?
        .frame;
    anyhow::ensure!(
        active_floor_id(&saved, &live) == Some(id),
        "map is not active"
    );
    let entry = saved
        .by_id(id)
        .ok_or_else(|| anyhow::anyhow!("map missing"))?;
    let frame = Frame::decode(&entry.envelope, None, None)?;
    if strict {
        anyhow::ensure!(
            !frame
                .trailer
                .unparsed
                .iter()
                .any(|key| key == "vw" || key == "vws")
                && !live
                    .trailer
                    .unparsed
                    .iter()
                    .any(|key| key == "vw" || key == "vws"),
            "unreadable map restrictions"
        );
    }
    let mut map = Map::from_frame(&frame, map_version(robot), true)?;
    map.rotation = entry.angle;
    Ok((map, live))
}

pub(crate) fn map_revision(map: &Map) -> String {
    let mut hash = DefaultHasher::new();
    (
        map.grid.width,
        map.grid.height,
        map.grid.left,
        map.grid.top,
        map.grid.grid_size,
    )
        .hash(&mut hash);
    map.map_id.hash(&mut hash);
    map.rotation.hash(&mut hash);
    for pixel in &map.grid.pixels {
        pixel.class.code().hash(&mut hash);
        pixel.carpet.hash(&mut hash);
    }
    for room in map.rooms.values() {
        (
            room.id,
            room.hidden,
            &room.name,
            room.room_type,
            room.index,
            room.order,
            &room.neighbours,
        )
            .hash(&mut hash);
    }
    for rect in &map.restrictions.no_go {
        rect.to_quad().hash(&mut hash);
    }
    for rect in &map.restrictions.no_mop {
        rect.to_quad().hash(&mut hash);
    }
    for line in &map.restrictions.virtual_walls {
        line.to_quad().hash(&mut hash);
    }
    if let Some(walls) = &map.stored_vw {
        serde_json::to_string(walls).ok().hash(&mut hash);
    }
    for area in &map.carpet_areas {
        if let CarpetShape::Rect(rect) = &area.shape {
            rect.to_quad().hash(&mut hash);
        }
    }
    if let Some(dock) = map.dock {
        (dock.x.to_bits(), dock.y.to_bits(), dock.angle.to_bits()).hash(&mut hash);
    }
    format!("{:016x}", hash.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use dreame::maplist::SavedMap;
    use dreame_map::trailer::Trailer;

    #[test]
    fn active_map_requires_a_current_live_frame_and_does_not_guess_a_floor() {
        let saved_map = |map_id| SavedMap {
            map_id,
            name: String::new(),
            angle: 0,
            envelope: String::new(),
        };
        let mut saved = SavedMaps {
            current: None,
            maps: vec![saved_map(5)],
        };
        let frame = |trailer| Frame {
            header: Default::default(),
            pixels: vec![],
            trailer: Trailer::from_value(trailer).unwrap(),
            aes: None,
        };
        assert_eq!(active_floor_id(&saved, &frame(json!({}))), None);
        assert_eq!(active_floor_id(&saved, &frame(json!({"ris": 2}))), Some(5));
        assert_eq!(
            active_floor_id(&saved, &frame(json!({"curid": 6, "ris": 2}))),
            None
        );
        assert_eq!(
            active_floor_id(&saved, &frame(json!({"curid": 5, "suw": 6}))),
            None
        );
        assert_eq!(
            active_floor_id(&saved, &frame(json!({"curid": 5, "iscleanlog": true}))),
            None
        );
        assert_eq!(
            active_floor_id(&saved, &frame(json!({"curid": 5}))),
            Some(5)
        );
        saved.maps.push(saved_map(6));
        assert_eq!(active_floor_id(&saved, &frame(json!({"ris": 2}))), None);
        saved.current = Some(5);
        assert_eq!(active_floor_id(&saved, &frame(json!({}))), Some(5));
        assert_eq!(
            active_floor_id(&saved, &frame(json!({"curid": 6}))),
            Some(6)
        );
        saved.current = Some(7);
        assert_eq!(active_floor_id(&saved, &frame(json!({}))), None);
    }

    #[test]
    fn point_navigation_resolves_only_an_unambiguous_raw_catalog() {
        assert_eq!(navigation_floor_id(None, None, &[5], true, false), Some(5));
        assert_eq!(navigation_floor_id(None, None, &[5], false, false), Some(5));
        assert_eq!(
            navigation_floor_id(None, Some(5), &[5, 6], false, false),
            None
        );
        assert_eq!(navigation_floor_id(None, None, &[5, 6], true, false), None);
        assert_eq!(navigation_floor_id(None, None, &[], true, false), None);
        assert_eq!(navigation_floor_id(Some(6), None, &[5], true, false), None);
        assert_eq!(navigation_floor_id(None, Some(6), &[5], true, false), None);
        assert_eq!(
            navigation_floor_id(Some(6), Some(5), &[5, 6], true, false),
            Some(6)
        );
        assert_eq!(
            navigation_floor_id(None, Some(5), &[5, 6], true, false),
            Some(5)
        );
        assert_eq!(navigation_floor_id(None, None, &[5], true, true), None);
        assert_eq!(
            navigation_floor_id(Some(5), Some(5), &[5], true, true),
            None
        );
    }
}
