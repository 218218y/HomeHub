//! Live video from the robot's camera, for one page at a time.
//!
//! The robot sends its picture to a relay of the video service. This module asks the robot to start,
//! reads the relay and passes the pictures on to the page, which decodes them. The robot is told to
//! stop as soon as nobody watches. Nothing is stored. Sound arrives with the picture and is dropped.
mod alibaba;
mod relay;

use super::cloud::{self, OPERATE, PREPARE};
use super::{refused, supported, unlock};
use crate::activity::{self, Level};
use crate::command_api::IssueError;
use crate::fault::Intact;
use crate::{App, Bridge, robot_context, vault};
use alibaba::{AppKey, Failed, Reply, Service};
use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::{Path, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use dreame::{CloudRobot, Robot};
use dreame_cloud::Result as CloudResult;
use dreame_cloud::http::{HttpTransport, ReqwestTransport};
use relay::{Address, Picture, Pictures, Relay, VIDEO};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::{OwnedMutexGuard, mpsc, oneshot, watch};
use tokio::time::{Duration, Instant};
use uuid::Uuid;

const PROFILE: &str = "/dreame-user-iot/iotuserbind/device/info";
const VIDEO_STATE: u32 = 1;
const KEEP_ALIVE: u32 = 6;
const PREPARE_INPUT: u32 = 11;
/// The robot ends its video by itself when it hears nothing for longer.
const KEEP_ALIVE_EVERY: Duration = Duration::from_secs(10);
/// Measured: five to seven seconds from the code to the first picture.
const START_WITHIN: Duration = Duration::from_secs(40);
const PAGE_WITHIN: Duration = Duration::from_secs(10);
/// The longest gap between two pictures was a third of a second.
const PICTURE_WITHIN: Duration = Duration::from_secs(10);
/// How long the account of the video service is used again. Signing in takes four seconds.
const ACCOUNT_FOR: Duration = Duration::from_secs(30 * 60);
/// About a second of video. A page that is further behind goes on from the next whole picture.
const QUEUE: usize = 16;
const STALLED: Duration = Duration::from_secs(15);

/// Kinds of the frames for the page. A picture is 0, or 1 when it does not need the one before it.
const CODEC: u8 = 2;
const END: u8 = 3;

#[derive(Default)]
pub(crate) struct Video {
    account: tokio::sync::Mutex<Option<(String, Instant)>>,
    current: Mutex<Option<Current>>,
    /// Held from the start of a video until the robot was told to stop it.
    running: Arc<tokio::sync::Mutex<()>>,
    http: OnceLock<Arc<dyn HttpTransport>>,
}

struct Current {
    id: Uuid,
    stop: watch::Sender<Option<&'static str>>,
    /// Until the page takes them.
    pictures: Option<mpsc::Receiver<Bytes>>,
}

impl Video {
    pub(super) fn poisoned(&self) -> bool {
        let Self {
            account: _,
            current,
            running: _,
            http: _,
        } = self;
        current.is_poisoned()
    }

    /// Returns when the robot was told to stop. The engine has announced its own stop before.
    pub(crate) async fn drain(&self) {
        let _ = tokio::time::timeout(Duration::from_secs(5), self.running.lock()).await;
    }

    fn http(&self) -> Result<Arc<dyn HttpTransport>, IssueError> {
        if let Some(http) = self.http.get() {
            return Ok(http.clone());
        }
        let http = ReqwestTransport::new(Duration::from_secs(12)).map_err(|_| unavailable())?;
        Ok(self.http.get_or_init(|| Arc::new(http)).clone())
    }

    /// Takes the place of the video that is shown now, and returns when that one ended.
    async fn replace(&self, id: Uuid) -> (watch::Receiver<Option<&'static str>>, Running) {
        let (stop, stopped) = watch::channel(None);
        let next = Current {
            id,
            stop,
            pictures: None,
        };
        if let Some(previous) = self.current.lock().intact().replace(next) {
            previous.stop.send_replace(Some("replaced"));
        }
        (stopped, self.running.clone().lock_owned().await)
    }

    fn with_current<T>(&self, id: Uuid, act: impl FnOnce(&mut Current) -> T) -> Option<T> {
        let mut current = self.current.lock().intact();
        current.as_mut().filter(|now| now.id == id).map(act)
    }
}

type Running = OwnedMutexGuard<()>;

fn unavailable() -> IssueError {
    refused(StatusCode::BAD_GATEWAY, "videoUnavailable")
}

/// The key of the Dreamehome app at the video service. The owner enters it once on each computer.
fn key_file(app: &Bridge) -> PathBuf {
    app.data_dir.join("video-key.dpapi")
}

fn saved_key(app: &Bridge) -> Option<AppKey> {
    let clear = vault::read_protected(&key_file(app)).ok()?;
    AppKey::read(std::str::from_utf8(&clear).ok()?)
}

fn state(name: &'static str) -> Json<Value> {
    activity::record(Level::Info, "camera-video", name, None);
    Json(json!({ "state": name }))
}

/// Keeps a key that the video service accepted together with the account of this robot.
pub(super) async fn save_key(app: &Bridge, text: &str) -> Result<Json<Value>, IssueError> {
    let key = AppKey::read(text).ok_or(StatusCode::BAD_REQUEST)?;
    let (robot, _) = robot_context(app)?;
    let link = robot.cloud_link();
    if !supported(&link.device) {
        return Err(StatusCode::NOT_FOUND.into());
    }
    let clear = key.text();
    let http = app.camera.video.http()?;
    let service = Service::new(&*http, key, &link.client.region());
    match service.sign_in(&link.client).await {
        Ok(account) => {
            *app.camera.video.account.lock().await = Some((account, Instant::now()));
        }
        Err(failed) if failed.is_key_refused() => return Ok(state("keyRefused")),
        Err(failed) => return Err(failed.recorded().into()),
    }
    vault::write_protected(&key_file(app), clear.as_bytes()).map_err(|error| {
        activity::failed("camera-video-key", error.as_ref());
        StatusCode::INTERNAL_SERVER_ERROR
    })?;
    Ok(state("keySaved"))
}

impl From<Failed> for IssueError {
    fn from(failed: Failed) -> Self {
        match failed.reply {
            Reply::None => unavailable(),
            Reply::Refusal(_) => refused(StatusCode::UNPROCESSABLE_ENTITY, "videoRefused"),
        }
    }
}

pub(super) async fn start(app: &App, code: Option<&str>) -> Result<Json<Value>, IssueError> {
    let (robot, epoch) = robot_context(app)?;
    if !supported(&robot.cloud_link().device) {
        return Err(StatusCode::NOT_FOUND.into());
    }
    let Some(key) = saved_key(app) else {
        return Ok(state("keyNeeded"));
    };
    let http = app.camera.video.http()?;
    let id = Uuid::new_v4();
    if let Some(answer) = unlock(robot.cloud_link(), id, code).await? {
        return Ok(answer);
    }
    let (stopped, running) = app.camera.video.replace(id).await;
    let (ready, started) = oneshot::channel();
    let show = Show {
        app: app.clone(),
        robot,
        epoch,
        id,
    };
    // A page that leaves in the meantime must not leave the robot sending.
    tokio::spawn(async move {
        let region = show.robot.cloud_link().client.region();
        let service = Service::new(&*http, key, &region);
        show.run(&service, stopped, ready).await;
        drop(running);
    });
    match started.await.map_err(|_| unavailable())? {
        Ok(()) => {
            activity::record(Level::Info, "camera-video", "started", None);
            Ok(Json(json!({ "state": "open", "session": id })))
        }
        Err(failed) if failed.is_key_refused() => Ok(state("keyRefused")),
        Err(failed) => Err(failed.into()),
    }
}

/// The pictures of a started video. One page reads them, once.
pub(crate) async fn watch(
    State(app): State<App>,
    Path(id): Path<Uuid>,
) -> Result<Response, StatusCode> {
    let video = &app.camera.video;
    let pictures = video.with_current(id, |current| current.pictures.take());
    let pictures = pictures.flatten().ok_or(StatusCode::GONE)?;
    let frames = futures_util::stream::unfold(pictures, |mut pictures| async {
        let frame = pictures.recv().await?;
        Some((Ok::<_, std::convert::Infallible>(frame), pictures))
    });
    Ok((
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CACHE_CONTROL, "private, no-store"),
        ],
        Body::from_stream(frames),
    )
        .into_response())
}

