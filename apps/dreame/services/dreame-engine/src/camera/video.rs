//! Live video from the robot's camera, for one page at a time.
//!
//! The robot sends its picture to a relay of the video service. This module asks the robot to start,
//! reads the relay and passes pictures and sound on to the page, which decodes them. The robot is told
//! to stop as soon as nobody watches. Nothing is stored. The way back, for a conversation, is `talk.rs`.
mod alibaba;
mod presence;
mod relay;
mod secret;
mod sound;
mod talk;

pub(crate) use talk::speak;
pub(super) use talk::{end_talk, talk};

use super::cloud::{self, OPERATE, PREPARE, TALK};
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
use dreame_cloud::http::{HttpTransport, ReqwestTransport};
use dreame_cloud::{ActionId, Result as CloudResult};
use relay::{AUDIO, Address, Picture, Pictures, Relay, VIDEO};
use secret::Secret;
use serde_json::{Value, json};
use sound::{Form, Sounds};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::{OwnedMutexGuard, mpsc, oneshot, watch};
use tokio::time::{Duration, Instant};
use uuid::Uuid;

const PROFILE: &str = "/dreame-user-iot/iotuserbind/device/info";
/// What the robot is asked to do, and the input that says how.
type Order = (ActionId, u32);
const VIDEO_STATE: Order = (OPERATE, 1);
const KEEP_ALIVE: Order = (OPERATE, 6);
const TALK_STATE: Order = (TALK, 2);
const PREPARE_VIDEO: Order = (PREPARE, 11);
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
/// About a second of sound, which has a way of its own beside the pictures.
const SOUND_QUEUE: usize = 32;
const STALLED: Duration = Duration::from_secs(15);

/// Kinds of the frames for the page. A picture is 0, or 1 when it does not need the one before it.
const CODEC: u8 = 2;
const END: u8 = 3;
const SOUND_FORM: u8 = 4;
const SOUND: u8 = 5;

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
    /// Until the page takes it.
    show: Option<ForPage>,
    calls: mpsc::Sender<talk::Call>,
    /// While the page talks through the robot.
    speech: Option<mpsc::Sender<Bytes>>,
}

struct ForPage {
    pictures: mpsc::Receiver<Bytes>,
    sound: mpsc::Receiver<Bytes>,
}

impl ForPage {
    async fn next(&mut self) -> Option<Bytes> {
        tokio::select! {
            biased;
            Some(sound) = self.sound.recv() => Some(sound),
            picture = self.pictures.recv() => picture,
        }
    }
}

