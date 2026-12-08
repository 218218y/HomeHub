use dreame::Robot;
use dreame::mapedit::{self, Edit, MapAccess};
use dreame_cloud::ActionId;
use dreame_map::edit::RoomSettings;
use dreame_map::grid::PixelClass;
use dreame_map::header::{FrameType, Pose};
use dreame_map::merge::{MapState, PushOutcome};
use dreame_map::model::{CarpetShape, Line, Point, Rect, WorldPose};
use dreame_map::path::{Path, PathMode};
use dreame_map::{Frame, Map};
use dreame_model::Command;
use serde::Deserialize;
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
    pub navigation: Option<i64>,
    pub entries: Vec<Floor>,
    pub current: Option<Frame>,
}

pub struct LiveMap {
    merged: MapState,
    needs_full_frame: bool,
    rooms: Vec<u32>,
    zones: Vec<[f64; 4]>,
}

impl LiveMap {
    pub fn new(version: u8) -> Self {
        Self {
            merged: MapState::new(version),
            needs_full_frame: true,
            rooms: Vec::new(),
            zones: Vec::new(),
        }
    }

    pub fn needs_full_frame(&self) -> bool {
        self.needs_full_frame || self.merged.path().len() < 2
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
                if let Some(areas) = self.merged.current()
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
            "path": path_svg(trace), "coverage": coverage(trace), "activeRooms": self.rooms,
            "activeZones": self.zones }))
    }
}

// Dreame live-map `da2.areas` entries start with opposite corners in world mm.
// Do not infer a zone from the robot path, map boundaries or saved restrictions.
fn active_zones(data: &Value) -> Vec<[f64; 4]> {
    data.get("areas").and_then(Value::as_array).into_iter().flatten()
        .filter_map(|entry| {
            let coords = entry.as_array()?;
            let [x0, y0, x1, y1] = [coords.first()?.as_f64()?, coords.get(1)?.as_f64()?,
                coords.get(2)?.as_f64()?, coords.get(3)?.as_f64()?];
            (x0 != x1 && y0 != y1 && [x0, y0, x1, y1].iter().all(|n| n.is_finite()))
                .then_some([x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1)])
        }).collect()
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum MapEdit {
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
    Applied(Edit),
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
            Self::Profiles { revision } => {
                let frame = live_frame(robot).await?;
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
            Self::RoomProfile { .. } => {
                anyhow::bail!("room profiles require a live settings frame")
            }
        };
        Ok(edit)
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

pub async fn refresh_live_frame(robot: &Robot) -> anyhow::Result<Frame> {
    // The map request reads the full live frame, including work done before
    // this client opened. It does not start or change a cleaning task.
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
            return Ok(frame);
        }
        if let Some(pointer) = object
            && let Ok(text) = robot.cloud_link().live_envelope(pointer).await
            && let Ok(frame) = Frame::decode(&text, None, None)
        {
            return Ok(frame);
        }
    }
    live_frame(robot).await
}

// The raw saved catalog matters: a second undecodable floor must not turn
// a multi-floor home into a single-floor home. Explicit IDs take precedence,
// including unknown IDs (never silently replace them with a saved floor).
fn navigation_floor_id(reported: Option<i64>, saved_current: Option<i64>,
    saved_ids: &[i64], live_available: bool, temporary: bool) -> Option<i64> {
    if temporary || (!live_available && saved_ids.len() != 1) { return None; }
    let candidate = reported.or(saved_current).or_else(|| match saved_ids {
        [only] => Some(*only),
        _ => None,
    })?;
    saved_ids.contains(&candidate).then_some(candidate)
}

pub(super) fn temporary_map(frame: &Frame) -> bool {
    frame.trailer.fsm.is_none() && matches!(frame.trailer.suw, Some(5 | 6))
}

