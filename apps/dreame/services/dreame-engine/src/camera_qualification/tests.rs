use super::*;
use aes::cipher::BlockEncryptMut;
use dreame_cloud::http::BoxFuture;
use dreame_cloud::{CloudConfig, HttpRequest, HttpResponse, HttpTransport, Region};
use std::sync::{Arc, Mutex};

const CODE: &str = "4821";
const FILE_KEY: &str = "0123456789abcdef";

/// A robot with a camera behind a code, and the cloud that keeps its photos.
struct Simulated {
    /// The answer to the code state, and to a wrong code.
    code_state: Value,
    code: &'static str,
    photo_reply: i64,
    /// The list that a new photo appears in.
    list: &'static str,
    free: u64,
    unlocked: Mutex<bool>,
    files: Mutex<Vec<(String, Value)>>,
    asked: Mutex<Vec<u64>>,
}

impl Default for Simulated {
    fn default() -> Self {
        Self {
            code_state: json!("1"),
            code: CODE,
            photo_reply: 0,
            list: "jpg",
            free: 100 << 20,
            unlocked: Mutex::new(false),
            files: Mutex::new(vec![("jpg".into(), json!({ "id": 7, "filepath": "old" }))]),
            asked: Mutex::default(),
        }
    }
}

impl Simulated {
    fn act(&self, params: &Value) -> Value {
        assert_eq!(params["siid"], CAMERA);
        let input = &params["in"][0];
        let piid = input["piid"].as_u64().unwrap();
        self.asked.lock().unwrap().push(piid);
        let value: Value = serde_json::from_str(input["value"].as_str().unwrap()).unwrap();
        assert_eq!(value["session"].as_str().unwrap().len(), 32);
        let out = |value: Value| json!({ "code": 0, "out": [{ "piid": piid, "value": value }] });
        match (params["aiid"].as_u64().unwrap(), piid) {
            (4, 1100) => out(self.code_state.clone()),
            (4, 1102) => {
                let right = format!("{:x}", Sha256::digest(self.code.as_bytes()));
                let good = value["oldcode"] == right;
                *self.unlocked.lock().unwrap() = good;
                out(json!(if good {
                    r#"{"code":2}"#
                } else {
                    r#"{"code":1,"fail":1}"#
                }))
            }
            (1, 5) => {
                if self.photo_reply == 0 {
                    assert!(*self.unlocked.lock().unwrap(), "a photo before the code");
                    let mut files = self.files.lock().unwrap();
                    let id = 100 + files.len();
                    let url = format!("https://files.invalid/{id}.jpg?secret");
                    let file = json!({ "id": id, "filepath": url, "key": FILE_KEY });
                    files.push((self.list.into(), file));
                }
                json!({ "code": self.photo_reply })
            }
            other => panic!("unexpected action: {other:?}"),
        }
    }
}

fn picture() -> Vec<u8> {
    [JPEG, &[0x55; 900]].concat()
}

fn stored() -> Vec<u8> {
    let key = format!("{:x}", Md5::digest(FILE_KEY));
    cbc::Encryptor::<aes::Aes256>::new_from_slices(key.as_bytes(), PHOTO_IV)
        .unwrap()
        .encrypt_padded_vec_mut::<Pkcs7>(&picture())
}

impl HttpTransport for Simulated {
    fn send(&self, req: HttpRequest) -> BoxFuture<'_, dreame_cloud::Result<HttpResponse>> {
        Box::pin(async move {
            let body = |value: Value| value.to_string().into_bytes();
            let sent: Value = serde_json::from_slice(&req.body).unwrap_or_default();
            let path = req.path();
            let body = if path.ends_with("/oauth/token") {
                body(json!({ "access_token": "test-access", "refresh_token": "test-refresh" }))
            } else if path.ends_with("/checkDevOssStorage") {
                body(json!({ "code": 0, "data": { "total": "209715200",
                    "used": (209_715_200 - self.free).to_string() } }))
            } else if path.ends_with("/userDidOssList") {
                let files = self.files.lock().unwrap();
                let records: Vec<_> = files
                    .iter()
                    .filter(|(list, _)| sent["type"] == list.as_str())
                    .map(|(_, file)| file)
                    .collect();
                body(json!({ "code": 0, "data": { "records": records } }))
            } else if req.url.starts_with("https://files.invalid/") {
                stored()
            } else {
                assert_eq!(
                    sent["data"]["method"], "action",
                    "only actions reach the robot"
                );
                let result = self.act(&sent["data"]["params"]);
                body(json!({ "code": 0, "data": { "result": result } }))
            };
            Ok(HttpResponse { status: 200, body })
        })
    }
}

