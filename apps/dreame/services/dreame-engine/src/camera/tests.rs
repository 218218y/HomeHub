use super::cloud::tests::{FILE_KEY, picture, stored};
use super::*;
use dreame::Robot;
use dreame_cloud::http::BoxFuture;
use dreame_cloud::{CloudClient, CloudConfig, HttpRequest, HttpResponse, HttpTransport, Region};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Arc;

const CODE: &str = "4821";
/// Measured on the L20: a photo 55 seconds after the code was taken, one after 62 was refused.
const OPEN_FOR: Duration = Duration::from_secs(60);

/// A robot with a camera behind a code, and the cloud that keeps its photos.
struct Simulated {
    code_state: Value,
    photo_reply: i64,
    /// How long a photo is on its way to the list. None: it never arrives.
    delay: Option<Duration>,
    newest_first: bool,
    free: u64,
    /// The session that the code opened, and when.
    unlocked: Mutex<Option<(String, Instant)>>,
    files: Mutex<Vec<(Instant, Value)>>,
    asked: Mutex<Vec<u64>>,
    pages: Mutex<Vec<String>>,
}

impl Simulated {
    fn new() -> Self {
        let old = |id: u64, minute: u64| {
            let time = format!("2026-12-30 03:{minute:02}:00");
            let url = format!("https://files.invalid/{id}/photo.jpg?signature");
            let file = json!({ "id": id, "category": 0, "filepath": url, "key": FILE_KEY,
                "uploadTime": time });
            (Instant::now(), file)
        };
        let mut other = old(3, 30);
        other.1["category"] = json!(4);
        Self {
            code_state: json!(1),
            photo_reply: 0,
            delay: Some(Duration::from_millis(5800)),
            newest_first: true,
            free: 100 << 20,
            unlocked: Mutex::default(),
            files: Mutex::new(vec![old(1, 10), old(2, 20), other]),
            asked: Mutex::default(),
            pages: Mutex::default(),
        }
    }

    fn act(&self, params: &Value) -> Value {
        assert_eq!(params["siid"], 10001);
        let input = &params["in"][0];
        let piid = input["piid"].as_u64().unwrap();
        self.asked.lock().unwrap().push(piid);
        let value: Value = serde_json::from_str(input["value"].as_str().unwrap()).unwrap();
        let session = value["session"].as_str().unwrap().to_owned();
        assert_eq!(session.len(), 32);
        let out = |value: Value| json!({ "code": 0, "out": [{ "piid": piid, "value": value }] });
        match (params["aiid"].as_u64().unwrap(), piid) {
            (4, 1100) => out(self.code_state.clone()),
            (4, 1102) => {
                let right = value["oldcode"] == format!("{:x}", Sha256::digest(CODE));
                if right {
                    *self.unlocked.lock().unwrap() = Some((session, Instant::now()));
                }
                let answer = if right {
                    r#"{"code":2}"#
                } else {
                    r#"{"code":1,"fail":1}"#
                };
                out(json!(answer))
            }
            (1, 5) => {
                let (opened, since) = self.unlocked.lock().unwrap().clone().unwrap();
                assert_eq!(opened, session);
                if since.elapsed() > OPEN_FOR {
                    return json!({ "code": -1 });
                }
                if let Some(delay) = self.delay.filter(|_| self.photo_reply == 0) {
                    let mut files = self.files.lock().unwrap();
                    let id = 100 + files.len();
                    let file = json!({ "id": id, "category": 0, "key": FILE_KEY,
                        "filepath": format!("https://files.invalid/{id}/photo.jpg?signature"),
                        "uploadTime": "2026-12-30 03:40:00" });
                    files.push((Instant::now() + delay, file));
                }
                json!({ "code": self.photo_reply })
            }
            other => panic!("unexpected action: {other:?}"),
        }
    }

    fn list(&self, query: &str) -> Value {
        self.pages.lock().unwrap().push(query.to_owned());
        let files = self.files.lock().unwrap();
        let mut records: Vec<_> = files
            .iter()
            .filter(|(arrives, _)| *arrives <= Instant::now())
            .map(|(_, file)| file.clone())
            .collect();
        if self.newest_first {
            records.reverse();
        }
        json!({ "code": 0, "data": { "records": records } })
    }
}

