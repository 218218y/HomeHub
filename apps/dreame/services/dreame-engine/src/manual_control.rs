use crate::fault::Intact;
use crate::{Api, App, commands::Outcome, journal, timestamp};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Notify, oneshot};
use uuid::Uuid;

#[derive(Default)]
pub(super) struct ManualControl(Mutex<PendingCommands>, Notify);

#[derive(Default)]
struct PendingCommands {
    ordinary: VecDeque<Pending>,
    stop: Option<Pending>,
    completed: VecDeque<Completed>,
    outbox_device: Option<Uuid>,
    outbox: Vec<Uuid>,
}

struct Completed {
    device: Uuid,
    request: Uuid,
    deadline: Instant,
    shortcut_proof: Option<ShortcutProof>,
}

#[derive(Clone, Copy)]
pub(super) enum ShortcutProof {
    NotDispatched,
    StopVerified,
}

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

    fn cancel(self) {
        // The supervisor may already have submitted a cloud run or control.
        // Do not turn a missing reply into a definitive rejection.
        let outcome = match self.action {
            Some("submit" | "pause" | "resume") => DecisionResult::Controlled(Outcome::Unknown),
            Some("stop") => DecisionResult::Controlled(Outcome::StopUnconfirmed),
            _ => DecisionResult::Denied(None),
        };
        let _ = self.reply.send(outcome);
    }
}

impl PendingCommands {
    fn submit(&mut self, item: Pending) -> Result<(), StatusCode> {
        if self.stop.as_ref().is_some_and(Pending::live) {
            return Err(StatusCode::CONFLICT);
        }
        if item.action == Some("stop") {
            self.ordinary.drain(..).for_each(Pending::cancel);
            self.stop = Some(item);
        } else {
            self.ordinary.retain(Pending::live);
            if self.ordinary.len() >= 4
                || self
                    .ordinary
                    .iter()
                    .any(|pending| pending.request == item.request)
            {
                return Err(StatusCode::CONFLICT);
            }
            self.ordinary.push_back(item);
        }
        Ok(())
    }

    fn next_run_control(
        &mut self,
        journal: &journal::Journal,
        device: Uuid,
        now: u64,
    ) -> std::io::Result<Option<(Uuid, journal::Entry)>> {
        if self.outbox_device != Some(device) {
            self.outbox = journal
                .for_device(device)?
                .into_iter()
                .filter_map(|(id, entry)| queued_run_control(&entry, now).then_some(id))
                .collect();
            self.outbox_device = Some(device);
        }
        let mut next = None;
        let mut retained = Vec::with_capacity(self.outbox.len());
        for id in &self.outbox {
            if let Some(entry) = journal
                .get(*id)?
                .filter(|entry| entry.device_id == device && queued_run_control(entry, now))
            {
                retained.push(*id);
                let key = (
                    !matches!(
                        entry.kind.as_deref(),
                        Some("coordinatedStop" | "removeMapHold" | "finishMapHold")
                    ),
                    entry.issued_at,
                    *id,
                );
                if next.as_ref().is_none_or(|(current, _)| key < *current) {
                    next = Some((key, entry));
                }
            }
        }
        self.outbox = retained;
        Ok(next
            .filter(|((ordinary, _, _), _)| {
                !ordinary || !self.stop.as_ref().is_some_and(Pending::live)
            })
            .map(|((_, _, id), entry)| (id, entry)))
    }
}

pub(super) struct Permit {
    deadline: Instant,
    settled: AtomicBool,
    pub(super) hold: Option<crate::exclusion_run::HoldAuthority>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Denial {
    AdmissionBusy,
    ActiveRunConflict,
    MapRestorePending,
    MapHoldConflict,
    RequestExpired,
    CoordinationUnknown,
}

impl Denial {
    /// The refusal a client sees when the shared run ledger does not grant dispatch authority.
    pub(super) fn refusal(reason: Option<Self>) -> crate::command_api::IssueError {
        use Denial::*;
        let (status, reason) = match reason.unwrap_or(ActiveRunConflict) {
            AdmissionBusy => (StatusCode::CONFLICT, "admissionBusy"),
            ActiveRunConflict => (StatusCode::CONFLICT, "activeRunConflict"),
            MapRestorePending => (StatusCode::CONFLICT, "mapRestorePending"),
            MapHoldConflict => (StatusCode::CONFLICT, "mapHoldConflict"),
            RequestExpired => (StatusCode::REQUEST_TIMEOUT, "requestExpired"),
            CoordinationUnknown => (StatusCode::SERVICE_UNAVAILABLE, "coordinationUnknown"),
        };
        crate::command_api::IssueError(status, Some(reason))
    }
}

pub(super) enum DecisionResult {
    Manual(Box<Permit>),
    Controlled(crate::commands::Outcome),
    Denied(Option<Denial>),
}

/// The exact selection and request identity a manual decision is bound to.
#[derive(Clone, Copy)]
pub(super) struct Admission {
    pub(super) epoch: u64,
    pub(super) device: Uuid,
    pub(super) request: Uuid,
    pub(super) action: Option<&'static str>,
}

impl Permit {
    pub(super) fn deadline(&self) -> Instant {
        self.deadline
    }
    pub(super) fn track_transport(&self) {
        self.settled.store(false, Ordering::Relaxed);
    }
    pub(super) fn mark_settled(&self) {
        self.settled.store(true, Ordering::Relaxed);
    }

