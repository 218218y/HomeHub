use crate::fault::Intact;
use crate::{
    Api, App, RuntimeEntry, device_routes,
    device_runtime::run_worker,
    empty, recovery, timestamp,
    vault::{Vault, VaultIssue},
};
use axum::{Json, extract::State, http::StatusCode};
use dreame_cloud::{CloudClient, CloudConfig, DeviceInfo, Region};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Account {
    vault: Option<Arc<Vault>>,
    pub(super) client: Option<Arc<CloudClient>>,
    pub(super) devices: Vec<(Uuid, DeviceInfo)>,
    workers: HashMap<Uuid, tokio::task::JoinHandle<()>>,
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

    pub(super) async fn shutdown(&mut self, app: &App) {
        self.cancel_sign_in();
        // Also the way out of a damaged engine: every robot that is being driven must
        // still get its stop.
        let runtimes: Vec<_> = app
            .runtimes
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .values()
            .map(|entry| entry.bridge.clone())
            .collect();
        for runtime in &runtimes {
            runtime.drive.revoke();
        }
        for runtime in &runtimes {
            runtime.drive.drain().await;
        }
        self.stop_workers().await;
    }

    async fn stop_workers(&mut self) {
        for (_, worker) in self.workers.drain() {
            worker.abort();
            let _ = worker.await;
        }
    }

    // Account replacement/disconnect is still a real lifecycle boundary.
    // Acquire every existing device gate before invalidating the session.
    fn idle_runtimes(app: &App) -> Result<Vec<tokio::sync::OwnedMutexGuard<()>>, StatusCode> {
        app.runtimes
            .read()
            .intact()
            .values()
            .map(|runtime| {
                runtime
                    .bridge
                    .commands
                    .clone()
                    .try_lock_owned()
                    .map_err(|_| StatusCode::CONFLICT)
            })
            .collect()
    }

    async fn retire_runtimes(&mut self, app: &App) {
        app.selected.send_replace(None);
        let runtimes = std::mem::take(&mut *app.runtimes.write().intact());
        for (_, runtime) in runtimes {
            runtime.bridge.view_active.store(false, Ordering::Release);
            runtime.bridge.reset(empty("signedOut"));
        }
        self.stop_workers().await;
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

fn ensure_runtime(app: &App, account: &mut Account, id: Uuid, info: DeviceInfo) -> RuntimeEntry {
    if let Some(runtime) = app.runtimes.read().intact().get(&id).cloned() {
        return runtime;
    }
    let runtime = app.device_runtime(id);
    let mut snapshot = account_snapshot("connecting", account);
    snapshot["device"] = device(id, &info);
    crate::exclusion_run::project_authority(&app.data_dir, id, &mut snapshot);
    snapshot["exclusionBusy"] = json!(crate::exclusion_run::controls_locked(&app.data_dir, id));
    let epoch = runtime.reset(snapshot);
    #[expect(
        clippy::expect_used,
        reason = "devices are listed only while the account has a client"
    )]
    let client = account.client.clone().expect("worker requires an account");
    let worker_app = runtime.clone();
    let watch = crate::fault::WorkerWatch(runtime.clone());
    account.workers.insert(
        id,
        tokio::spawn(async move {
            let _watch = watch;
            run_worker(&worker_app, epoch, client, id, info).await
        }),
    );
    let entry = RuntimeEntry {
        router: device_routes(runtime.clone()),
        bridge: runtime,
    };
    app.runtimes.write().intact().insert(id, entry.clone());
    entry
}

fn select_runtime(app: &App, account: &mut Account, id: Uuid, info: DeviceInfo) -> Value {
    let runtime = ensure_runtime(app, account, id, info);
    if let Some(previous) = app
        .selected_runtime()
        .filter(|previous| !Arc::ptr_eq(previous, &runtime.bridge))
    {
        // A hold-to-drive lease belongs to the visible control surface, not
        // a background cleaning job. Stop steering when leaving that view.
        previous.view_active.store(false, Ordering::Release);
        previous.drive.revoke();
    }
    runtime.bridge.view_active.store(true, Ordering::Release);
    let epoch = runtime.bridge.live.read().intact().epoch;
    runtime.bridge.update(epoch, |live| {
        crate::exclusion_run::project_authority(&app.data_dir, id, &mut live.snapshot);
    });
    let snapshot = runtime.bridge.live.read().intact().snapshot.clone();
    app.selected.send_replace(Some(runtime));
    snapshot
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
            let client = match &resumed_client {
                Some(client) => Arc::clone(client),
                None => {
                    let client = Arc::new(CloudClient::from_store(config(vault.clone())).await?);
                    resumed_client = Some(client.clone());
                    client
                }
            };
            let devices = client.list_devices().await?;
            Ok::<_, dreame_cloud::Error>((client, devices))
        };
        let result = tokio::select! {
            _ = &mut cancelled => return,
            result = tokio::time::timeout(Duration::from_secs(25), attempt_restore) => result,
        };
        let mut account = app.account.lock().await;
        if account.attempt.as_ref().map(|restore| restore.epoch) != Some(epoch)
            || app.live.read().intact().epoch != epoch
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

