//! What the robot's camera service and the photo list of the Dreame cloud are asked, and what they
//! answer. The protocol and its measurements: `apps/dreame/research/camera/continuation-20261229.md`.
use aes::cipher::block_padding::Pkcs7;
use aes::cipher::{BlockDecryptMut, KeyIvInit};
use dreame::CloudRobot;
use dreame_cloud::{ActionId, Error, Result};
use md5::Md5;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::Duration;
use uuid::Uuid;

const CAMERA: u32 = 10001;
pub(super) const OPERATE: ActionId = ActionId::new(CAMERA, 1);
pub(super) const TALK: ActionId = ActionId::new(CAMERA, 2);
const ACCESS_CODE: ActionId = ActionId::new(CAMERA, 4);
pub(super) const PREPARE: ActionId = ActionId::new(CAMERA, 7);
const TAKE_PHOTO: u32 = 5;
const READ_CODE_STATE: u32 = 1100;
const VERIFY_CODE: u32 = 1102;
const REPLY_WITHIN: Duration = Duration::from_secs(12);
/// The robot locks its camera after so many wrong codes.
const TRIES: u64 = 5;

pub(super) const WHOLE_LIST: usize = 10_000;
const NEWEST: usize = 20;
const PHOTO_LIST: &str = "/dreame-user-iot/iotoss/userDidOssList";
const STORAGE: &str = "/dreame-user-iot/iotoss/checkDevOssStorage";
const PHOTO_IV: &[u8; 16] = b"aebf8c52e26a4767";
const JPEG: &[u8] = &[0xff, 0xd8, 0xff];

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Access {
    Open,
    CodeNeeded { tries_left: Option<u64> },
    Locked,
    NoCode,
}

impl Access {
    fn read(result: &Value) -> Result<Self> {
        let value = result.pointer("/out/0/value").cloned().unwrap_or_default();
        let value = match &value {
            Value::String(text) => serde_json::from_str(text).unwrap_or_default(),
            _ => value,
        };
        match value.as_i64().or_else(|| value["code"].as_i64()) {
            Some(0) => Ok(Self::NoCode),
            Some(1) => Ok(Self::CodeNeeded {
                tries_left: value["fail"]
                    .as_u64()
                    .map(|fail| TRIES.saturating_sub(fail)),
            }),
            Some(2) => Ok(Self::Open),
            Some(3) => Ok(Self::Locked),
            _ => Err(Error::Decode("unknown camera access".into())),
        }
    }
}

pub(super) async fn ask(
    link: &CloudRobot,
    action: ActionId,
    input: u32,
    value: Value,
) -> Result<Value> {
    let input = vec![json!({ "piid": input, "value": value.to_string() })];
    let reply = link.client.action(&link.device, action, input);
    tokio::time::timeout(REPLY_WITHIN, reply)
        .await
        .unwrap_or(Err(Error::NoAck))
}

pub(super) async fn access(link: &CloudRobot, session: Uuid) -> Result<Access> {
    let value = json!({ "open": true, "session": session.simple().to_string() });
    Access::read(&ask(link, ACCESS_CODE, READ_CODE_STATE, value).await?)
}

pub(super) async fn verify(link: &CloudRobot, session: Uuid, code: &str) -> Result<Access> {
    let hash = format!("{:x}", Sha256::digest(code.as_bytes()));
    let value = json!({ "oldcode": hash, "lazymode": 0, "session": session.simple().to_string() });
    Access::read(&ask(link, ACCESS_CODE, VERIFY_CODE, value).await?)
}

/// The code of the robot's answer. Zero: the photo is on its way to the cloud.
pub(super) async fn take_photo(link: &CloudRobot, session: Uuid) -> Result<i64> {
    let value = json!({ "session": session.simple().to_string() });
    let reply = ask(link, OPERATE, TAKE_PHOTO, value).await?;
    Ok(reply["code"].as_i64().unwrap_or(0))
}

#[derive(Clone)]
pub(crate) struct Photo {
    pub(super) id: String,
    /// Milliseconds since 1970. Zero when the record does not tell.
    pub(super) taken_at: i64,
    url: String,
    key: String,
}

impl Photo {
    fn read(record: &Value) -> Option<Self> {
        // Other categories are pictures that the robot took by itself.
        if record["category"].as_i64().unwrap_or(0) != 0 {
            return None;
        }
        let url = record["filepath"].as_str()?;
        Some(Self {
            id: match &record["id"] {
                Value::String(id) => id.clone(),
                Value::Number(id) => id.to_string(),
                _ => return None,
            },
            taken_at: named_time(url)
                .or_else(|| utc_time(record["uploadTime"].as_str()?))
                .unwrap_or(0),
            url: url.to_owned(),
            key: record["key"].as_str().unwrap_or_default().to_owned(),
        })
    }
}

/// Files are often named by the moment they were made: seconds or milliseconds since 1970.
fn named_time(url: &str) -> Option<i64> {
    let name = url.split('?').next()?.rsplit('/').next()?;
    let digits = name.split(|c: char| !c.is_ascii_digit()).next()?;
    let number: i64 = digits.parse().ok()?;
    match digits.len() {
        10 => Some(number * 1000),
        13 => Some(number),
        _ => None,
    }
    // Between the years 2020 and 2100. Any other number is not a time.
    .filter(|time| (1_577_836_800_000..4_102_444_800_000).contains(time))
}

