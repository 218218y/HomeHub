//! The engine's half of the contract with the page. The page's half is
//! `contract-tests/engine-contract.test.mjs`; both read the files in `contract-tests/shared`.
use crate::device_runtime::{Observation, publish_status};
use crate::{Bridge, Live, Robot, fault::Intact};
use crate::{commands::Request, exclusion_run, native_shortcuts::editor::Edit, views::View};
use dreame_cloud::{CloudClient, CloudConfig, DeviceInfo, Region};
use dreame_cloud::{PropId, RawValue};
use dreame_model::{DecodeContext, Status, codec::cleaning_mode::ModePolarity};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::{collections::BTreeSet, sync::Arc, time::Instant};
use uuid::Uuid;

const REQUESTS: &str = include_str!("../../../contract-tests/shared/requests.json");
const DEVICE: Uuid = Uuid::from_u128(0x3333_3333_3333_4333_8333_3333_3333_3333);

fn examples(name: &str) -> Vec<Value> {
    let all: Value = serde_json::from_str(REQUESTS).unwrap();
    all[name].as_array().unwrap().clone()
}

/// Every name that a tagged request accepts, as serde itself lists them.
fn accepted<T: DeserializeOwned>(tag: &str, wrap: impl Fn(Value) -> Value) -> BTreeSet<String> {
    let Err(error) = serde_json::from_value::<T>(wrap(json!({ tag: "?" }))) else {
        panic!("an unknown {tag} was accepted");
    };
    let message = error.to_string();
    let names = message.split_once("expected one of ").unwrap().1;
    names
        .split('`')
        .skip(1)
        .step_by(2)
        .map(str::to_owned)
        .collect()
}

fn sent<'a>(values: impl IntoIterator<Item = &'a Value>, tag: &str) -> BTreeSet<String> {
    values
        .into_iter()
        .map(|value| value[tag].as_str().unwrap().to_owned())
        .collect()
}

fn read_all<T: DeserializeOwned>(values: &[Value]) {
    for value in values {
        if let Err(error) = serde_json::from_value::<T>(value.clone()) {
            panic!("the page may send {value}, but the engine answers: {error}");
        }
    }
}

#[test]
fn the_engine_reads_everything_the_page_may_send_and_the_page_knows_every_request() {
    let commands = examples("commands");
    read_all::<Request>(&commands);
    let mut kinds = sent(&commands, "kind");
    // The engine creates this stage by itself; a page never sends it.
    assert!(kinds.insert("startAllStage".into()));
    assert_eq!(kinds, accepted::<Request>("kind", |value| value));
    for (kind, field, rest) in [
        ("setting", "setting", json!({})),
        ("editMap", "edit", json!({"mapId":"7", "revision":"r"})),
        ("schedule", "change", json!({"revision": DEVICE})),
    ] {
        let nested = commands.iter().filter(|value| value["kind"] == kind);
        let known = accepted::<Request>("kind", |value| {
            let mut request = rest.clone();
            request["kind"] = json!(kind);
            request[field] = value;
            request
        });
        assert_eq!(
            sent(nested.map(|value| &value[field]), "kind"),
            known,
            "{kind}"
        );
    }

    let edits = examples("nativeShortcutEdits");
    read_all::<Edit>(&edits);
    assert_eq!(
        sent(&edits, "operation"),
        accepted::<Edit>("operation", |value| value)
    );
    let views = examples("mapViews");
    read_all::<View>(&views);
}

fn example_status() -> Status {
    let mut status = Status::new(DecodeContext {
        polarity: ModePolarity::Tasshack,
        mop_pad_lifting: true,
        self_wash_base: true,
        ..DecodeContext::default()
    });
    let auto_switch = json!([
        {"k":"AutoDry","v":1}, {"k":"MopExtrSwitch","v":1}, {"k":"SbrushExtrSwitch","v":0},
        {"k":"LessColl","v":1}, {"k":"MaterialDirectionClean","v":0}, {"k":"CarpetFineClean","v":1},
        {"k":"LacuneMopScalable","v":0}, {"k":"MopScalable2","v":1}, {"k":"SmartDrying","v":0},
        {"k":"FillinLight","v":1}, {"k":"PetPartClean","v":0}, {"k":"ExtrFreq","v":7},
        {"k":"StainIdentify","v":1}, {"k":"SuperWash","v":0}, {"k":"BackWashType","v":1},
        {"k":"MeticulousTwist","v":1}, {"k":"CleanRoute","v":1}, {"k":"CleanType","v":0},
        {"k":"SuctionMax","v":0}, {"k":"SmartHost","v":0}, {"k":"HotWash","v":1}
    ]);
    let quiet_hours = json!([{"id":1,"en":true,"st":"22:00","et":"07:00","wk":127}]);
    let off_peak = json!({"enable":true,"startTime":"23:00","endTime":"06:00"});
    for (siid, piid, value) in [
        (2, 1, 13),
        (2, 2, 0),
        (3, 1, 88),
        (3, 2, 1),
        (4, 2, 0),
        (4, 3, 0),
        (4, 4, 1),
        (4, 5, 2),
        (4, 6, 1),
        (4, 7, 0),
        (4, 11, 1),
        (4, 12, 1),
        (4, 17, 0),
        (4, 23, 0x02_0a_00),
        (4, 25, 2),
        (4, 26, 0),
        (4, 27, 0),
        (4, 28, 2),
        (4, 33, 1),
        (4, 34, 1),
        (4, 36, 1),
        (4, 37, 1),
        (4, 40, 3),
        (4, 45, 0),
        (4, 46, 1),
        (4, 51, 1),
        (4, 64, 40),
        (7, 1, 60),
        (15, 2, 1),
        (27, 1, 0),
        (27, 2, 0),
        (27, 3, 0),
        (27, 4, 0),
        (28, 1, 16),
        (28, 2, 1),
        (28, 8, 1),
        (28, 14, 1),
        (28, 15, 0),
        (28, 16, 1),
        (28, 22, 1),
        (28, 27, 0),
        (28, 29, 1),
        (28, 46, 1),
        (28, 47, 90),
        (28, 52, 1),
        (28, 86, 1),
    ] {
        status.update(PropId::new(siid, piid), &RawValue::Int(value));
    }
    for (siid, piid, value) in [(4, 50, auto_switch), (5, 4, quiet_hours), (3, 3, off_peak)] {
        status.update(PropId::new(siid, piid), &RawValue::Str(value.to_string()));
    }
    status
}