/// The stored account for a supervised trial. A token refresh stays in memory, so the trial
/// cannot replace or clear the live vault.
async fn qualification_client(data: &std::path::Path) -> anyhow::Result<Arc<CloudClient>> {
    use dreame_cloud::TokenStore;
    let location = data.join("session.dpapi");
    let saved = Vault::new(location.clone())
        .read()
        .map_err(|_| anyhow::anyhow!("the current Dreame account is unavailable"))?;
    let staged = Arc::new(Vault::staged(location));
    staged.save(&saved);
    Ok(Arc::new(CloudClient::from_store(config(staged)).await?))
}

/// The selected robot, which must be of the expected model.
pub(super) async fn qualification_robot(
    data: &std::path::Path,
    expected_model: &str,
) -> anyhow::Result<(Uuid, dreame::Robot)> {
    let selected = std::fs::read_to_string(data.join("device"))?.parse::<Uuid>()?;
    let client = qualification_client(data).await?;
    let namespace = Uuid::from_u128(0xf9312d98_8988_43da_a394_ec51e2870251);
    let device = client
        .list_devices()
        .await?
        .into_iter()
        .find(|device| {
            device.model == expected_model
                && Uuid::new_v5(&namespace, device.did.as_bytes()) == selected
        })
        .ok_or_else(|| anyhow::anyhow!("the selected model does not match the qualification"))?;
    Ok((selected, dreame::Robot::cloud(client, device)))
}

/// The only robot of a model in the account, whichever robot is selected in HomeHub.
pub(super) async fn qualification_model(
    data: &std::path::Path,
    model: &str,
) -> anyhow::Result<dreame::Robot> {
    let client = qualification_client(data).await?;
    let mut devices = client.list_devices().await?;
    devices.retain(|device| device.model == model);
    let device = devices.pop().filter(|_| devices.is_empty());
    let device =
        device.ok_or_else(|| anyhow::anyhow!("the account must have exactly one L20 Ultra"))?;
    Ok(dreame::Robot::cloud(client, device))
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
        let _runtimes = Account::idle_runtimes(&app)?;
        let previous = app.visible_snapshot()["connection"] == "reauthRequired";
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
        account.retire_runtimes(&app).await;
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
    // Resume the coordinated robot and any durable local recovery even if
    // the persisted UI selection points at a different robot.
    let background: Vec<_> = account
        .devices
        .iter()
        .filter(|(id, _)| {
            crate::exclusion_run::coordination_bound(&app.data_dir, *id)
                || crate::exclusion_run::blocked(&app.data_dir, *id)
        })
        .cloned()
        .collect();
    for (id, info) in background {
        ensure_runtime(app, account, id, info);
    }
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
        select_runtime(app, account, id, info);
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
    #[serde(default)]
    view_only: bool,
}

pub(super) async fn select_device(
    State(app): State<App>,
    Json(selection): Json<Selection>,
) -> Api<Value> {
    tokio::spawn(async move { open_device(&app, selection.id, selection.view_only).await })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
}

#[cfg(test)]
pub(super) async fn switch_device(app: &App, target: Uuid) -> Api<Value> {
    open_device(app, target, false).await
}

async fn open_device(app: &App, target: Uuid, view_only: bool) -> Api<Value> {
    let mut account = tokio::time::timeout(Duration::from_secs(2), app.account.lock())
        .await
        .map_err(|_| StatusCode::CONFLICT)?;
    let (id, info) = account
        .devices
        .iter()
        .find(|(id, _)| *id == target)
        .cloned()
        .ok_or(StatusCode::NOT_FOUND)?;
    // Selection is a UI preference. No command lock, lease reset, worker
    // cancellation or wait for the previously selected robot belongs here.
    if view_only {
        let runtime = ensure_runtime(app, &mut account, id, info);
        let snapshot = runtime.bridge.live.read().intact().snapshot.clone();
        return Ok(Json(snapshot));
    }
    persist_device(&app.data_dir, id).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(select_runtime(app, &mut account, id, info)))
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
    let _runtimes = Account::idle_runtimes(&app)?;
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
    app.reset(empty("signedOut"));
    account.retire_runtimes(&app).await;
    *account = Account::default();
    let _ = std::fs::remove_file(app.data_dir.join("device"));
    app.receipts.lock().intact().clear();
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

#[cfg(test)]
mod camera_media_research;
