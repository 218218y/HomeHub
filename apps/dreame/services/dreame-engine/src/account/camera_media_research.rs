//! Manually invoked account-side research. This module cannot open a camera.
use super::*;
use anyhow::{Context, ensure};
use serde::Serialize;
use std::path::PathBuf;

const MODEL: &str = "dreame.vacuum.r2253w";
const FIRMWARE: &str = "4.3.6_1639";
const PROFILE: &str = "/dreame-user-iot/iotuserbind/device/info";
const USER_GRANT: &str = "/dreame-smarthome/aliIot/getAuthCodeV3";

#[derive(Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Profile {
    vendor: Option<&'static str>,
    link_visual_channel_present: bool,
    media_token_present: bool,
    media_url_present: bool,
}

fn present(value: &Value) -> bool {
    value.as_str().is_some_and(|value| !value.trim().is_empty())
}

fn summarize_profile(reply: &Value, did: &str) -> Option<Profile> {
    let data = reply.get("data")?;
    data.as_object()?;
    if let Some(value) = data.get("did") {
        let same =
            value.as_str() == Some(did) || value.as_u64().is_some_and(|id| id.to_string() == did);
        if !same {
            return None;
        }
    }
    if data
        .get("model")
        .is_some_and(|value| value.as_str() != Some(MODEL))
    {
        return None;
    }
    let property = data["property"]
        .as_str()
        .filter(|raw| raw.len() <= 64 * 1024)
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
    let sections = [Some(data), property.as_ref()];
    let has = |fields: &[&str]| {
        sections
            .iter()
            .flatten()
            .any(|value| fields.iter().any(|field| present(&value[*field])))
    };
    Some(Profile {
        vendor: match data["vendor"].as_str() {
            Some("ali") => Some("alibaba"),
            Some("tx") => Some("tencent"),
            Some("agora") => Some("agora"),
            _ => None,
        },
        link_visual_channel_present: has(&["iotId"]),
        media_token_present: has(&["iotToken"]),
        media_url_present: has(&["relayUrl", "rtmpUrl", "streamUrl"]),
    })
}

fn summarize_grant(reply: &Value) -> &'static str {
    match reply["data"].as_str() {
        Some(s)
            if !s.is_empty() && s.len() % 2 == 0 && s.bytes().all(|b| b.is_ascii_hexdigit()) =>
        {
            "accountDelegationCode"
        }
        _ if present(&reply["data"]["iotToken"]) => "mediaTokenPresent",
        _ if present(&reply["data"]["relayUrl"]) || present(&reply["data"]["streamUrl"]) => {
            "mediaUrlPresent"
        }
        _ => "unrecognizedReply",
    }
}

fn request_failure(error: &dreame_cloud::Error) -> Value {
    match error {
        dreame_cloud::Error::Api { code, .. } => json!({"status": "rejected", "code": code}),
        _ => json!({"status": "requestFailed"}),
    }
}

#[tokio::test]
#[ignore = "uses the owner's existing Dreame account; manually stop the installed bridge first"]
async fn hardware_media_account() -> anyhow::Result<()> {
    tokio::time::timeout(Duration::from_secs(24), account_probe())
        .await
        .map_err(|_| anyhow::anyhow!("account probe timed out"))?
}

async fn account_probe() -> anyhow::Result<()> {
    let data = PathBuf::from(
        std::env::var_os("DREAME_CAMERA_RESEARCH_DATA")
            .context("an absolute active data path is required")?,
    );
    let vault_path = data.join("session.dpapi");
    ensure!(
        data.is_absolute() && vault_path.is_file() && data.join("bridge.lock").is_file(),
        "use the existing bridge data directory"
    );
    let _lock = crate::lock_data_store(&data)?;
    let device = std::fs::read_to_string(data.join("device"))?
        .trim()
        .parse::<Uuid>()?;
    let vault = Arc::new(Vault::new(vault_path));
    let saved = vault
        .read()
        .map_err(|_| anyhow::anyhow!("the active account cannot be read"))?;
    ensure!(
        matches!(
            saved.region.code(),
            Some("eu" | "us" | "cn" | "ru" | "sg" | "kr" | "by")
        ),
        "the account region is not a known Dreame cloud region"
    );
    drop(saved);

    // This uses the same DPAPI store and refresh path as normal bridge startup.
    // Discarding a rotated refresh token in a staged vault would risk a logout.
    let client = CloudClient::from_store(config(vault.clone()))
        .await
        .map_err(|_| anyhow::anyhow!("could not resume the account"))?;
    let committed = vault
        .read()
        .map_err(|_| anyhow::anyhow!("could not check the refreshed account"))?;
    ensure!(
        committed.refresh_token == client.stored_session().refresh_token,
        "the refreshed account was not persisted"
    );
    drop(committed);
    let namespace = Uuid::from_u128(0xf9312d98_8988_43da_a394_ec51e2870251);
    let selected = client
        .list_devices()
        .await
        .map_err(|_| anyhow::anyhow!("could not resolve the selected device"))?
        .into_iter()
        .find(|entry| Uuid::new_v5(&namespace, entry.did.as_bytes()) == device)
        .context("the selected device is not in this account")?;
    ensure!(
        selected.model == MODEL && selected.firmware == FIRMWARE,
        "the selected device is outside the research model and firmware"
    );

    let profile = match client
        .post_api(PROFILE, json!({"did": selected.did}), false)
        .await
    {
        Ok(reply) => match summarize_profile(&reply, &selected.did) {
            Some(profile) => json!({"status": "received", "profile": profile}),
            None => json!({"status": "unrecognizedReply"}),
        },
        Err(error) => request_failure(&error),
    };
    // This account call only requests the Dreame delegation code. Neither
    // this code nor any media credential from a response is printed or used.
    let grant = match client
        .post_api(USER_GRANT, json!({"os": "android"}), false)
        .await
    {
        Ok(reply) => json!({"status": summarize_grant(&reply)}),
        Err(error) => request_failure(&error),
    };
    let region = client.region();
    println!(
        "{}",
        json!({
            "model": MODEL,
            "firmware": FIRMWARE,
            "region": region.code().filter(|code| matches!(*code, "eu" | "us" | "cn" | "ru" | "sg" | "kr" | "by")),
            "profile": profile,
            "grant": grant
        })
    );
    Ok(())
}

#[test]
fn distinguishes_account_delegation_from_media_authorization_without_exporting_secrets() {
    let reply = json!({"data":{
        "did":"9","model":MODEL,"vendor":"ali",
        "property":"{\"iotId\":\"private-device-data\"}",
        "streamUrl":"rtmps://example.invalid/private-media"
    }});
    assert_eq!(
        serde_json::to_value(summarize_profile(&reply, "9")).unwrap(),
        json!({
            "vendor":"alibaba",
            "linkVisualChannelPresent":true,
            "mediaTokenPresent":false,
            "mediaUrlPresent":true
        })
    );
    assert!(summarize_profile(&reply, "8").is_none());
    assert_eq!(
        summarize_grant(&json!({"data":"0123ABCD"})),
        "accountDelegationCode"
    );
    assert_eq!(
        summarize_grant(&json!({"data":{"iotToken":"test"}})),
        "mediaTokenPresent"
    );
    assert_eq!(
        summarize_grant(&json!({"data":{"accessToken":"test"}})),
        "unrecognizedReply"
    );
}
