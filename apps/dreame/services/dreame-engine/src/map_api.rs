use crate::{Api, App, Live, maps, robot_context, views};
use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MapQuery {
    device_id: Uuid,
    revision: String,
}

impl MapQuery {
    fn geometry<'a>(&self, live: &'a Live, id: i64) -> Result<&'a Value, StatusCode> {
        if self.revision.is_empty() {
            return Err(StatusCode::BAD_REQUEST);
        }
        if live.selected_device() != Some(self.device_id) {
            return Err(StatusCode::CONFLICT);
        }
        let map = live.geometry.get(&id).ok_or(StatusCode::NOT_FOUND)?;
        if map["revision"].as_str() != Some(self.revision.as_str()) {
            return Err(StatusCode::CONFLICT);
        }
        Ok(map)
    }

    fn check_active(&self, live: &Live, id: i64, epoch: u64) -> Result<(), StatusCode> {
        if live.epoch != epoch
            || live.snapshot["activeMap"].as_str() != Some(id.to_string().as_str())
        {
            return Err(StatusCode::CONFLICT);
        }
        self.geometry(live, id).map(|_| ())
    }
}

pub(super) async fn get_map(
    State(app): State<App>,
    Path(id): Path<i64>,
    Query(query): Query<MapQuery>,
) -> Api<Value> {
    let live = app.live.read().unwrap();
    let mut map = query.geometry(&live, id)?.clone();
    map["deviceId"] = serde_json::json!(query.device_id);
    Ok(Json(map))
}

#[derive(Clone, Copy)]
pub(super) struct RefreshResult {
    pub epoch: u64,
    pub request: u64,
    pub status: &'static str,
}

pub(super) async fn refresh_map(State(app): State<App>, Path(device): Path<Uuid>) -> Api<Value> {
    let mut results = app.map_refresh_result.subscribe();
    let (epoch, request) = {
        let live = app.live.read().unwrap();
        if live.selected_device() != Some(device) {
            return Err(StatusCode::CONFLICT);
        }
        if live.robot.is_none() {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        let mut request = 0;
        app.map_updates.send_modify(|n| {
            *n += 1;
            request = *n;
        });
        (live.epoch, request)
    };
    let result = tokio::time::timeout(
        Duration::from_secs(43),
        results.wait_for(|result| {
            result.is_some_and(|result| result.epoch == epoch && result.request >= request)
        }),
    )
    .await;
    let live = app.live.read().unwrap();
    if live.epoch != epoch || live.selected_device() != Some(device) {
        return Err(StatusCode::CONFLICT);
    }
    let status = match result {
        Ok(Ok(result)) => result.expect("matched refresh result").status,
        _ => "unavailable",
    };
    let floor = live.snapshot["activeMap"].as_str();
    let status = if status == "confirmed" && floor.is_none() {
        "unconfirmed"
    } else {
        status
    };
    Ok(Json(
        serde_json::json!({ "status": status, "floor": if status == "confirmed" { floor } else { None } }),
    ))
}

pub(super) async fn get_room_profiles(
    State(app): State<App>,
    Path(id): Path<i64>,
    Query(query): Query<MapQuery>,
) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    query.check_active(&app.live.read().unwrap(), id, epoch)?;
    let profiles = tokio::time::timeout(
        Duration::from_secs(12),
        maps::room_profiles(&robot, id, &query.revision),
    )
    .await
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
    .map_err(|_| StatusCode::BAD_GATEWAY)?;
    query.check_active(&app.live.read().unwrap(), id, epoch)?;
    Ok(Json(profiles))
}

fn known_view(app: &App, device: Uuid, id: i64) -> Result<(), StatusCode> {
    let live = app.live.read().unwrap();
    if live.selected_device() != Some(device) || !live.geometry.contains_key(&id) {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(())
}

fn view_storage_error(operation: &str, error: std::io::Error) -> StatusCode {
    eprintln!(
        "Map view {operation} failed: {:?}, OS code {:?}",
        error.kind(),
        error.raw_os_error()
    );
    StatusCode::INTERNAL_SERVER_ERROR
}

pub(super) async fn get_view(
    State(app): State<App>,
    Path((device, id)): Path<(Uuid, i64)>,
) -> Api<Option<views::View>> {
    known_view(&app, device, id)?;
    views::read(&app.data_dir, device, id)
        .map(Json)
        .map_err(|error| view_storage_error("read", error))
}

pub(super) async fn save_view(
    State(app): State<App>,
    Path((device, id)): Path<(Uuid, i64)>,
    Json(view): Json<views::View>,
) -> Result<Response, StatusCode> {
    let _gate = app.map_views.lock().unwrap();
    known_view(&app, device, id)?;
    if !view.valid() {
        return Err(StatusCode::BAD_REQUEST);
    }
    if let Some(previous) = views::read(&app.data_dir, device, id)
        .map_err(|error| view_storage_error("preflight", error))?
        && view.is_obsolete(&previous)
    {
        return Ok((StatusCode::CONFLICT, Json(previous)).into_response());
    }
    views::save(&app.data_dir, device, id, &view)
        .map_err(|error| view_storage_error("write", error))?;
    Ok(Json(view).into_response())
}

pub(super) async fn get_shortcuts(
    State(app): State<App>,
    Path((device, id)): Path<(Uuid, i64)>,
) -> Api<Vec<views::Shortcut>> {
    known_view(&app, device, id)?;
    views::shortcuts(&app.data_dir, device, id)
        .map(Json)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

pub(super) async fn save_shortcuts(
    State(app): State<App>,
    Path((device, id)): Path<(Uuid, i64)>,
    Json(change): Json<views::ShortcutChange>,
) -> Api<Vec<views::Shortcut>> {
    let _gate = app.map_views.lock().unwrap();
    known_view(&app, device, id)?;
    views::update_shortcuts(&app.data_dir, device, id, change)
        .map(Json)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::InvalidInput {
                StatusCode::UNPROCESSABLE_ENTITY
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            }
        })
}
