//! The robot's own camera, behind the code that its owner set in Dreamehome: photos on request here,
//! live video in `video.rs`.
//!
//! The robot sends every photo to its account in the Dreame cloud, encrypted. The album is that
//! list, so it is the same on every computer. Nothing is stored here and nothing is deleted there.
mod cloud;
pub(super) mod video;

use crate::activity::{self, Level};
use crate::command_api::IssueError;
use crate::fault::Intact;
use crate::{Api, App, Bridge, robot_context, timestamp};
use axum::Json;
use axum::extract::{Path, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use cloud::Access;
pub(super) use cloud::Photo;
use dreame::CloudRobot;
use dreame_cloud::DeviceInfo;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::Mutex;
use tokio::time::{Duration, Instant};
use uuid::Uuid;

/// The model on which the photo command was proven.
const MODEL: &str = "dreame.vacuum.r2253w";
/// An open camera that took no photo for so long asks for its code again.
const IDLE: Duration = Duration::from_secs(10 * 60);
/// A photo never arrived sooner than 5.7 seconds after its command.
const FIRST_LOOK: Duration = Duration::from_secs(4);
const LOOK_EVERY: Duration = Duration::from_millis(500);
const PHOTO_WITHIN: Duration = Duration::from_secs(30);
const SPACE_NEEDED: u64 = 4 * 1024 * 1024;
const ALBUM_LIMIT: usize = 1000;

pub(super) fn supported(device: &DeviceInfo) -> bool {
    device.model == MODEL
}

/// The camera of one robot, as one page opened it. Another page needs the code for itself.
#[derive(Default)]
pub(super) struct Camera {
    session: tokio::sync::Mutex<Option<Session>>,
    /// The newest photo, which the page asks for right after it was taken.
    newest: Mutex<Option<(Uuid, Vec<u8>)>>,
    pub(super) video: video::Video,
}

impl Camera {
    pub(super) fn poisoned(&self) -> bool {
        let Self {
            session: _,
            newest,
            video,
        } = self;
        newest.is_poisoned() || video.poisoned()
    }
}

struct Session {
    id: Uuid,
    epoch: u64,
    used: Instant,
    page: usize,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Request {
    Open { code: Option<String> },
    Photo { session: Uuid },
    Video { code: Option<String> },
    VideoKey { key: String },
    Talk { session: Uuid },
    TalkEnd { session: Uuid },
}

fn refused(status: StatusCode, reason: &'static str) -> IssueError {
    IssueError(status, Some(reason))
}

pub(super) async fn command(
    State(app): State<App>,
    Json(request): Json<Request>,
) -> Result<Json<Value>, IssueError> {
    // Opening, photos and the start of a video wait for nobody. A conversation belongs to the video that runs.
    let camera = || {
        let session = app.camera.session.try_lock();
        session.map_err(|_| refused(StatusCode::CONFLICT, "cameraBusy"))
    };
    match request {
        Request::Open { code } => open(&app, &mut *camera()?, code.as_deref()).await,
        Request::Photo { session: id } => {
            let mut session = camera()?;
            let current = session
                .as_mut()
                .filter(|current| current.id == id && current.used.elapsed() < IDLE)
                .ok_or_else(|| refused(StatusCode::CONFLICT, "cameraClosed"))?;
            photo(&app, current).await
        }
        Request::Video { code } => {
            let _camera = camera()?;
            video::start(&app, code.as_deref()).await
        }
        Request::VideoKey { key } => {
            let _camera = camera()?;
            video::save_key(&app, &key).await
        }
        Request::Talk { session } => video::talk(&app, session).await,
        Request::TalkEnd { session } => Ok(video::end_talk(&app, session)),
    }
}

fn closed(state: &'static str) -> Json<Value> {
    activity::record(Level::Info, "camera-open", state, None);
    Json(json!({ "state": state }))
}

/// Opens the camera for one session. The answer tells the page why it stayed closed.
async fn unlock(
    link: &CloudRobot,
    id: Uuid,
    code: Option<&str>,
) -> Result<Option<Json<Value>>, IssueError> {
    if code.is_some_and(|code| code.len() != 4 || !code.bytes().all(|b| b.is_ascii_digit())) {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    // The robot locks its camera after a few wrong codes, so each code is sent once.
    let mut access = cloud::access(link, id)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if let (Access::CodeNeeded { .. }, Some(code)) = (&access, code) {
        access = cloud::verify(link, id, code)
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
    }
    Ok(Some(match access {
        Access::Open => return Ok(None),
        Access::Locked => closed("locked"),
        Access::NoCode => closed("noCode"),
        Access::CodeNeeded { .. } if code.is_none() => closed("codeNeeded"),
        Access::CodeNeeded { tries_left } => {
            activity::record(Level::Warn, "camera-open", "codeRefused", None);
            Json(json!({ "state": "codeRefused", "triesLeft": tries_left }))
        }
    }))
}

async fn open(
    app: &Bridge,
    session: &mut Option<Session>,
    code: Option<&str>,
) -> Result<Json<Value>, IssueError> {
    let (robot, epoch) = robot_context(app)?;
    let link = robot.cloud_link();
    if !supported(&link.device) {
        return Err(StatusCode::NOT_FOUND.into());
    }
    let storage = cloud::storage(link).await;
    if storage.is_some_and(|(used, total)| total.saturating_sub(used) < SPACE_NEEDED) {
        return Ok(closed("full"));
    }
    let id = Uuid::new_v4();
    if let Some(answer) = unlock(link, id, code).await? {
        return Ok(answer);
    }
    let photos = cloud::photos(link, cloud::WHOLE_LIST)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT.into());
    }
    *session = Some(Session {
        id,
        epoch,
        used: Instant::now(),
        page: cloud::page_with_newest(&photos),
    });
    Ok(Json(json!({ "state": "open", "session": id })))
}

async fn photo(app: &Bridge, session: &mut Session) -> Result<Json<Value>, IssueError> {
    let (robot, epoch) = robot_context(app)?;
    if session.epoch != epoch {
        return Err(refused(StatusCode::CONFLICT, "cameraClosed"));
    }
    let link = robot.cloud_link();
    let started = Instant::now();
    let taken_at = timestamp();
    // The list is read while the robot still takes the photo, so whatever it holds is older.
    let (reply, before) = tokio::join!(
        cloud::take_photo(link, session.id),
        cloud::photos(link, session.page)
    );
    // The robot often carries out a command whose answer was lost, so only a refusal counts.
    if let Some(code) = reply.ok().filter(|code| *code != 0) {
        activity::record(Level::Warn, "camera-photo", &format!("robot{code}"), None);
        return Err(refused(StatusCode::UNPROCESSABLE_ENTITY, "photoRefused"));
    }
    let before: HashSet<String> = before
        .map_err(|_| refused(StatusCode::BAD_GATEWAY, "photoMissing"))?
        .into_iter()
        .map(|photo| photo.id)
        .collect();
    session.used = Instant::now();
    let mut look = FIRST_LOOK;
    let (photo, jpeg) = loop {
        tokio::time::sleep_until(started + look).await;
        let listed = cloud::photos(link, session.page).await.unwrap_or_default();
        if let Some(photo) = listed.into_iter().find(|photo| !before.contains(&photo.id)) {
            // The record can appear before its file is complete.
            if let Ok(jpeg) = cloud::download(link, &photo).await {
                break (photo, jpeg);
            }
        }
        look = started.elapsed() + LOOK_EVERY;
        if look > PHOTO_WITHIN {
            return Err(refused(StatusCode::GATEWAY_TIMEOUT, "photoMissing"));
        }
    };
    let mut live = app.live.write().intact();
    if live.epoch != epoch {
        return Err(StatusCode::CONFLICT.into());
    }
    let id = public_id(app, epoch, &photo);
    live.camera_photos.insert(id, photo);
    *app.camera.newest.lock().intact() = Some((id, jpeg));
    Ok(Json(json!({ "id": id, "takenAt": taken_at })))
}

/// The account cookie is shared by all robots, so a photo is named for this view of this robot.
fn public_id(app: &Bridge, epoch: u64, photo: &Photo) -> Uuid {
    Uuid::new_v5(&app.runtime_generation(epoch), photo.id.as_bytes())
}

pub(super) async fn album(State(app): State<App>) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    let link = robot.cloud_link();
    if !supported(&link.device) {
        return Err(StatusCode::NOT_FOUND);
    }
    let (photos, storage) =
        tokio::join!(cloud::photos(link, cloud::WHOLE_LIST), cloud::storage(link));
    let mut photos = photos.map_err(|_| StatusCode::BAD_GATEWAY)?;
    photos.sort_by_key(|photo| std::cmp::Reverse(photo.taken_at));
    photos.truncate(ALBUM_LIMIT);
    let mut live = app.live.write().intact();
    if live.epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    let items: Vec<_> = photos
        .into_iter()
        .map(|photo| {
            let id = public_id(&app, epoch, &photo);
            let item = json!({ "id": id, "takenAt": photo.taken_at });
            live.camera_photos.insert(id, photo);
            item
        })
        .collect();
    let storage = storage.map(|(used, total)| json!({ "used": used, "total": total }));
    Ok(Json(json!({ "photos": items, "storage": storage })))
}

pub(super) async fn picture(
    State(app): State<App>,
    Path(id): Path<Uuid>,
) -> Result<Response, StatusCode> {
    let (robot, epoch) = robot_context(&app)?;
    let photo = {
        let live = app.live.read().intact();
        live.camera_photos
            .get(&id)
            .filter(|_| live.epoch == epoch)
            .cloned()
            .ok_or(StatusCode::NOT_FOUND)?
    };
    let newest = app.camera.newest.lock().intact().clone();
    let jpeg = match newest.filter(|(newest, _)| *newest == id) {
        Some((_, jpeg)) => jpeg,
        None => cloud::download(robot.cloud_link(), &photo)
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?,
    };
    if app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    Ok((
        [
            (header::CONTENT_TYPE, "image/jpeg"),
            (header::CACHE_CONTROL, "private, no-store"),
        ],
        jpeg,
    )
        .into_response())
}

#[cfg(test)]
mod tests;
