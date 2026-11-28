use crate::{Api, App, empty, recovery, run_worker, timestamp, vault::Vault};
use axum::{Json, extract::State, http::StatusCode};
use dreame_cloud::{CloudClient, CloudConfig, DeviceInfo, Region, TokenStore};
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
    restoring: Option<RestoreAttempt>,
}

struct RestoreAttempt {
    epoch: u64,
    vault: Arc<Vault>,
    cancelled: oneshot::Sender<()>,
}

impl Account {
    fn cancel_restore(&mut self) -> bool {
        let Some(attempt) = self.restoring.take() else {
            return false;
        };
        attempt.vault.suspend();
        let _ = attempt.cancelled.send(());
        true
    }

    pub(super) async fn shutdown(&mut self) {
        self.cancel_restore();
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
    if vault.load().is_none() {
        return;
    }
    let (epoch, mut cancelled) = {
        let mut account = app.account.lock().await;
        if account.client.is_some() || account.last_login.is_some() || account.restoring.is_some() {
            return;
        }
        let epoch = app.reset(empty("connecting"));
        let (send, receive) = oneshot::channel();
        account.restoring = Some(RestoreAttempt {
            epoch,
            vault: vault.clone(),
            cancelled: send,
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
        if account.restoring.as_ref().map(|restore| restore.epoch) != Some(epoch)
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
                    account.cancel_restore();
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
        drop(account.restoring.take());
        register(&mut account, client, found, vault.clone());
        let previous = std::fs::read_to_string(app.data_dir.join("device"))
            .ok()
            .and_then(|id| id.parse::<Uuid>().ok());
        if let Some((id, info)) = account
            .devices
            .iter()
            .find(|(id, _)| previous == Some(*id))
            .cloned()
        {
            begin_worker(&app, &mut account, id, info).await;
        } else {
            app.reset(account_snapshot("selectDevice", &account));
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
    let mut account = app.account.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    if account.client.is_some()
        && app.live.read().unwrap().snapshot["connection"] != "reauthRequired"
    {
        return Err(StatusCode::CONFLICT);
    }
    if account
        .last_login
        .is_some_and(|last| last.elapsed() < Duration::from_secs(4))
    {
        return Err(StatusCode::TOO_MANY_REQUESTS);
    }
    account.last_login = Some(Instant::now());
    if account.cancel_restore() {
        app.reset(empty("reauthRequired"));
    }
    if let Some(previous) = &account.vault {
        previous.suspend();
    }
    account.stop_worker().await;
    let vault = vault(&app);
    let regions: Vec<_> = (!input.region.is_empty())
        .then(|| Region::parse(&input.region))
        .into_iter()
        .collect();
    let client = Arc::new(
        CloudClient::login_any_with(config(vault.clone()), &regions, email, &input.password)
            .await
            .map_err(|_| StatusCode::UNAUTHORIZED)?,
    );
    match client.list_devices().await {
        Ok(found) => {
            register(&mut account, client, found, vault);
            if account.devices.is_empty() {
                account.client = None;
                if let Some(vault) = account.vault.take() {
                    let _ = vault.disable();
                }
                app.reset(empty("signedOut"));
            } else {
                app.reset(account_snapshot("selectDevice", &account));
            }
            Ok(Json(devices(&account)))
        }
        Err(_) => {
            let _ = vault.disable();
            Err(StatusCode::BAD_GATEWAY)
        }
    }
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
    let mut account = app.account.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let _command = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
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
    account.cancel_restore();
    account
        .vault
        .as_ref()
        .cloned()
        .unwrap_or_else(|| vault(&app))
        .disable()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    account.stop_worker().await;
    *account = Account::default();
    let _ = std::fs::remove_file(app.data_dir.join("device"));
    app.receipts.lock().unwrap().clear();
    app.reset(empty("signedOut"));
    Ok(Json(json!({ "disconnected": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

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
        app.account.lock().await.restoring = Some(RestoreAttempt {
            epoch,
            vault: vault(&app),
            cancelled,
        });
        logout(State(app.clone())).await.unwrap();
        assert_eq!(observed.await, Ok(()));
        assert!(app.account.lock().await.restoring.is_none());
        assert_eq!(app.live.read().unwrap().snapshot["connection"], "signedOut");
        assert_eq!(
            std::fs::read(path).unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
        std::fs::remove_dir(directory).unwrap();
    }
}
