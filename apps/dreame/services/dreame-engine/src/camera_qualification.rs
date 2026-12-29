//! A supervised trial of the robot's own photo command. It opens a camera session with the
//! owner's code, asks for photos and looks for them in the photo list of the account.
//! It never moves the robot, never starts live video and deletes nothing.
use crate::{account, commands, lock_data_store};
use aes::cipher::block_padding::Pkcs7;
use aes::cipher::{BlockDecryptMut, KeyIvInit};
use dreame_cloud::{ActionId, CloudClient, DeviceInfo};
use md5::Md5;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::IsTerminal;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use uuid::Uuid;

const MODEL: &str = "dreame.vacuum.r2253w";
const CAMERA: u32 = 10001;
const OPERATE: ActionId = ActionId::new(CAMERA, 1);
const ACCESS_CODE: ActionId = ActionId::new(CAMERA, 4);
const TAKE_PHOTO: u32 = 5;
const READ_CODE_STATE: u32 = 1100;
const VERIFY_CODE: u32 = 1102;

const PHOTO_LIST: &str = "/dreame-user-iot/iotoss/userDidOssList?current=1&size=10000";
const STORAGE: &str = "/dreame-user-iot/iotoss/checkDevOssStorage";
/// The kinds of files in the list. A photo is expected in the first one.
const LISTS: [&str; 3] = ["jpg", "gif", "thumb"];
const PHOTO_IV: &[u8; 16] = b"aebf8c52e26a4767";
const JPEG: &[u8] = &[0xff, 0xd8, 0xff];

const PHOTOS: usize = 5;
const REPLY_WITHIN: Duration = Duration::from_secs(12);
const PHOTO_WITHIN: Duration = Duration::from_secs(30);
const LIST_EVERY: Duration = Duration::from_secs(1);
const SPACE_NEEDED: u64 = 2 * 1024 * 1024;

/// Reads the four digits from the calling script. A terminal would show them while they are typed.
fn read_code() -> anyhow::Result<String> {
    let input = std::io::stdin();
    anyhow::ensure!(
        !input.is_terminal(),
        "start this trial with scripts/Test-DreameCamera.bat"
    );
    let mut line = String::new();
    input.read_line(&mut line)?;
    let code = line.trim_start_matches('\u{feff}').trim();
    anyhow::ensure!(
        code.len() == 4 && code.bytes().all(|digit| digit.is_ascii_digit()),
        "the camera code must have four digits; nothing was sent"
    );
    Ok(code.to_owned())
}

pub(super) async fn run_from_command_line() -> anyhow::Result<()> {
    let folder = |name: &str| -> anyhow::Result<PathBuf> {
        std::env::var_os(name)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute() && path.is_dir())
            .ok_or_else(|| anyhow::anyhow!("start this trial with scripts/Test-DreameCamera.bat"))
    };
    let data = folder("DREAME_QUALIFICATION_DATA")?;
    let output = folder("DREAME_CAMERA_OUTPUT")?;
    let code = read_code()?;
    let _lock = lock_data_store(&data)?;
    let robot = tokio::time::timeout(
        Duration::from_secs(20),
        account::qualification_model(&data, MODEL),
    )
    .await
    .map_err(|_| anyhow::anyhow!("the Dreame account did not answer in time"))??;
    let ready = tokio::time::timeout(
        REPLY_WITHIN,
        commands::drive_qualification_status(&robot, false),
    )
    .await
    .is_ok_and(|read| read.is_ok_and(|status| status.is_some()));
    anyhow::ensure!(
        ready,
        "the L20 must be idle, off the dock and free of faults; nothing was sent"
    );

    let link = robot.cloud_link();
    let trial = Trial::new(&link.client, &link.device, &output);
    let mut events = robot
        .events()
        .map_err(|_| anyhow::anyhow!("the live event stream is unavailable"))?;
    let started = Instant::now();
    let mut heard = Vec::new();
    let mut report = {
        let work = trial.run(&code);
        tokio::pin!(work);
        let mut listening = true;
        loop {
            tokio::select! {
                report = &mut work => break report,
                event = events.next(), if listening => match event {
                    Some(event) => heard.extend(camera_event(started, &event)),
                    None => listening = false,
                },
            }
        }
    };
    events.stop().await;
    report["model"] = json!(link.device.model);
    report["firmware"] = json!(link.device.firmware);
    report["events"] = json!(heard);
    std::fs::write(
        output.join("report.json"),
        serde_json::to_vec_pretty(&report)?,
    )?;
    println!("Result: {}", report["outcome"].as_str().unwrap_or_default());
    Ok(())
}

