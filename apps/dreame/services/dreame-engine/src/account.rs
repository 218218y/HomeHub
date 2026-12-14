use crate::{
    Api, App,
    device_runtime::run_worker,
    empty, recovery, timestamp,
    vault::{Vault, VaultIssue},
};
use axum::{Json, extract::State, http::StatusCode};
use dreame_cloud::{CloudClient, CloudConfig, DeviceInfo, Region};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::oneshot;
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Account {
    vault: Option<Arc<Vault>>,
    pub(super) client: Option<Arc<CloudClient>>,
    pub(super) devices: Vec<(Uuid, DeviceInfo)>,
    pub(super) worker: Option<tokio::task::JoinHandle<()>>,
    last_login: Option<Instant>,
    attempt: Option<SignInAttempt>,
}

struct SignInAttempt {
    epoch: u64,
    vault: Arc<Vault>,
    cancelled: oneshot::Sender<()>,
    reauth: bool,
}

impl Account {
    fn cancel_sign_in(&mut self) -> bool {
        let Some(attempt) = self.attempt.take() else {
            return false;
        };
        attempt.vault.suspend();
        let _ = attempt.cancelled.send(());
        true
    }

    pub(super) async fn shutdown(&mut self) {
        self.cancel_sign_in();
        self.stop_worker().await;
    }

    pub(super) async fn stop_worker(&mut self) {
        if let Some(worker) = self.worker.take() {
            worker.abort();
            let _ = worker.await;
        }
    }
}

fn vault(app: &App) -> Arc<Vault> {
    Arc::new(Vault::new(app.data_dir.join("session.dpapi")))
}

pub(super) fn device(id: Uuid, d: &DeviceInfo) -> Value {
    json!({ "id": id, "name": d.name, "model": d.model, "firmware": d.firmware })
}

fn devices(account: &Account) -> Vec<Value> {
    account
        .devices
        .iter()
        .map(|(id, info)| device(*id, info))
        .collect()
}

fn account_snapshot(connection: &str, account: &Account) -> Value {
    let mut snapshot = empty(connection);
    snapshot["devices"] = json!(devices(account));
    snapshot
}

fn register(
    account: &mut Account,
    client: Arc<CloudClient>,
    found: Vec<DeviceInfo>,
    vault: Arc<Vault>,
) {
    account.client = Some(client);
    account.vault = Some(vault);
    let namespace = Uuid::from_u128(0xf9312d98_8988_43da_a394_ec51e2870251);
    account.devices = found
        .into_iter()
        .filter(DeviceInfo::is_vacuum)
        .map(|d| (Uuid::new_v5(&namespace, d.did.as_bytes()), d))
        .collect();
}

async fn begin_worker(app: &App, account: &mut Account, id: Uuid, info: DeviceInfo) {
    let mut snapshot = account_snapshot("connecting", account);
    snapshot["device"] = device(id, &info);
    snapshot["coordinationArmed"] = json!(crate::exclusion_run::coordination_armed(&app.data_dir, id));
    let epoch = app.reset(snapshot);
    account.stop_worker().await;
    let app = Arc::clone(app);
    let client = account.client.clone().expect("worker requires an account");
    account.worker = Some(tokio::spawn(async move {
        run_worker(&app, epoch, client, id, info).await
    }));
}