pub async fn read_floors(robot: &Robot) -> anyhow::Result<Floors> {
    let (saved, live) = tokio::join!(robot.saved_maps(), live_frame(robot));
    let saved = saved?;
    let live = live.ok();
    let reported = live.as_ref().and_then(|f| f.trailer.curid.as_ref().map(|id| id.value));
    let saved_current = saved.current_map().map(|map| map.map_id);
    let raw_ids: Vec<_> = saved.maps.iter().map(|map| map.map_id).collect();
    let mut active = reported.or(saved_current);
    let mut navigation = navigation_floor_id(reported, saved_current, &raw_ids, live.is_some(),
        live.as_ref().is_some_and(temporary_map));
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

/// Point navigation uses saved world coordinates, not the live robot pose
/// or room cleaning profiles. Re-read the complete catalog at dispatch, even
/// if the UI already has the map. An unavailable live frame is not a reason
/// to reject a uniquely identified saved map; contradictory IDs still reject.
pub async fn read_navigation_target(robot: &Robot, id: i64, revision: &str) -> anyhow::Result<Map> {
    let (saved, live) = tokio::join!(robot.saved_maps(),
        tokio::time::timeout(std::time::Duration::from_secs(5), live_frame(robot)));
    let saved = saved?;
    let live = live.ok().and_then(Result::ok);
    let raw_ids: Vec<_> = saved.maps.iter().map(|map| map.map_id).collect();
    let reported = live.as_ref().and_then(|frame| frame.trailer.curid.as_ref().map(|v| v.value));
    let active = navigation_floor_id(reported, saved.current_map().map(|map| map.map_id),
        &raw_ids, live.is_some(), live.as_ref().is_some_and(temporary_map));
    anyhow::ensure!(active == Some(id), "navigation map is not identified");
    let entry = saved.by_id(id).ok_or_else(|| anyhow::anyhow!("map missing"))?;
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
    let (saved, live) = tokio::try_join!(robot.saved_maps(), live_frame(robot))?;
    let active = live
        .trailer
        .curid
        .as_ref()
        .map(|v| v.value)
        .or_else(|| saved.current_map().map(|map| map.map_id));
    anyhow::ensure!(active == Some(id), "map is not active");
    anyhow::ensure!(
        live.trailer.fsm.is_some() || !matches!(live.trailer.suw, Some(5 | 6)),
        "temporary map"
    );
    let entry = saved
        .by_id(id)
        .ok_or_else(|| anyhow::anyhow!("map missing"))?;
    let frame = Frame::decode(&entry.envelope, None, None)?;
    let mut map = Map::from_frame(&frame, map_version(robot), true)?;
    map.rotation = entry.angle;
    anyhow::ensure!(map_revision(&map) == revision, "map changed");
    Ok((map, live))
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
        let effect = (recorded.mop_effect.unwrap() & !15) | route;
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

pub async fn prepare_edit(
    robot: &Robot,
    id: i64,
    revision: &str,
    change: &MapEdit,
) -> anyhow::Result<(Command, VerifyEdit)> {
    let (mut map, live) = read_active(robot, id, revision).await?;
    let (edit, profile_verification) = if let MapEdit::RoomProfile {
        room_id,
        profile_revision,
        values,
    } = change
    {
        anyhow::ensure!(has_matching_profiles(&map, &live), "unknown room profile");
        attach_profiles(&mut map, &live);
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
            live.trailer
                .vw
                .as_ref()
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
        MapEdit::RoomProfile { .. } => profile_verification.unwrap(),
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
        _ => false,
    }
}

pub async fn verify_edit(robot: &Robot, id: i64, edit: &VerifyEdit) -> anyhow::Result<bool> {
    if let VerifyEdit::Profiles(expected) = edit {
        let frame = live_frame(robot).await?;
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
    json!({
        "id": floor.id.to_string(), "name": name, "rotation": map.rotation,
        "revision": map_revision(&map), "bounds": tf.bounds(), "rooms": rooms,
        "gridSize": tf.grid_size,
        "contentBounds": content.iter().all(|n| n.is_finite()).then_some(content),
        "shapes": paths.into_iter().map(|(id, d)| json!({"id":id,"d":d})).collect::<Vec<_>>(),
        "carpet": carpets, "noGo": no_go, "noMop": no_mop,
        "walls": map.restrictions.virtual_walls.iter().map(|line| [line.a.x, line.a.y, line.b.x, line.b.y]).collect::<Vec<_>>(),
        "dock": map.dock.map(pose), "savedRobot": map.robot.map(pose),
    })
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

#[cfg(test)]
mod tests {
    use super::*;
    use dreame_map::Trailer;
    use dreame_map::header::{FrameType, Header, Pose};

    #[test]
    fn point_navigation_resolves_only_an_unambiguous_raw_catalog() {
        assert_eq!(navigation_floor_id(None, None, &[5], true, false), Some(5));
        assert_eq!(navigation_floor_id(None, None, &[5], false, false), Some(5));
        assert_eq!(navigation_floor_id(None, Some(5), &[5, 6], false, false), None);
        assert_eq!(navigation_floor_id(None, None, &[5, 6], true, false), None);
        assert_eq!(navigation_floor_id(None, None, &[], true, false), None);
        assert_eq!(navigation_floor_id(Some(6), None, &[5], true, false), None);
        assert_eq!(navigation_floor_id(None, Some(6), &[5], true, false), None);
        assert_eq!(navigation_floor_id(Some(6), Some(5), &[5, 6], true, false), Some(6));
        assert_eq!(navigation_floor_id(None, Some(5), &[5, 6], true, false), Some(5));
        assert_eq!(navigation_floor_id(None, None, &[5], true, true), None);
        assert_eq!(navigation_floor_id(Some(5), Some(5), &[5], true, true), None);
    }

    #[test]
    fn active_zone_coordinates_are_only_read_from_reported_areas() {
        assert_eq!(active_zones(&json!({"areas":[[30,50,10,20,2], [1,2,3,4], [1,1,1,2], ["bad",0,4,5]]})),
            vec![[10.0,20.0,30.0,50.0], [1.0,2.0,3.0,4.0]]);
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
        assert_eq!(view["activeZones"], json!([[100.0,100.0,200.0,200.0]]));
        assert_eq!(view["coverage"]["mop"], "M0 0L75 50L100 50M0 100L75 150");
        assert_eq!(view["coverage"]["sweep"], "M0 100L75 150M0 200L120 200");
        assert!(!live.push(5, frame(FrameType::I, 42, json!({"curid":5})), true));
        assert!(!live.push(
            5,
            frame(FrameType::P, 44, json!({"curid":6,"tr":"S10,10L25,25"})),
            false
        ));
        assert_eq!(live.view(5).unwrap(), view);

        let mut missing_baseline = LiveMap::new(2);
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