/// What the robot reported about its camera, without any value that could identify or open a photo.
fn camera_event(started: Instant, event: &dreame::Event) -> Option<Value> {
    let ms = started.elapsed().as_millis();
    match event {
        dreame::Event::Status { changed, status } => {
            let values: Vec<_> = changed
                .iter()
                .filter(|id| id.siid == CAMERA)
                .map(|id| {
                    let value = status.raw.get(id).map(|raw| shape(&raw.to_json(), 0));
                    json!({ "piid": id.piid, "value": value })
                })
                .collect();
            (!values.is_empty()).then(|| json!({ "ms": ms, "changed": values }))
        }
        dreame::Event::RobotEvent { siid, eiid, .. } if *siid == CAMERA => {
            Some(json!({ "ms": ms, "event": eiid }))
        }
        _ => None,
    }
}

/// The structure of a value: names, small numbers and single words. Everything else is only sized.
fn shape(value: &Value, depth: usize) -> Value {
    match value {
        Value::Null | Value::Bool(_) => value.clone(),
        Value::Number(number) if number.as_i64().is_some_and(|n| n.abs() < 10_000) => value.clone(),
        Value::Number(_) => json!("<number>"),
        Value::String(text) => match serde_json::from_str::<Value>(text) {
            Ok(inner @ (Value::Object(_) | Value::Array(_))) if depth < 3 => {
                shape(&inner, depth + 1)
            }
            _ if text.len() <= 12 && text.bytes().all(|b| b.is_ascii_alphabetic()) => value.clone(),
            _ => json!(format!("<text {}>", text.len())),
        },
        Value::Array(items) if depth < 3 => {
            items.iter().take(4).map(|v| shape(v, depth + 1)).collect()
        }
        Value::Object(members) if depth < 3 => members
            .iter()
            .map(|(name, member)| (name.clone(), shape(member, depth + 1)))
            .collect(),
        _ => json!("<nested>"),
    }
}

/// The answer that the camera service puts in the first output: a number, or a `code` in JSON text.
fn answer(result: &Value) -> Option<Value> {
    let value = result.pointer("/out/0/value")?;
    match value {
        Value::String(text) => serde_json::from_str(text).ok(),
        _ => Some(value.clone()),
    }
}

fn answer_code(answer: &Value) -> Option<i64> {
    answer.as_i64().or_else(|| answer["code"].as_i64())
}

/// Photos are stored as AES-256-CBC. The key is the hexadecimal MD5 of the `key` of their record.
fn decrypt(stored: &[u8], key: &str) -> Option<Vec<u8>> {
    if stored.starts_with(JPEG) {
        return Some(stored.to_vec());
    }
    let key = format!("{:x}", Md5::digest(key.as_bytes()));
    let cipher = cbc::Decryptor::<aes::Aes256>::new_from_slices(key.as_bytes(), PHOTO_IV).ok()?;
    let photo = cipher.decrypt_padded_vec_mut::<Pkcs7>(stored).ok()?;
    photo.starts_with(JPEG).then_some(photo)
}

struct Trial<'a> {
    client: &'a CloudClient,
    device: &'a DeviceInfo,
    output: &'a Path,
    session: String,
    photo_within: Duration,
}