pub(super) async fn restore(app: App) {
    let vault = vault(&app);
    let (epoch, mut cancelled) = {
        let mut account = app.account.lock().await;
        if account.client.is_some() || account.last_login.is_some() || account.attempt.is_some() {
            return;
        }
        if let Err(issue) = vault.read() {
            if issue != VaultIssue::Missing
                && !(issue == VaultIssue::CleanupPending && vault.disable().unwrap_or(false))
            {
                let mut snapshot = empty(if issue == VaultIssue::CleanupPending {
                    "signedOut"
                } else {
                    "reauthRequired"
                });
                snapshot["vaultIssue"] = json!(issue.code());
                app.reset(snapshot);
            }
            return;
        }
        let epoch = app.reset(empty("connecting"));
        let (send, receive) = oneshot::channel();
        account.attempt = Some(SignInAttempt {
            epoch,
            vault: vault.clone(),
            cancelled: send,
            reauth: true,
        });
        (epoch, receive)
    };
    let mut attempt = 0_u32;
    let mut resumed_client = None;
    loop {
        let attempt_restore = async {
            if resumed_client.is_none() {
                resumed_client = Some(Arc::new(
                    CloudClient::from_store(config(vault.clone())).await?,
                ));
            }
            let client = resumed_client.as_ref().unwrap();
            Ok::<_, dreame_cloud::Error>((client.clone(), client.list_devices().await?))
        };
        let result = tokio::select! {
            _ = &mut cancelled => return,
            result = tokio::time::timeout(Duration::from_secs(25), attempt_restore) => result,
        };
        let mut account = app.account.lock().await;
        if account.attempt.as_ref().map(|restore| restore.epoch) != Some(epoch)
            || app.live.read().unwrap().epoch != epoch
        {
            return;
        }
        let (client, found) = match result {
            Ok(Ok(found)) => found,
            failure => {
                let reason = match failure {
                    Ok(Err(error)) => recovery::failure(&error),
                    _ => "network",
                };
                if reason == "authorization" {
                    account.cancel_sign_in();
                    app.update(epoch, |live| {
                        live.snapshot["connection"] = json!("reauthRequired")
                    });
                    return;
                }
                let entropy = Uuid::new_v4().as_u128() as u16;
                let delay = recovery::delay(attempt, entropy);
                attempt = attempt.saturating_add(1);
                app.update(epoch, |live| {
                    live.snapshot["connection"] = json!("reconnecting");
                    live.snapshot["recovery"] = json!({
                        "reason": reason, "nextAttemptAt": timestamp() + delay.as_millis() as u64
                    });
                });
                drop(account);
                tokio::select! {
                    _ = &mut cancelled => return,
                    _ = tokio::time::sleep(delay) => {}
                }
                continue;
            }
        };
        drop(account.attempt.take());
        if finish_sign_in(&app, &mut account, client, found, vault.clone(), true)
            .await
            .is_err()
        {
            app.reset(empty("reauthRequired"));
        }
        return;
    }
}

fn config(vault: Arc<Vault>) -> CloudConfig {
    CloudConfig {
        timeout: Duration::from_secs(8),
        ..CloudConfig::default()
    }
    .with_token_store(vault)
}

