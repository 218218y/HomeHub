//! The video service of Alibaba (LinkVisual), which carries the live picture of the robot.
//!
//! The owner's Dreame account gives a short code. The service exchanges it for a session of its own,
//! and that session asks for the address of one stream. Every request is signed for the Dreamehome
//! app. Its key is not part of this repository: the owner enters it.
//!
//! Protocol: github.com/apocaliss92/nodedreame (MIT).
use super::secret::Secret;
use crate::activity::{self, Level};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use dreame_cloud::http::{HttpRequest, HttpTransport, Method};
use dreame_cloud::{CloudClient, Region};
use hmac::{Hmac, Mac};
use md5::{Digest, Md5};
use serde_json::{Value, json};
use sha2::Sha256;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::time::Instant;
use uuid::Uuid;

const DELEGATION: &str = "/dreame-smarthome/aliIot/getAuthCodeV3";
const LOGIN: &str = "/api/prd/loginbyoauth.json";
const SESSION: &str = "/account/createSessionByAuthCode";
const STREAM: &str = "/vision/customer/stream/query";
const TALK: &str = "/vision/customer/voice/intercom/start";
const REGISTER: &str = "/app/aepauth/handle";
const JSON: &str = "application/json; charset=UTF-8";
const FORM: &str = "application/x-www-form-urlencoded; charset=UTF-8";
/// The camera of the robot is still starting.
const STARTING: i64 = 9201;
const STREAM_WITHIN: Duration = Duration::from_secs(30);

const VIDEO_LOGIN: &str = "videoLogin";

/// What came back from a step that failed.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Reply {
    None,
    Refusal(Option<i64>),
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Failed {
    pub(super) step: &'static str,
    pub(super) reply: Reply,
}

impl Failed {
    pub(super) const fn silent(step: &'static str) -> Self {
        let reply = Reply::None;
        Self { step, reply }
    }

    pub(super) const fn refusal(step: &'static str, code: Option<i64>) -> Self {
        let reply = Reply::Refusal(code);
        Self { step, reply }
    }

    /// The service does not know the key of the app, or no longer accepts it. A fault of the service
    /// itself says nothing about the key.
    pub(super) fn is_key_refused(&self) -> bool {
        let broken = matches!(self.reply, Reply::Refusal(Some(500..=599)));
        self.step == VIDEO_LOGIN && matches!(self.reply, Reply::Refusal(_)) && !broken
    }

    /// Writes the step and the code to the activity log. The text of an answer can name the account.
    pub(super) fn recorded(self) -> Self {
        let code = match self.reply {
            Reply::None => format!("{}.noAnswer", self.step),
            Reply::Refusal(None) => format!("{}.refused", self.step),
            Reply::Refusal(Some(code)) => format!("{}.{code}", self.step),
        };
        activity::record(Level::Warn, "camera-video", &code, None);
        self
    }
}

pub(super) struct AppKey {
    key: String,
    secret: String,
}

impl AppKey {
    pub(super) fn read(text: &str) -> Option<Self> {
        let (key, secret) = text.trim().split_once(':')?;
        let plain = |part: &str| {
            (1..=64).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_alphanumeric())
        };
        (plain(key) && plain(secret)).then(|| Self {
            key: key.into(),
            secret: secret.into(),
        })
    }

    pub(super) fn text(&self) -> String {
        format!("{}:{}", self.key, self.secret)
    }
}

/// Where one stream can be read or sent, once.
pub(super) struct Stream {
    pub(super) url: String,
    pub(super) secret: Option<Secret>,
}

/// This computer, as the video service knows it.
pub(super) struct Identity {
    pub(super) name: String,
    pub(super) product: String,
    pub(super) secret: String,
}

pub(super) struct Service<'a> {
    http: &'a dyn HttpTransport,
    app: AppKey,
    region: &'static str,
}

/// The region of the video service that belongs to a region of the Dreame cloud. `ap-southeast-1` was
/// measured with the L20, and `eu-central-1` is what nodedreame uses.
fn region(account: &Region) -> &'static str {
    match account.code() {
        Some("eu" | "ru") => "eu-central-1",
        Some("us") => "us-east-1",
        Some("cn") => "cn-shanghai",
        _ => "ap-southeast-1",
    }
}

