use crate::{Api, App, maps, robot_context, views};
use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;
use uuid::Uuid;

pub(super) async fn get_map(State(app): State<App>, Path(id): Path<i64>) -> Api<Value> {
    app.live
        .read()
        .unwrap()
        .geometry
        .get(&id)
        .cloned()
        .map(Json)
        .ok_or(StatusCode::NOT_FOUND)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProfileQuery {
    device_id: Uuid,
    revision: String,
}

pub(super) async fn get_room_profiles(
    State(app): State<App>,
    Path(id): Path<i64>,
    Query(query): Query<ProfileQuery>,
) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    {
        let live = app.live.read().unwrap();
        if live.epoch != epoch
            || live.selected_device() != Some(query.device_id)
            || live.snapshot["activeMap"].as_str() != Some(id.to_string().as_str())
            || live
                .geometry
                .get(&id)
                .and_then(|map| map["revision"].as_str())
                != Some(&query.revision)
        {
            return Err(StatusCode::CONFLICT);
        }
    }
    let profiles = tokio::time::timeout(
        Duration::from_secs(12),
        maps::room_profiles(&robot, id, &query.revision),
    )
    .await
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
    .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().unwrap().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    Ok(Json(profiles))
}

fn known_view(app: &App, device: Uuid, id: i64) -> Result<(), StatusCode> {
    let live = app.live.read().unwrap();
    if live.selected_device() != Some(device) || !live.geometry.contains_key(&id) {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(())
}

pub(super) async fn get_view(
    State(app): State<App>,
    Path((device, id)): Path<(Uuid, i64)>,
) -> Api<Option<views::View>> {
    known_view(&app, device, id)?;
    views::read(&app.data_dir, device, id)
        .map(Json)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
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
    if let Some(previous) =
        views::read(&app.data_dir, device, id).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        && view.is_obsolete(&previous)
    {
        return Ok((StatusCode::CONFLICT, Json(previous)).into_response());
    }
    views::save(&app.data_dir, device, id, &view).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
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