/// One video, from the first request to the robot until its end.
struct Show {
    app: App,
    robot: Arc<Robot>,
    epoch: u64,
    id: Uuid,
}

impl Show {
    fn link(&self) -> &CloudRobot {
        self.robot.cloud_link()
    }

    async fn ask(&self, input: u32, mut value: Value) -> CloudResult<Value> {
        value["session"] = json!(self.id.simple().to_string());
        let action = if input == PREPARE_INPUT {
            PREPARE
        } else {
            OPERATE
        };
        cloud::ask(self.link(), action, input, value).await
    }

    async fn run(
        &self,
        service: &Service<'_>,
        mut stopped: watch::Receiver<Option<&'static str>>,
        ready: oneshot::Sender<Result<(), Failed>>,
    ) {
        let mut asked = false;
        let begun = tokio::select! {
            begun = tokio::time::timeout(START_WITHIN, self.begin(service, &mut asked)) =>
                begun.unwrap_or(Err(Failed::silent("videoStartTimeout"))),
            _ = self.interrupted(&mut stopped) => Err(Failed::silent("videoStartInterrupted")),
        };
        match begun {
            Ok((relay, pictures)) => {
                let (page, received) = mpsc::channel(QUEUE);
                self.app
                    .camera
                    .video
                    .with_current(self.id, |current| current.pictures = Some(received));
                let _ = ready.send(Ok(()));
                let reason = tokio::select! {
                    reason = self.forward(relay, pictures, &page) => reason,
                    () = self.keep_alive() => "",
                    () = self.unclaimed() => "pageGone",
                    () = page.closed() => "pageClosed",
                    reason = self.interrupted(&mut stopped) => reason,
                };
                activity::record(Level::Info, "camera-video", reason, None);
                let last = framed(END, 0, reason.as_bytes());
                let _ = tokio::time::timeout(Duration::from_secs(1), page.send(last.into())).await;
            }
            Err(failed) => {
                let _ = ready.send(Err(failed.recorded()));
            }
        }
        if asked {
            let end = json!({ "operType": "monitor", "operation": "end" });
            if self.ask(VIDEO_STATE, end.clone()).await.is_err() {
                let _ = self.ask(VIDEO_STATE, end).await;
            }
        }
        let mut current = self.app.camera.video.current.lock().intact();
        if current.as_ref().is_some_and(|now| now.id == self.id) {
            *current = None;
        }
    }

