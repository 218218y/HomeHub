use crate::{Api, App, timestamp};
use axum::{Json, extract::{Path, State}, http::StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{sync::{Mutex, atomic::{AtomicBool, Ordering}}, time::{Duration, Instant}};
use tokio::sync::oneshot;
use uuid::Uuid;

#[derive(Default)]
pub(super) struct ManualControl(Mutex<PendingCommands>);

#[derive(Default)]
struct PendingCommands {
    ordinary: Option<Pending>,
    stop: Option<Pending>,
    completed: Option<Completed>,
}

struct Completed { device: Uuid, request: Uuid, deadline: Instant }

struct Pending {
    request: Uuid,
    device: Uuid,
    action: Option<&'static str>,
    payload: Option<Value>,
    reply: oneshot::Sender<DecisionResult>,
    deadline: Instant,
}

impl Pending {
    fn live(&self) -> bool {
        self.deadline > Instant::now() && !self.reply.is_closed()
    }
}

impl PendingCommands {
    fn submit(&mut self, item: Pending) -> Result<(), StatusCode> {
        if self.stop.as_ref().is_some_and(Pending::live) {
            return Err(StatusCode::CONFLICT);
        }
        if item.action == Some("stop") {
            if let Some(superseded) = self.ordinary.take() {
                let _ = superseded.reply.send(DecisionResult::Denied);
            }
            self.stop = Some(item);
        } else if self.ordinary.as_ref().is_some_and(Pending::live) {
            return Err(StatusCode::CONFLICT);
        } else {
            self.ordinary = Some(item);
        }
        Ok(())
    }
}

pub(super) struct Permit {
    deadline: Instant,
    settled: AtomicBool,
}

pub(super) enum DecisionResult {
    Manual(Permit),
    Controlled(crate::commands::Outcome),
    Denied,
}

impl Permit {
    pub(super) fn deadline(&self) -> Instant { self.deadline }
    pub(super) fn track_transport(&self) { self.settled.store(false, Ordering::Relaxed); }
    pub(super) fn mark_settled(&self) { self.settled.store(true, Ordering::Relaxed); }

    pub(super) fn check(&self) -> anyhow::Result<()> {
        anyhow::ensure!(Instant::now() < self.deadline, "manual Dreame authority expired");
        Ok(())
    }
}

impl ManualControl {
    pub(super) async fn request(&self, device: Uuid, request: Uuid, action: Option<&'static str>, budget: Duration) -> Result<DecisionResult, StatusCode> {
        self.wait(device, request, action, None, budget).await
    }

    pub(super) async fn request_with_payload(&self, device: Uuid, request: Uuid, action: Option<&'static str>, payload: Option<Value>) -> Result<DecisionResult, StatusCode> {
        self.wait(device, request, action, payload, Duration::from_secs(35)).await
    }

    pub(super) async fn request_run_control(&self, device: Uuid, request: Uuid, run: Uuid, action: &'static str, budget: Duration)
        -> Result<crate::commands::Outcome, StatusCode> {
        match self.wait(device, request, Some(action), Some(json!({"run":run})), budget).await {
            Ok(DecisionResult::Controlled(outcome)) => Ok(outcome),
            Err(StatusCode::REQUEST_TIMEOUT) => Ok(crate::commands::Outcome::Unknown),
            Err(code) => Err(code),
            Ok(_) => Err(StatusCode::CONFLICT),
        }
    }

    async fn wait(&self, device: Uuid, request: Uuid, action: Option<&'static str>, payload: Option<Value>, duration: Duration) -> Result<DecisionResult, StatusCode> {
        let (reply, response) = oneshot::channel();
        self.0.lock().unwrap().submit(Pending { device, request, action, payload, reply, deadline: Instant::now() + duration })?;
        let result = tokio::time::timeout(duration, response).await;
        let mut commands = self.0.lock().unwrap();
        let pending = if action == Some("stop") { &mut commands.stop } else { &mut commands.ordinary };
        if pending.as_ref().is_some_and(|item| item.request == request) { *pending = None; }
        match result {
            Ok(Ok(DecisionResult::Denied)) => Err(StatusCode::CONFLICT),
            Ok(Ok(outcome)) => Ok(outcome),
            _ if action != Some("submit") => Err(StatusCode::REQUEST_TIMEOUT),
            _ => Err(StatusCode::SERVICE_UNAVAILABLE),
        }
    }

    pub(super) fn finish(&self, device: Uuid, request: Uuid, permit: &Permit) {
        if permit.settled.load(Ordering::Relaxed) && permit.deadline > Instant::now() {
            self.0.lock().unwrap().completed = Some(Completed { device, request, deadline: permit.deadline });
        }
    }
}

pub(super) async fn completed(State(app): State<App>, Path(device): Path<Uuid>) -> Api<Value> {
    let commands = app.manual_control.0.lock().unwrap();
    Ok(Json(commands.completed.as_ref().filter(|item| item.device == device && item.deadline > Instant::now())
        .map_or(Value::Null, |item| json!({"request":item.request}))))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Acknowledgment { request: Uuid }

pub(super) async fn acknowledge(State(app): State<App>, Path(device): Path<Uuid>, Json(ack): Json<Acknowledgment>) -> StatusCode {
    let mut commands = app.manual_control.0.lock().unwrap();
    if commands.completed.as_ref().is_some_and(|item| item.device == device && item.request == ack.request) {
        commands.completed = None;
    }
    StatusCode::NO_CONTENT
}

pub(super) async fn pending(State(app): State<App>, Path(device): Path<Uuid>) -> Api<Value> {
    if app.live.read().unwrap().selected_device() != Some(device) { return Err(StatusCode::CONFLICT); }
    let commands = app.manual_control.0.lock().unwrap();
    Ok(Json(commands.stop.iter().chain(commands.ordinary.iter()).find(|item| item.device == device && item.live())
        .map_or(Value::Null, |item| {
            let mut output = json!({"request":item.request,"action":item.action});
            if let Some(payload) = &item.payload {
                for field in ["floor", "plan", "run"] {
                    if let Some(value) = payload.get(field) { output[field] = value.clone(); }
                }
            }
            output
        })))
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
    let mut commands = app.manual_control.0.lock().unwrap();
    let PendingCommands { stop, ordinary, .. } = &mut *commands;
    let Some(pending) = [stop, ordinary].into_iter().find(|slot| slot.as_ref()
        .is_some_and(|item| item.device == device && item.request == decision.request && item.live()))
    else { return Ok(Json(json!({"delivered":false}))); };
    let permit = decision.expires.and_then(|value| {
        let remaining = value.saturating_sub(timestamp());
        (1000..=18_000).contains(&remaining).then(|| Permit { deadline: Instant::now() + Duration::from_millis(remaining),
            settled: AtomicBool::new(true) })
    });
    let decision = match (permit, decision.outcome) {
        (Some(permit), None) => DecisionResult::Manual(permit),
        (None, Some(outcome)) => DecisionResult::Controlled(outcome),
        _ => DecisionResult::Denied,
    };
    let delivered = pending.take().unwrap().reply.send(decision).is_ok();
    Ok(Json(json!({"delivered":delivered})))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(action: &'static str) -> (Pending, oneshot::Receiver<DecisionResult>) {
        let (reply, result) = oneshot::channel();
        let pending = Pending {
            request: Uuid::new_v4(), device: Uuid::nil(), action: Some(action), payload: None, reply,
            deadline: Instant::now() + Duration::from_secs(5),
        };
        (pending, result)
    }

    #[test]
    fn stop_supersedes_an_ordinary_request_and_blocks_a_later_resume() {
        let mut commands = PendingCommands::default();
        let (pause, mut pause_result) = request("pause");
        commands.submit(pause).unwrap();
        let (stop, _stop_result) = request("stop");
        let id = stop.request;
        commands.submit(stop).unwrap();
        assert!(matches!(pause_result.try_recv(), Ok(DecisionResult::Denied)));
        assert_eq!(commands.stop.as_ref().unwrap().request, id);
        let (resume, _resume_result) = request("resume");
        assert_eq!(commands.submit(resume), Err(StatusCode::CONFLICT));
    }

    #[test]
    fn an_uncertain_write_cannot_publish_an_early_completion() {
        let control = ManualControl::default();
        let device = Uuid::new_v4();
        let request = Uuid::new_v4();
        let permit = Permit { deadline: Instant::now() + Duration::from_secs(5), settled: AtomicBool::new(true) };
        permit.track_transport();
        control.finish(device, request, &permit);
        assert!(control.0.lock().unwrap().completed.is_none());
        permit.mark_settled();
        control.finish(device, request, &permit);
        assert_eq!(control.0.lock().unwrap().completed.as_ref().unwrap().request, request);
    }
}
