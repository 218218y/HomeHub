mod covered;
mod edits;
mod live;
mod projection;

pub use covered::RoomFloor;
pub use edits::{
    CheckEdit, MapEdit, VerifyEdit, prepare_edit, room_order, room_profiles, verify_edit,
};
pub use live::LiveMap;
pub(super) use live::dock_pose;
pub(crate) use live::{active_zones, keep_strokes};
pub(super) use projection::pose;
pub use projection::{coverage, geometry, listing, path_svg};

use dreame::Robot;
use dreame::mapedit::{self, MapAccess};
use dreame::maplist::SavedMaps;
use dreame_cloud::{PropId, RawValue};
use dreame_map::model::CarpetShape;
use dreame_map::{Frame, Map};
use dreame_model::Status;
use dreame_model::enums::TaskStatus;
use serde_json::json;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::time::{Duration, Instant};

pub struct Floor {
    pub id: i64,
    pub name: String,
    pub map: Map,
    pub furniture_layer: bool,
}

pub struct Floors {
    pub active: Option<i64>,
    pub authority: Option<FloorAuthority>,
    pub navigation: Option<i64>,
    pub entries: Vec<Floor>,
    pub current: Option<LiveFrame>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FloorAuthority {
    LiveFrame,
    SavedCatalogue,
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

fn catalogue_floor_id(saved: &SavedMaps, frame: Option<&Frame>, idle: bool) -> Option<i64> {
    // A cleaning-log frame describes the previous run. It provides no live
    // position, restrictions or room settings. An actual temporary map or a
    // contradictory current frame must never be resolved from the catalogue.
    if !idle || frame.is_some_and(|frame| frame.trailer.iscleanlog != Some(true)) {
        return None;
    }
    let current = saved.current.filter(|id| *id > 0)?;
    (saved
        .maps
        .iter()
        .filter(|map| map.map_id == current)
        .count()
        == 1)
        .then_some(current)
}

fn catalogue_idle(status: &Status) -> bool {
    status.task_status.and_then(|task| task.known()) == Some(TaskStatus::Completed)
        && status.charging.and_then(|value| value.known()).is_some()
        && matches!(
            status.raw.get(&PropId::new(4, 17)),
            Some(RawValue::Bool(false) | RawValue::Int(0))
        )
}

async fn direct_saved_maps(robot: &Robot) -> anyhow::Result<SavedMaps> {
    let link = robot.cloud_link();
    let id = PropId::new(6, 8);
    let replies = link.client.get_properties(&link.device, &[id]).await?;
    let mut matching = replies.into_iter().filter(|reply| reply.id == id);
    let reply = matching
        .next()
        .ok_or_else(|| anyhow::anyhow!("map catalogue pointer absent"))?;
    anyhow::ensure!(
        matching.next().is_none() && reply.code == 0,
        "map catalogue pointer unverified"
    );
    let pointer = match reply
        .value
        .ok_or_else(|| anyhow::anyhow!("map catalogue value absent"))?
        .to_json()
    {
        serde_json::Value::String(text) => text,
        value => value.to_string(),
    };
    dreame::cloud::saved_maps(&link.client, &link.device, &pointer).await
}

struct FloorRead {
    saved: SavedMaps,
    live: Option<LiveFrame>,
    active: Option<i64>,
    authority: Option<FloorAuthority>,
}

async fn read_floor_evidence(
    robot: &Robot,
    request_full: bool,
    force_full: bool,
) -> anyhow::Result<FloorRead> {
    let (saved, live) = tokio::join!(
        robot.saved_maps(),
        tokio::time::timeout(Duration::from_secs(5), live_frame(robot))
    );
    let (mut saved, direct_initial) = match saved {
        Ok(saved) => (saved, false),
        Err(_) => (direct_saved_maps(robot).await?, true),
    };
    let mut live = resolve_live_frame(
        robot,
        &saved,
        live.ok().and_then(Result::ok),
        request_full,
        force_full,
    )
    .await;
    let mut active = live
        .as_ref()
        .and_then(|entry| active_floor_id(&saved, &entry.frame));
    let mut authority = active.map(|_| FloorAuthority::LiveFrame);
    if active.is_none()
        && live
            .as_ref()
            .is_none_or(|entry| entry.frame.trailer.iscleanlog == Some(true))
    {
        // L20 may return its last cleaning log even from an explicit I-frame
        // request while docked. Obtain 6.8 from the device, not its cached
        // object pointer. Confirm the physical task is idle after the map read.
        let direct = if direct_initial {
            Some(saved.clone())
        } else {
            tokio::time::timeout(Duration::from_secs(7), direct_saved_maps(robot))
                .await
                .ok()
                .and_then(Result::ok)
        };
        if let Some(direct) = direct {
            let idle = crate::commands::recovered_map_observation(robot)
                .await
                .is_ok_and(|status| catalogue_idle(&status));
            active = catalogue_floor_id(&direct, live.as_ref().map(|read| &read.frame), idle);
            authority = active.map(|_| FloorAuthority::SavedCatalogue);
            saved = direct;
        }
        if active.is_none()
            && request_full
            && !force_full
            && live
                .as_ref()
                .is_some_and(|entry| entry.frame.trailer.iscleanlog == Some(true))
            && let Ok(Ok(refreshed)) =
                tokio::time::timeout(Duration::from_secs(8), refresh_live_frame(robot)).await
        {
            active = active_floor_id(&saved, &refreshed.frame);
            authority = active.map(|_| FloorAuthority::LiveFrame);
            live = Some(refreshed);
        }
    }
    Ok(FloorRead {
        saved,
        live,
        active,
        authority,
    })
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
            || (live
                .as_ref()
                .is_none_or(|frame| frame.trailer.iscleanlog != Some(true))
                && live
                    .as_ref()
                    .and_then(|frame| active_floor_id(saved, frame))
                    .is_none()))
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
    let FloorRead {
        saved,
        live,
        mut active,
        mut authority,
    } = read_floor_evidence(robot, request_full, force_full).await?;
    let reported = live
        .as_ref()
        .and_then(|f| f.frame.trailer.curid.as_ref().map(|id| id.value));
    let saved_current = saved.current;
    let raw_ids: Vec<_> = saved.maps.iter().map(|map| map.map_id).collect();
    let mut navigation = active.or_else(|| {
        navigation_floor_id(
            reported,
            saved_current,
            &raw_ids,
            live.is_some(),
            live.as_ref()
                .is_some_and(|read| unusable_live_map(&read.frame)),
        )
    });
    let version = map_version(robot);
    let entries: Vec<_> = saved
        .maps
        .into_iter()
        .filter_map(|entry| {
            let frame = Frame::decode(&entry.envelope, None, None).ok()?;
            let mut map = Map::from_frame(&frame, version, true).ok()?;
            map.rotation = entry.angle;
            Some(Floor {
                furniture_layer: frame.trailer.funiture_info.is_some(),
                id: entry.map_id,
                name: entry.name,
                map,
            })
        })
        .collect();
    if !entries.iter().any(|map| Some(map.id) == active) {
        active = None;
        authority = None;
    }
    if !entries.iter().any(|map| Some(map.id) == navigation) {
        navigation = None;
    }
    Ok(Floors {
        active,
        authority,
        navigation,
        entries,
        current: live.filter(|read| !unusable_live_map(&read.frame)),
    })
}

/// Read the active floor and room settings together immediately before a targeted command.
pub async fn read_target(robot: &Robot, id: i64, revision: &str) -> anyhow::Result<Map> {
    let (mut map, live) = read_active(robot, id, revision).await?;
    if let Some(live) = live.as_ref() {
        attach_profiles(&mut map, live);
    }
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
    let (mut map, live) = read_active_current_impl(robot, id, true, false).await?;
    anyhow::ensure!(map_revision(&map) == revision, "map changed");
    let restrictions_verified = map.stored_vw.is_some()
        && live
            .as_ref()
            .and_then(|frame| frame.trailer.vw.as_ref())
            .is_none_or(|walls| map.stored_vw.as_ref() == Some(walls));
    if let Some(live) = live.as_ref() {
        attach_profiles(&mut map, live);
    }
    Ok((map, restrictions_verified))
}

/// Point navigation uses saved world coordinates, not the live robot pose
/// or room cleaning profiles. Re-read the complete catalog at dispatch, even
/// if the UI already has the map. An unavailable live frame is not a reason
/// to reject a uniquely identified saved map; contradictory IDs still reject.
pub async fn read_navigation_target(robot: &Robot, id: i64, revision: &str) -> anyhow::Result<Map> {
    let FloorRead {
        saved,
        live,
        active,
        ..
    } = read_floor_evidence(robot, false, false).await?;
    let live = live.map(|read| read.frame);
    let raw_ids: Vec<_> = saved.maps.iter().map(|map| map.map_id).collect();
    let reported = live
        .as_ref()
        .and_then(|frame| frame.trailer.curid.as_ref().map(|v| v.value));
    let active = active.or_else(|| {
        navigation_floor_id(
            reported,
            saved.current,
            &raw_ids,
            live.is_some(),
            live.as_ref().is_some_and(unusable_live_map),
        )
    });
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

async fn read_active(
    robot: &Robot,
    id: i64,
    revision: &str,
) -> anyhow::Result<(Map, Option<Frame>)> {
    let (map, live) = read_active_current_impl(robot, id, false, false).await?;
    anyhow::ensure!(map_revision(&map) == revision, "map changed");
    Ok((map, live))
}

pub(crate) async fn read_active_current(
    robot: &Robot,
    id: i64,
) -> anyhow::Result<(Map, Option<Frame>)> {
    read_active_current_impl(robot, id, true, false).await
}

async fn read_active_current_impl(
    robot: &Robot,
    id: i64,
    strict: bool,
    furniture: bool,
) -> anyhow::Result<(Map, Option<Frame>)> {
    let FloorRead {
        saved,
        live,
        active,
        authority,
    } = read_floor_evidence(robot, true, false).await?;
    anyhow::ensure!(active == Some(id), "map is not active");
    let live = live
        .filter(|_| authority == Some(FloorAuthority::LiveFrame))
        .map(|read| read.frame);
    let entry = saved
        .by_id(id)
        .ok_or_else(|| anyhow::anyhow!("map missing"))?;
    let frame = Frame::decode(&entry.envelope, None, None)?;
    if furniture {
        anyhow::ensure!(
            frame.trailer.funiture_info.is_some(),
            "missing saved furniture layer"
        );
    }
    if strict {
        anyhow::ensure!(
            !frame
                .trailer
                .unparsed
                .iter()
                .any(|key| key == "vw" || key == "vws")
                && live.as_ref().is_none_or(|live| !live
                    .trailer
                    .unparsed
                    .iter()
                    .any(|key| key == "vw" || key == "vws")),
            "unreadable map restrictions"
        );
    }
    let mut map = Map::from_frame(&frame, map_version(robot), true)?;
    map.rotation = entry.angle;
    Ok((map, live))
}

/// Names one version of the shape and the names of a map. The cleaning order of the rooms is not part of
/// it: starting to clean chosen rooms writes that order, and changes nothing that a person sees.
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

// Display layers have a separate cache revision. In particular, moving a
// furniture marker must not invalidate a saved plan or recovery record.
fn overlay_revision(map: &Map) -> String {
    let mut hash = DefaultHasher::new();
    for area in &map.carpet_areas {
        if let CarpetShape::Ellipse {
            center,
            size: (w, h),
        } = &area.shape
        {
            "ellipse".hash(&mut hash);
            [center.x, center.y, *w, *h]
                .map(f64::to_bits)
                .hash(&mut hash);
        }
    }
    for (layer, lines) in [
        ("thresholds", &map.restrictions.thresholds),
        (
            "impassableThresholds",
            &map.restrictions.impassable_thresholds,
        ),
    ] {
        if !lines.is_empty() {
            layer.hash(&mut hash);
            lines.len().hash(&mut hash);
            for line in lines {
                line.to_quad().hash(&mut hash);
            }
        }
    }
    if !map.ignored_carpet.is_empty() {
        "ignoredCarpet".hash(&mut hash);
        for rect in &map.ignored_carpet {
            rect.to_quad().hash(&mut hash);
        }
    }
    if !map.restrictions.ramps.is_empty() {
        "ramps".hash(&mut hash);
        for ramp in &map.restrictions.ramps {
            (ramp.rect.to_quad(), ramp.angle).hash(&mut hash);
        }
    }
    if !map.furniture.is_empty() {
        "furnitureItems".hash(&mut hash);
        edits::furniture_revision(map).hash(&mut hash);
    }
    format!("{:016x}", hash.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use dreame::maplist::SavedMap;
    use dreame_map::trailer::Trailer;

    #[tokio::test]
    #[ignore = "requires an authorized robot; reads its saved catalogue only"]
    async fn hardware_saved_furniture() -> anyhow::Result<()> {
        let data = std::env::var_os("DREAME_MAP_QUALIFICATION_DATA")
            .ok_or_else(|| anyhow::anyhow!("qualification data directory required"))?;
        let model = std::env::var("DREAME_MAP_QUALIFICATION_MODEL")?;
        let (_, robot) = crate::account::qualification_robot(std::path::Path::new(&data), &model)
            .await
            .map_err(|_| anyhow::anyhow!("selected robot unavailable"))?;
        let saved = robot
            .saved_maps()
            .await
            .map_err(|_| anyhow::anyhow!("no saved catalogue"))?;
        for floor in saved.maps {
            let frame = Frame::decode(&floor.envelope, None, None)?;
            let map = Map::from_frame(&frame, map_version(&robot), true)?;
            let count = map.furniture.len();
            let output = geometry(Floor {
                furniture_layer: frame.trailer.funiture_info.is_some(),
                id: floor.map_id,
                name: String::new(),
                map,
            });
            let items = output["furnitureItems"]
                .as_array()
                .expect("furniture layer");
            assert_eq!(items.len(), count);
            println!("saved furniture: {} items", items.len());
            assert!(items.iter().all(|item| item["kind"].is_i64()
                && item["width"].as_f64().is_some_and(|w| w > 0.)
                && item["height"].as_f64().is_some_and(|h| h > 0.)
                && item["angle"].is_number()));
        }
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires an authorized real robot; reads map metadata and requests a full map without movement"]
    async fn hardware_map_identity() -> anyhow::Result<()> {
        let directory = std::env::var_os("DREAME_MAP_QUALIFICATION_DATA")
            .ok_or_else(|| anyhow::anyhow!("qualification data directory required"))?;
        let model = std::env::var("DREAME_MAP_QUALIFICATION_MODEL")?;
        let (device, robot) =
            crate::account::qualification_robot(std::path::Path::new(&directory), &model)
                .await
                .map_err(|_| anyhow::anyhow!("selected robot unavailable"))?;
        let saved = robot
            .saved_maps()
            .await
            .map_err(|_| anyhow::anyhow!("saved catalogue unavailable"))?;
        println!(
            "{}",
            json!({"savedIds": saved.ids(), "savedCurrent": saved.current})
        );
        let link = robot.cloud_link();
        let property = dreame_cloud::PropId::new(6, 8);
        if let Ok(replies) = link.client.get_properties(&link.device, &[property]).await {
            for reply in replies.into_iter().filter(|entry| entry.id == property) {
                println!(
                    "direct catalogue code={}, hasValue={}",
                    reply.code,
                    reply.value.is_some()
                );
                if let Some(value) = reply.value {
                    let pointer = match value.to_json() {
                        serde_json::Value::String(text) => text,
                        other => other.to_string(),
                    };
                    if let Ok(direct) =
                        dreame::cloud::saved_maps(&link.client, &link.device, &pointer).await
                    {
                        println!(
                            "{}",
                            json!({"directSavedIds":direct.ids(),"directSavedCurrent":direct.current,
                            "matchesCached":direct==saved})
                        );
                    }
                }
            }
        }
        let properties = [
            dreame_cloud::PropId::new(2, 1),
            dreame_cloud::PropId::new(3, 2),
            dreame_cloud::PropId::new(4, 7),
            dreame_cloud::PropId::new(4, 25),
        ];
        if let Ok(status) = crate::commands::fresh(&robot, &properties).await {
            println!(
                "direct status: {}",
                json!({"phase":crate::commands::phase(&status),
                "task":status.task_status.map(|v| v.code()),"charging":status.charging.map(|v| v.code())})
            );
        }
        let describe = |frame: &Frame| {
            let trailer = &frame.trailer;
            let embedded = trailer.decode_rism().and_then(Result::ok);
            json!({
                "headerMap": frame.header.map_id, "frameType": format!("{:?}", frame.header.frame_type),
                "frameId": frame.header.frame_id, "current": trailer.curid.as_ref().map(|id| id.value),
                "fsm": trailer.fsm, "ris": trailer.ris, "risp": trailer.risp, "suw": trailer.suw,
                "restore": trailer.rpur, "recovery": trailer.us, "cleanLog": trailer.iscleanlog,
                "embeddedSaved": embedded.as_ref().map(|f| f.header.map_id),
                "wallData": trailer.vw.is_some(), "roomSettings": trailer.cleanset.is_some(),
                "currentUnparsed": trailer.unparsed.iter().any(|key| key == "curid"),
                "restrictionsUnparsed": trailer.unparsed.iter().any(|key| key == "vw" || key == "vws"),
                "resolved": active_floor_id(&saved, frame),
            })
        };
        match live_frame(&robot).await {
            Ok(frame) => println!("cached: {}", describe(&frame)),
            Err(_) => println!("cached: unavailable"),
        }
        match refresh_live_frame(&robot).await {
            Ok(read) => println!(
                "refresh: {}",
                json!({"direct":read.requested_at.is_some(),"frame":describe(&read.frame)})
            ),
            Err(_) => println!("refresh: unavailable"),
        }
        let floors = read_floors_with_refresh(&robot, true, false).await?;
        println!(
            "{}",
            json!({"projectedActive":floors.active,"authority":floors.authority,
            "hasLiveFrame":floors.current.is_some()})
        );
        if let Some(floor) = floors
            .entries
            .iter()
            .find(|floor| Some(floor.id) == floors.active)
        {
            let (map, verified) =
                read_exclusion_target(&robot, floor.id, &map_revision(&floor.map)).await?;
            println!(
                "{}",
                json!({"targetVerified":verified,"roomCount":map.rooms.len(),
                "roomsWithStoredSettings":map.rooms.values().filter(|room| room.settings.is_some()).count()})
            );
            let path = std::path::Path::new(&directory)
                .join("living-kitchen")
                .join(device.to_string())
                .join(format!("{}.plans.json", floor.id));
            if path.exists() {
                let plans: Vec<crate::living_kitchen::Saved> =
                    serde_json::from_slice(&std::fs::read(path)?)?;
                println!(
                    "saved areas: {}, geometrically valid: {}",
                    plans.len(),
                    plans
                        .iter()
                        .filter(
                            |plan| crate::living_kitchen::zone_rooms(&map, &plan.calibration)
                                .is_some()
                        )
                        .count()
                );
            }
            if let (Ok(id), Ok(revision)) = (
                std::env::var("DREAME_MAP_QUALIFICATION_SHORTCUT_ID"),
                std::env::var("DREAME_MAP_QUALIFICATION_SHORTCUT_REVISION"),
            ) {
                let begin = std::time::Instant::now();
                crate::native_shortcuts::prepare_start(
                    &robot,
                    id.parse()?,
                    floor.id,
                    &map_revision(&floor.map),
                    &revision,
                    None,
                )
                .await?;
                println!(
                    "native shortcut definition and map prepared in {:?} (not sent)",
                    begin.elapsed()
                );
                let ready = crate::commands::shortcut_qualification_ready(&robot).await?;
                println!(
                    "native shortcut motion readiness: {ready}, total {:?}",
                    begin.elapsed()
                );
                anyhow::ensure!(ready, "native shortcut motion readiness rejected");
            }
        }
        Ok(())
    }
    #[test]
    fn a_cleaning_log_cannot_supply_live_evidence_but_a_direct_idle_catalogue_can_identify_the_floor()
     {
        let entry = |map_id| SavedMap {
            map_id,
            name: String::new(),
            angle: 0,
            envelope: String::new(),
        };
        let mut catalogue = SavedMaps {
            current: Some(5),
            maps: vec![entry(5), entry(6)],
        };
        let frame = |trailer| Frame {
            header: Default::default(),
            pixels: vec![],
            trailer: Trailer::from_value(trailer).unwrap(),
            aes: None,
        };
        let history = frame(json!({"curid": 6, "iscleanlog": true}));
        assert_eq!(active_floor_id(&catalogue, &history), None);
        assert_eq!(
            catalogue_floor_id(&catalogue, Some(&history), true),
            Some(5)
        );
        assert_eq!(catalogue_floor_id(&catalogue, Some(&history), false), None);
        assert_eq!(catalogue_floor_id(&catalogue, None, true), Some(5));
        let temporary = frame(json!({"curid": 5, "suw": 6}));
        assert_eq!(catalogue_floor_id(&catalogue, Some(&temporary), true), None);
        let contradictory = frame(json!({"curid": 7}));
        assert_eq!(
            catalogue_floor_id(&catalogue, Some(&contradictory), true),
            None
        );
        catalogue.current = None;
        assert_eq!(catalogue_floor_id(&catalogue, Some(&history), true), None);
        catalogue.current = Some(7);
        assert_eq!(catalogue_floor_id(&catalogue, Some(&history), true), None);
        catalogue.current = Some(5);
        catalogue.maps.push(entry(5));
        assert_eq!(catalogue_floor_id(&catalogue, Some(&history), true), None);
    }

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
