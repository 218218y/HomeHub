//! Commands that take more than one write, against a robot that keeps what it is told.
use super::*;
use crate::journal::{Entry, Journal};
use dreame_cloud::http::BoxFuture;
use dreame_cloud::{
    CloudClient, CloudConfig, DeviceInfo, HttpRequest, HttpResponse, HttpTransport, Region,
};
use dreame_map::{
    Frame, Trailer,
    header::{FrameType, Header, Pose},
};
use dreame_model::enums::CodeEnum;
use std::sync::{Arc, Mutex};

/// Vacuuming with the pads lifted, as 4:23 packs it.
const SWEEP: i64 = 0x02_0a_02;

#[derive(Default)]
struct Kept {
    /// The rooms in the order the robot keeps. Empty: it keeps none.
    order: Vec<u32>,
    mode: i64,
    route: i64,
    cleaning: bool,
    written: Vec<&'static str>,
}

/// How the robot answers a new order of the rooms.
#[derive(Clone, Copy, PartialEq)]
enum NewOrder {
    Keeps,
    Ignores,
    Refuses,
}

struct Fake {
    kept: Mutex<Kept>,
    new_order: NewOrder,
}

impl Fake {
    fn envelope(&self) -> String {
        let mut trailer = json!({
            "curid": "1",
            "seg_inf": {"1": {"type": 0}, "2": {"type": 0}, "3": {"type": 0}},
            "cleanset": {"1": [1, 3, 1, 1], "2": [1, 3, 1, 1], "3": [1, 3, 1, 1]},
        });
        let order = &self.kept.lock().unwrap().order;
        if !order.is_empty() {
            trailer["cleanareaorder"] = order
                .iter()
                .zip(1..)
                .map(|(id, place)| json!({id.to_string(): place}))
                .collect();
        }
        Frame {
            header: Header {
                map_id: 1,
                frame_id: 0,
                frame_type: FrameType::I,
                robot: Pose::new(0, 0, 0),
                charger: Pose::new(0, 0, 0),
                grid_size: 50,
                width: 3,
                height: 1,
                left: 25,
                top: 25,
            },
            pixels: vec![1, 2, 3],
            aes: None,
            trailer: Trailer::from_value(trailer).unwrap(),
        }
        .encode()
        .unwrap()
    }

    fn properties(&self) -> Value {
        let kept = self.kept.lock().unwrap();
        let (state, task) = if kept.cleaning {
            (State::Sweeping, TaskStatus::SegmentCleaning)
        } else {
            (State::Charging, TaskStatus::Completed)
        };
        json!([
            {"siid":2,"piid":1,"code":0,"value":state.code()},
            {"siid":4,"piid":7,"code":0,"value":task.code()},
            {"siid":4,"piid":25,"code":0,"value":SelfWashBaseStatus::Idle.code()},
            {"siid":4,"piid":23,"code":0,"value":kept.mode},
            {"siid":4,"piid":50,"code":0,"value":json!([
                {"k":"SmartHost","v":0}, {"k":"CleanRoute","v":kept.route}
            ]).to_string()},
        ])
    }

    fn write(&self, property: &Value) -> Value {
        let mut kept = self.kept.lock().unwrap();
        if property["piid"] == 23 {
            kept.mode = property["value"].as_i64().unwrap();
            kept.written.push("mode");
        } else {
            let route: Value = serde_json::from_str(property["value"].as_str().unwrap()).unwrap();
            assert_eq!(route["k"], "CleanRoute");
            kept.route = route["v"].as_i64().unwrap();
            kept.written.push("route");
        }
        json!([{"code":0}])
    }

    fn act(&self, action: &Value) -> Value {
        let mut kept = self.kept.lock().unwrap();
        if (action["siid"].as_i64(), action["aiid"].as_i64()) == (Some(6), Some(2)) {
            kept.written.push("order");
            let edit: Value =
                serde_json::from_str(action["in"][0]["value"].as_str().unwrap()).unwrap();
            if self.new_order == NewOrder::Keeps {
                kept.order = edit["cleanareaorder"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|room| room.as_object().unwrap().keys().next().unwrap())
                    .map(|id| id.parse().unwrap())
                    .collect();
            }
            return json!({"code": i64::from(self.new_order == NewOrder::Refuses)});
        }
        assert_eq!((&action["siid"], &action["aiid"]), (&json!(4), &json!(1)));
        kept.written.push("start");
        kept.cleaning = true;
        json!({"code":0})
    }
}

