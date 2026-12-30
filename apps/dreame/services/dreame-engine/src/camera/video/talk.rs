//! Talking through the robot while its video is shown.
//!
//! The robot does not take sound on the connection of its video. The video service opens a second channel;
//! the robot joins it once it was asked to, and while the account is present (`presence.rs`). The page sends
//! A-law sound of 16 kHz, and this module passes it on in frames of 40 milliseconds.
//!
//! Protocol: github.com/dani811/go2rtc, branch `feat/dreame` (MIT), where a person heard the voice from an
//! L40 Ultra.
use super::alibaba::{Failed, Reply, Service};
use super::presence::{Presence, UNVERIFIED};
use super::relay::{Address, Relay};
use super::secret::Secret;
use super::{Show, TALK_STATE, unavailable};
use crate::activity::{self, Level};
use crate::camera::refused;
use crate::command_api::IssueError;
use crate::{App, Bridge};
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde_json::{Value, json};
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::{mpsc, oneshot};
use tokio::time::{Duration, Instant, interval, timeout};
use uuid::Uuid;

/// One frame: 40 milliseconds of A-law at 16 kHz.
const FRAME: usize = 640;
const FRAME_MS: u32 = 40;
/// Before every frame, and the message that describes the sound.
const HEAD: [u8; 2] = [0x72, 1];
const DESCRIPTION: [u8; 4] = [0x72, 0, 0x80, 0];
/// The page sends every 80 milliseconds. More waiting parts than this are too late to be heard.
const WAITING: usize = 5;
const OPEN_WITHIN: Duration = Duration::from_secs(45);
const JOIN_WITHIN: Duration = Duration::from_millis(if cfg!(test) { 300 } else { 12_000 });
const SIGN_EVERY: Duration = Duration::from_secs(2);
/// The robot leaves a conversation of which it is not reminded.
const REMIND_EVERY: Duration = Duration::from_secs(4);
/// A page with an open microphone also sends silence.
const SILENT_FOR: Duration = Duration::from_secs(5);

const NOT_JOINED: &str = "talkNotJoined";

/// A page that wants to talk. Its sound arrives until it ends the conversation.
pub(super) struct Call {
    speech: mpsc::Receiver<Bytes>,
    answer: oneshot::Sender<Result<(), Failed>>,
}

/// Opens a conversation of the page that shows the video, and returns when the robot listens.
pub(crate) async fn talk(app: &App, session: Uuid) -> Result<Json<Value>, IssueError> {
    let video = &app.camera.video;
    let (sound, speech) = mpsc::channel(WAITING);
    let (answer, answered) = oneshot::channel();
    let call = Call { speech, answer };
    let called = video.with_current(session, |current| {
        current.speech = None;
        current.calls.try_send(call).is_ok()
    });
    match called {
        None => return Err(refused(StatusCode::CONFLICT, "talkClosed")),
        // The end of the last conversation is still on its way to the robot.
        Some(false) => return Err(refused(StatusCode::CONFLICT, "talkBusy")),
        Some(true) => {}
    }
    match answered.await.map_err(|_| unavailable())? {
        Ok(()) => {}
        Err(failed) => {
            let reason = if failed.step == UNVERIFIED {
                "talkUnverified"
            } else {
                "talkRefused"
            };
            let status = match failed.reply {
                Reply::None => StatusCode::BAD_GATEWAY,
                Reply::Refusal(_) => StatusCode::UNPROCESSABLE_ENTITY,
            };
            return Err(refused(status, reason));
        }
    }
    video
        .with_current(session, |current| current.speech = Some(sound))
        .ok_or_else(|| refused(StatusCode::CONFLICT, "talkClosed"))?;
    Ok(Json(json!({ "state": "open" })))
}

pub(crate) fn end_talk(app: &Bridge, session: Uuid) -> Json<Value> {
    app.camera
        .video
        .with_current(session, |current| current.speech = None);
    Json(json!({ "state": "ended" }))
}

/// Sound of the page. `410`: there is no conversation any more.
pub(crate) async fn speak(
    State(app): State<App>,
    Path(session): Path<Uuid>,
    sound: Bytes,
) -> StatusCode {
    let sent = app.camera.video.with_current(session, |current| {
        current.speech.as_ref().map(|speech| speech.try_send(sound))
    });
    match sent.flatten() {
        None | Some(Err(TrySendError::Closed(_))) => StatusCode::GONE,
        Some(Ok(()) | Err(TrySendError::Full(_))) => StatusCode::NO_CONTENT,
    }
}

impl Show {
    /// Holds one conversation after another, and never returns. `asked`: the robot still has to be told of the end.
    pub(super) async fn converse(
        &self,
        service: &Service<'_>,
        channel: &str,
        mut calls: mpsc::Receiver<Call>,
        asked: &mut bool,
    ) {
        while let Some(Call { speech, mut answer }) = calls.recv().await {
            let opened = tokio::select! {
                opened = timeout(OPEN_WITHIN, self.open_line(service, channel, asked)) =>
                    Some(opened.unwrap_or(Err(Failed::silent("talkTimeout")))),
                () = answer.closed() => None,
            };
            match opened {
                Some(Ok(line)) => {
                    activity::record(Level::Info, "camera-talk", "started", None);
                    let _ = answer.send(Ok(()));
                    let reason = self.carry(line, speech).await;
                    activity::record(Level::Info, "camera-talk", reason, None);
                }
                Some(Err(failed)) => {
                    // The robot hears nothing more of this conversation before the page may try again.
                    self.end_conversation(asked).await;
                    let _ = answer.send(Err(failed.recorded()));
                }
                None => activity::record(Level::Info, "camera-talk", "pageGone", None),
            }
            self.end_conversation(asked).await;
        }
        std::future::pending().await
    }

