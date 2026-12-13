//! Voice prompts, not the voice assistant. Vendor wire mapping: Tasshack
//! dreame-vacuum/dreame/{types,device}.py: VOICE_PACKET_ID / VOICE_CHANGE_STATUS / VOICE_CHANGE.
use crate::{Api, App, commands, robot_context};
use axum::{Json, Router, body::Bytes, extract::{Path, Query, State}, http::{StatusCode, header}, routing::get};
use dreame_cloud::{PropId, RawValue};
use dreame_model::{Command, Status};
use flate2::bufread::GzDecoder;
use md5::{Md5, Digest};
use sha2::Sha256;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashSet, io::Read, net::Ipv4Addr, time::{Duration, Instant}};
use uuid::Uuid;

pub const MAX_UPLOAD: usize = 16 * 1024 * 1024;
const MAX_EXPANDED: u64 = 32 * 1024 * 1024;
const MODEL: &str = "dreame.vacuum.r2253w";
const PACK: PropId = PropId::new(7, 2);
const PROGRESS: PropId = PropId::new(7, 3);
const INSTALL: PropId = PropId::new(7, 4);
const PORT: u16 = 38749;
const TTS_HASH: &str = "9ad41e077ba768d94a50aec81be477b9ca182aa8e93c97f5bbd6d5e8002a98fa";

#[derive(Deserialize)]
struct CatalogPack { id: String, name: String, url: String, md5: String, size: usize }
fn catalog() -> Vec<CatalogPack> {
    serde_json::from_str(include_str!("voice_catalog_r2253w.json")).expect("checked bundled catalog")
}
fn code(value: &str) -> bool {
    !value.is_empty() && value.len() <= 16 && value.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}