impl HttpTransport for Simulated {
    fn send(&self, req: HttpRequest) -> BoxFuture<'_, dreame_cloud::Result<HttpResponse>> {
        Box::pin(async move {
            let sent: Value = serde_json::from_slice(&req.body).unwrap_or_default();
            let path = req.path();
            let body = if path.ends_with("/oauth/token") {
                json!({ "access_token": "test-access", "refresh_token": "test-refresh" })
            } else if path.ends_with("/checkDevOssStorage") {
                let used = (200 << 20) - self.free;
                json!({ "code": 0, "data": { "total": "209715200", "used": used.to_string() } })
            } else if req.url.contains("/userDidOssList") {
                assert_eq!(sent["type"], "jpg");
                self.list(req.url.split_once('?').unwrap().1)
            } else if req.url.starts_with("https://files.invalid/") {
                return Ok(HttpResponse {
                    status: 200,
                    body: stored(),
                });
            } else {
                assert_eq!(sent["data"]["method"], "action", "only actions are sent");
                let result = self.act(&sent["data"]["params"]);
                json!({ "code": 0, "data": { "result": result } })
            };
            Ok(HttpResponse {
                status: 200,
                body: body.to_string().into_bytes(),
            })
        })
    }
}

struct Bench {
    app: App,
    fake: Arc<Simulated>,
}

impl Bench {
    async fn new(fake: Simulated) -> Self {
        Self::of_model(MODEL, fake).await
    }

    async fn of_model(model: &str, fake: Simulated) -> Self {
        let fake = Arc::new(fake);
        let config = CloudConfig::default().with_transport(fake.clone());
        let client = CloudClient::login_with(config, Region::Eu, "test@example.invalid", "test")
            .await
            .unwrap();
        let info = DeviceInfo {
            did: "test".into(),
            model: model.into(),
            ..Default::default()
        };
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let app = Bridge::new("127.0.0.1:0".into(), PathBuf::new(), root);
        let bench = Self { app, fake };
        bench.connect(Robot::cloud(Arc::new(client), info));
        bench
    }

    fn connect(&self, robot: Robot) {
        self.app.reset(json!({
            "device": { "id": Uuid::new_v4() }, "connection": "online", "freshness": {}, "live": null
        }));
        self.app.live.write().unwrap().robot = Some(Arc::new(robot));
    }

    async fn ask(&self, body: Value) -> Result<Value, (StatusCode, Option<&'static str>)> {
        let request = Json(serde_json::from_value(body).unwrap());
        match command(State(self.app.clone()), request).await {
            Ok(Json(answer)) => Ok(answer),
            Err(IssueError(status, reason)) => Err((status, reason)),
        }
    }

    async fn open(&self) -> Value {
        let answer = self.ask(json!({ "action": "open", "code": CODE })).await;
        let answer = answer.unwrap();
        assert_eq!(answer["state"], "open", "{answer}");
        answer["session"].clone()
    }

    async fn photo(&self, session: &Value) -> Result<Value, (StatusCode, Option<&'static str>)> {
        self.ask(json!({ "action": "photo", "session": session }))
            .await
    }

    async fn picture(&self, id: &Value) -> Result<Vec<u8>, StatusCode> {
        let id = Path(serde_json::from_value(id.clone()).unwrap());
        let answer = picture_response(State(self.app.clone()), id).await?;
        let body = axum::body::to_bytes(answer.into_body(), 1 << 20).await;
        Ok(body.unwrap().to_vec())
    }

    fn asked(&self) -> Vec<u64> {
        self.fake.asked.lock().unwrap().clone()
    }
}

use super::picture as picture_response;

#[tokio::test(start_paused = true)]
async fn a_photo_is_shown_and_joins_the_album() {
    let bench = Bench::new(Simulated::new()).await;
    let session = bench.open().await;
    let started = Instant::now();
    let first = bench.photo(&session).await.unwrap();
    assert_eq!(started.elapsed().as_secs(), 6);
    let second = bench.photo(&session).await.unwrap();
    assert_ne!(first["id"], second["id"]);
    assert_eq!(bench.asked(), [1100, 1102, 5, 5]);
    for photo in [&first, &second] {
        assert_eq!(bench.picture(&photo["id"]).await.unwrap(), picture());
    }

    let Json(album) = album(State(bench.app.clone())).await.unwrap();
    let photos = album["photos"].as_array().unwrap();
    // The two of before, without the one that the robot took by itself, and the two new ones.
    assert_eq!(photos.len(), 4);
    assert!(photos.iter().any(|photo| photo["id"] == second["id"]));
    assert!(photos.is_sorted_by_key(|photo| -photo["takenAt"].as_i64().unwrap()));
    assert_eq!(album["storage"]["total"], 200 << 20);
    let oldest = &photos.last().unwrap()["id"];
    assert_eq!(bench.picture(oldest).await.unwrap(), picture());
}