/// Runs a whole trial and returns its report, what the robot was asked, and the saved photos.
async fn trial(robot: Simulated) -> (Value, Vec<u64>, Vec<Vec<u8>>) {
    let robot = Arc::new(robot);
    let config = CloudConfig::default().with_transport(robot.clone());
    let client = CloudClient::login_with(config, Region::Eu, "test@example.invalid", "test")
        .await
        .unwrap();
    let device = DeviceInfo {
        did: "test".into(),
        model: MODEL.into(),
        ..Default::default()
    };
    let output = std::env::temp_dir().join(Uuid::new_v4().to_string());
    std::fs::create_dir(&output).unwrap();
    let mut trial = Trial::new(&client, &device, &output);
    trial.photo_within = Duration::from_millis(1500);
    let report = trial.run(CODE).await;
    let photos = (1..=PHOTOS)
        .filter_map(|number| std::fs::read(output.join(format!("photo-{number}.jpg"))).ok())
        .collect();
    std::fs::remove_dir_all(&output).unwrap();
    let asked = robot.asked.lock().unwrap().clone();
    (report, asked, photos)
}

#[tokio::test]
async fn five_new_photos_are_opened_after_one_use_of_the_code() {
    let (report, asked, photos) = trial(Simulated::default()).await;
    assert_eq!(report["outcome"], "photosTaken", "{report}");
    assert_eq!(asked, [1100, 1102, 5, 5, 5, 5, 5]);
    assert_eq!(photos, vec![picture(); PHOTOS]);
    assert_eq!(report["photos"].as_array().unwrap().len(), PHOTOS);
    assert_eq!(report["filesBefore"], 1);
}

#[tokio::test]
async fn the_report_holds_no_code_address_or_file_key() {
    let (report, ..) = trial(Simulated::default()).await;
    let text = report.to_string();
    let hash = format!("{:x}", Sha256::digest(CODE));
    for secret in [CODE, &hash, FILE_KEY, "files.invalid", "secret"] {
        assert!(!text.contains(secret), "{secret} in {text}");
    }
}

#[tokio::test]
async fn a_wrong_code_is_sent_once_and_no_photo_is_asked_for() {
    let robot = Simulated {
        code: "9999",
        ..Default::default()
    };
    let (report, asked, photos) = trial(robot).await;
    assert_eq!(report["outcome"], "codeRefused");
    assert_eq!(asked, [1100, 1102]);
    assert!(photos.is_empty());
}

#[tokio::test]
async fn the_code_is_not_sent_to_a_locked_camera_or_one_without_a_code() {
    for (state, outcome) in [
        (json!(3), "cameraLocked"),
        (json!(r#"{"code":0,"FEATURE":"dock"}"#), "noCodeSet"),
    ] {
        let robot = Simulated {
            code_state: state,
            ..Default::default()
        };
        let (report, asked, _) = trial(robot).await;
        assert_eq!(report["outcome"], outcome);
        assert_eq!(asked, [1100]);
    }
}

#[tokio::test]
async fn a_refused_photo_or_full_storage_ends_the_trial() {
    let refusing = Simulated {
        photo_reply: -2,
        ..Default::default()
    };
    let (report, asked, _) = trial(refusing).await;
    assert_eq!(report["outcome"], "photoRefused");
    assert_eq!(report["detail"]["code"], -2);
    assert_eq!(asked, [1100, 1102, 5]);

    let full = Simulated {
        free: 1024,
        ..Default::default()
    };
    let (report, asked, _) = trial(full).await;
    assert_eq!(report["outcome"], "cloudStorageFull");
    assert!(asked.is_empty());
}

#[tokio::test]
async fn a_photo_that_lands_in_another_list_is_reported_there() {
    let robot = Simulated {
        list: "thumb",
        ..Default::default()
    };
    let (report, asked, photos) = trial(robot).await;
    assert_eq!(report["outcome"], "photoNotListed");
    assert_eq!(report["detail"]["otherLists"][0]["list"], "thumb");
    assert_eq!(asked, [1100, 1102, 5]);
    assert!(photos.is_empty());
}

#[test]
fn only_a_whole_photo_under_its_own_key_opens() {
    assert_eq!(decrypt(&stored(), FILE_KEY), Some(picture()));
    assert_eq!(decrypt(&picture(), ""), Some(picture()));
    assert_eq!(decrypt(&stored(), "another"), None);
    assert_eq!(decrypt(&stored()[..64], FILE_KEY), None);
}

#[test]
fn shapes_keep_names_and_hide_values() {
    let event = json!(
        r#"{"operType":"takephoto","result":0,"status":0,"session":"0123456789abcdef",
        "did":123456789,"file":"a/b.jpg"}"#
    );
    assert_eq!(
        shape(&event, 0),
        json!({ "operType": "takephoto", "result": 0, "status": 0, "session": "<text 16>",
            "did": "<number>", "file": "<text 7>" })
    );
}