/// Reads `2026-12-30 03:23:08`. The record names no time zone; UTC is what other clients of this cloud assume.
fn utc_time(text: &str) -> Option<i64> {
    let mut parts = text
        .split(['-', ' ', 'T', ':'])
        .map(|part| part.parse::<i64>().ok());
    let mut next = || parts.next().flatten();
    let (year, month, day) = (next()?, next()?, next()?);
    let (hour, minute, second) = (next()?, next()?, next()?);
    // Days since 1970 in the Gregorian calendar, with years that begin in March.
    let (year, month) = if month > 2 {
        (year, month - 3)
    } else {
        (year - 1, month + 9)
    };
    let days = year * 365 + year / 4 - year / 100 + year / 400 + (month * 153 + 2) / 5 + day - 1;
    Some((((days - 719_468) * 24 + hour) * 60 + minute) * 60_000 + second * 1000)
}

pub(super) async fn photos(link: &CloudRobot, size: usize) -> Result<Vec<Photo>> {
    let path = format!("{PHOTO_LIST}?current=1&size={size}");
    let body = json!({ "did": link.device.did, "type": "jpg" });
    let reply = link.client.post_api(&path, body, true).await?;
    let records = reply["data"]["records"]
        .as_array()
        .ok_or_else(|| Error::Decode("no photo list".into()))?;
    Ok(records.iter().filter_map(Photo::read).collect())
}

/// How much of the list to read for a photo that was just taken. The order is not documented,
/// so a short page is enough only where the list itself shows that the newest come first.
pub(super) fn page_with_newest(photos: &[Photo]) -> usize {
    match (photos.first(), photos.last()) {
        (Some(first), Some(last)) if first.taken_at > last.taken_at => NEWEST,
        _ => WHOLE_LIST,
    }
}

/// Used and total bytes of the robot's storage in the cloud.
pub(super) async fn storage(link: &CloudRobot) -> Option<(u64, u64)> {
    let body = json!({ "did": link.device.did });
    let reply = link.client.post_api(STORAGE, body, true).await.ok()?;
    let bytes = |name: &str| {
        let value = &reply["data"][name];
        value.as_u64().or_else(|| value.as_str()?.parse().ok())
    };
    Some((bytes("used")?, bytes("total")?))
}

pub(super) async fn download(link: &CloudRobot, photo: &Photo) -> Result<Vec<u8>> {
    let stored = link.client.fetch_bytes(&photo.url).await?;
    decrypt(&stored, &photo.key).ok_or_else(|| Error::Decode("not a photo".into()))
}

/// Photos are stored as AES-256-CBC. The key is the hexadecimal MD5 of the `key` of their record.
pub(super) fn decrypt(stored: &[u8], key: &str) -> Option<Vec<u8>> {
    if stored.starts_with(JPEG) {
        return Some(stored.to_vec());
    }
    let key = format!("{:x}", Md5::digest(key.as_bytes()));
    let cipher = cbc::Decryptor::<aes::Aes256>::new_from_slices(key.as_bytes(), PHOTO_IV).ok()?;
    let photo = cipher.decrypt_padded_vec_mut::<Pkcs7>(stored).ok()?;
    photo.starts_with(JPEG).then_some(photo)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use aes::cipher::BlockEncryptMut;

    pub(crate) const FILE_KEY: &str = "0123456789abcdef";

    pub(crate) fn picture() -> Vec<u8> {
        [JPEG, &[0x55; 900]].concat()
    }

    pub(crate) fn stored() -> Vec<u8> {
        let key = format!("{:x}", Md5::digest(FILE_KEY));
        cbc::Encryptor::<aes::Aes256>::new_from_slices(key.as_bytes(), PHOTO_IV)
            .unwrap()
            .encrypt_padded_vec_mut::<Pkcs7>(&picture())
    }

    #[test]
    fn only_a_whole_photo_under_its_own_key_opens() {
        assert_eq!(decrypt(&stored(), FILE_KEY), Some(picture()));
        assert_eq!(decrypt(&picture(), ""), Some(picture()));
        assert_eq!(decrypt(&stored(), "another"), None);
        assert_eq!(decrypt(&stored()[..64], FILE_KEY), None);
    }

    #[test]
    fn the_time_of_a_photo_is_read_from_its_name_or_its_upload() {
        assert_eq!(utc_time("1970-01-01 00:00:00"), Some(0));
        assert_eq!(utc_time("2026-12-30 03:23:08"), Some(1_798_600_988_000));
        assert_eq!(utc_time("2028-02-29 23:59:59"), Some(1_835_481_599_000));
        assert_eq!(utc_time("yesterday"), None);
        let named = |name: &str| named_time(&format!("https://files.invalid/a/{name}?Expires=17"));
        assert_eq!(named("1798600988_photo.jpg"), Some(1_798_600_988_000));
        assert_eq!(named("1798600988123.jpg"), Some(1_798_600_988_123));
        assert_eq!(named("0000000001.jpg"), None);
        assert_eq!(named("photo.jpg"), None);
    }

    #[test]
    fn answers_of_the_robot_are_read_as_a_number_or_as_text() {
        let read = |value: Value| Access::read(&json!({ "out": [{ "value": value }] })).ok();
        assert_eq!(read(json!(2)), Some(Access::Open));
        assert_eq!(read(json!("3")), Some(Access::Locked));
        assert_eq!(read(json!(r#"{"code":0}"#)), Some(Access::NoCode));
        let refused = Access::CodeNeeded {
            tries_left: Some(3),
        };
        assert_eq!(read(json!(r#"{"code":1,"fail":2}"#)), Some(refused));
        assert_eq!(read(json!("")), None);
        assert_eq!(read(Value::Null), None);
    }
}
