//! Whole drives against a robot that answers like the real one, in real time.
use super::*;
use dreame_cloud::http::BoxFuture;
use dreame_cloud::{
    CloudClient, CloudConfig, DeviceInfo, HttpRequest, HttpResponse, HttpTransport, Region,
};
use dreame_model::enums::{CodeEnum, SelfWashBaseStatus, State as Work, TaskStatus};

/// What the robot does, and the steps of remote control that it was sent: forward, turn.
struct Simulated {
    work: Mutex<(Work, TaskStatus)>,
    steps: Mutex<Vec<(i64, i64)>>,
}

impl HttpTransport for Simulated {
    fn send(&self, req: HttpRequest) -> BoxFuture<'_, dreame_cloud::Result<HttpResponse>> {
        Box::pin(async move {
            let body = if req.path().ends_with("/oauth/token") {
                json!({ "access_token": "test-access", "refresh_token": "test-refresh" })
            } else {
                let body: Value = serde_json::from_slice(&req.body).unwrap();
                let request = &body["data"];
                let result = match request["method"].as_str().unwrap() {
                    "get_properties" => {
                        let (state, task) = *self.work.lock().unwrap();
                        json!([
                            {"siid":2,"piid":1,"code":0,"value":state.code()},
                            {"siid":2,"piid":2,"code":0,"value":0},
                            {"siid":3,"piid":1,"code":0,"value":80},
                            {"siid":3,"piid":2,"code":0,"value":2},
                            {"siid":4,"piid":7,"code":0,"value":task.code()},
                            {"siid":4,"piid":17,"code":0,"value":0},
                            {"siid":4,"piid":25,"code":0,"value":SelfWashBaseStatus::Idle.code()},
                        ])
                    }
                    "set_properties" => {
                        let write = &request["params"][0];
                        assert_eq!((&write["siid"], &write["piid"]), (&json!(4), &json!(15)));
                        let step: Value =
                            serde_json::from_str(write["value"].as_str().unwrap()).unwrap();
                        let speed = |key: &str| step[key].as_i64().unwrap();
                        self.steps
                            .lock()
                            .unwrap()
                            .push((speed("spdv"), speed("spdw")));
                        self.work.lock().unwrap().0 = Work::RemoteControl;
                        json!([{ "code": 0 }])
                    }
                    method => panic!("unexpected method: {method}"),
                };
                json!({ "code": 0, "success": true, "data": { "result": result } })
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
    device: Uuid,
    robot: Arc<Robot>,
    fake: Arc<Simulated>,
    root: PathBuf,
}

impl Bench {
    async fn new() -> Self {
        let fake = Arc::new(Simulated {
            work: Mutex::new((Work::Idle, TaskStatus::Completed)),
            steps: Mutex::default(),
        });
        let config = CloudConfig::default().with_transport(fake.clone());
        let client = CloudClient::login_with(config, Region::Eu, "test@example.invalid", "test")
            .await
            .unwrap();
        let info = DeviceInfo {
            did: "test".into(),
            model: MODEL.into(),
            firmware: FIRMWARE.into(),
            ..Default::default()
        };
        let robot = Arc::new(Robot::cloud(Arc::new(client), info));
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let app = Bridge::new("127.0.0.1:0".into(), PathBuf::new(), root.clone());
        let device = Uuid::new_v4();
        app.reset(json!({
            "device": { "id": device }, "connection": "online", "freshness": {}, "live": null
        }));
        app.live.write().unwrap().robot = Some(robot.clone());
        Self {
            app,
            device,
            robot,
            fake,
            root,
        }
    }

    async fn ask(&self, body: Value) -> Result<Value, IssueError> {
        let request = Json(serde_json::from_value(body).unwrap());
        command(State(self.app.clone()), request)
            .await
            .map(|Json(answer)| answer)
    }

    async fn status(&self) -> Value {
        status(State(self.app.clone())).await.unwrap().0
    }
}

impl Drop for Bench {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

async fn within(limit: Duration, mut ready: impl AsyncFnMut() -> bool) {
    let end = Instant::now() + limit;
    while !ready().await {
        assert!(Instant::now() < end, "took too long");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Grants every request for the robot, as Platform does, each time for `seconds`.
async fn grant_permits(app: App, device: Uuid, seconds: u64) {
    use crate::manual_control::{decide, pending};
    use axum::extract::Path;
    loop {
        let asked = pending(State(app.clone()), Path(device)).await.unwrap().0;
        if let Some(request) = asked["request"].as_str() {
            let expires = crate::timestamp() + seconds * 1000;
            let decision = json!({ "request": request, "expires": expires });
            let decision = Json(serde_json::from_value(decision).unwrap());
            let given = decide(State(app.clone()), Path(device), decision).await;
            assert_eq!(given.unwrap().0["delivered"], true);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn a_held_arrow_outlives_the_shared_permit_and_the_robot_stands_while_it_is_renewed() {
    let bench = Bench::new().await;
    let device = bench.device;
    let armed = crate::exclusion_run::arm_coordinated(
        State(bench.app.clone()),
        axum::extract::Path(device),
    );
    assert_eq!(armed.await.unwrap().0["armed"], true);
    // Of each permit five seconds are kept for the last stop, so this one is renewed after four.
    let platform = tokio::spawn(grant_permits(bench.app.clone(), device, 10));
    let lease = bench
        .ask(json!({ "action": "arm", "device": device }))
        .await
        .unwrap()["lease"]
        .clone();
    assert_eq!(bench.app.live.read().unwrap().snapshot["phase"], "idle");
    let started = Instant::now();
    let mut sequence = 0;
    while started.elapsed() < Duration::from_millis(6500) {
        sequence += 1;
        let hold = json!({ "action": "hold", "lease": lease, "sequence": sequence, "direction": "forward" });
        assert_eq!(bench.ask(hold).await.unwrap(), json!({ "accepted": true }));
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let steps = bench.fake.steps.lock().unwrap().clone();
    let forward = (RemoteMove::FORWARD.forward, RemoteMove::FORWARD.turn);
    let forward = (i64::from(forward.0), i64::from(forward.1));
    assert_eq!(steps.iter().filter(|step| **step == (0, 0)).count(), 1);
    assert_eq!((steps[0], *steps.last().unwrap()), (forward, forward));
    let stop = json!({ "action": "stop", "lease": lease });
    assert_eq!(
        bench.ask(stop).await.unwrap(),
        json!({ "state": "stopAcknowledged" })
    );
    platform.abort();

    // The page knows that the robot is in remote control, and when it left, without a report of its own.
    assert_eq!(bench.app.live.read().unwrap().snapshot["phase"], "unknown");
    bench.fake.work.lock().unwrap().0 = Work::Idle;
    within(Duration::from_secs(3), async || {
        bench.app.live.read().unwrap().snapshot["phase"] == "idle"
    })
    .await;
}

#[tokio::test]
async fn a_robot_that_was_sent_to_a_point_can_be_driven_as_soon_as_it_stands() {
    let bench = Bench::new().await;
    let device = bench.device;
    let _pending = NavigationRecord::begin(&bench.app.data_dir, device).unwrap();
    *bench.fake.work.lock().unwrap() = (Work::Monitoring, TaskStatus::CruisingPoint);
    let epoch = bench.app.live.read().unwrap().epoch;
    let destination = Destination {
        map: "1".into(),
        point: [1000., 0.],
    };
    follow_navigation(
        &bench.app,
        bench.robot.clone(),
        device,
        epoch,
        Some(destination),
    );
    let arm = || bench.ask(json!({ "action": "arm", "device": device }));
    within(Duration::from_secs(4), async || {
        bench.app.live.read().unwrap().snapshot["phase"] == "cleaning"
    })
    .await;
    assert_eq!(bench.status().await["navigation"], "moving");
    assert_eq!(arm().await, Err(StatusCode::CONFLICT.into()));

    // It stands, and sends no further position: the last one is from just before.
    bench.app.live.write().unwrap().snapshot["live"] =
        json!({ "id": "1", "robot": { "x": 900., "y": 0. } });
    *bench.fake.work.lock().unwrap() = (Work::Idle, TaskStatus::Completed);
    within(Duration::from_secs(5), async || {
        bench.status().await["navigationPending"] == false
    })
    .await;
    assert_eq!(bench.status().await["navigation"], "arrived");
    assert!(arm().await.is_ok());
}

#[tokio::test]
async fn a_robot_whose_camera_is_watched_can_be_driven() {
    let bench = Bench::new().await;
    *bench.fake.work.lock().unwrap() = (Work::Monitoring, TaskStatus::Completed);
    let armed = bench.ask(json!({ "action": "arm", "device": bench.device }));
    assert!(armed.await.is_ok());
}

#[tokio::test]
async fn a_touch_to_the_side_bends_the_way_of_a_robot_that_drives_on() {
    let bench = Bench::new().await;
    let armed = json!({ "action": "arm", "device": bench.device });
    let lease = bench.ask(armed).await.unwrap()["lease"].clone();
    let steer = json!({ "side": "left", "pace": "gentle" });
    for sequence in 1..=9 {
        let mut hold = json!({ "action": "hold", "lease": lease, "sequence": sequence, "direction": "forward" });
        if sequence == 4 {
            hold["steer"] = steer.clone();
        }
        assert_eq!(bench.ask(hold).await.unwrap(), json!({ "accepted": true }));
        // The page sends a change at once, also when the last request was just answered.
        let pause = if sequence == 4 { 5 } else { 200 };
        tokio::time::sleep(Duration::from_millis(pause)).await;
    }
    let steps = bench.fake.steps.lock().unwrap().clone();
    let bend = steps.iter().position(|step| *step == (300, 45)).unwrap();
    assert_eq!(steps.iter().filter(|step| **step == (300, 45)).count(), 1);
    assert_eq!((steps[0], steps[bend + 1]), ((300, 0), (300, 0)));
    assert!(!steps.contains(&(0, 0)), "it never stood still: {steps:?}");
    let stop = json!({ "action": "stop", "lease": lease });
    assert_eq!(
        bench.ask(stop).await.unwrap(),
        json!({ "state": "stopAcknowledged" })
    );
}