enum Body {
    Json(Value),
    Form(&'static str, String),
}

struct Moment {
    date: String,
    ms: u128,
    nonce: String,
}

impl Moment {
    fn now() -> Self {
        let now = SystemTime::now();
        Self {
            date: httpdate::fmt_http_date(now),
            ms: now
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis(),
            nonce: Uuid::new_v4().to_string().to_uppercase(),
        }
    }
}

fn percent_encoded(text: &str) -> String {
    let mut encoded = String::with_capacity(text.len() * 2);
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn signed(app: &AppKey, host: &str, path: &str, body: Body, moment: Moment) -> HttpRequest {
    let (kind, stage, digest, resource, bytes) = match body {
        Body::Json(value) => {
            let text = value.to_string();
            let digest = STANDARD.encode(Md5::digest(text.as_bytes()));
            (JSON, true, digest, path.to_owned(), text)
        }
        Body::Form(name, value) => {
            let text = format!("{name}={}", percent_encoded(&value));
            let resource = format!("{path}?{name}={value}");
            (FORM, false, String::new(), resource, text)
        }
    };
    let mut names = vec![
        ("X-Ca-Key", app.key.clone()),
        ("X-Ca-Nonce", moment.nonce),
        ("X-Ca-Timestamp", moment.ms.to_string()),
        ("X-Ca-Version", "1".into()),
    ];
    if stage {
        names.insert(2, ("X-Ca-Stage", "RELEASE".into()));
    }
    let block: String = names.iter().map(|(n, v)| format!("{n}:{v}\n")).collect();
    let text = format!(
        "POST\n{JSON}\n{digest}\n{kind}\n{}\n{block}{resource}",
        moment.date
    );
    let signature = Hmac::<sha1::Sha1>::new_from_slice(app.secret.as_bytes())
        .map(|mac| STANDARD.encode(mac.chain_update(text.as_bytes()).finalize().into_bytes()))
        .unwrap_or_default();
    let listed: Vec<_> = names.iter().map(|(name, _)| *name).collect();
    let mut headers = vec![
        ("content-type".to_owned(), kind.to_owned()),
        ("accept".into(), JSON.into()),
        ("date".into(), moment.date),
        ("x-ca-signature".into(), signature),
        ("x-ca-signature-method".into(), "HmacSHA1".into()),
        ("x-ca-signature-headers".into(), listed.join(",")),
    ];
    if !digest.is_empty() {
        headers.push(("content-md5".into(), digest));
    }
    headers.extend(names.into_iter().map(|(n, v)| (n.to_lowercase(), v)));
    HttpRequest {
        method: Method::Post,
        url: format!("https://{host}{path}"),
        headers,
        body: bytes.into_bytes(),
    }
}

/// A key or a vector of 16 bytes, which the service may send as text, hexadecimal or Base64.
fn sixteen(text: &str) -> Option<[u8; 16]> {
    if let Ok(plain) = text.as_bytes().try_into() {
        return Some(plain);
    }
    if text.len() == 32 && text.bytes().all(|b| b.is_ascii_hexdigit()) {
        let mut bytes = [0; 16];
        for (at, byte) in bytes.iter_mut().enumerate() {
            *byte = u8::from_str_radix(text.get(at * 2..at * 2 + 2)?, 16).ok()?;
        }
        return Some(bytes);
    }
    STANDARD.decode(text).ok()?.try_into().ok()
}

fn hex_hmac(secret: &str, text: &str) -> String {
    Hmac::<sha1::Sha1>::new_from_slice(secret.as_bytes())
        .map(|mac| mac.chain_update(text.as_bytes()).finalize().into_bytes())
        .map(|bytes| bytes.iter().map(|byte| format!("{byte:02x}")).collect())
        .unwrap_or_default()
}

fn failed(step: &'static str, reply: &Value) -> Failed {
    let code = reply["code"].as_i64();
    Failed::refusal(step, code.or_else(|| reply["data"]["code"].as_i64()))
}

impl<'a> Service<'a> {
    pub(super) fn new(http: &'a dyn HttpTransport, app: AppKey, account: &Region) -> Self {
        let region = region(account);
        Self { http, app, region }
    }

    async fn post(
        &self,
        step: &'static str,
        host: String,
        path: &str,
        body: Body,
    ) -> Result<Value, Failed> {
        let request = signed(&self.app, &host, path, body, Moment::now());
        let reply = self
            .http
            .send(request)
            .await
            .map_err(|_| Failed::silent(step))?;
        serde_json::from_slice(&reply.body)
            .map_err(|_| Failed::refusal(step, Some(reply.status.into())))
    }

    /// Exchanges the owner's Dreame account for a session of the video service.
    pub(super) async fn sign_in(&self, client: &CloudClient) -> Result<String, Failed> {
        let grant = client
            .post_api(DELEGATION, json!({ "os": "iOS" }), false)
            .await
            .ok()
            .and_then(|reply| reply["data"].as_str().map(str::to_owned))
            .ok_or_else(|| Failed::silent("videoAccount"))?;
        let app = &self.app.key;
        let device = Uuid::new_v4();
        let short: String = Uuid::new_v4()
            .simple()
            .to_string()
            .chars()
            .take(20)
            .collect();
        let request = json!({
            "authCode": grant, "oauthAppKey": app, "oauthPlateform": 23,
            "riskControlInfo": {
                "appKey": app, "appVersion": "1895", "brand": "Apple", "createIfNotExist": "true",
                "deviceId": device, "locale": "en-US", "model": "iPhone16,2", "netType": "wifi",
                "openaccountVersion": "3.4.0.27", "platform": "iPhone", "platformName": "iOS",
                "platformVersion": "26.5.2", "sdkVersion": "3.4.0.27", "USE_H5_NC": "true",
                "USE_OA_PWD_ENCRYPT": "true", "utdid": short,
            },
        });
        let host = format!("living-account.{}.aliyuncs.com", self.region);
        let form = Body::Form("loginByOauthRequest", request.to_string());
        let reply = self.post(VIDEO_LOGIN, host, LOGIN, form).await?;
        let account = reply["data"]["data"]["loginSuccessResult"]["sid"]
            .as_str()
            .ok_or_else(|| failed(VIDEO_LOGIN, &reply))?;
        let request = json!({
            "request": { "appKey": app, "authCode": account, "accountType": "OA_SESSION" },
        });
        let reply = self
            .ask("videoSession", (SESSION, "1.0.4"), request, None)
            .await?;
        let token = reply["data"]["iotToken"].as_str();
        token
            .map(str::to_owned)
            .ok_or_else(|| failed("videoSession", &reply))
    }

    async fn ask(
        &self,
        step: &'static str,
        (path, version): (&str, &str),
        params: Value,
        token: Option<&str>,
    ) -> Result<Value, Failed> {
        let mut request = json!({ "apiVer": version, "language": "en-US", "appKey": self.app.key });
        if let Some(token) = token {
            request["iotToken"] = json!(token);
        }
        let body = json!({
            "id": Uuid::new_v4().to_string().to_uppercase(), "version": "1.0.0",
            "params": params, "request": request,
        });
        let host = format!("{}.api-iot.aliyuncs.com", self.region);
        self.post(step, host, path, Body::Json(body)).await
    }

    /// Asks for the address of one stream, as long as the camera is still starting.
    async fn address(
        &self,
        step: &'static str,
        method: (&str, &str),
        params: Value,
        token: &str,
        (url, keys): (&str, &str),
    ) -> Result<Stream, Failed> {
        let started = Instant::now();
        loop {
            let reply = self.ask(step, method, params.clone(), Some(token)).await?;
            let data = &reply["data"];
            if let Some(url) = data[url].as_str().filter(|url| !url.is_empty()) {
                let part = |name: &str| sixteen(data[keys][name].as_str()?);
                let secret = part("key").zip(part("iv"));
                return Ok(Stream {
                    url: url.to_owned(),
                    secret: secret.map(|(key, iv)| Secret(key, iv)),
                });
            }
            let waiting = matches!(reply["code"].as_i64(), Some(STARTING | 200 | 0));
            if !waiting || started.elapsed() > STREAM_WITHIN {
                return Err(failed(step, &reply));
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }

    /// The live stream of the robot, encrypted.
    pub(super) async fn stream(&self, token: &str, channel: &str) -> Result<Stream, Failed> {
        let params = json!({
            "iotId": channel, "streamType": 0, "clientType": "iOS", "cacheDuration": 3000,
            "relayEncrypted": true, "relayEncryptType": 0, "needDomainName": true,
            "enablePortPredict": true, "enableWebSocket": true, "forceIFrame": true,
        });
        let answer = ("relayUrl", "relayDecryptKey");
        self.address("videoStream", (STREAM, "2.2.0"), params, token, answer)
            .await
    }

    /// The channel on which the robot hears, while its live stream runs. Sound on it is always encrypted.
    pub(super) async fn talk(&self, token: &str, channel: &str) -> Result<Stream, Failed> {
        let params = json!({ "iotId": channel, "enablePrePlay": false, "encryptType": 0 });
        self.address(
            "talkStream",
            (TALK, "2.0.3"),
            params,
            token,
            ("url", "cryptoKey"),
        )
        .await
    }

    /// Makes this computer known as a phone with the app would be. `computer` always gives the same identity.
    pub(super) async fn register(&self, token: &str, computer: &str) -> Result<Identity, Failed> {
        let computer = format!("{:x}", Sha256::digest(computer.as_bytes()));
        let (client, serial) = (&computer[..8], &computer[8..40]);
        let time = Moment::now().ms.to_string();
        let text = format!(
            "appKey{}clientId{client}deviceSn{serial}timestamp{time}",
            self.app.key
        );
        let params = json!({ "authInfo": {
            "clientId": client, "deviceSn": serial, "timestamp": time,
            "sign": hex_hmac(&self.app.secret, &text),
        }});
        let step = "talkIdentity";
        let reply = self
            .ask(step, (REGISTER, "1.0.0"), params, Some(token))
            .await?;
        let part = |name: &str| reply["data"][name].as_str().map(str::to_owned);
        let parts = part("deviceName")
            .zip(part("productKey"))
            .zip(part("deviceSecret"));
        let ((name, product), secret) = parts.ok_or_else(|| failed(step, &reply))?;
        Ok(Identity {
            name,
            product,
            secret,
        })
    }

    /// The server at which a phone with the app stays connected.
    pub(super) fn presence_host(&self) -> String {
        format!("public.itls.{}.aliyuncs.com", self.region)
    }
}

impl Identity {
    pub(super) fn id(&self) -> String {
        format!("{}&{}", self.name, self.product)
    }

    pub(super) fn password(&self) -> String {
        let Self { name, product, .. } = self;
        let text = format!("clientId{}deviceName{name}productKey{product}", self.id());
        hex_hmac(&self.secret, &text).to_uppercase()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A request of the real app and its signature, from the tests of nodedreame. The file is local.
    #[test]
    fn a_captured_request_gets_the_same_signature() {
        let Ok(path) = std::env::var("DREAME_VIDEO_VECTOR") else {
            return;
        };
        let vector: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let app = AppKey::read(vector["app"].as_str().unwrap()).unwrap();
        let moment = Moment {
            date: vector["date"].as_str().unwrap().into(),
            ms: vector["ms"].as_u64().unwrap().into(),
            nonce: vector["nonce"].as_str().unwrap().into(),
        };
        let body = Body::Form("request", vector["request"].as_str().unwrap().into());
        let request = signed(&app, "host.invalid", "/api/prd/connect.json", body, moment);
        assert_eq!(
            request.header("x-ca-signature"),
            vector["signature"].as_str()
        );
    }

    #[test]
    fn keys_are_read_in_every_form() {
        let bytes = *b"0123456789abcdef";
        assert_eq!(sixteen("0123456789abcdef"), Some(bytes));
        assert_eq!(sixteen("30313233343536373839616263646566"), Some(bytes));
        assert_eq!(sixteen(&STANDARD.encode(bytes)), Some(bytes));
        assert_eq!(sixteen("short"), None);
        assert!(AppKey::read("1:").is_none() && AppKey::read(" 1:2a\n").is_some());
    }
}