    /// Opens the second channel and waits until the robot has joined it.
    async fn open_line(
        &self,
        service: &Service<'_>,
        channel: &str,
        asked: &mut bool,
    ) -> Result<Line, Failed> {
        let account = self.app.camera.video.account.lock().await;
        let token = account.as_ref().map(|(token, _)| token.clone());
        drop(account);
        let token = token.ok_or(Failed::silent("talkAccount"))?;
        // The same phone for this account and computer, whenever it talks.
        let computer = std::env::var("COMPUTERNAME").unwrap_or_default();
        let computer = format!("{}\n{computer}", self.link().client.uid());
        let presence = Presence::open(service, &token, &computer).await;
        let absent = presence.as_ref().err().map(|failed| failed.step);
        // The robot itself shows whether it comes without the presence.
        let presence = presence.map_err(Failed::recorded).ok();

        let stream = service.talk(&token, channel).await?;
        let address =
            Address::read(&stream.url).ok_or(Failed::refusal("talkAddressUnknown", None))?;
        let secret = stream
            .secret
            .ok_or(Failed::refusal("talkKeyMissing", None))?;
        let relay = Relay::open(&address).await;
        let relay = relay.map_err(|_| Failed::silent("talkUnreachable"))?;
        let mut line = Line::new(relay, secret, presence);
        line.sign();
        *asked = true;
        let reply = self.ask(TALK_STATE, start()).await;
        let reply = reply.map_err(|_| Failed::silent("talkStart"))?;
        // Two in the value: the robot is busy.
        let value = reply.pointer("/out/0/value").and_then(Value::as_i64);
        let refusal = [reply["code"].as_i64(), value.filter(|value| *value == 2)];
        if let Some(code) = refusal.into_iter().flatten().find(|code| *code != 0) {
            return Err(Failed::refusal("talkStart", Some(code)));
        }
        let joined = tokio::select! {
            joined = timeout(JOIN_WITHIN, line.joined()) => joined.unwrap_or(Err(NOT_JOINED)),
            () = self.remind() => Err(NOT_JOINED),
        };
        match joined {
            Ok(()) => Ok(line),
            Err(_) if absent == Some(UNVERIFIED) => Err(Failed::silent(UNVERIFIED)),
            Err(reason) => Err(Failed::silent(reason)),
        }
    }

    async fn carry(&self, mut line: Line, speech: mpsc::Receiver<Bytes>) -> &'static str {
        let reason = tokio::select! {
            reason = line.carry(speech) => reason,
            () = self.remind() => "",
        };
        let _ = timeout(Duration::from_secs(1), line.relay.hang_up()).await;
        reason
    }

    /// Never returns.
    async fn remind(&self) {
        loop {
            tokio::time::sleep(REMIND_EVERY).await;
            let _ = self.ask(TALK_STATE, start()).await;
        }
    }

    pub(super) async fn end_conversation(&self, asked: &mut bool) {
        if std::mem::take(asked) {
            let end = json!({ "operType": "intercom", "operation": "end" });
            if self.ask(TALK_STATE, end.clone()).await.is_err() {
                let _ = self.ask(TALK_STATE, end).await;
            }
        }
    }
}

fn start() -> Value {
    json!({ "operType": "intercom", "operation": "start", "need_record_sound": true })
}

/// The channel on which the robot hears.
struct Line {
    relay: Relay,
    secret: Secret,
    presence: Option<Presence>,
    /// Sound that does not fill a frame yet.
    waiting: Vec<u8>,
    time: u32,
}

impl Line {
    fn new(relay: Relay, secret: Secret, presence: Option<Presence>) -> Self {
        Self {
            relay,
            secret,
            presence,
            waiting: Vec::new(),
            time: 0,
        }
    }

    /// A sign of life. The description comes with it, because the robot may have joined after the last one.
    fn sign(&mut self) {
        self.relay.sign();
        self.relay.send_sound(0, &self.secret.hide(&DESCRIPTION));
    }

    fn say(&mut self, sound: &[u8]) {
        self.waiting.extend(sound);
        let whole = self.waiting.len() / FRAME * FRAME;
        for frame in self.waiting.drain(..whole).as_slice().chunks(FRAME) {
            let frame = [&HEAD, frame].concat();
            self.relay.send_sound(self.time, &self.secret.hide(&frame));
            self.time = self.time.wrapping_add(FRAME_MS);
        }
    }

    async fn joined(&mut self) -> Result<(), &'static str> {
        let mut signs = interval(SIGN_EVERY);
        loop {
            tokio::select! {
                message = self.relay.next() => if message?.robot_listens() {
                    self.sign();
                    return Ok(());
                },
                _ = signs.tick() => self.sign(),
            }
        }
    }

    /// Passes the sound on, and returns why there is no more.
    async fn carry(&mut self, mut speech: mpsc::Receiver<Bytes>) -> &'static str {
        let mut signs = interval(SIGN_EVERY);
        let mut heard = Instant::now();
        let mut presence = self.presence.take();
        let presence = async {
            match &mut presence {
                Some(presence) => presence.hold().await,
                None => std::future::pending().await,
            }
        };
        tokio::pin!(presence);
        loop {
            tokio::select! {
                message = self.relay.next() => if let Err(reason) = message {
                    return reason;
                },
                _ = signs.tick() => {
                    if heard.elapsed() > SILENT_FOR {
                        return "pageSilent";
                    }
                    self.sign();
                }
                sound = speech.recv() => match sound {
                    Some(sound) => {
                        heard = Instant::now();
                        self.say(&sound);
                    }
                    None => return "ended",
                },
                () = &mut presence => {}
            }
        }
    }
}