/// Why no photo came of a request, in the words of the report.
struct Failed {
    outcome: &'static str,
    detail: Value,
}

impl Failed {
    fn new(outcome: &'static str, detail: Value) -> Self {
        Self { outcome, detail }
    }
}

impl<'a> Trial<'a> {
    fn new(client: &'a CloudClient, device: &'a DeviceInfo, output: &'a Path) -> Self {
        Self {
            client,
            device,
            output,
            session: Uuid::new_v4().simple().to_string(),
            photo_within: PHOTO_WITHIN,
        }
    }

    async fn run(&self, code: &str) -> Value {
        let mut report = json!({ "photos": [] });
        let outcome = match self.attempt(code, &mut report).await {
            Ok(()) => "photosTaken",
            Err(failed) => {
                report["detail"] = failed.detail;
                failed.outcome
            }
        };
        report["outcome"] = json!(outcome);
        report
    }

    async fn attempt(&self, code: &str, report: &mut Value) -> Result<(), Failed> {
        self.check_storage(report).await?;
        // The list is read before anything is sent, so that only a photo of this trial counts.
        let mut known = HashSet::new();
        for list in LISTS {
            self.new_file(list, &mut known).await.map_err(|error| {
                Failed::new("photoListUnavailable", json!({ "error": kind(&error) }))
            })?;
        }
        report["filesBefore"] = json!(known.len());
        self.unlock(code, report).await?;
        let mut photos = Vec::new();
        for number in 1..=PHOTOS {
            let taken = self.photo(number, &mut known).await;
            if let Ok(photo) = &taken {
                println!("Photo {number}: {} ms", photo["readyMs"]);
                photos.push(photo.clone());
                report["photos"] = json!(photos);
            }
            taken?;
        }
        Ok(())
    }

    async fn check_storage(&self, report: &mut Value) -> Result<(), Failed> {
        let reply = self
            .client
            .post_api(STORAGE, json!({ "did": self.device.did }), true)
            .await;
        let bytes = |name: &str| {
            let value = &reply.as_ref().ok()?["data"][name];
            value.as_u64().or_else(|| value.as_str()?.parse().ok())
        };
        let (Some(total), Some(used)) = (bytes("total"), bytes("used")) else {
            report["storage"] = json!("unknown");
            return Ok(());
        };
        report["storage"] = json!({ "total": total, "used": used });
        if total.saturating_sub(used) < SPACE_NEEDED {
            return Err(Failed::new("cloudStorageFull", Value::Null));
        }
        Ok(())
    }

    /// Opens the session. The code is sent once at most: the robot locks its camera after a few misses.
    async fn unlock(&self, code: &str, report: &mut Value) -> Result<(), Failed> {
        let state = self
            .ask(
                ACCESS_CODE,
                READ_CODE_STATE,
                json!({ "open": true, "session": self.session }),
            )
            .await
            .map_err(|error| {
                Failed::new("codeStateUnavailable", json!({ "error": kind(&error) }))
            })?;
        report["codeState"] = shape(&state, 0);
        match answer(&state).as_ref().and_then(answer_code) {
            Some(2) => return Ok(()),
            Some(3) => return Err(Failed::new("cameraLocked", Value::Null)),
            Some(0) => return Err(Failed::new("noCodeSet", Value::Null)),
            _ => {}
        }
        let hash = format!("{:x}", Sha256::digest(code.as_bytes()));
        let reply = self
            .ask(
                ACCESS_CODE,
                VERIFY_CODE,
                json!({ "oldcode": hash, "lazymode": 0, "session": self.session }),
            )
            .await
            .map_err(|error| Failed::new("codeUnconfirmed", json!({ "error": kind(&error) })))?;
        report["codeReply"] = shape(&reply, 0);
        match answer(&reply).as_ref().and_then(answer_code) {
            Some(2) => Ok(()),
            Some(3) => Err(Failed::new("cameraLocked", Value::Null)),
            _ => Err(Failed::new("codeRefused", Value::Null)),
        }
    }