    pub(super) fn check(&self) -> anyhow::Result<()> {
        if Instant::now() >= self.deadline {
            return Err(crate::commands::Failure(StatusCode::REQUEST_TIMEOUT).into());
        }
        Ok(())
    }
}

impl ManualControl {
    pub(super) fn poisoned(&self) -> bool {
        self.0.is_poisoned()
    }

    // A request waiting for admission must not keep a different robot busy.
    // Already-issued permits remain fenced by the selected-device epoch.
    pub(super) fn cancel_pending(&self, device: Uuid) {
        let mut commands = self.0.lock().intact();
        let mut index = 0;
        while index < commands.ordinary.len() {
            if commands.ordinary[index].device == device {
                if let Some(item) = commands.ordinary.remove(index) {
                    item.cancel();
                }
            } else {
                index += 1;
            }
        }
        if let Some(item) = commands.stop.take_if(|item| item.device == device) {
            item.cancel();
        }
    }

    pub(super) async fn request(
        &self,
        app: &App,
        admission: Admission,
        command: &'static str,
        budget: Duration,
    ) -> Result<DecisionResult, StatusCode> {
        self.wait(app, admission, Some(json!({"command":command})), budget)
            .await
    }

    pub(super) async fn request_with_payload(
        &self,
        app: &App,
        admission: Admission,
        payload: Option<Value>,
    ) -> Result<DecisionResult, StatusCode> {
        self.wait(app, admission, payload, Duration::from_secs(35))
            .await
    }

    async fn wait(
        &self,
        app: &App,
        admission: Admission,
        payload: Option<Value>,
        duration: Duration,
    ) -> Result<DecisionResult, StatusCode> {
        let Admission {
            epoch,
            device,
            request,
            action,
        } = admission;
        let (reply, response) = oneshot::channel();
        {
            // Register against the exact selection; reset uses the same lock order.
            let live = app.live.read().intact();
            if live.epoch != epoch
                || live.selected_device() != Some(device)
                || !crate::exclusion_run::coordination_bound(&app.data_dir, device)
            {
                return Err(StatusCode::CONFLICT);
            }
            self.0.lock().intact().submit(Pending {
                device,
                request,
                action,
                payload,
                reply,
                deadline: Instant::now() + duration,
            })?;
        }
        self.1.notify_waiters();
        let result = tokio::time::timeout(duration, response).await;
        let mut commands = self.0.lock().intact();
        if action == Some("stop") {
            if commands
                .stop
                .as_ref()
                .is_some_and(|item| item.request == request)
            {
                commands.stop = None;
            }
        } else {
            commands.ordinary.retain(|item| item.request != request);
        }
        match result {
            Ok(Ok(outcome)) => Ok(outcome),
            _ if action == Some("stop") => Ok(DecisionResult::Controlled(Outcome::StopUnconfirmed)),
            _ if matches!(action, Some("pause" | "resume")) => {
                Ok(DecisionResult::Controlled(Outcome::Unknown))
            }
            _ => Err(StatusCode::SERVICE_UNAVAILABLE),
        }
    }

    pub(super) fn finish(&self, device: Uuid, request: Uuid, permit: &Permit) {
        self.finish_with_proof(device, request, permit, None);
    }

