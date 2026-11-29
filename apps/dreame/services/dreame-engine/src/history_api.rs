use crate::{Api, App, maps};
use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use dreame::history;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::time::Duration;
use uuid::Uuid;

pub(super) async fn get_history(State(app): State<App>) -> Api<Vec<Value>> {
    let (robot, epoch) = {
        let live = app.live.read().unwrap();
        (live.robot.clone().ok_or(StatusCode::CONFLICT)?, live.epoch)
    };
    let jobs = tokio::time::timeout(
        Duration::from_secs(10),
        history::jobs(robot.cloud_link(), 40),
    )
    .await
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
    .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let mut live = app.live.write().unwrap();
    if live.epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    let mut latest = HashMap::new();
    let records = jobs.into_iter().map(|job| {
        let id = live.history.iter().find(|(id, other)| !latest.contains_key(*id) && *other == &job)
            .map_or_else(Uuid::new_v4, |(id, _)| *id);
        let outcome = match history::outcome(&job.record) {
            "completed" => "complete",
            "failed" => "error",
            _ => "interrupted",
        };
        let record = json!({ "id": id, "started": job.started(), "minutes": job.record.cleaning_time_min,
            "area": job.record.cleaned_area_m2, "outcome": outcome });
        latest.insert(id, job);
        record
    }).collect();
    // Keep an older list usable in another open tab when a new job finishes.
    if live.history.len() + latest.len() > 160 {
        live.history.retain(|id, _| latest.contains_key(id));
    }
    live.history.extend(latest);
    Ok(Json(records))
}

pub(super) async fn get_history_map(State(app): State<App>, Path(id): Path<Uuid>) -> Api<Value> {
    let (robot, job, epoch) = {
        let live = app.live.read().unwrap();
        (
            live.robot.clone().ok_or(StatusCode::CONFLICT)?,
            live.history
                .get(&id)
                .cloned()
                .ok_or(StatusCode::NOT_FOUND)?,
            live.epoch,
        )
    };
    let name = job.started().map(history::utc).unwrap_or_default();
    let map = maps::historical_map(&robot, &job)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().unwrap().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    Ok(Json(map.map_or(Value::Null, |map| {
        let path = maps::path_svg(&map.path);
        let coverage = maps::coverage(&map.path);
        let floor = maps::Floor {
            id: i64::from(map.map_id),
            name,
            map,
        };
        json!({ "map": maps::geometry(floor), "path": path, "coverage": coverage })
    })))
}
