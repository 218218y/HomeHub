//! Photos that the robot took of what stood in its way.
use crate::fault::Intact;
use crate::{Api, App, robot_context};
use axum::Json;
use axum::extract::{Path, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use uuid::Uuid;

pub(super) async fn get_obstacle_photos(State(app): State<App>) -> Api<Value> {
    let (robot, epoch) = robot_context(&app)?;
    let obstacles = robot
        .obstacles()
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let mut live = app.live.write().intact();
    if live.epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    // The account cookie is shared by all runtimes; photo IDs must not be.
    let namespace = Uuid::new_v5(&app.run.boot, &epoch.to_be_bytes());
    live.obstacle_photos.clear();
    let items: Vec<_> = obstacles
        .into_iter()
        .filter_map(|obstacle| {
            let kind = obstacle.kind;
            let photo = obstacle
                .photo
                .filter(|p| !p.upload_failed() && p.upload_status != Some(1))?;
            let id = Uuid::new_v5(&namespace, photo.object().as_bytes());
            live.obstacle_photos
                .insert(id, photo)
                .is_none()
                .then(|| json!({"id": id, "pet": kind == dreame_map::obstacle::PET}))
        })
        .take(100)
        .collect();
    Ok(Json(json!(items)))
}

pub(super) async fn get_obstacle_photo(
    State(app): State<App>,
    Path(id): Path<Uuid>,
) -> Result<Response, StatusCode> {
    let (robot, epoch) = robot_context(&app)?;
    let photo = {
        let live = app.live.read().intact();
        if live.epoch != epoch {
            return Err(StatusCode::CONFLICT);
        }
        live.obstacle_photos
            .get(&id)
            .cloned()
            .ok_or(StatusCode::NOT_FOUND)?
    };
    let bytes = robot
        .obstacle_photo(&photo)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    if !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Err(StatusCode::BAD_GATEWAY);
    }
    Ok((
        [
            (header::CONTENT_TYPE, "image/jpeg"),
            (header::CACHE_CONTROL, "private, no-store"),
        ],
        bytes,
    )
        .into_response())
}
