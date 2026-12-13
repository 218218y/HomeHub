use crate::{Api, App, timestamp};
use axum::{Json, extract::{Path, State}, http::StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{sync::Mutex, time::{Duration, Instant}};
use tokio::sync::oneshot;
use uuid::Uuid;

#[derive(Default)]
pub(super) struct ManualControl(Mutex<Option<Pending>>);

struct Pending {
    request: Uuid,
    device: Uuid,
    action: Option<&'static str>,
    reply: oneshot::Sender<DecisionResult>,
    deadline: Instant,
}

pub(super) struct Permit {
    deadline: Instant,
}

pub(super) enum DecisionResult {
    Manual(Permit),
    Controlled(crate::commands::Outcome),
    Denied,
}

impl Permit {
    pub(super) fn deadline(&self) -> Instant { self.deadline }

    pub(super) fn check(&self) -> anyhow::Result<()> {
        anyhow::ensure!(Instant::now() < self.deadline, "manual Dreame authority expired");
        Ok(())
    }
}

impl ManualControl {
    pub(super) async fn request(&self, device: Uuid, request: Uuid, action: Option<&'static str>) -> Result<DecisionResult, StatusCode> {
        let (reply, response) = oneshot::channel();
        let duration = Duration::from_secs(if action.is_some() { 35 } else { 8 });
        {
            let mut pending = self.0.lock().unwrap();
            if pending.as_ref().is_some_and(|item| item.deadline > Instant::now() && !item.reply.is_closed()) {
                return Err(StatusCode::CONFLICT);
            }
            *pending = Some(Pending { device, request, action, reply, deadline: Instant::now() + duration });
        }
        let result = tokio::time::timeout(duration, response).await;
        let mut pending = self.0.lock().unwrap();
        if pending.as_ref().is_some_and(|item| item.request == request) { *pending = None; }
        match result {
            Ok(Ok(DecisionResult::Denied)) => Err(StatusCode::CONFLICT),
            Ok(Ok(outcome)) => Ok(outcome),
            _ => Err(StatusCode::SERVICE_UNAVAILABLE),
        }
    }
}

pub(super) async fn pending(State(app): State<App>, Path(device): Path<Uuid>) -> Api<Value> {
    if app.live.read().unwrap().selected_device() != Some(device) { return Err(StatusCode::CONFLICT); }
    let pending = app.manual_control.0.lock().unwrap();
    Ok(Json(pending.as_ref().filter(|item| item.device == device && item.deadline > Instant::now() && !item.reply.is_closed())
        .map_or(Value::Null, |item| json!({"request":item.request,"action":item.action}))))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Decision {
    request: Uuid,
    expires: Option<u64>,
    outcome: Option<crate::commands::Outcome>,
}

pub(super) async fn decide(State(app): State<App>, Path(device): Path<Uuid>, Json(decision): Json<Decision>) -> Api<Value> {
    if app.live.read().unwrap().selected_device() != Some(device) { return Err(StatusCode::CONFLICT); }
    let mut pending = app.manual_control.0.lock().unwrap();
    if !pending.as_ref().is_some_and(|item| item.device == device && item.request == decision.request) {
        return Ok(Json(json!({"delivered":false})));
    }
    let permit = decision.expires.and_then(|value| {
        let remaining = value.saturating_sub(timestamp());
        (1000..=18_000).contains(&remaining).then(|| Permit { deadline: Instant::now() + Duration::from_millis(remaining) })
    });
    let decision = match (permit, decision.outcome) {
        (Some(permit), None) => DecisionResult::Manual(permit),
        (None, Some(outcome)) => DecisionResult::Controlled(outcome),
        _ => DecisionResult::Denied,
    };
    let delivered = pending.take().unwrap().reply.send(decision).is_ok();
    Ok(Json(json!({"delivered":delivered})))
}