struct Offline;
impl dreame_cloud::HttpTransport for Offline {
    fn send(
        &self,
        request: dreame_cloud::HttpRequest,
    ) -> dreame_cloud::http::BoxFuture<'_, dreame_cloud::Result<dreame_cloud::HttpResponse>> {
        assert!(
            request.path().ends_with("/oauth/token"),
            "the example needs no robot"
        );
        let body = br#"{"access_token":"test","refresh_token":"test"}"#.to_vec();
        Box::pin(async move { Ok(dreame_cloud::HttpResponse { status: 200, body }) })
    }
}

/// A snapshot made by the same functions that make the published one.
async fn example_snapshot(data: std::path::PathBuf) -> Value {
    let client = CloudClient::login_with(
        CloudConfig::default().with_transport(Arc::new(Offline)),
        Region::Eu,
        "test@example.invalid",
        "test",
    )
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
    let device = json!({"id":DEVICE, "name":"Robot", "model":"dreame.vacuum.r2253w", "firmware":"4.3.6_1639"});
    let app = Bridge::new("127.0.0.1:38731".into(), Default::default(), data.clone());
    let mut snapshot = crate::empty("connecting");
    snapshot["devices"] = json!([device]);
    snapshot["device"] = device;
    let epoch = app.reset(snapshot);
    publish_status(
        &app,
        epoch,
        &robot,
        &example_status(),
        Instant::now(),
        Observation::Http(Vec::new()),
    );

    let marker = data.join("command-receipts");
    std::fs::create_dir_all(&marker).unwrap();
    std::fs::write(
        marker.join("coordinated.lock"),
        json!({"device":DEVICE}).to_string(),
    )
    .unwrap();
    app.update(epoch, |live: &mut Live| {
        exclusion_run::project_authority(&data, DEVICE, &mut live.snapshot)
    });
    exclusion_run::project_run(
        axum::extract::State(app.clone()),
        axum::extract::Path(DEVICE),
        axum::Json(
            serde_json::from_value(json!({
                "run": {"id":DEVICE, "state":"dispatching", "stage":0, "total":2, "program":"sweepThenMop",
                    "controlPaused":true, "stopVerified":true, "stopUnconfirmed":true, "startUnconfirmed":true,
                    "stationPending":true, "durableControl":true, "mapHold":"held", "nativeHoldControl":true,
                    "mapHeld":true, "controlIntent":{"revision":1, "action":"pause", "status":"applying"}},
                "regularPlansAvailable":true, "regularPlansReady":true, "mapHoldReady":true, "shortcutReady":true,
                "regularAreaReady":true, "shortcutReview":true,
                "shortcut":{"request":DEVICE, "held":1, "admitted":null, "stages":1}
            }))
            .unwrap(),
        ),
    )
    .await
    .unwrap();
    app.live.read().intact().snapshot.clone()
}

/// Moments and the identity of this run of the engine differ every time.
fn settle(value: &mut Value) {
    let Value::Object(fields) = value else { return };
    for (key, field) in fields {
        match key.as_str() {
            "runtimeGeneration" => *field = json!(DEVICE),
            key if key.ends_with("At") && field.is_u64() => *field = json!(1_797_330_000_000_u64),
            _ => settle(field),
        }
    }
}

#[tokio::test]
async fn the_page_is_tested_on_the_snapshot_this_engine_publishes() {
    let data = std::env::temp_dir().join(format!("dreame-contract-{}", Uuid::new_v4()));
    let mut snapshot = example_snapshot(data.clone()).await;
    std::fs::remove_dir_all(data).unwrap();
    settle(&mut snapshot);
    let file = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/contract-tests/shared/snapshot.json"
    );
    if std::env::var_os("HOMEHUB_UPDATE_CONTRACT").is_some() {
        let text = serde_json::to_string_pretty(&snapshot).unwrap() + "\n";
        std::fs::write(file, text).unwrap();
    }
    let saved: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
    assert_eq!(
        saved, snapshot,
        "the published snapshot changed: run this test with HOMEHUB_UPDATE_CONTRACT=1, then npm run test:contracts"
    );
}

#[test]
fn the_page_is_tested_on_every_state_of_a_temporary_zone() {
    let file = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/contract-tests/shared/zone-phases.json"
    );
    let saved: Vec<String> = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
    assert_eq!(saved, crate::exclusion_run::REPORTED_PHASES);
}