fn private(ip: Ipv4Addr) -> bool { ip.is_private() && !matches!(ip.octets()[3], 0 | 255) }
fn octal(bytes: &[u8]) -> anyhow::Result<usize> {
    Ok(usize::from_str_radix(std::str::from_utf8(bytes)?.trim_matches(|c| c == '\0' || c == ' '), 8)?)
}
// Strict flat regular-file GNU/USTAR subset used by the original L20 pack.
// No extraction, links, long paths, PAX, sparse members, extra members or trailing data.
fn validate_archive(bytes: &[u8]) -> anyhow::Result<()> {
    anyhow::ensure!(!bytes.is_empty() && bytes.len() <= MAX_UPLOAD, "invalid compressed size");
    let mut expanded = Vec::new();
    let mut decoder = GzDecoder::new(bytes);
    decoder.by_ref().take(MAX_EXPANDED + 1).read_to_end(&mut expanded)?;
    anyhow::ensure!(expanded.len() as u64 <= MAX_EXPANDED && decoder.get_ref().is_empty(), "expanded size limit or trailing gzip data");
    let expected: HashSet<_> = include_str!("voice_files_r2253w.txt").lines().collect();
    let mut seen = HashSet::new();
    let mut pos = 0;
    loop {
        let h = expanded.get(pos..pos+512).ok_or_else(|| anyhow::anyhow!("missing tar end"))?;
        if h.iter().all(|b| *b == 0) {
            anyhow::ensure!(expanded.len()-pos >= 1024 && expanded[pos..].iter().all(|b| *b == 0), "invalid tar end");
            break;
        }
        anyhow::ensure!(&h[257..262] == b"ustar" && matches!(h[156], b'0' | 0) && h[157..257].iter().all(|b| *b == 0) && h[345..512].iter().all(|b| *b == 0), "unsupported tar header");
        let checksum: usize = h.iter().enumerate().map(|(i,b)| if (148..156).contains(&i) {32} else {usize::from(*b)}).sum();
        anyhow::ensure!(octal(&h[148..156])? == checksum, "tar checksum");
        let end = h[..100].iter().position(|b| *b == 0).unwrap_or(100);
        anyhow::ensure!(h[end..100].iter().all(|b| *b == 0) && octal(&h[100..108])? <= 0o777, "invalid member name or mode");
        let name = std::str::from_utf8(&h[..end])?;
        anyhow::ensure!(expected.contains(name) && seen.insert(name), "unexpected or duplicate member");
        let size = octal(&h[124..136])?;
        anyhow::ensure!(size > 0 && size <= 1024*1024, "invalid member size");
        let start = pos + 512;
        let data = expanded.get(start..start+size).ok_or_else(|| anyhow::anyhow!("truncated member"))?;
        if name == "tts.json" {
            anyhow::ensure!(format!("{:x}", Sha256::digest(data)) == TTS_HASH, "L20 settings must remain unchanged");
        } else {
            // Vorbis identification packet starts after Ogg page header + lacing table.
            anyhow::ensure!(data.len() >= 58 && &data[..4] == b"OggS" && data[4] == 0 && data[5] & 2 != 0, "invalid Ogg page");
            let offset = 27 + usize::from(data[26]);
            let ident = data.get(offset..offset+30).ok_or_else(|| anyhow::anyhow!("missing Vorbis header"))?;
            anyhow::ensure!(&ident[..7] == b"\x01vorbis" && ident[7..11] == [0;4] && ident[11] == 1 && ident[12..16] == 16000u32.to_le_bytes(), "expected mono 16kHz Vorbis");
        }
        pos = start + size.div_ceil(512)*512;
    }
    anyhow::ensure!(seen == expected, "missing L20 members");
    Ok(())
}
fn property(status: &Status, id: PropId) -> Value {
    status.raw.get(&id).and_then(|v| serde_json::to_value(v).ok()).unwrap_or(Value::Null)
}
fn progress(status: &Status) -> Value {
    let value = property(status, PROGRESS);
    value.as_str().and_then(|s| serde_json::from_str::<Value>(s).ok()).unwrap_or(value)
}
async fn observe(robot: &dreame::Robot) -> Result<Status, StatusCode> {
    tokio::time::timeout(Duration::from_secs(7), commands::fresh(robot, &[PACK, PROGRESS]))
        .await.map_err(|_| StatusCode::GATEWAY_TIMEOUT)?.map_err(|_| StatusCode::BAD_GATEWAY)
}
fn scoped(app: &App, device: Uuid) -> Result<(std::sync::Arc<dreame::Robot>, u64), StatusCode> {
    let (robot, epoch) = robot_context(app)?;
    if app.live.read().unwrap().selected_device() != Some(device) { return Err(StatusCode::CONFLICT); }
    if robot.cloud_link().device.model != MODEL { return Err(StatusCode::NOT_IMPLEMENTED); }
    Ok((robot, epoch))
}
pub async fn status(State(app): State<App>, Path(device): Path<Uuid>) -> Api<Value> {
    let (robot, epoch) = scoped(&app, device)?;
    let status = observe(&robot).await?;
    if app.live.read().unwrap().epoch != epoch { return Err(StatusCode::CONFLICT); }
    let current = property(&status, PACK);
    let busy = app.voice_attempt.lock().unwrap().is_some_and(|(id, at)| id == device && at.elapsed() < Duration::from_secs(90));
    Ok(Json(json!({"current": current, "progress": progress(&status), "available": current.is_string() && status.raw.contains_key(&PROGRESS), "cooldown": busy,
        "catalog": catalog().iter().map(|p| json!({"id":p.id,"name":p.name})).collect::<Vec<_>>() })))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Official { id: String }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Custom { id: String, address: Ipv4Addr }

async fn dispatch(app: &App, device: Uuid, id: &str, url: &str, md5: &str, size: usize) -> Api<Value> {
    let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let (robot, epoch) = scoped(app, device)?;
    if app.voice_attempt.lock().unwrap().is_some_and(|(d, at)| d == device && at.elapsed() < Duration::from_secs(90))
        || crate::exclusion_run::controls_locked(&app.data_dir, device)
        || crate::drive::NavigationRecord::blocked(&app.data_dir, device)
        || crate::drive::MotionRecord::blocked(&app.data_dir, device) { return Err(StatusCode::CONFLICT); }
    let stop = app.stop.subscribe();
    let activity = tokio::time::timeout(Duration::from_secs(7), commands::idle_observation(&robot)).await
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?.map_err(|_| StatusCode::CONFLICT)?;
    if commands::phase(&activity) != "docked" { return Err(StatusCode::CONFLICT); }
    let status = observe(&robot).await?;
    if !property(&status, PACK).is_string() || !status.raw.contains_key(&PROGRESS) { return Err(StatusCode::NOT_IMPLEMENTED); }
    let p = progress(&status);
    if matches!(p.get("state").and_then(Value::as_str), Some("downloading" | "installing" | "updating")) { return Err(StatusCode::CONFLICT); }
    if stop.has_changed().unwrap_or(true) || app.live.read().unwrap().epoch != epoch { return Err(StatusCode::CONFLICT); }
    let payload = json!({"id":id,"url":url,"md5":md5,"size":size}).to_string();
    *app.voice_attempt.lock().unwrap() = Some((device, Instant::now()));
    // Never retry an uncertain delivery. Acceptance is not installation success.
    let outcome = match tokio::time::timeout(Duration::from_secs(12), commands::send_once(&robot, &Command::write(INSTALL, RawValue::Str(payload)))).await {
        Ok(Ok(Some(0))) => "accepted", Ok(Ok(Some(_))) => "rejected", _ => "unknown",
    };
    Ok(Json(json!({"outcome":outcome,"id":id})))
}
pub async fn official(State(app): State<App>, Path(device): Path<Uuid>, Json(input): Json<Official>) -> Api<Value> {
    let pack = catalog().into_iter().find(|p| p.id == input.id).ok_or(StatusCode::BAD_REQUEST)?;
    dispatch(&app, device, &pack.id, &pack.url, &pack.md5, pack.size).await
}
pub async fn custom(State(app): State<App>, Path(device): Path<Uuid>, Query(input): Query<Custom>, bytes: Bytes) -> Api<Value> {
    scoped(&app, device)?;
    if !code(&input.id) || catalog().iter().any(|p| p.id == input.id) || !private(input.address) { return Err(StatusCode::BAD_REQUEST); }
    let checked = bytes.clone();
    tokio::task::spawn_blocking(move || validate_archive(&checked)).await.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .map_err(|_| StatusCode::UNPROCESSABLE_ENTITY)?;
    let md5 = format!("{:x}", Md5::digest(&bytes));
    let size = bytes.len();
    // Bind only the user-selected private interface; no filesystem or HomeHub API is served here.
    let listener = tokio::net::TcpListener::bind((input.address, PORT)).await.map_err(|_| StatusCode::CONFLICT)?;
    let path = format!("/{}/voice.tar.gz", Uuid::new_v4());
    let server = Router::new().route(&path, get(move || { let body = bytes.clone(); async move { ([(header::CONTENT_TYPE,"application/gzip"), (header::CACHE_CONTROL,"no-store")], body) } }));
    let url = format!("http://{}:{}{}", input.address, PORT, path);
    // The robot downloads asynchronously. Keep the narrow listener alive even if the browser closes.
    let task = tokio::spawn(async move { let _ = tokio::time::timeout(Duration::from_secs(300), async { axum::serve(listener, server).await }).await; });
    let result = dispatch(&app, device, &input.id, &url, &md5, size).await;
    if result.as_ref().is_err() || result.as_ref().is_ok_and(|r| r.0["outcome"] == "rejected") { task.abort(); }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn catalog_and_custom_ids() {
        let packs = catalog();
        assert_eq!(packs.len(), 20);
        assert!(packs.iter().any(|p| p.id == "EN" && p.size == 4563173));
        assert!(packs.iter().all(|p| code(&p.id) && p.url.starts_with("https://oss.iot.dreame.tech/dreame-product/resources/") && p.md5.len() == 32));
        assert!(code("HE") && !code("../EN") && !code("en"));
        assert!(private("192.168.1.10".parse().unwrap()) && !private(Ipv4Addr::LOCALHOST));
        assert!(validate_archive(b"not gzip").is_err());
    }
}

#[cfg(test)]
mod route_tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    #[tokio::test]
    async fn upload_limit_is_scoped_and_authentication_remains_required() {
        let addr = "127.0.0.1:38731";
        let app = crate::Bridge::new(addr.into(), Default::default(), std::env::temp_dir());
        let router = crate::routes(app.clone());
        let path = format!("/api/v1/devices/{}/voice/custom?id=HE&address=192.168.1.10", Uuid::new_v4());
        for (authenticated, size, expected) in [
            (false, 9000, StatusCode::UNAUTHORIZED),
            (true, 9000, StatusCode::SERVICE_UNAVAILABLE), // no robot, body accepted
            (true, MAX_UPLOAD + 1, StatusCode::PAYLOAD_TOO_LARGE),
        ] {
            let mut request = Request::builder().method("POST").uri(path.as_str())
                .header("host", addr).header("origin", format!("http://{addr}"));
            if authenticated {
                request = request.header("cookie", format!("dreame_local={}", app.cookie))
                    .header("x-dreame-csrf", app.csrf.as_str());
            }
            let response = router.clone().oneshot(request.body(Body::from(vec![0; size])).unwrap()).await.unwrap();
            assert_eq!(response.status(), expected);
        }
    }
}