pub(super) async fn qualification_robot(data: &std::path::Path, expected_model: &str) -> anyhow::Result<(Uuid, dreame::Robot)> {
    use dreame_cloud::TokenStore;
    let selected = std::fs::read_to_string(data.join("device"))?.parse::<Uuid>()?;
    let location = data.join("session.dpapi");
    let saved = Vault::new(location.clone()).read()
        .map_err(|_| anyhow::anyhow!("the current Dreame account is unavailable"))?;
    // Store any token refresh in memory. This process cannot replace or clear the live vault.
    let staged = Arc::new(Vault::staged(location));
    staged.save(&saved);
    let client = Arc::new(CloudClient::from_store(config(staged)).await?);
    let namespace = Uuid::from_u128(0xf9312d98_8988_43da_a394_ec51e2870251);
    let device = client.list_devices().await?.into_iter().find(|device| device.model == expected_model
        && Uuid::new_v5(&namespace, device.did.as_bytes()) == selected)
        .ok_or_else(|| anyhow::anyhow!("the selected model does not match the qualification"))?;
    Ok((selected, dreame::Robot::cloud(client, device)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Credentials {
    email: String,
    password: String,
    region: String,
}

pub(super) async fn login(
    State(app): State<App>,
    Json(input): Json<Credentials>,
) -> Api<Vec<Value>> {
    let email = input.email.trim();
    if email.is_empty()
        || email.len() > 254
        || !email.contains('@')
        || input.password.is_empty()
        || input.password.len() > 256
        || !["", "eu", "us", "sg", "cn", "ru", "kr", "by"].contains(&input.region.as_str())
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let regions: Vec<_> = (!input.region.is_empty())
        .then(|| Region::parse(&input.region))
        .into_iter()
        .collect();
    let network = async move |vault: Arc<Vault>| {
        let client = Arc::new(
            CloudClient::login_any_with(
                config(vault),
                &regions,
                input.email.trim(),
                &input.password,
            )
            .await
            .map_err(|_| StatusCode::UNAUTHORIZED)?,
        );
        let found = client
            .list_devices()
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
        Ok::<_, StatusCode>((client, found))
    };
    tokio::spawn(manual_sign_in(app, network))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
}

async fn manual_sign_in(
    app: App,
    network: impl AsyncFnOnce(Arc<Vault>) -> Result<(Arc<CloudClient>, Vec<DeviceInfo>), StatusCode>,
) -> Api<Vec<Value>> {
    let (epoch, vault, cancelled, fallback) = {
        let mut account = app.account.try_lock().map_err(|_| StatusCode::CONFLICT)?;
        let _command = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
        let previous = app.live.read().unwrap().snapshot["connection"] == "reauthRequired";
        if account.client.is_some() && !previous {
            return Err(StatusCode::CONFLICT);
        }
        if account
            .last_login
            .is_some_and(|last| last.elapsed() < Duration::from_secs(4))
        {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        let reauth = previous
            || account
                .attempt
                .as_ref()
                .is_some_and(|attempt| attempt.reauth);
        account.cancel_sign_in();
        let fallback = if reauth {
            "reauthRequired"
        } else {
            "signedOut"
        };
        account.last_login = Some(Instant::now());
        if let Some(previous) = account.vault.take() {
            previous.suspend();
        }
        account.client = None;
        account.devices.clear();
        let epoch = app.reset(empty("connecting"));
        account.stop_worker().await;
        let vault = Arc::new(Vault::staged(app.data_dir.join("session.dpapi")));
        let (send, receive) = oneshot::channel();
        account.attempt = Some(SignInAttempt {
            epoch,
            vault: vault.clone(),
            cancelled: send,
            reauth,
        });
        (epoch, vault, receive, fallback)
    };
    let result = tokio::select! {
        _ = cancelled => return Err(StatusCode::CONFLICT),
        result = tokio::time::timeout(Duration::from_secs(30), network(vault.clone())) =>
            result.unwrap_or(Err(StatusCode::GATEWAY_TIMEOUT)),
    };
    let mut account = app.account.lock().await;
    if account.attempt.as_ref().map(|attempt| attempt.epoch) != Some(epoch) {
        return Err(StatusCode::CONFLICT);
    }
    drop(account.attempt.take());
    let outcome = match result {
        Ok((client, found)) => {
            match finish_sign_in(&app, &mut account, client, found, vault.clone(), false).await {
                Ok(devices) => Ok(devices),
                Err(issue) => {
                    vault.suspend();
                    let mut snapshot = empty(fallback);
                    snapshot["vaultIssue"] = json!(issue.code());
                    app.reset(snapshot);
                    return Err(StatusCode::INTERNAL_SERVER_ERROR);
                }
            }
        }
        Err(error) => Err(error),
    };
    if outcome.is_err() {
        vault.suspend();
        account.client = None;
        account.devices.clear();
        app.reset(empty(fallback));
    }
    outcome.map(Json)
}

async fn finish_sign_in(
    app: &App,
    account: &mut Account,
    client: Arc<CloudClient>,
    found: Vec<DeviceInfo>,
    vault: Arc<Vault>,
    restoring: bool,
) -> Result<Vec<Value>, VaultIssue> {
    if !accept_sign_in(&vault, &found, restoring)? {
        account.client = None;
        account.devices.clear();
        account.vault = None;
        app.reset(empty("signedOut"));
        return Ok(Vec::new());
    }
    register(account, client, found, vault);
    let previous = restoring
        .then(|| std::fs::read_to_string(app.data_dir.join("device")).ok())
        .flatten()
        .and_then(|id| id.parse::<Uuid>().ok());
    if let Some((id, info)) = account
        .devices
        .iter()
        .find(|(id, _)| previous == Some(*id))
        .cloned()
    {
        begin_worker(app, account, id, info).await;
    } else {
        app.reset(account_snapshot("selectDevice", account));
    }
    Ok(devices(account))
}

fn accept_sign_in(
    vault: &Vault,
    found: &[DeviceInfo],
    restoring: bool,
) -> Result<bool, VaultIssue> {
    if !found.iter().any(DeviceInfo::is_vacuum) {
        vault.suspend();
        return Ok(false);
    }
    if !restoring {
        vault.promote()?;
    }
    Ok(true)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Selection {
    id: Uuid,
}

pub(super) async fn select_device(
    State(app): State<App>,
    Json(selection): Json<Selection>,
) -> Api<Value> {
    tokio::spawn(async move { switch_device(&app, selection.id).await })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
}

pub(super) async fn switch_device(app: &App, target: Uuid) -> Api<Value> {
    let mut account = tokio::time::timeout(Duration::from_secs(2), app.account.lock()).await
        .map_err(|_| StatusCode::CONFLICT)?;
    let (id, info) = account
        .devices
        .iter()
        .find(|(id, _)| *id == target)
        .cloned()
        .ok_or(StatusCode::NOT_FOUND)?;
    if account
        .worker
        .as_ref()
        .is_some_and(|job| !job.is_finished())
    {
        let live = app.live.read().unwrap();
        if live.selected_device() == Some(id) {
            return Ok(Json(live.snapshot.clone()));
        }
    }
    // Brief readback/discovery contention should not reject a device switch.
    // Never break a gate held by a real write, drive session or local sequence.
    let _command = tokio::time::timeout(Duration::from_secs(2), app.commands.lock()).await
        .map_err(|_| StatusCode::CONFLICT)?;
    persist_device(&app.data_dir, id).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    begin_worker(app, &mut account, id, info).await;
    Ok(Json(app.live.read().unwrap().snapshot.clone()))
}

fn persist_device(dir: &std::path::Path, id: Uuid) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let draft = dir.join(format!("device-{}.pending", Uuid::new_v4()));
    let result = std::fs::write(&draft, id.to_string())
        .and_then(|()| std::fs::rename(&draft, dir.join("device")));
    if result.is_err() {
        let _ = std::fs::remove_file(draft);
    }
    result
}

pub(super) async fn logout(State(app): State<App>) -> Api<Value> {
    let mut account = app.account.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let _command = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let removed = account
        .vault
        .as_ref()
        .cloned()
        .or_else(|| {
            account
                .attempt
                .as_ref()
                .map(|attempt| attempt.vault.clone())
        })
        .unwrap_or_else(|| vault(&app))
        .disable()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    account.cancel_sign_in();
    account.stop_worker().await;
    *account = Account::default();
    let _ = std::fs::remove_file(app.data_dir.join("device"));
    app.receipts.lock().unwrap().clear();
    let mut snapshot = empty("signedOut");
    let mut response = json!({ "disconnected": true });
    if !removed {
        let issue = json!(VaultIssue::CleanupPending.code());
        snapshot["vaultIssue"] = issue.clone();
        response["vaultIssue"] = issue;
    }
    app.reset(snapshot);
    Ok(Json(response))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sign_in_without_supported_devices_preserves_the_committed_token_file() {
        let directory = std::env::temp_dir().join(Uuid::new_v4().to_string());
        std::fs::create_dir(&directory).unwrap();
        let path = directory.join("session.dpapi");
        std::fs::write(&path, b"previous persisted token fixture").unwrap();
        let staged = Vault::staged(path.clone());
        assert!(!accept_sign_in(&staged, &[], false).unwrap());
        assert_eq!(
            std::fs::read(&path).unwrap(),
            b"previous persisted token fixture"
        );
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(directory).unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn logout_stays_signed_out_after_restart_when_the_token_is_locked() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
        let directory = std::env::temp_dir().join(Uuid::new_v4().to_string());
        std::fs::create_dir(&directory).unwrap();
        let make_app = || {
            crate::Bridge::new(
                "127.0.0.1:38731".into(),
                directory.clone(),
                directory.clone(),
            )
        };
        let path = directory.join("session.dpapi");
        std::fs::write(&path, b"locked token fixture").unwrap();
        let locked = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(&path)
            .unwrap();
        let Json(result) = logout(State(make_app())).await.unwrap();
        assert_eq!(result["disconnected"], true);
        assert_eq!(result["vaultIssue"], "cleanupPending");
        assert!(path.is_file());
        let restarted = make_app();
        restore(restarted.clone()).await;
        let snapshot = restarted.live.read().unwrap().snapshot.clone();
        assert_eq!(snapshot["connection"], "signedOut");
        assert_eq!(snapshot["vaultIssue"], "cleanupPending");
        drop(locked);
        let clean_restart = make_app();
        restore(clean_restart.clone()).await;
        let snapshot = clean_restart.live.read().unwrap().snapshot.clone();
        assert_eq!(snapshot["connection"], "signedOut");
        assert!(snapshot.get("vaultIssue").is_none());
        assert!(!path.exists());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn manual_login_failure_restores_signed_out_and_logout_cancels_inflight_login() {
        let directory = std::env::temp_dir().join(Uuid::new_v4().to_string());
        std::fs::create_dir(&directory).unwrap();
        let app = crate::Bridge::new(
            "127.0.0.1:38731".into(),
            directory.clone(),
            directory.clone(),
        );
        assert!(matches!(
            manual_sign_in(app.clone(), async |_| Err(StatusCode::UNAUTHORIZED)).await,
            Err(StatusCode::UNAUTHORIZED)
        ));
        assert_eq!(app.live.read().unwrap().snapshot["connection"], "signedOut");
        assert!(app.account.lock().await.attempt.is_none());

        app.account.lock().await.last_login = None;
        let (started, pending) = oneshot::channel();
        let login = tokio::spawn(manual_sign_in(app.clone(), async move |_| {
            let _ = started.send(());
            std::future::pending().await
        }));
        pending.await.unwrap();
        let Json(result) = logout(State(app.clone())).await.unwrap();
        assert_eq!(result["disconnected"], true);
        assert!(matches!(login.await.unwrap(), Err(StatusCode::CONFLICT)));
        assert_eq!(app.live.read().unwrap().snapshot["connection"], "signedOut");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn logout_cancels_a_pending_restore_and_retains_signed_out_state() {
        let directory = std::env::temp_dir().join(Uuid::new_v4().to_string());
        std::fs::create_dir(&directory).unwrap();
        let app = crate::Bridge::new(
            "127.0.0.1:38731".into(),
            directory.clone(),
            directory.clone(),
        );
        let path = directory.join("session.dpapi");
        std::fs::write(&path, b"fixture").unwrap();

        let (cancelled, observed) = oneshot::channel();
        let epoch = app.reset(empty("connecting"));
        app.account.lock().await.attempt = Some(SignInAttempt {
            epoch,
            vault: vault(&app),
            cancelled,
            reauth: true,
        });
        let Json(result) = logout(State(app.clone())).await.unwrap();
        assert_eq!(result["disconnected"], true);
        assert_eq!(observed.await, Ok(()));
        assert!(app.account.lock().await.attempt.is_none());
        assert_eq!(app.live.read().unwrap().snapshot["connection"], "signedOut");
        assert_eq!(
            std::fs::read(path).unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
        std::fs::remove_dir_all(directory).unwrap();
    }
}