#[tokio::test(start_paused = true)]
async fn only_a_list_that_begins_with_the_newest_is_read_in_part() {
    for (newest_first, size) in [(true, "size=20"), (false, "size=10000")] {
        let fake = Simulated {
            newest_first,
            ..Simulated::new()
        };
        let bench = Bench::new(fake).await;
        let session = bench.open().await;
        bench.photo(&session).await.unwrap();
        let pages = bench.fake.pages.lock().unwrap().clone();
        assert!(pages[0].ends_with("size=10000"));
        assert!(
            pages[1..].iter().all(|page| page.ends_with(size)),
            "{pages:?}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn a_code_is_sent_once_and_only_when_the_robot_asks_for_it() {
    let bench = Bench::new(Simulated::new()).await;
    let asked = bench.ask(json!({ "action": "open" })).await.unwrap();
    assert_eq!(asked, json!({ "state": "codeNeeded" }));
    assert_eq!(bench.asked(), [1100]);
    let wrong = bench.ask(json!({ "action": "open", "code": "0000" })).await;
    let refused = json!({ "state": "codeRefused", "triesLeft": 4 });
    assert_eq!(wrong.unwrap(), refused);
    assert_eq!(bench.asked(), [1100, 1100, 1102]);
    for bad in ["482", "48211", "48 1"] {
        let answer = bench.ask(json!({ "action": "open", "code": bad })).await;
        assert_eq!(answer, Err((StatusCode::BAD_REQUEST, None)));
    }
    assert_eq!(bench.asked().len(), 3);

    for (code_state, state) in [(json!(3), "locked"), (json!("0"), "noCode")] {
        let fake = Simulated {
            code_state,
            ..Simulated::new()
        };
        let bench = Bench::new(fake).await;
        let answer = bench.ask(json!({ "action": "open", "code": CODE })).await;
        assert_eq!(answer.unwrap(), json!({ "state": state }));
        assert_eq!(bench.asked(), [1100]);
    }
}

#[tokio::test(start_paused = true)]
async fn a_photo_needs_the_open_session() {
    let closed = Err((StatusCode::CONFLICT, Some("cameraClosed")));
    let bench = Bench::new(Simulated::new()).await;
    let guess = json!(Uuid::new_v4());
    assert_eq!(bench.photo(&guess).await, closed);
    let first = bench.open().await;
    // Another page opened the camera since.
    let second = bench.open().await;
    assert_eq!(bench.photo(&first).await, closed);
    bench.photo(&second).await.unwrap();
    tokio::time::advance(IDLE).await;
    assert_eq!(bench.photo(&second).await, closed);
    // The robot was selected again.
    let third = bench.open().await;
    let robot = bench.app.live.read().unwrap().robot.clone().unwrap();
    let link = robot.cloud_link();
    bench.connect(Robot::cloud(link.client.clone(), link.device.clone()));
    assert_eq!(bench.photo(&third).await, closed);
    assert_eq!(bench.asked().iter().filter(|&&piid| piid == 5).count(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_robot_that_closed_its_camera_takes_photos_after_the_code_again() {
    let bench = Bench::new(Simulated::new()).await;
    let first = bench.open().await;
    bench.photo(&first).await.unwrap();
    tokio::time::advance(OPEN_FOR).await;
    let refused = Err((StatusCode::UNPROCESSABLE_ENTITY, Some("photoRefused")));
    for _ in 0..2 {
        assert_eq!(bench.photo(&first).await, refused);
    }
    let second = bench.open().await;
    bench.photo(&second).await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_photo_that_does_not_come_ends_the_wait() {
    let refusing = Simulated {
        photo_reply: -2,
        ..Simulated::new()
    };
    let bench = Bench::new(refusing).await;
    let session = bench.open().await;
    let refused = Err((StatusCode::UNPROCESSABLE_ENTITY, Some("photoRefused")));
    assert_eq!(bench.photo(&session).await, refused);

    let silent = Simulated {
        delay: None,
        ..Simulated::new()
    };
    let bench = Bench::new(silent).await;
    let session = bench.open().await;
    let started = Instant::now();
    let missing = Err((StatusCode::GATEWAY_TIMEOUT, Some("photoMissing")));
    // Meanwhile nobody else can use the camera.
    let (photo, other) = tokio::join!(bench.photo(&session), bench.ask(json!({"action": "open"})));
    assert_eq!(photo, missing);
    assert_eq!(other, Err((StatusCode::CONFLICT, Some("cameraBusy"))));
    assert_eq!(started.elapsed(), PHOTO_WITHIN);
}

#[tokio::test(start_paused = true)]
async fn a_full_account_or_another_model_opens_no_camera() {
    let full = Simulated {
        free: 1024,
        ..Simulated::new()
    };
    let bench = Bench::new(full).await;
    let answer = bench.ask(json!({ "action": "open", "code": CODE })).await;
    assert_eq!(answer.unwrap(), json!({ "state": "full" }));
    assert!(bench.asked().is_empty());

    let bench = Bench::of_model("dreame.vacuum.r2416c", Simulated::new()).await;
    let answer = bench.ask(json!({ "action": "open", "code": CODE })).await;
    assert_eq!(answer, Err((StatusCode::NOT_FOUND, None)));
    let album = album(State(bench.app.clone())).await;
    assert_eq!(album.unwrap_err(), StatusCode::NOT_FOUND);
    assert!(bench.asked().is_empty());
}
