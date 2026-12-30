use super::relay::tests::{HEADER, KEY, listener, sent, unit, video};
use super::sound::tests::sound;
use super::*;
use crate::camera::{self, MODEL};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use dreame_cloud::http::{BoxFuture, HttpRequest, HttpResponse};
use dreame_cloud::{CloudClient, CloudConfig, DeviceInfo, Region};
use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const CODE: &str = "4821";
const APP: &str = "1:secret";

/// The robot, the Dreame cloud and the video service in one.
struct Simulated {
    start_reply: i64,
    relay: String,
    /// The channel on which the robot hears.
    talk: Mutex<Option<String>>,
    /// How many times the stream is asked for before the camera has started.
    starting: Mutex<u32>,
    /// The account that the video service knows now, and how many were given out.
    accounts: Mutex<u32>,
    asked: Mutex<Vec<String>>,
}

impl Simulated {
    fn act(&self, params: &Value) -> Value {
        assert_eq!(params["siid"], 10001);
        let input = &params["in"][0];
        let value: Value = serde_json::from_str(input["value"].as_str().unwrap()).unwrap();
        assert_eq!(value["session"].as_str().unwrap().len(), 32);
        let operation = value["operation"].as_str().unwrap_or_default();
        let asked = format!("{}.{} {operation}", params["aiid"], input["piid"]);
        self.asked.lock().unwrap().push(asked.trim().into());
        let out = |value: Value| json!({ "code": 0, "out": [{ "value": value }] });
        let (action, input) = (params["aiid"].as_u64(), input["piid"].as_u64());
        match (action.unwrap(), input.unwrap()) {
            (4, 1100) => out(json!(1)),
            (4, 1102) if value["oldcode"] == format!("{:x}", Sha256::digest(CODE)) => {
                out(json!(r#"{"code":2}"#))
            }
            (4, 1102) => out(json!(r#"{"code":1,"fail":1}"#)),
            (7, 11) => json!({ "code": -1 }),
            (1, 1) if operation == "start" => {
                assert_eq!(value["channelId"], "channel");
                json!({ "code": self.start_reply })
            }
            (1, 1) | (2, 2) => out(json!(0)),
            other => panic!("unexpected action: {other:?}"),
        }
    }

    fn answer(&self, request: &HttpRequest) -> Value {
        let sent: Value = serde_json::from_slice(&request.body).unwrap_or_default();
        if request.url.contains("aliyuncs.com") {
            let known = [
                "https://living-account.eu-central-1.",
                "https://eu-central-1.api-iot.",
            ];
            assert!(known.iter().any(|host| request.url.starts_with(host)));
            assert!(
                request
                    .header("x-ca-signature")
                    .is_some_and(|text| text.len() == 28)
            );
            if request.header("x-ca-key") != Some("1") {
                return json!({ "code": 400, "message": "no such app" });
            }
        }
        match request.path() {
            path if path.ends_with("/oauth/token") => {
                json!({ "access_token": "a", "refresh_token": "r" })
            }
            PROFILE => json!({ "code": 0, "data": {
                "vendor": "", "property": "{\"iotId\":\"channel\"}",
            }}),
            "/dreame-smarthome/aliIot/getAuthCodeV3" => json!({ "code": 0, "data": "ab12" }),
            "/api/prd/loginbyoauth.json" => {
                let form = String::from_utf8(request.body.clone()).unwrap();
                assert!(form.starts_with("loginByOauthRequest=%7B") && form.contains("ab12"));
                json!({ "data": { "data": { "loginSuccessResult": { "sid": "account" } } } })
            }
            "/account/createSessionByAuthCode" => {
                assert_eq!(sent["params"]["request"]["authCode"], "account");
                let mut accounts = self.accounts.lock().unwrap();
                *accounts += 1;
                json!({ "code": 200, "data": { "iotToken": format!("token{accounts}") } })
            }
            "/vision/customer/stream/query" => {
                assert_eq!(sent["params"]["relayEncrypted"], true);
                let newest = format!("token{}", self.accounts.lock().unwrap());
                if sent["request"]["iotToken"] != newest {
                    return json!({ "code": 401 });
                }
                let mut starting = self.starting.lock().unwrap();
                if *starting > 0 {
                    *starting -= 1;
                    return json!({ "code": 9201 });
                }
                let text = |bytes: [u8; 16]| String::from_utf8(bytes.to_vec()).unwrap();
                json!({ "code": 200, "data": {
                    "relayUrl": self.relay,
                    "relayDecryptKey": { "key": text(KEY.0), "iv": text(KEY.1) },
                }})
            }
            // Without an identity there is no presence. This robot comes all the same.
            "/app/aepauth/handle" => {
                let identity = &sent["params"]["authInfo"];
                assert_eq!(identity["clientId"].as_str().unwrap().len(), 8);
                assert_eq!(identity["deviceSn"].as_str().unwrap().len(), 32);
                assert_eq!(identity["sign"].as_str().unwrap().len(), 40);
                json!({ "code": 403 })
            }
            "/vision/customer/voice/intercom/start" => {
                let keys = json!({ "key": STANDARD.encode(KEY.0), "iv": STANDARD.encode(KEY.1) });
                match self.talk.lock().unwrap().clone() {
                    Some(url) => json!({ "code": 200, "data": { "url": url, "cryptoKey": keys } }),
                    None => json!({ "code": 20004 }),
                }
            }
            path => {
                assert_eq!(sent["data"]["method"], "action", "{path}");
                json!({ "code": 0, "data": { "result": self.act(&sent["data"]["params"]) } })
            }
        }
    }
}

impl HttpTransport for Simulated {
    fn send(&self, request: HttpRequest) -> BoxFuture<'_, CloudResult<HttpResponse>> {
        let body = self.answer(&request).to_string().into_bytes();
        Box::pin(async move { Ok(HttpResponse { status: 200, body }) })
    }
}

/// Every caller gets a whole picture and nine that need it, over and over. After `rounds` the relay closes.
async fn relay(rounds: Option<usize>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("rtmp://{}/live?token=a/b_0", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut link, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut opening = vec![0; 1537 + 400];
                link.read_exact(&mut opening).await.unwrap();
                assert_eq!(opening[0], 4);
                link.write_all(&[4; 1537]).await.unwrap();
                let header = video(0x17, 0, HEADER, true);
                link.write_all(&sent(VIDEO, 0, &header)).await.unwrap();
                for n in 0..rounds.map_or(u32::MAX, |rounds| rounds as u32 * 10) {
                    let picture = if n % 10 == 0 {
                        video(0x17, 1, &unit(0x65, 70_000), true)
                    } else {
                        video(0x27, 1, &unit(0x41, 900), false)
                    };
                    let both = [
                        sent(VIDEO, n * 66, &picture),
                        sent(AUDIO, n * 66, &sound(&[0x72, 1], &[0xd5; 1056], Some(0))),
                    ];
                    if link.write_all(&both.concat()).await.is_err() {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                let _ = link.shutdown().await;
                // What the engine still sends must not reset the link before it read everything.
                let _ = link.read_to_end(&mut Vec::new()).await;
            });
        }
    });
    url
}

struct Bench {
    app: App,
    fake: Arc<Simulated>,
}

type Answer = Result<Value, (StatusCode, Option<&'static str>)>;

impl Bench {
    async fn new(rounds: Option<usize>, start_reply: i64) -> Self {
        let fake = Arc::new(Simulated {
            start_reply,
            relay: relay(rounds).await,
            talk: Mutex::default(),
            starting: Mutex::new(1),
            accounts: Mutex::default(),
            asked: Mutex::default(),
        });
        let config = CloudConfig::default().with_transport(fake.clone());
        let client = CloudClient::login_with(config, Region::Eu, "test@example.invalid", "test");
        let info = DeviceInfo {
            did: "test".into(),
            model: MODEL.into(),
            ..Default::default()
        };
        let robot = Robot::cloud(Arc::new(client.await.unwrap()), info);
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let app = Bridge::new("127.0.0.1:0".into(), PathBuf::new(), root);
        app.reset(json!({
            "device": { "id": Uuid::new_v4() }, "connection": "online", "freshness": {}, "live": null
        }));
        app.live.write().unwrap().robot = Some(Arc::new(robot));
        assert!(app.camera.video.http.set(fake.clone()).is_ok());
        Self { app, fake }
    }

    async fn with_key(rounds: Option<usize>, start_reply: i64) -> Self {
        let bench = Self::new(rounds, start_reply).await;
        let answer = bench.ask(json!({ "action": "videoKey", "key": APP })).await;
        assert_eq!(answer.unwrap(), json!({ "state": "keySaved" }));
        bench
    }

    async fn ask(&self, body: Value) -> Answer {
        let request = Json(serde_json::from_value(body).unwrap());
        match camera::command(State(self.app.clone()), request).await {
            Ok(Json(answer)) => Ok(answer),
            Err(IssueError(status, reason)) => Err((status, reason)),
        }
    }

    async fn start(&self) -> Answer {
        self.ask(json!({ "action": "video", "code": CODE })).await
    }

    /// The body that a page reads.
    async fn page(&self, started: &Value) -> Result<axum::body::BodyDataStream, StatusCode> {
        let id = Path(serde_json::from_value(started["session"].clone()).unwrap());
        let response = watch(State(self.app.clone()), id).await?;
        Ok(response.into_body().into_data_stream())
    }

    fn asked(&self) -> Vec<String> {
        self.fake.asked.lock().unwrap().clone()
    }

    async fn ended(&self) {
        self.app.camera.video.drain().await;
        assert!(self.app.camera.video.running.try_lock().is_ok());
    }
}

/// The frames of a body: kind, time and content.
fn frames(mut body: &[u8]) -> Vec<(u8, u32, &[u8])> {
    let mut frames = Vec::new();
    while !body.is_empty() {
        let number = |at: usize| u32::from_be_bytes(body[at..at + 4].try_into().unwrap());
        let end = 9 + number(0) as usize;
        frames.push((body[4], number(5), &body[9..end]));
        body = &body[end..];
    }
    frames
}

async fn rest(mut page: axum::body::BodyDataStream) -> Vec<u8> {
    let mut body = Vec::new();
    while let Some(part) = page.next().await {
        body.extend(part.unwrap());
    }
    body
}

const ONE_VIDEO: [&str; 5] = ["4.1100", "4.1102", "7.11", "1.1 start", "1.1 end"];

#[tokio::test]
async fn the_page_gets_every_picture_and_the_robot_is_told_to_stop() {
    let bench = Bench::with_key(Some(3), 0).await;
    let started = bench.start().await.unwrap();
    assert_eq!(started["state"], "open");
    let page = bench.page(&started).await.unwrap();
    // Only one page reads a video, once.
    assert_eq!(bench.page(&started).await.err(), Some(StatusCode::GONE));
    let body = rest(page).await;
    let (sound, frames): (Vec<_>, Vec<_>) = frames(&body)
        .into_iter()
        .partition(|(kind, ..)| *kind >= SOUND_FORM);
    // The first messages show how the sound is hidden and how fast it is.
    assert_eq!(sound[0].0, SOUND_FORM);
    let form: Value = serde_json::from_slice(sound[0].2).unwrap();
    assert_eq!(
        (&form["codec"], &form["sampleRate"]),
        (&json!("alaw"), &json!(16000))
    );
    let heard = sound[1..]
        .iter()
        .all(|(kind, _, sound)| *kind == SOUND && sound.len() == 1056);
    assert!(heard && sound.len() > 15);
    let kinds: Vec<_> = frames.iter().map(|(kind, ..)| *kind).collect();
    let round = [&[CODEC, 1][..], &[0; 9]].concat();
    assert_eq!(kinds, [round.repeat(3), vec![END]].concat());
    assert_eq!(frames[0].2, b"avc1.641028");
    assert!(frames[1].2.starts_with(&[0, 0, 0, 1, 0x67]) && frames[1].2.len() > 70_000);
    assert_eq!(frames[12].1, 660);
    assert_eq!(frames.last().unwrap().2, b"closedByRelay");
    bench.ended().await;
    assert_eq!(bench.asked(), ONE_VIDEO);
}

#[tokio::test]
async fn a_page_that_closes_ends_the_video_and_a_second_page_takes_it_over() {
    let bench = Bench::with_key(None, 0).await;
    let first = bench.start().await.unwrap();
    let mut first = bench.page(&first).await.unwrap();
    assert!(first.next().await.is_some());
    // The first video ends before the robot starts another one.
    let second = bench.start().await.unwrap();
    let body = rest(first).await;
    assert_eq!(frames(&body).last().unwrap().2, b"replaced");
    let asked = bench.asked();
    let of = |what: &str| asked.iter().rposition(|asked| asked == what).unwrap();
    assert!(of("1.1 end") < of("1.1 start"));

    let mut page = bench.page(&second).await.unwrap();
    assert!(page.next().await.is_some());
    drop(page);
    bench.ended().await;
    assert_eq!(bench.asked().last().unwrap(), "1.1 end");
    assert!(bench.app.camera.video.current.lock().unwrap().is_none());
}

#[tokio::test]
async fn a_stop_of_the_engine_and_a_change_of_the_robot_end_the_video() {
    let bench = Bench::with_key(None, 0).await;
    let started = bench.start().await.unwrap();
    let page = bench.page(&started).await.unwrap();
    bench.app.live.write().unwrap().epoch += 1;
    assert_eq!(frames(&rest(page).await).last().unwrap().2, b"robotChanged");
    let started = bench.start().await.unwrap();
    let page = bench.page(&started).await.unwrap();
    bench.app.shutdown.send_replace(true);
    assert_eq!(
        frames(&rest(page).await).last().unwrap().2,
        b"engineStopped"
    );
    bench.ended().await;
    assert_eq!(bench.asked().last().unwrap(), "1.1 end");
}

#[tokio::test]
async fn nothing_starts_without_the_right_code() {
    let bench = Bench::with_key(None, 0).await;
    let asked = bench.ask(json!({ "action": "video" })).await.unwrap();
    assert_eq!(asked, json!({ "state": "codeNeeded" }));
    let wrong = bench
        .ask(json!({ "action": "video", "code": "0000" }))
        .await;
    let refused = json!({ "state": "codeRefused", "triesLeft": 4 });
    assert_eq!(wrong.unwrap(), refused);
    assert_eq!(bench.asked(), ["4.1100", "4.1100", "4.1102"]);
}

#[tokio::test]
async fn whatever_fails_after_the_start_the_robot_is_told_to_stop() {
    let bench = Bench::with_key(None, -1).await;
    let refused = (StatusCode::UNPROCESSABLE_ENTITY, Some("videoRefused"));
    assert_eq!(bench.start().await, Err(refused));
    bench.ended().await;
    assert_eq!(bench.asked(), ONE_VIDEO);
}

#[tokio::test]
async fn an_account_is_used_again_until_the_service_refuses_it() {
    let bench = Bench::with_key(Some(1), 0).await;
    let accounts = || *bench.fake.accounts.lock().unwrap();
    for expected in [1, 1] {
        let started = bench.start().await.unwrap();
        rest(bench.page(&started).await.unwrap()).await;
        assert_eq!(accounts(), expected);
    }
    // The service forgot the account.
    *bench.fake.accounts.lock().unwrap() = 5;
    let started = bench.start().await.unwrap();
    rest(bench.page(&started).await.unwrap()).await;
    assert_eq!(accounts(), 6);
}

#[tokio::test]
async fn the_key_is_kept_only_when_the_service_takes_it() {
    let bench = Bench::new(None, 0).await;
    let needed = json!({ "state": "keyNeeded" });
    assert_eq!(bench.start().await.unwrap(), needed);
    let key = |key: &str| json!({ "action": "videoKey", "key": key });
    for malformed in ["", "1", "1:", "1:a b", "1:<secret>"] {
        let answer = bench.ask(key(malformed)).await;
        assert_eq!(answer, Err((StatusCode::BAD_REQUEST, None)));
    }
    let answer = bench.ask(key("2:other")).await;
    assert_eq!(answer.unwrap(), json!({ "state": "keyRefused" }));
    assert_eq!(bench.start().await.unwrap(), needed);
    assert!(bench.asked().is_empty());

    let answer = bench.ask(key(APP)).await;
    assert_eq!(answer.unwrap(), json!({ "state": "keySaved" }));
    let stored = std::fs::read(key_file(&bench.app)).unwrap();
    assert!(!stored.windows(6).any(|part| part == b"secret"));
    assert_eq!(bench.start().await.unwrap()["state"], "open");
}

#[tokio::test(start_paused = true)]
async fn a_slow_page_misses_pictures_and_is_never_shown_a_broken_one() {
    let (page, mut received) = mpsc::channel(QUEUE);
    let mut queue = Queue::new(&page);
    let picture = |whole: bool| Picture {
        whole: whole.then(|| "codec".to_owned()),
        data: vec![7],
    };
    assert!(queue.offer(0, &picture(true)));
    for time in 1..=QUEUE as u32 {
        assert!(queue.offer(time, &picture(false)));
    }
    let mut read = Vec::new();
    while let Ok(frame) = received.try_recv() {
        read.extend(frame);
    }
    // The last one found no place. The next that needs it is left out too.
    assert_eq!(frames(&read).last().unwrap().1, QUEUE as u32 - 1);
    assert!(queue.offer(50, &picture(false)));
    assert!(received.try_recv().is_err());
    assert!(queue.offer(60, &picture(true)) && queue.offer(61, &picture(false)));
    let next = received.try_recv().unwrap();
    assert_eq!(frames(&next)[1].1, 60);
    for _ in 0..QUEUE {
        queue.offer(70, &picture(true));
    }
    tokio::time::advance(STALLED).await;
    assert!(!queue.offer(80, &picture(false)));
}

#[tokio::test]
async fn the_robot_hears_the_page_until_the_conversation_ends() {
    let bench = Bench::with_key(None, 0).await;
    let (url, mut heard) = listener(true).await;
    *bench.fake.talk.lock().unwrap() = Some(url);
    let started = bench.start().await.unwrap();
    let page = bench.page(&started).await.unwrap();
    let session: Uuid = serde_json::from_value(started["session"].clone()).unwrap();
    let say = |sound: Vec<u8>| speak(State(bench.app.clone()), Path(session), sound.into());
    assert_eq!(say(vec![1; 640]).await, StatusCode::GONE);

    let talk = json!({ "action": "talk", "session": session });
    assert_eq!(
        bench.ask(talk.clone()).await.unwrap(),
        json!({ "state": "open" })
    );
    // The page sends parts of any length, and the robot gets whole frames.
    for part in [1000, 1000, 80] {
        assert_eq!(say(vec![part as u8; part]).await, StatusCode::NO_CONTENT);
    }
    let mut frames = Vec::new();
    while frames.len() < 3 {
        match heard.recv().await.unwrap() {
            (0, sound) if sound == [0x72, 0, 0x80, 0] => {}
            frame => frames.push(frame),
        }
    }
    for (at, (time, sound)) in frames.iter().enumerate() {
        assert_eq!((*time, sound.len()), (at as u32 * 40, 642));
        assert_eq!(sound[..2], [0x72, 1]);
    }
    let end = json!({ "action": "talkEnd", "session": session });
    assert_eq!(bench.ask(end).await.unwrap(), json!({ "state": "ended" }));
    assert_eq!(say(vec![1; 640]).await, StatusCode::GONE);

    // Another conversation, which ends with the video. The robot is told of both ends.
    while bench.asked().last().unwrap() != "2.2 end" {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    bench.ask(talk.clone()).await.unwrap();
    drop(page);
    bench.ended().await;
    assert_eq!(
        bench.asked()[4..],
        ["2.2 start", "2.2 end", "2.2 start", "2.2 end", "1.1 end"]
    );
    let closed = Err((StatusCode::CONFLICT, Some("talkClosed")));
    assert_eq!(bench.ask(talk).await, closed);
}

#[tokio::test]
async fn a_conversation_that_does_not_open_leaves_the_video_running() {
    let bench = Bench::with_key(None, 0).await;
    let started = bench.start().await.unwrap();
    let mut page = bench.page(&started).await.unwrap();
    let talk = json!({ "action": "talk", "session": started["session"] });
    let refused = (StatusCode::UNPROCESSABLE_ENTITY, Some("talkRefused"));
    assert_eq!(bench.ask(talk.clone()).await, Err(refused));

    // The robot was asked and did not join.
    *bench.fake.talk.lock().unwrap() = Some(listener(false).await.0);
    let silent = (StatusCode::BAD_GATEWAY, Some("talkRefused"));
    assert_eq!(bench.ask(talk).await, Err(silent));
    assert_eq!(bench.asked()[4..], ["2.2 start", "2.2 end"]);
    assert!(page.next().await.is_some());
}