/// What a page can ask of the running video.
struct Wishes {
    stopped: watch::Receiver<Option<&'static str>>,
    calls: mpsc::Receiver<talk::Call>,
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
    async fn replace(&self, id: Uuid) -> (Wishes, Running) {
        let (stop, stopped) = watch::channel(None);
        let (sender, calls) = mpsc::channel(1);
        let next = Current {
            id,
            stop,
            show: None,
            calls: sender,
            speech: None,
        };
        if let Some(previous) = self.current.lock().intact().replace(next) {
            previous.stop.send_replace(Some("replaced"));
        }
        let wishes = Wishes { stopped, calls };
        (wishes, self.running.clone().lock_owned().await)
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
    let (wishes, running) = app.camera.video.replace(id).await;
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
        show.run(&service, wishes, ready).await;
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

/// The pictures and the sound of a started video. One page reads them, once.
pub(crate) async fn watch(
    State(app): State<App>,
    Path(id): Path<Uuid>,
) -> Result<Response, StatusCode> {
    let video = &app.camera.video;
    let show = video.with_current(id, |current| current.show.take());
    let show = show.flatten().ok_or(StatusCode::GONE)?;
    let frames = futures_util::stream::unfold(show, |mut show| async {
        let frame = show.next().await?;
        Some((Ok::<_, std::convert::Infallible>(frame), show))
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

/// What the robot and the video service gave for one video.
struct Begun {
    relay: Relay,
    secret: Option<Secret>,
    /// The robot at the video service.
    channel: String,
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

    async fn ask(&self, (action, input): Order, mut value: Value) -> CloudResult<Value> {
        value["session"] = json!(self.id.simple().to_string());
        cloud::ask(self.link(), action, input, value).await
    }

    async fn run(
        &self,
        service: &Service<'_>,
        Wishes { mut stopped, calls }: Wishes,
        ready: oneshot::Sender<Result<(), Failed>>,
    ) {
        let (mut asked, mut talking) = (false, false);
        let begun = tokio::select! {
            begun = tokio::time::timeout(START_WITHIN, self.begin(service, &mut asked)) =>
                begun.unwrap_or(Err(Failed::silent("videoStartTimeout"))),
            _ = self.interrupted(&mut stopped) => Err(Failed::silent("videoStartInterrupted")),
        };
        match begun {
            Ok(Begun {
                relay,
                secret,
                channel,
            }) => {
                let (page, pictures) = mpsc::channel(QUEUE);
                let (sound_page, sound) = mpsc::channel(SOUND_QUEUE);
                let show = ForPage { pictures, sound };
                self.app
                    .camera
                    .video
                    .with_current(self.id, |current| current.show = Some(show));
                let _ = ready.send(Ok(()));
                let reason = tokio::select! {
                    reason = self.forward(relay, secret, &page, sound_page) => reason,
                    () = self.converse(service, &channel, calls, &mut talking) => "",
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
        self.end_conversation(&mut talking).await;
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
    async fn begin(&self, service: &Service<'_>, asked: &mut bool) -> Result<Begun, Failed> {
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
            let _ = self.ask(PREPARE_VIDEO, json!({})).await;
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
            Address::live(&stream.url).ok_or(Failed::refusal("streamAddressUnknown", None))?;
        let relay = Relay::open(&address).await;
        let mut relay = relay.map_err(|_| Failed::silent("relayUnreachable"))?;
        relay.ask_for_sound();
        Ok(Begun {
            relay,
            secret: stream.secret,
            channel,
        })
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
        let waiting = video.with_current(self.id, |current| current.show.is_some());
        if waiting != Some(true) {
            std::future::pending().await
        }
    }

    /// Passes pictures and sound on, and returns why there are no more.
    async fn forward(
        &self,
        mut relay: Relay,
        secret: Option<Secret>,
        page: &mpsc::Sender<Bytes>,
        sound_page: mpsc::Sender<Bytes>,
    ) -> &'static str {
        let mut pictures = Pictures::new(secret);
        let mut queue = Queue::new(page);
        let mut sound = SoundQueue::new(secret, sound_page);
        let mut last = Instant::now();
        loop {
            // The first pictures take a second longer than those after them.
            let message = match tokio::time::timeout_at(last + PICTURE_WITHIN, relay.next()).await {
                Err(_) => return "noPicture",
                Ok(Err(reason)) => return reason,
                Ok(Ok(message)) => message,
            };
            if message.kind == AUDIO {
                sound.offer(message.time, &message.body);
            }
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

/// The way of the sound to the page. A slow page misses parts of it.
struct SoundQueue {
    sounds: Sounds,
    page: mpsc::Sender<Bytes>,
    /// What the page knows about the sound.
    told: Option<Form>,
}

impl SoundQueue {
    fn new(secret: Option<Secret>, page: mpsc::Sender<Bytes>) -> Self {
        Self {
            sounds: Sounds::new(secret),
            page,
            told: None,
        }
    }

    fn offer(&mut self, time: u32, body: &[u8]) {
        let Some(content) = self.sounds.read(time, body) else {
            return;
        };
        let mut frame = framed(SOUND, time, &content);
        let untold = self.sounds.form.as_ref();
        let untold = untold.filter(|form| self.told.as_ref() != Some(form));
        if let Some(form) = untold {
            if self.told.is_none() {
                activity::record(Level::Info, "camera-video", &form.code(), None);
            }
            let description = form.for_page().to_string();
            frame = [framed(SOUND_FORM, time, description.as_bytes()), frame].concat();
        }
        if self.page.try_send(frame.into()).is_ok() && untold.is_some() {
            self.told = untold.cloned();
        }
    }
}

impl Drop for SoundQueue {
    fn drop(&mut self) {
        if let Some(missing) = self.sounds.missing() {
            activity::record(Level::Warn, "camera-video", &missing, None);
        }
    }
}

#[cfg(test)]
mod tests;