    pub(super) fn finish_with_proof(
        &self,
        device: Uuid,
        request: Uuid,
        permit: &Permit,
        shortcut_proof: Option<ShortcutProof>,
    ) {
        if shortcut_proof.is_some()
            || permit.settled.load(Ordering::Relaxed) && permit.deadline > Instant::now()
        {
            let mut pending = self.0.lock().intact();
            pending
                .completed
                .retain(|item| item.deadline > Instant::now());
            if !pending
                .completed
                .iter()
                .any(|item| item.device == device && item.request == request)
            {
                pending.completed.push_back(Completed {
                    device,
                    request,
                    deadline: if shortcut_proof.is_some() {
                        Instant::now() + Duration::from_secs(150)
                    } else {
                        permit.deadline
                    },
                    shortcut_proof,
                });
            }
            self.1.notify_waiters();
        }
    }
}

const RUN_CONTROL_TTL_MS: u64 = 30_000;

pub(super) fn queued_run_control(entry: &journal::Entry, now: u64) -> bool {
    entry.control_run.is_some()
        && entry.outcome.is_none()
        && !entry.rejected
        && entry.issued_at <= now.saturating_add(3_000)
        && now.saturating_sub(entry.issued_at) < RUN_CONTROL_TTL_MS
}

pub(super) async fn submit_run_control(
    app: &App,
    device: Uuid,
    request: Uuid,
    run: Uuid,
    action: &'static str,
    issued_at: u64,
) -> Result<Outcome, StatusCode> {
    {
        let mut pending = app.manual_control.0.lock().intact();
        let prior = app
            .journal
            .get(request)
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        if let Some(entry) = prior {
            if entry.device_id != device
                || entry.control_run != Some(run)
                || entry.kind.as_deref() != Some(action)
            {
                return Err(StatusCode::CONFLICT);
            }
            if let Some(result) = entry.outcome {
                return Ok(result);
            }
            if entry.rejected {
                return Err(StatusCode::CONFLICT);
            }
            if !queued_run_control(&entry, timestamp()) {
                return Ok(Outcome::Unknown);
            }
        } else {
            let entry = journal::Entry {
                device_id: device,
                control_run: Some(run),
                kind: Some(action.into()),
                issued_at,
                dispatched: Some(true),
                ..Default::default()
            };
            if !queued_run_control(&entry, timestamp()) {
                return Err(StatusCode::REQUEST_TIMEOUT);
            }
            app.journal
                .reserve(request, &entry)
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        }
        if pending.outbox_device == Some(device) && !pending.outbox.contains(&request) {
            pending.outbox.push(request);
        }
    }
    app.manual_control.1.notify_waiters();
    let result = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let entry = app
                .journal
                .get(request)
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
                .ok_or(StatusCode::CONFLICT)?;
            if let Some(outcome) = entry.outcome {
                return Ok(outcome);
            }
            if entry.rejected {
                return Err(StatusCode::CONFLICT);
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await;
    result.unwrap_or(Ok(Outcome::Unknown))
}

pub(super) async fn wait_pending(State(app): State<App>, Path(device): Path<Uuid>) -> Api<Value> {
    // Subscribe before inspecting the queues to avoid missing a request that
    // arrives between the inspection and the wait.
    let changed = app.manual_control.1.notified();
    tokio::pin!(changed);
    changed.as_mut().enable();
    let Json(queued) = pending(State(app.clone()), Path(device)).await?;
    let Json(finished) = completed(State(app.clone()), Path(device)).await?;
    let work = !queued.is_null() || !finished.is_null();
    let wake = work
        || tokio::time::timeout(Duration::from_millis(1800), changed)
            .await
            .is_ok();
    Ok(Json(json!({"wake": wake})))
}

pub(super) async fn completed(State(app): State<App>, Path(device): Path<Uuid>) -> Api<Value> {
    let commands = app.manual_control.0.lock().intact();
    Ok(Json(
        commands
            .completed
            .iter()
            .find(|item| item.device == device && item.deadline > Instant::now())
            .map_or(Value::Null, |item| match item.shortcut_proof {
                Some(ShortcutProof::NotDispatched) => {
                    json!({"request":item.request,"shortcutNotDispatched":true})
                }
                Some(ShortcutProof::StopVerified) => {
                    json!({"request":item.request,"shortcutStopVerified":true})
                }
                None => json!({"request":item.request}),
            }),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Acknowledgment {
    request: Uuid,
}

pub(super) async fn acknowledge(
    State(app): State<App>,
    Path(device): Path<Uuid>,
    Json(ack): Json<Acknowledgment>,
) -> StatusCode {
    let mut commands = app.manual_control.0.lock().intact();
    commands
        .completed
        .retain(|item| item.device != device || item.request != ack.request);
    StatusCode::NO_CONTENT
}

pub(super) async fn pending(State(app): State<App>, Path(device): Path<Uuid>) -> Api<Value> {
    let live = app.live.read().intact();
    if live.selected_device() != Some(device)
        || !crate::exclusion_run::coordination_bound(&app.data_dir, device)
    {
        return Err(StatusCode::CONFLICT);
    }
    let mut commands = app.manual_control.0.lock().intact();
    if let Some((id, entry)) = commands
        .next_run_control(&app.journal, device, timestamp())
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
    {
        return Ok(Json(
            json!({"request":id,"action":entry.kind,"run":entry.control_run}),
        ));
    }
    Ok(Json(
        commands
            .stop
            .iter()
            .chain(commands.ordinary.iter())
            .find(|item| item.device == device && item.live())
            .map_or(Value::Null, |item| {
                let mut output = json!({"request":item.request,"action":item.action});
                if let Some(payload) = &item.payload {
                    for field in ["floor", "plan", "run", "command"] {
                        if let Some(value) = payload.get(field) {
                            output[field] = value.clone();
                        }
                    }
                    if payload.get("command").is_some() {
                        output["remainingMs"] = json!(
                            item.deadline
                                .saturating_duration_since(Instant::now())
                                .as_millis()
                        );
                    }
                }
                output
            }),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Decision {
    request: Uuid,
    expires: Option<u64>,
    outcome: Option<crate::commands::Outcome>,
    reason: Option<Denial>,
    hold: Option<crate::exclusion_run::HoldAuthority>,
}

pub(super) async fn decide(
    State(app): State<App>,
    Path(device): Path<Uuid>,
    Json(decision): Json<Decision>,
) -> Api<Value> {
    let live = app.live.read().intact();
    if live.selected_device() != Some(device)
        || !crate::exclusion_run::coordination_bound(&app.data_dir, device)
    {
        return Err(StatusCode::CONFLICT);
    }
    let mut commands = app.manual_control.0.lock().intact();
    if let Some(mut entry) = app
        .journal
        .get(decision.request)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .filter(|entry| entry.device_id == device && entry.control_run.is_some())
    {
        if decision.expires.is_some() {
            return Err(StatusCode::CONFLICT);
        }
        if entry.outcome.is_none() && !entry.rejected {
            entry.outcome = decision.outcome;
            entry.rejected = decision.outcome.is_none();
            app.journal
                .finish(decision.request, &entry)
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        }
        commands.outbox.retain(|id| *id != decision.request);
        return Ok(Json(json!({"delivered":true})));
    }
    let matches =
        |item: &Pending| item.device == device && item.request == decision.request && item.live();
    let pending = if commands.stop.as_ref().is_some_and(matches) {
        commands.stop.take()
    } else {
        commands
            .ordinary
            .iter()
            .position(matches)
            .and_then(|index| commands.ordinary.remove(index))
    };
    let Some(pending) = pending else {
        return Ok(Json(json!({"delivered":false})));
    };
    let permit = decision.expires.and_then(|value| {
        let remaining = value.saturating_sub(timestamp());
        (1000..=18_000).contains(&remaining).then(|| Permit {
            deadline: Instant::now() + Duration::from_millis(remaining),
            settled: AtomicBool::new(true),
            hold: decision.hold,
        })
    });
    let decision = match (permit, decision.outcome) {
        (Some(permit), None) => DecisionResult::Manual(Box::new(permit)),
        (None, Some(outcome)) => DecisionResult::Controlled(outcome),
        _ => DecisionResult::Denied(decision.reason),
    };
    let delivered = pending.reply.send(decision).is_ok();
    Ok(Json(json!({"delivered":delivered})))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(action: &'static str) -> (Pending, oneshot::Receiver<DecisionResult>) {
        let (reply, result) = oneshot::channel();
        let pending = Pending {
            request: Uuid::new_v4(),
            device: Uuid::nil(),
            action: Some(action),
            payload: None,
            reply,
            deadline: Instant::now() + Duration::from_secs(5),
        };
        (pending, result)
    }

    #[test]
    fn switching_device_keeps_uncertain_cloud_submission_and_other_device_pending() {
        let control = ManualControl::default();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let (mut submit, mut result) = request("submit");
        submit.device = first;
        control.0.lock().unwrap().submit(submit).unwrap();
        control.cancel_pending(second);
        assert_eq!(control.0.lock().unwrap().ordinary.len(), 1);
        control.cancel_pending(first);
        assert!(matches!(
            result.try_recv(),
            Ok(DecisionResult::Controlled(Outcome::Unknown))
        ));
        assert!(control.0.lock().unwrap().ordinary.is_empty());
        let (mut ordinary, mut result) = request("pause");
        ordinary.device = second;
        ordinary.action = None;
        control.0.lock().unwrap().submit(ordinary).unwrap();
        control.cancel_pending(second);
        assert!(matches!(
            result.try_recv(),
            Ok(DecisionResult::Denied(None))
        ));
    }

    #[test]
    fn stop_supersedes_an_ordinary_request_and_blocks_a_later_resume() {
        let mut commands = PendingCommands::default();
        let (pause, mut pause_result) = request("pause");
        commands.submit(pause).unwrap();
        let (stop, _stop_result) = request("stop");
        let id = stop.request;
        commands.submit(stop).unwrap();
        assert!(matches!(
            pause_result.try_recv(),
            Ok(DecisionResult::Controlled(Outcome::Unknown))
        ));
        assert_eq!(commands.stop.as_ref().unwrap().request, id);
        let (resume, _resume_result) = request("resume");
        assert_eq!(commands.submit(resume), Err(StatusCode::CONFLICT));
    }

    #[test]
    fn selection_cancels_only_the_previous_robots_pending_admission() {
        let control = ManualControl::default();
        let (mut old, mut result) = request("pause");
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        old.device = first;
        control.0.lock().unwrap().submit(old).unwrap();
        control.cancel_pending(second);
        assert_eq!(control.0.lock().unwrap().ordinary.len(), 1);
        control.cancel_pending(first);
        assert!(matches!(
            result.try_recv(),
            Ok(DecisionResult::Controlled(Outcome::Unknown))
        ));
        let (mut next, _next_result) = request("resume");
        next.device = second;
        control.0.lock().unwrap().submit(next).unwrap();
    }

    #[test]
    fn run_control_outbox_recovers_exact_targets_and_ignores_expired_entries() {
        let folder = std::env::temp_dir().join(format!("dreame-control-{}", Uuid::new_v4()));
        let journal = journal::Journal::new(&folder);
        let (device, run, pause, stop) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        let now = 100_000;
        for (id, action, issued_at) in [
            (pause, "coordinatedPause", now - 50),
            (stop, "coordinatedStop", now),
            (Uuid::new_v4(), "coordinatedStop", now - RUN_CONTROL_TTL_MS),
        ] {
            journal
                .reserve(
                    id,
                    &journal::Entry {
                        device_id: device,
                        kind: Some(action.into()),
                        issued_at,
                        control_run: Some(run),
                        dispatched: Some(true),
                        ..Default::default()
                    },
                )
                .unwrap();
        }
        let mut restarted = PendingCommands::default();
        let (first, mut entry) = restarted
            .next_run_control(&journal, device, now)
            .unwrap()
            .unwrap();
        assert_eq!(first, stop);
        assert_eq!(entry.control_run, Some(run));
        entry.outcome = Some(Outcome::Accepted);
        journal.finish(stop, &entry).unwrap();
        assert_eq!(
            restarted
                .next_run_control(&journal, device, now)
                .unwrap()
                .unwrap()
                .0,
            pause
        );
        assert!(
            restarted
                .next_run_control(&journal, device, now + RUN_CONTROL_TTL_MS)
                .unwrap()
                .is_none()
        );
        assert!(matches!(
            journal.get(stop).unwrap().unwrap().outcome,
            Some(Outcome::Accepted)
        ));
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn an_uncertain_write_cannot_publish_an_early_completion() {
        let control = ManualControl::default();
        let device = Uuid::new_v4();
        let request = Uuid::new_v4();
        let permit = Permit {
            deadline: Instant::now() + Duration::from_secs(5),
            settled: AtomicBool::new(true),
            hold: None,
        };
        permit.track_transport();
        control.finish(device, request, &permit);
        assert!(control.0.lock().unwrap().completed.is_empty());
        permit.mark_settled();
        control.finish(device, request, &permit);
        let subsequent = Uuid::new_v4();
        control.finish(device, subsequent, &permit);
        assert_eq!(
            control
                .0
                .lock()
                .unwrap()
                .completed
                .iter()
                .map(|entry| entry.request)
                .collect::<Vec<_>>(),
            vec![request, subsequent]
        );
    }
}