    /// Another page took the video, or the engine stops.
    async fn interrupted(
        &self,
        stopped: &mut watch::Receiver<Option<&'static str>>,
    ) -> &'static str {
        let mut shutdown = self.app.shutdown.subscribe();
        tokio::select! {
            reason = stopped.wait_for(Option::is_some) =>
                reason.ok().and_then(|reason| *reason).unwrap_or("replaced"),
            _ = shutdown.wait_for(|stop| *stop) => "engineStopped",
        }
    }

    /// Asks the robot for its video and finds where the video can be read.
    async fn begin(
        &self,
        service: &Service<'_>,
        asked: &mut bool,
    ) -> Result<(Relay, Pictures), Failed> {
        let (channel, area) = self.channel().await?;
        let start = json!({
            "token": "alify", "channelId": channel, "area": area,
            "operType": "monitor", "operation": "start",
        });
        *asked = true;
        let mut account = self.app.camera.video.account.lock().await;
        let known = account
            .take_if(|(_, since)| since.elapsed() < ACCOUNT_FOR)
            .map(|(token, _)| token);
        let sign_in = async {
            match known.clone() {
                Some(token) => Ok(token),
                None => service.sign_in(&self.link().client).await,
            }
        };
        // Signing in takes longer than the robot needs to start, so both go on together.
        let (token, reply) = tokio::join!(sign_in, async {
            // The robot refuses this step, also when the video then works. The official app sends it.
            let _ = self.ask(PREPARE_INPUT, json!({})).await;
            self.ask(VIDEO_STATE, start).await
        });
        let mut token = token?;
        let reply = reply.map_err(|_| Failed::silent("videoStart"))?;
        if let Some(code) = reply["code"].as_i64().filter(|code| *code != 0) {
            return Err(Failed::refusal("videoStart", Some(code)));
        }
        let stream = match service.stream(&token, &channel).await {
            Err(failed) if known.is_some() && matches!(failed.reply, Reply::Refusal(_)) => {
                // The account that was used again may have expired.
                token = service.sign_in(&self.link().client).await?;
                service.stream(&token, &channel).await?
            }
            stream => stream?,
        };
        *account = Some((token, Instant::now()));
        drop(account);
        let address =
            Address::read(&stream.url).ok_or(Failed::refusal("streamAddressUnknown", None))?;
        let relay = Relay::open(&address).await;
        let relay = relay.map_err(|_| Failed::silent("relayUnreachable"))?;
        Ok((relay, Pictures::new(stream.key)))
    }

    /// The name of the robot's channel at the video service, and the area that goes with it.
    async fn channel(&self) -> Result<(String, String), Failed> {
        let link = self.link();
        let request = json!({ "did": link.device.did });
        let reply = link.client.post_api(PROFILE, request, true).await;
        let data = reply.map_err(|_| Failed::silent("robotProfile"))?["data"].take();
        let property = data["property"].as_str().unwrap_or("{}");
        let property: Value = serde_json::from_str(property).unwrap_or_default();
        let channel = property["iotId"].as_str().filter(|id| !id.is_empty());
        let channel = channel.ok_or(Failed::refusal("noVideoChannel", None))?;
        let area = match &property["area"] {
            Value::String(area) => area.clone(),
            Value::Number(area) => area.to_string(),
            // The L20 reports none, and its video starts with this one.
            _ => "4".into(),
        };
        Ok((channel.to_owned(), area))
    }

    async fn keep_alive(&self) {
        loop {
            tokio::time::sleep(KEEP_ALIVE_EVERY).await;
            let sign = json!({ "operType": "keep_alive", "videoStatus": "opened" });
            // One lost sign does no harm. When the robot stops, so do its pictures.
            let _ = self.ask(KEEP_ALIVE, sign).await;
        }
    }

    /// Returns when no page came for the pictures.
    async fn unclaimed(&self) {
        tokio::time::sleep(PAGE_WITHIN).await;
        let video = &self.app.camera.video;
        let waiting = video.with_current(self.id, |current| current.pictures.is_some());
        if waiting != Some(true) {
            std::future::pending().await
        }
    }

    /// Passes the pictures on, and returns why there are no more.
    async fn forward(
        &self,
        mut relay: Relay,
        mut pictures: Pictures,
        page: &mpsc::Sender<Bytes>,
    ) -> &'static str {
        let mut queue = Queue::new(page);
        let mut last = Instant::now();
        loop {
            // The first pictures take a second longer than those after them.
            let message = match tokio::time::timeout_at(last + PICTURE_WITHIN, relay.next()).await {
                Err(_) => return "noPicture",
                Ok(Err(reason)) => return reason,
                Ok(Ok(message)) => message,
            };
            if message.kind != VIDEO {
                continue;
            }
            if self.app.live.read().intact().epoch != self.epoch {
                return "robotChanged";
            }
            if let Some(picture) = pictures.read(&message.body) {
                last = Instant::now();
                if !queue.offer(message.time, &picture) {
                    return "pageStalled";
                }
            }
        }
    }
}