impl HttpTransport for Fake {
    fn send(&self, req: HttpRequest) -> BoxFuture<'_, dreame_cloud::Result<HttpResponse>> {
        Box::pin(async move {
            let text = |body: String| {
                Ok(HttpResponse {
                    status: 200,
                    body: body.into_bytes(),
                })
            };
            let path = req.path().to_owned();
            if path.ends_with("/live") {
                return text(self.envelope());
            }
            if path.ends_with("/saved") {
                let map = json!({"name": "", "angle": "0", "map": self.envelope()});
                return text(json!({"mapstr": [map], "curr_id": 1}).to_string());
            }
            if path.ends_with("/oauth/token") {
                return text(
                    json!({"access_token":"test-access","refresh_token":"test-refresh"})
                        .to_string(),
                );
            }
            let body: Value = serde_json::from_slice(&req.body)
                .unwrap_or_else(|_| panic!("unexpected request: {path}"));
            let data = if path.ends_with("/iotstatus/props") {
                match body["keys"].as_str().unwrap() {
                    "6.8" => json!([{"key": "6.8", "value": r#"{"obj_name":"saved"}"#}]),
                    "6.3" => json!([{"key": "6.3", "value": "live"}]),
                    _ => json!([]),
                }
            } else if path.ends_with("/getDownloadUrl") {
                let object = body["filename"].as_str().unwrap();
                json!(format!("https://maps.example.invalid/{object}"))
            } else {
                let params = &body["data"]["params"];
                json!({"result": match body["data"]["method"].as_str().unwrap() {
                    "get_properties" => self.properties(),
                    "set_properties" => self.write(&params[0]),
                    "action" => self.act(params),
                    method => panic!("unexpected method: {method}"),
                }})
            };
            text(json!({"code":0,"success":true,"data":data}).to_string())
        })
    }
}

async fn run(fake: &Arc<Fake>, request: &Request) -> Outcome {
    let config = CloudConfig::default().with_transport(fake.clone());
    let client = CloudClient::login_with(config, Region::Eu, "test@example.invalid", "test")
        .await
        .unwrap();
    let robot = Robot::cloud(
        Arc::new(client),
        DeviceInfo {
            did: "test".into(),
            model: "dreame.vacuum.r2253w".into(),
            firmware: "4.3.6_1639".into(),
            ..Default::default()
        },
    );
    let id = uuid::Uuid::new_v4();
    let dir = std::env::temp_dir().join(format!("dreame-test-{id}"));
    let journal = Journal::new(&dir);
    let mut entry = Entry {
        device_id: uuid::Uuid::new_v4(),
        dispatched: Some(false),
        ..Entry::default()
    };
    journal.reserve(id, &entry).unwrap();
    let (_signal, stop) = tokio::sync::watch::channel(0);
    let mut dispatch = Dispatch {
        authorize: None,
        id,
        journal: &journal,
        entry: &mut entry,
        deadline: tokio::time::Instant::now() + Duration::from_secs(25),
    };
    let outcome = execute(&robot, request, false, false, stop, &mut dispatch).await;
    std::fs::remove_dir_all(dir).unwrap();
    outcome.unwrap()
}

async fn clean(saved: &[u32], chosen: &[u32], new_order: NewOrder) -> (Outcome, Kept) {
    let fake = Arc::new(Fake {
        kept: Mutex::new(Kept {
            order: saved.into(),
            mode: SWEEP,
            route: 1,
            ..Kept::default()
        }),
        new_order,
    });
    let frame = Frame::decode(&fake.envelope(), None, None).unwrap();
    let map = dreame_map::Map::from_frame(&frame, 2, true).unwrap();
    let request = Request::Rooms {
        map_id: serde_json::from_value(json!("1")).unwrap(),
        revision: crate::maps::map_revision(&map),
        rooms: chosen.into(),
        passes: None,
        expected_mode: None,
    };
    let outcome = run(&fake, &request).await;
    let kept = std::mem::take(&mut *fake.kept.lock().unwrap());
    (outcome, kept)
}

#[tokio::test]
async fn rooms_are_cleaned_in_the_order_in_which_they_were_chosen() {
    let (outcome, kept) = clean(&[2, 1, 3], &[1, 2], NewOrder::Keeps).await;
    assert!(matches!(outcome, Outcome::Verified), "{outcome:?}");
    assert_eq!(kept.written, ["order", "start"]);
    assert_eq!(kept.order, [1, 2, 3]);
}

#[tokio::test]
async fn an_order_that_needs_no_change_or_that_the_robot_does_not_keep_is_not_written() {
    for saved in [&[3, 1, 2][..], &[]] {
        let (outcome, kept) = clean(saved, &[1, 2], NewOrder::Keeps).await;
        assert!(matches!(outcome, Outcome::Verified), "{outcome:?}");
        assert_eq!(kept.written, ["start"]);
        assert_eq!(kept.order, saved);
    }
}

#[tokio::test]
async fn an_order_that_the_robot_does_not_take_is_told_and_the_rooms_are_cleaned() {
    let (refused, ignored) = tokio::join!(
        clean(&[2, 1, 3], &[1, 2], NewOrder::Refuses),
        clean(&[2, 1, 3], &[1, 2], NewOrder::Ignores)
    );
    for (outcome, kept) in [refused, ignored] {
        assert_eq!(json!(outcome), "roomOrderUnconfirmed");
        assert_eq!(kept.written, ["order", "start"]);
    }
}

#[tokio::test]
async fn a_new_mode_that_mops_begins_with_its_most_thorough_route() {
    // The robot offers fewer routes when it vacuums, alone or while it mops.
    for (value, thorough_route, written, route) in [
        ("mop", true, &["mode", "route"][..], 3),
        ("sweepThenMop", true, &["mode", "route"], 3),
        ("both", true, &["mode", "route"], 1),
        ("mop", false, &["mode"], 4),
    ] {
        let fake = Arc::new(Fake {
            kept: Mutex::new(Kept {
                mode: SWEEP,
                route: 4,
                ..Kept::default()
            }),
            new_order: NewOrder::Keeps,
        });
        let request = Request::Mode {
            value: value.into(),
            thorough_route,
        };
        let outcome = run(&fake, &request).await;
        assert!(matches!(outcome, Outcome::Verified), "{value}: {outcome:?}");
        let kept = fake.kept.lock().unwrap();
        assert_eq!((&kept.written[..], kept.route), (written, route), "{value}");
    }
}