    async fn photo(&self, number: usize, known: &mut HashSet<String>) -> Result<Value, Failed> {
        let started = Instant::now();
        let reply = self
            .ask(OPERATE, TAKE_PHOTO, json!({ "session": self.session }))
            .await;
        let reply_ms = started.elapsed().as_millis();
        let sent = match &reply {
            Ok(result) if result["code"].as_i64().unwrap_or(0) == 0 => json!("accepted"),
            Ok(result) => return Err(Failed::new("photoRefused", shape(result, 0))),
            // The robot often carries out a command whose answer was lost, so the list decides.
            Err(error) => json!(kind(error)),
        };
        let mut listed_ms = None;
        let mut record = Value::Null;
        while started.elapsed() < self.photo_within {
            if record.is_null()
                && let Ok(Some(found)) = self.new_file(LISTS[0], known).await
            {
                listed_ms = Some(started.elapsed().as_millis());
                record = found;
            }
            if let Some(url) = record["filepath"].as_str() {
                // The record can appear before its file is complete.
                if let Ok(stored) = self.client.fetch_bytes(url).await {
                    let key = record["key"].as_str().unwrap_or_default();
                    let Some(photo) = decrypt(&stored, key) else {
                        let detail = json!({ "bytes": stored.len(), "record": shape(&record, 0) });
                        return Err(Failed::new("photoUnreadable", detail));
                    };
                    let ready_ms = started.elapsed().as_millis();
                    std::fs::write(self.output.join(format!("photo-{number}.jpg")), &photo)
                        .map_err(|_| Failed::new("photoNotSaved", Value::Null))?;
                    return Ok(json!({
                        "reply": sent, "replyMs": reply_ms, "listedMs": listed_ms,
                        "readyMs": ready_ms, "bytes": photo.len(), "record": shape(&record, 0),
                    }));
                }
            }
            tokio::time::sleep(LIST_EVERY).await;
        }
        let outcome = if record.is_null() {
            "photoNotListed"
        } else {
            "photoNotDownloaded"
        };
        let mut elsewhere = Vec::new();
        for list in &LISTS[1..] {
            if let Ok(Some(found)) = self.new_file(list, known).await {
                elsewhere.push(json!({ "list": list, "record": shape(&found, 0) }));
            }
        }
        Err(Failed::new(
            outcome,
            json!({
                "reply": sent, "replyMs": reply_ms, "record": shape(&record, 0),
                "otherLists": elsewhere,
            }),
        ))
    }

    /// Reads one list of the robot's files, remembers all of it and returns a record not seen before.
    async fn new_file(
        &self,
        list: &str,
        known: &mut HashSet<String>,
    ) -> dreame_cloud::Result<Option<Value>> {
        let body = json!({ "did": self.device.did, "type": list });
        let reply = self.client.post_api(PHOTO_LIST, body, true).await?;
        let records = reply
            .pointer("/data/records")
            .or_else(|| reply.get("records"));
        let mut new = None;
        for record in records.and_then(Value::as_array).into_iter().flatten() {
            if known.insert(record["id"].to_string()) {
                new = Some(record.clone());
            }
        }
        Ok(new)
    }

    async fn ask(&self, action: ActionId, input: u32, value: Value) -> dreame_cloud::Result<Value> {
        let input = vec![json!({ "piid": input, "value": value.to_string() })];
        tokio::time::timeout(REPLY_WITHIN, self.client.action(self.device, action, input))
            .await
            .unwrap_or(Err(dreame_cloud::Error::NoAck))
    }
}

/// The kind of an error. Its text can hold an address, so it stays out of the report.
fn kind(error: &dreame_cloud::Error) -> &'static str {
    match error {
        dreame_cloud::Error::NoAck => "noAnswer",
        dreame_cloud::Error::Api { .. } => "refusedByCloud",
        _ => "cloudUnavailable",
    }
}

#[cfg(test)]
mod tests;