/// Length, kind, milliseconds on the clock of the robot, content.
fn framed(kind: u8, time: u32, content: &[u8]) -> Vec<u8> {
    let length = u32::try_from(content.len()).unwrap_or_default();
    let head = [&length.to_be_bytes()[..], &[kind], &time.to_be_bytes()].concat();
    [&head, content].concat()
}

/// The way to the page. A slow page loses pictures; it is never shown old ones.
struct Queue<'a> {
    page: &'a mpsc::Sender<Bytes>,
    /// Since when nothing got through.
    full: Option<Instant>,
}

impl<'a> Queue<'a> {
    fn new(page: &'a mpsc::Sender<Bytes>) -> Self {
        Self { page, full: None }
    }

    /// `false`: the page took nothing for too long.
    fn offer(&mut self, time: u32, picture: &Picture) -> bool {
        // After a gap only a whole picture can be read.
        if picture.whole.is_none() && self.full.is_some() {
            return self.full.is_some_and(|since| since.elapsed() < STALLED);
        }
        let mut frame = framed(u8::from(picture.whole.is_some()), time, &picture.data);
        if let Some(codec) = &picture.whole {
            frame = [framed(CODEC, time, codec.as_bytes()), frame].concat();
        }
        match self.page.try_send(frame.into()) {
            Ok(()) => self.full = None,
            Err(_) => {
                self.full.get_or_insert_with(Instant::now);
            }
        }
        true
    }
}

#[cfg(test)]
mod tests;
