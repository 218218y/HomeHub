//! What became of a command: read from the journal, compared with the robot, and marked as reviewed.
use crate::fault::Intact;
use crate::{Api, App, Bridge, commands, journal, robot_context, schedules, timestamp};
use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use dreame::Robot;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

pub(crate) async fn command_receipt(State(app): State<App>, Path(id): Path<Uuid>) -> Api<Value> {
    let mut entry = selected_receipt(&app, id)?;
    let mut value = receipt_value(&app, id, &entry);
    if entry.dispatched == Some(true)
        && !entry.rejected
        && !pending_receipt(&app, id)
        && !matches!(entry.outcome, Some(commands::Outcome::Verified))
    {
        if let Some(expected) = entry.schedule_revision {
            let list = observe_receipt(&app, &entry, |robot| async move {
                schedules::read(&robot).await
            })
            .await?
            .ok_or(StatusCode::BAD_GATEWAY)?;
            let matches = list.verifies(expected, entry.schedule_removed_id);
            if matches && entry.blocks_schedule() {
                // Network readback does not own the writer gate. Merge the
                // evidence into the current journal entry, not the old copy.
                if let Ok(_gate) = app.commands.try_lock() {
                    let current = selected_receipt(&app, id)?;
                    if current.schedule_revision == entry.schedule_revision
                        && current.schedule_removed_id == entry.schedule_removed_id
                        && current.blocks_schedule()
                        && !pending_receipt(&app, id)
                    {
                        entry = current;
                        entry.schedule_resolved = true;
                        save_receipt(&app, id, &entry)?;
                        value = receipt_value(&app, id, &entry);
                    }
                }
            }
            value["observation"] = json!(if matches { "matches" } else { "differs" });
            value["scheduleRevision"] = json!(list.revision());
        } else if let Some(check) = &entry.check {
            let observation =
                observe_receipt(
                    &app,
                    &entry,
                    |robot| async move { check.observe(&robot).await },
                )
                .await?;
            value["observation"] = json!(match observation {
                Some(true) => "matches",
                Some(false) => "differs",
                None => "unavailable",
            });
        }
    }
    Ok(Json(value))
}

fn selected_receipt(app: &Bridge, id: Uuid) -> Result<journal::Entry, StatusCode> {
    let device = app.live.read().intact().selected_device();
    app.journal
        .get(id)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .filter(|entry| Some(entry.device_id) == device)
        .ok_or(StatusCode::NOT_FOUND)
}

async fn observe_receipt<T, F, Fut>(
    app: &Bridge,
    entry: &journal::Entry,
    read: F,
) -> Result<T, StatusCode>
where
    F: FnOnce(Arc<Robot>) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<T>>,
{
    let (robot, epoch) = robot_context(app)?;
    let mut stop = app.stop.subscribe();
    if app.live.read().intact().selected_device() != Some(entry.device_id) {
        return Err(StatusCode::CONFLICT);
    }
    let result = tokio::select! {
        biased;
        _ = stop.changed() => return Err(StatusCode::CONFLICT),
        result = tokio::time::timeout(Duration::from_secs(5), read(robot)) => {
            result.map_err(|_| StatusCode::GATEWAY_TIMEOUT)?.map_err(|_| StatusCode::BAD_GATEWAY)?
        }
    };
    if app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReviewReceipt {
    schedule_revision: Option<Uuid>,
}

fn save_receipt(app: &Bridge, id: Uuid, entry: &journal::Entry) -> Result<(), StatusCode> {
    app.journal
        .finish(id, entry)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)
}

pub(crate) async fn review_receipt(
    State(app): State<App>,
    Path(id): Path<Uuid>,
    Json(review): Json<ReviewReceipt>,
) -> Api<Value> {
    let _gate = app.commands.try_lock().map_err(|_| StatusCode::CONFLICT)?;
    let mut entry = selected_receipt(&app, id)?;
    if let Some(revision) = review.schedule_revision {
        let list = observe_receipt(&app, &entry, |robot| async move {
            schedules::read(&robot).await
        })
        .await?;
        if !list.is_some_and(|list| list.revision() == revision) || !entry.blocks_schedule() {
            return Err(StatusCode::CONFLICT);
        }
        entry.schedule_resolved = true;
    }
    entry.reviewed = true;
    save_receipt(&app, id, &entry)?;
    Ok(Json(receipt_value(&app, id, &entry)))
}

fn pending_receipt(app: &Bridge, id: Uuid) -> bool {
    app.receipts
        .lock()
        .intact()
        .iter()
        .any(|item| item.id == id && item.receipt.is_none())
}

fn receipt_value(app: &Bridge, id: Uuid, entry: &journal::Entry) -> Value {
    let status = if let Some(outcome) = entry.outcome {
        json!(outcome)
    } else if !entry.rejected
        && (pending_receipt(app, id)
            || crate::manual_control::queued_run_control(entry, timestamp()))
    {
        json!(if entry.dispatched == Some(true) {
            "pending"
        } else {
            "preparing"
        })
    } else if entry.dispatched == Some(false) {
        json!("notDispatched")
    } else if entry.rejected {
        json!("rejected")
    } else {
        json!("unknown")
    };
    json!({ "id": id, "deviceId": entry.device_id, "status": status, "kind": entry.kind, "issuedAt": entry.issued_at,
        "reviewed": entry.reviewed, "scheduleBlocked": entry.blocks_schedule() && !pending_receipt(app, id),
        "nativeBlocked": entry.blocks_native_shortcut() && !pending_receipt(app, id) })
}

pub(crate) async fn recent_receipts(State(app): State<App>) -> Api<Vec<Value>> {
    let device = app
        .live
        .read()
        .intact()
        .selected_device()
        .ok_or(StatusCode::NOT_FOUND)?;
    let mut entries = app
        .journal
        .for_device(device)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    entries.sort_by_key(|(_, entry)| !(entry.blocks_schedule() || entry.blocks_native_shortcut()));
    Ok(Json(
        entries
            .iter()
            .map(|(id, entry)| receipt_value(&app, *id, entry))
            .filter(|item| {
                !matches!(
                    item["status"].as_str(),
                    Some("verified" | "rejected" | "notDispatched")
                )
            })
            .take(40)
            .collect(),
    ))
}
