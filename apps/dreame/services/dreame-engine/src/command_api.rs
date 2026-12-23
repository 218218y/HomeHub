use crate::device_runtime::{Observation, publish_status};
use crate::fault::Intact;
use crate::{Api, App, Bridge, commands, journal, robot_context, schedules, telemetry, timestamp};
use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use dreame::Robot;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::{Duration, Instant};
use uuid::Uuid;

#[derive(Clone, Copy, Serialize)]
pub(super) struct Receipt {
    id: Uuid,
    status: commands::Outcome,
}

pub(super) struct Recorded {
    id: Uuid,
    device_id: Uuid,
    interrupt: bool,
    command: commands::Request,
    receipt: Option<Result<Receipt, StatusCode>>,
    time: Instant,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
pub(super) struct CommandRequest {
    pub(super) id: Uuid,
    pub(super) device_id: Uuid,
    pub(super) issued_at: u64,
    #[serde(default)]
    pub(super) interrupt: bool,
    #[serde(default)]
    pub(super) expected_hold: Option<Uuid>,
    pub(super) command: commands::Request,
}

pub(super) async fn issue(State(app): State<App>, Json(input): Json<CommandRequest>) -> Response {
    if app
        .live
        .read()
        .intact()
        .selected_device()
        .is_some_and(|selected| selected != input.device_id)
    {
        return crate::runtime_router::RouteRejection::DeviceMismatch.into_response();
    }
    issue_for_device(app, input).await.into_response()
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct IssueError(pub(super) StatusCode, pub(super) Option<&'static str>);

impl From<StatusCode> for IssueError {
    fn from(status: StatusCode) -> Self {
        Self(status, None)
    }
}

impl IntoResponse for IssueError {
    fn into_response(self) -> Response {
        match self.1 {
            Some(reason) => (self.0, Json(json!({"reason": reason}))).into_response(),
            None => self.0.into_response(),
        }
    }
}

// Ordinary controls remain native. The short dispatch permit only serializes
// potentially competing writes with the shared run ledger.
fn needs_dispatch_permit(armed: bool, request: &CommandRequest) -> bool {
    armed && (!matches!(request.command, commands::Request::StopDry) || request.interrupt)
}

async fn issue_for_device(app: App, input: CommandRequest) -> Result<Json<Receipt>, IssueError> {
    let pause_or_resume = matches!(
        input.command,
        commands::Request::Pause | commands::Request::Resume
    );
    let in_shortcut = app.shortcut_control.lock().intact().is_some();
    let coordinated = crate::exclusion_run::coordination_armed(&app.data_dir, input.device_id);
    if let Some(run) = input.expected_hold
        && (!coordinated
            || input.interrupt
            || !matches!(input.command, commands::Request::Stop)
            || app.live.read().intact().snapshot["sharedRun"]["id"].as_str()
                != Some(run.to_string().as_str()))
    {
        return Ok(Json(Receipt {
            id: input.id,
            status: commands::Outcome::RunChanged,
        }));
    }
    let (request_epoch, request_stop_generation) = {
        let live = app.live.read().intact();
        (live.epoch, *app.stop.borrow())
    };
    if matches!(input.command, commands::Request::StartAllStage { .. }) {
        return Err(StatusCode::FORBIDDEN.into());
    }
    if let commands::Request::CoordinatedPause { run }
    | commands::Request::CoordinatedResume { run }
    | commands::Request::CoordinatedStop { run }
    | commands::Request::RemoveMapHold { run } = &input.command
    {
        if !crate::exclusion_run::coordination_bound(&app.data_dir, input.device_id)
            || input.interrupt
            || run.is_nil()
            || app.live.read().intact().selected_device() != Some(input.device_id)
        {
            return Err(StatusCode::CONFLICT.into());
        }
        let (id, device, run) = (input.id, input.device_id, *run);
        let action = input.command.kind();
        let status = crate::manual_control::submit_run_control(
            &app,
            device,
            id,
            run,
            action,
            input.issued_at,
        )
        .await?;
        return Ok(Json(Receipt { id, status }));
    }
    if let Some((floor, document)) = match &input.command {
        commands::Request::CoordinatedClean { floor, plan } => {
            if !plan.extended() || plan.execution_stages().is_none() || plan.id() != input.id {
                return Err(StatusCode::UNPROCESSABLE_ENTITY.into());
            }
            Some((floor.0, json!({"floor": floor.0.to_string(), "plan": plan})))
        }
        commands::Request::CoordinatedShortcut {
            floor,
            revision,
            shortcut,
            overrides,
            map_only,
            release_after_cleaning,
            native,
        } => {
            if *release_after_cleaning != native.is_some()
                || native.as_ref().is_some_and(|n| {
                    !*map_only
                        || !(1..=6).contains(&n.stages)
                        || n.request.is_nil()
                        || n.request == input.id
                        || !(26..=128).contains(&n.shortcut_id)
                        || n.revision.len() != 64
                        || !n.revision.bytes().all(|b| b.is_ascii_hexdigit())
                })
            {
                return Err(StatusCode::UNPROCESSABLE_ENTITY.into());
            }
            let mut document = json!({"floor": floor.0.to_string(), "revision": revision, "shortcut": shortcut, "overrides": overrides});
            if *map_only {
                document["mapOnly"] = json!(true);
            }
            if *release_after_cleaning {
                document["releaseAfterCleaning"] = json!(true);
                document["native"] = json!(native);
            }
            Some((floor.0, document))
        }
        _ => None,
    } {
        if input.interrupt {
            return Err(StatusCode::UNPROCESSABLE_ENTITY.into());
        }
        let payload_proof = format!("{:x}", Sha256::digest(document.to_string().as_bytes()));
        {
            let live = app.live.read().intact();
            if live.selected_device() != Some(input.device_id) {
                return Err(StatusCode::CONFLICT.into());
            }
        }
        if let Some(entry) = app
            .journal
            .get(input.id)
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        {
            return prior_submission(input.device_id, input.id, &payload_proof, entry)
                .map_err(Into::into);
        }
        let local = crate::exclusion_run::local_execution(&app.data_dir, input.device_id);
        if (!local && !crate::exclusion_run::coordination_bound(&app.data_dir, input.device_id))
            || timestamp().abs_diff(input.issued_at) > 15_000
        {
            return Err(StatusCode::UNPROCESSABLE_ENTITY.into());
        }
        {
            let live = app.live.read().intact();
            if live.selected_device() != Some(input.device_id)
                || live.snapshot["activeMap"].as_str() != Some(floor.to_string().as_str())
                || live.snapshot["connection"] != "online"
                || live.snapshot["workActive"] != false
            {
                return Err(StatusCode::CONFLICT.into());
            }
        }
        if local {
            crate::exclusion_run::start_local_program(
                app,
                input.device_id,
                input.id,
                floor,
                input.command,
                payload_proof,
            )
            .await?;
            return Ok(Json(Receipt {
                id: input.id,
                status: commands::Outcome::Submitted,
            }));
        }
        let payload = match &input.command {
            commands::Request::CoordinatedShortcut {
                revision,
                shortcut,
                overrides,
                map_only,
                native,
                ..
            } => {
                let plan = crate::exclusion_run::coordinated_shortcut(
                    &app,
                    input.device_id,
                    floor,
                    revision,
                    shortcut,
                    overrides,
                )?;
                let check = crate::exclusion_run::Preflight::Shortcut {
                    plan: &plan,
                    map_only: *map_only,
                };
                // For a hold made solely for a native cleaning job, check
                // the same native admission as the eventual Start before
                // allowing any map write. The actual Start checks again.
                if let Some(selection) = native {
                    let (robot, _) = robot_context(&app)?;
                    let (ready, prepared) = tokio::time::timeout(Duration::from_secs(12), async {
                        tokio::join!(
                            commands::shortcut_qualification_ready(&robot),
                            crate::native_shortcuts::prepare_start(
                                &robot,
                                selection.shortcut_id,
                                floor,
                                revision,
                                &selection.revision,
                                Some(selection.stages),
                            ),
                        )
                    })
                    .await
                    .map_err(|_| {
                        IssueError(StatusCode::REQUEST_TIMEOUT, Some("nativeStartCheckFailed"))
                    })?;
                    match ready {
                        Ok(true) => {}
                        Ok(false) => {
                            return Err(IssueError(
                                StatusCode::CONFLICT,
                                Some("nativeShortcutNotReady"),
                            ));
                        }
                        Err(_) => {
                            return Err(IssueError(
                                StatusCode::CONFLICT,
                                Some("nativeStartCheckFailed"),
                            ));
                        }
                    }
                    if prepared.is_err() {
                        return Err(IssueError(
                            StatusCode::CONFLICT,
                            Some("nativeStartCheckFailed"),
                        ));
                    }
                }
                if let Some(reason) =
                    crate::exclusion_run::preflight_coordinated(&app, floor, check).await
                {
                    return Err(IssueError(StatusCode::CONFLICT, Some(reason)));
                }
                let plan = if *map_only {
                    let mut hold = json!({"format":4,"shortcut":plan});
                    if let Some(selection) = native {
                        if app.live.read().intact().snapshot["shortcutProtocol"] != 2 {
                            return Err(IssueError(StatusCode::CONFLICT, Some("mapHoldConflict")));
                        }
                        hold["release"] = json!(true);
                        hold["native"] = json!(selection);
                        hold["native"]["engine"] = json!(app.runtime_generation(request_epoch));
                        hold["native"]["baseRevision"] = json!(revision);
                        hold["native"]["expires"] = json!(input.issued_at.saturating_add(150_000));
                    }
                    hold
                } else {
                    json!(plan)
                };
                json!({"floor": floor.to_string(), "plan": plan})
            }
            commands::Request::CoordinatedClean { plan, .. } => {
                if let Some(area) = plan.area() {
                    let _definitions = app.map_views.lock().intact();
                    if !crate::living_kitchen::saved(&app, input.device_id, floor)?.contains(area) {
                        return Err(IssueError(StatusCode::CONFLICT, Some("zoneEditConflict")));
                    }
                    if app.live.read().intact().snapshot["regularAreaReady"] != true {
                        return Err(IssueError(StatusCode::CONFLICT, Some("mapHoldUnavailable")));
                    }
                }
                let check = crate::exclusion_run::Preflight::Regular(plan);
                if let Some(reason) =
                    crate::exclusion_run::preflight_coordinated(&app, floor, check).await
                {
                    return Err(IssueError(StatusCode::CONFLICT, Some(reason)));
                }
                document
            }
            _ => document,
        };
        let task = tokio::spawn(submit_coordinated(
            app.clone(),
            input.device_id,
            input.id,
            input.issued_at,
            payload,
            payload_proof,
            request_epoch,
        ));
        return task
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .map_err(Into::into);
    }
    if pause_or_resume && in_shortcut && !coordinated {
        let id = input.id;
        let status = crate::exclusion_run::request_shortcut_control(&app, input, false).await?;
        return Ok(Json(Receipt { id, status }));
    }
    {
        let receipts = app.receipts.lock().intact();
        if let Some(entry) = receipts.iter().find(|item| item.id == input.id) {
            if entry.device_id != input.device_id
                || entry.command != input.command
                || entry.interrupt != input.interrupt
            {
                return Err(StatusCode::CONFLICT.into());
            }
            return entry
                .receipt
                .unwrap_or(Err(StatusCode::CONFLICT))
                .map(Json)
                .map_err(Into::into);
        }
    }
    if app
        .journal
        .get(input.id)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .is_some()
    {
        return Err(StatusCode::CONFLICT.into());
    }
    let permit = if needs_dispatch_permit(coordinated, &input) {
        if app.live.read().intact().selected_device() != Some(input.device_id) {
            return Err(StatusCode::CONFLICT.into());
        }
        // A recovery Stop targets one map hold. Never give a legacy control
        // queue permission to stop whatever run happens to be active now.
        let action = (!input.interrupt && input.expected_hold.is_none())
            .then_some(input.command.kind())
            .filter(|kind| matches!(*kind, "pause" | "resume" | "stop"));
        let budget = command_budget(&input)?.min(Duration::from_secs(
            if action == Some("stop") || input.expected_hold.is_some() {
                8
            } else {
                5
            },
        ));
        let command = if input.interrupt {
            "interrupt"
        } else {
            input.command.kind()
        };
        let decision = app
            .manual_control
            .request(
                &app,
                crate::manual_control::Admission {
                    epoch: request_epoch,
                    device: input.device_id,
                    request: input.id,
                    action,
                },
                command,
                budget,
            )
            .await
            .map_err(|status| {
                IssueError(
                    status,
                    match status {
                        StatusCode::SERVICE_UNAVAILABLE => Some("coordinationUnknown"),
                        StatusCode::CONFLICT => Some("admissionBusy"),
                        _ => None,
                    },
                )
            })?;
        match decision {
            crate::manual_control::DecisionResult::Manual(permit) => Some(*permit),
            crate::manual_control::DecisionResult::Controlled(status) => {
                if input.expected_hold.is_some() {
                    return Ok(Json(Receipt {
                        id: input.id,
                        status: commands::Outcome::RunChanged,
                    }));
                }
                if action == Some("stop") && matches!(status, commands::Outcome::Verified) {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(3),
                        crate::native_shortcuts::resolve_coordinated_stop(
                            &app,
                            input.device_id,
                            request_epoch,
                            input.issued_at,
                        ),
                    )
                    .await;
                }
                return Ok(Json(Receipt {
                    id: input.id,
                    status,
                }));
            }
            crate::manual_control::DecisionResult::Denied(reason) => {
                return Err(crate::manual_control::Denial::refusal(reason));
            }
        }
    } else {
        None
    };
    let guard = Arc::clone(&app);
    // Keep processing even if the initiating tab closed after the request was dispatched.
    let (device, request) = (input.device_id, input.id);
    let held_shortcut = matches!(
        input.command,
        commands::Request::StartNativeShortcut {
            hold_run: Some(_),
            ..
        }
    );
    let held_stop = matches!(input.command, commands::Request::Stop);
    let native_start = matches!(input.command, commands::Request::StartNativeShortcut { .. });
    tokio::spawn(async move {
        if let Some(run) = input.expected_hold
            && !permit
                .as_ref()
                .and_then(|permit| permit.hold.as_ref())
                .is_some_and(|hold| hold.targets_guarded_shortcut(run))
        {
            if let Some(permit) = permit.as_ref() {
                guard.manual_control.finish(device, request, permit);
            }
            return Ok(Json(Receipt {
                id: request,
                status: commands::Outcome::RunChanged,
            }));
        }
        let result = execute_with_permit(
            &guard,
            input,
            permit.as_ref(),
            Some((request_epoch, request_stop_generation)),
        )
        .await;
        if let Some(permit) = permit.as_ref() {
            // Only a hold made for this shortcut waits for proof of what became of it.
            let not_dispatched = held_shortcut
                && permit
                    .hold
                    .as_ref()
                    .is_some_and(crate::exclusion_run::HoldAuthority::guarded_shortcut)
                && result.is_err()
                && guard.journal.get(request).is_ok_and(|entry| {
                    entry.is_none_or(|entry| {
                        entry.device_id == device && entry.dispatched == Some(false)
                    })
                });
            let proof = if not_dispatched {
                Some(crate::manual_control::ShortcutProof::NotDispatched)
            } else if held_stop
                && result
                    .as_ref()
                    .is_ok_and(|receipt| matches!(receipt.status, commands::Outcome::Verified))
                && permit
                    .hold
                    .as_ref()
                    .is_some_and(crate::exclusion_run::HoldAuthority::guarded_shortcut)
            {
                Some(crate::manual_control::ShortcutProof::StopVerified)
            } else {
                None
            };
            guard
                .manual_control
                .finish_with_proof(device, request, permit, proof);
        }
        result
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .map_err(|status| {
        if status == StatusCode::PRECONDITION_FAILED {
            IssueError(StatusCode::CONFLICT, Some("mapHoldConflict"))
        } else if native_start && status == StatusCode::LOCKED {
            IssueError(StatusCode::CONFLICT, Some("nativeShortcutNotReady"))
        } else if native_start && status == StatusCode::UNPROCESSABLE_ENTITY {
            IssueError(status, Some("nativeStartCheckFailed"))
        } else {
            status.into()
        }
    })
}

fn prior_submission(
    device: Uuid,
    id: Uuid,
    payload_proof: &str,
    entry: journal::Entry,
) -> Api<Receipt> {
    if entry.device_id != device
        || entry.kind.as_deref() != Some("coordinatedClean")
        || entry.payload_proof.as_deref() != Some(payload_proof)
        || entry.rejected
    {
        return Err(StatusCode::CONFLICT);
    }
    Ok(Json(Receipt {
        id,
        status: entry.outcome.unwrap_or(commands::Outcome::Unknown),
    }))
}

async fn submit_coordinated(
    app: App,
    device: Uuid,
    id: Uuid,
    issued_at: u64,
    payload: Value,
    payload_proof: String,
    request_epoch: u64,
) -> Api<Receipt> {
    let mut entry = journal::Entry {
        device_id: device,
        kind: Some("coordinatedClean".into()),
        issued_at,
        dispatched: Some(true),
        payload_proof: Some(payload_proof.clone()),
        ..Default::default()
    };
    match app.journal.reserve(id, &entry) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let existing = app
                .journal
                .get(id)
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
                .ok_or(StatusCode::CONFLICT)?;
            return prior_submission(device, id, &payload_proof, existing);
        }
        Err(_) => return Err(StatusCode::SERVICE_UNAVAILABLE),
    }
    let outcome = match app
        .manual_control
        .request_with_payload(
            &app,
            crate::manual_control::Admission {
                epoch: request_epoch,
                device,
                request: id,
                action: Some("submit"),
            },
            Some(payload),
        )
        .await
    {
        Ok(crate::manual_control::DecisionResult::Controlled(
            status @ (commands::Outcome::Submitted | commands::Outcome::Unknown),
        )) => Ok(status),
        Err(StatusCode::SERVICE_UNAVAILABLE) => Ok(commands::Outcome::Unknown),
        _ => Err(StatusCode::CONFLICT),
    };
    entry.outcome = outcome.as_ref().ok().copied();
    entry.rejected = outcome.is_err();
    app.journal
        .finish(id, &entry)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(Json(Receipt {
        id,
        status: outcome?,
    }))
}

pub(super) async fn command_receipt(State(app): State<App>, Path(id): Path<Uuid>) -> Api<Value> {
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
pub(super) struct ReviewReceipt {
    schedule_revision: Option<Uuid>,
}

fn save_receipt(app: &Bridge, id: Uuid, entry: &journal::Entry) -> Result<(), StatusCode> {
    app.journal
        .finish(id, entry)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)
}

pub(super) async fn review_receipt(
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

pub(super) async fn recent_receipts(State(app): State<App>) -> Api<Vec<Value>> {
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

pub(super) async fn execute(app: &App, input: CommandRequest) -> Api<Receipt> {
    execute_with_permit(app, input, None, None).await
}

fn command_budget(input: &CommandRequest) -> Result<Duration, StatusCode> {
    let now = timestamp();
    let age = Duration::from_millis(now.saturating_sub(input.issued_at));
    let ttl = input.command.ttl();
    if input.issued_at > now.saturating_add(3_000) || age >= ttl {
        return Err(StatusCode::REQUEST_TIMEOUT);
    }
    Ok(ttl - age)
}

async fn execute_with_permit(
    app: &App,
    input: CommandRequest,
    permit: Option<&crate::manual_control::Permit>,
    public_fence: Option<(u64, u64)>,
) -> Api<Receipt> {
    let mut deadline = tokio::time::Instant::now() + command_budget(&input)?;
    if let Some(permit) = permit {
        deadline = deadline.min(permit.deadline().into());
    }
    let stop = matches!(input.command, commands::Request::Stop);
    let stop_signal = app.stop.subscribe();
    let _gate = if stop {
        {
            let live = app.live.read().intact();
            if live.selected_device() != Some(input.device_id)
                || public_fence.is_some_and(|(epoch, _)| live.epoch != epoch)
            {
                return Err(StatusCode::CONFLICT);
            }
            if public_fence.is_some()
                && ((permit.is_none()
                    && crate::exclusion_run::coordination_armed(&app.data_dir, input.device_id))
                    || (permit.is_some()
                        && !crate::exclusion_run::coordination_bound(
                            &app.data_dir,
                            input.device_id,
                        )))
            {
                return Err(StatusCode::CONFLICT);
            }
            app.stop.send_modify(|count| *count += 1);
        }
        tokio::time::timeout_at(deadline, app.commands.lock())
            .await
            .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
    } else {
        // Brief telemetry/receipt contention is not a competing cleaning job.
        // Wait only within this request's original budget; never replay a write.
        let admission = deadline.min(tokio::time::Instant::now() + Duration::from_secs(2));
        tokio::time::timeout_at(admission, app.commands.lock())
            .await
            .map_err(|_| {
                if tokio::time::Instant::now() >= deadline {
                    StatusCode::REQUEST_TIMEOUT
                } else {
                    StatusCode::CONFLICT
                }
            })?
    };
    if tokio::time::Instant::now() >= deadline {
        return Err(StatusCode::REQUEST_TIMEOUT);
    }
    // Recheck authority after acquiring the gate: the coordinator could have
    // armed this robot while the browser command was waiting for admission.
    if let Some((epoch, stop_generation)) = public_fence {
        let armed = crate::exclusion_run::coordination_armed(&app.data_dir, input.device_id);
        if app.live.read().intact().epoch != epoch
            || (!stop && *app.stop.borrow() != stop_generation)
            || (needs_dispatch_permit(armed, &input) && permit.is_none())
            || (permit.is_some()
                && !crate::exclusion_run::coordination_bound(&app.data_dir, input.device_id))
        {
            return Err(StatusCode::CONFLICT);
        }
    }
    // Stop takes precedence even when an ordinary request was queued first.
    if !stop && stop_signal.has_changed().unwrap_or(true) {
        return Err(StatusCode::CONFLICT);
    }
    let navigation_pending =
        crate::drive::NavigationRecord::blocked(&app.data_dir, input.device_id);
    let navigation = matches!(&input.command, commands::Request::GoTo { .. });
    if input.command.can_initiate_motion()
        && (navigation_pending
            || crate::drive::MotionRecord::blocked(&app.data_dir, input.device_id))
    {
        return Err(StatusCode::CONFLICT);
    }
    let (robot, epoch) = {
        let live = app.live.read().intact();
        if live.snapshot["connection"] != "online"
            && !(stop && live.snapshot["connection"] == "stale")
        {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        if live.selected_device() != Some(input.device_id) {
            return Err(StatusCode::CONFLICT);
        }
        (
            live.robot.clone().ok_or(StatusCode::SERVICE_UNAVAILABLE)?,
            live.epoch,
        )
    };
    let authority = permit.and_then(|permit| permit.hold.as_ref());
    if let commands::Request::StartNativeShortcut {
        hold_run,
        shortcut_id,
        revision,
        map_revision,
        stages,
        ..
    } = &input.command
    {
        // Never downgrade a held command to a plain start when the hold disappeared.
        if hold_run.is_some() || authority.is_some() {
            let consent = authority
                .and_then(|hold| {
                    hold.consent(
                        *hold_run,
                        input.id,
                        app.runtime_generation(epoch),
                        (*shortcut_id, *stages),
                        revision,
                        map_revision,
                    )
                })
                .ok_or(StatusCode::PRECONDITION_FAILED)?;
            deadline = deadline.min(tokio::time::Instant::now() + consent);
        }
    }
    if let Some(hold) = authority {
        tokio::time::timeout_at(
            deadline,
            crate::exclusion_run::authorize_held_native(
                &app.data_dir,
                input.device_id,
                &robot,
                &input.command,
                input.interrupt,
                hold,
            ),
        )
        .await
        .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
        .map_err(|_| StatusCode::PRECONDITION_FAILED)?;
    } else if !stop {
        tokio::time::timeout_at(
            deadline,
            crate::exclusion_run::authorize_command(
                &app.data_dir,
                input.device_id,
                &robot,
                &input.command,
            ),
        )
        .await
        .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
        .map_err(|_| StatusCode::CONFLICT)?;
    }
    if !stop {
        // Map readback can take time. Do not dispatch a now-expired command
        // or a command overtaken by Stop/device selection during verification.
        if tokio::time::Instant::now() >= deadline {
            return Err(StatusCode::REQUEST_TIMEOUT);
        }
        if stop_signal.has_changed().unwrap_or(true) || app.live.read().intact().epoch != epoch {
            return Err(StatusCode::CONFLICT);
        }
    }
    if navigation {
        let attached = &robot.cloud_link().device;
        if !crate::drive::go_to_enabled(input.device_id, &attached.model, &attached.firmware) {
            return Err(StatusCode::FORBIDDEN);
        }
    }
    if matches!(input.command, commands::Request::StartNativeShortcut { .. }) {
        if crate::native_shortcuts::editor::pending(app, input.device_id) {
            return Err(StatusCode::CONFLICT);
        }
        if !crate::native_shortcuts::known_model(&robot) {
            return Err(StatusCode::FORBIDDEN);
        }
        if app
            .journal
            .for_device(input.device_id)
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
            .iter()
            .any(|(id, entry)| *id != input.id && entry.blocks_native_shortcut())
        {
            return Err(StatusCode::CONFLICT);
        }
    }
    let mut entry = journal::Entry {
        device_id: input.device_id,
        outcome: None,
        rejected: false,
        kind: Some(input.command.kind().into()),
        payload_proof: match &input.command {
            commands::Request::StartNativeShortcut {
                hold_run: Some(run),
                ..
            } => Some(run.to_string()),
            _ => None,
        },
        issued_at: input.issued_at,
        dispatched: Some(false),
        ..journal::Entry::default()
    };
    {
        let mut receipts = app.receipts.lock().intact();
        while receipts
            .front()
            .is_some_and(|item| item.time.elapsed() >= Duration::from_secs(120))
        {
            receipts.pop_front();
        }
        if let Some(entry) = receipts.iter().find(|item| item.id == input.id) {
            if entry.device_id != input.device_id
                || entry.command != input.command
                || entry.interrupt != input.interrupt
            {
                return Err(StatusCode::CONFLICT);
            }
            return entry.receipt.unwrap_or(Err(StatusCode::CONFLICT)).map(Json);
        }
        if receipts.len() >= 800 {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        if receipts
            .iter()
            .rev()
            .find(|item| item.device_id == input.device_id)
            .is_some_and(|item| item.time.elapsed() < Duration::from_millis(400))
            && !stop
        {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        // Pause and Resume are each checked against fresh device state. A valid
        // pause → resume → pause should not hit the duplicate-motion window.
        if !matches!(
            input.command,
            commands::Request::Stop | commands::Request::Pause | commands::Request::Resume
        ) && receipts
            .iter()
            .rev()
            .take_while(|item| item.time.elapsed() < Duration::from_secs(7))
            .any(|item| {
                item.device_id == input.device_id
                    && item.command == input.command
                    && item.interrupt == input.interrupt
                    && item.receipt.is_some_and(|result| {
                        result.is_ok_and(|receipt| {
                            !matches!(receipt.status, commands::Outcome::StopUnconfirmed)
                        })
                    })
            })
        {
            return Err(StatusCode::CONFLICT);
        }
        app.journal.reserve(input.id, &entry).map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                StatusCode::CONFLICT
            } else {
                StatusCode::SERVICE_UNAVAILABLE
            }
        })?;
        receipts.push_back(Recorded {
            id: input.id,
            device_id: input.device_id,
            interrupt: input.interrupt,
            command: input.command.clone(),
            receipt: None,
            time: Instant::now(),
        });
    }
    let authorize = || permit.map_or(Ok(()), crate::manual_control::Permit::check);
    let mut dispatch = commands::Dispatch {
        authorize: permit.map(|_| &authorize as &(dyn Fn() -> anyhow::Result<()> + Sync)),
        id: input.id,
        deadline,
        journal: &app.journal,
        entry: &mut entry,
    };
    let navigation_record = if navigation {
        crate::drive::NavigationRecord::begin(&app.data_dir, input.device_id).map(Some)
    } else {
        Ok(None)
    };
    if let Some(permit) = permit {
        permit.track_transport();
    }
    let (mut receipt, record) = match navigation_record {
        Ok(record) => (
            commands::execute(
                &robot,
                &input.command,
                input.interrupt,
                stop && navigation_pending,
                stop_signal,
                &mut dispatch,
            )
            .await
            .map(|status| Receipt {
                id: input.id,
                status,
            })
            .map_err(|error| {
                error
                    .downcast_ref::<commands::Failure>()
                    .map_or(StatusCode::UNPROCESSABLE_ENTITY, |error| error.0)
            }),
            record,
        ),
        Err(_) => (Err(StatusCode::SERVICE_UNAVAILABLE), None),
    };
    // A rejected preparation never sent motion. A dispatched/unknown command
    // must leave the record in place, including across process restarts.
    if entry.dispatched == Some(false)
        && let Some(record) = record
        && record.clear().is_err()
    {
        receipt = Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    if stop
        && navigation_pending
        && receipt.is_ok_and(|r| matches!(r.status, commands::Outcome::Verified))
        && crate::drive::NavigationRecord::for_recovery(&app.data_dir, input.device_id)
            .and_then(crate::drive::MotionRecord::clear)
            .is_err()
    {
        receipt = Ok(Receipt {
            id: input.id,
            status: commands::Outcome::StopUnconfirmed,
        });
    }
    if stop
        && crate::native_shortcuts::known_model(&robot)
        && receipt.is_ok_and(|r| matches!(r.status, commands::Outcome::Verified))
    {
        // Preserve the Stop receipt even when catalogue reconciliation is
        // unavailable. It can be attempted again with another explicit Stop.
        let _ = tokio::time::timeout_at(
            deadline.min(tokio::time::Instant::now() + Duration::from_secs(2)),
            crate::native_shortcuts::resolve_stopped_starts(
                app,
                &robot,
                input.device_id,
                epoch,
                input.issued_at,
            ),
        )
        .await;
    }
    // Stop verification and map restoration are separate facts. Preserve
    // the Stop receipt while immediately scheduling safe shortcut cleanup.
    if stop
        && receipt.is_ok_and(|r| matches!(r.status, commands::Outcome::Verified))
        && let Err(error) =
            crate::exclusion_run::record_local_shortcut_stop(app, input.device_id, input.issued_at)
    {
        crate::activity::failed("record-local-stop", error.as_ref());
    }
    let expedite = stop
        && receipt.is_ok_and(|r| matches!(r.status, commands::Outcome::Verified))
        && crate::exclusion_run::expedite_verified_stop(app, input.device_id).unwrap_or_else(
            |error| {
                crate::activity::failed("expedite-recovery", error.as_ref());
                false
            },
        );
    if stop && receipt.is_ok_and(|r| matches!(r.status, commands::Outcome::Verified)) {
        app.drive.forget_navigation();
    }
    if let commands::Request::GoTo {
        map_id,
        revision,
        point,
    } = &input.command
        && receipt.is_ok_and(|r| matches!(r.status, commands::Outcome::Accepted))
    {
        let live = app.live.read().intact();
        if live.epoch == epoch && live.selected_device() == Some(input.device_id) {
            app.drive
                .navigation_accepted(crate::drive::NavigationArrival::accepted(
                    input.device_id,
                    epoch,
                    input.id,
                    map_id.0.to_string(),
                    revision.clone(),
                    *point,
                    &live.snapshot,
                ));
        }
    }
    entry.outcome = receipt.ok().map(|receipt| receipt.status);
    entry.rejected = receipt.is_err();
    if let Some(permit) = permit {
        // A positive device reply completes the transport exchange. The next
        // command still validates fresh physical state before it can write.
        if entry.dispatched == Some(false)
            || matches!(
                entry.outcome,
                Some(
                    commands::Outcome::Accepted
                        | commands::Outcome::Verified
                        | commands::Outcome::SettingsChanged
                )
            )
        {
            permit.mark_settled();
        }
    }
    if app.journal.finish(input.id, &entry).is_err() {
        // The journal has reported it.
        if matches!(input.command, commands::Request::StartNativeShortcut { .. }) {
            receipt = Err(StatusCode::SERVICE_UNAVAILABLE);
        }
    }
    if receipt.is_ok() && matches!(input.command, commands::Request::EditMap { .. }) {
        app.map_updates.send_modify(|n| *n += 1);
    }
    if let Some(record) = app
        .receipts
        .lock()
        .intact()
        .iter_mut()
        .find(|item| item.id == input.id)
    {
        record.receipt = Some(receipt);
    }
    if matches!(input.command, commands::Request::Schedule { .. }) {
        return receipt.map(Json);
    }
    let updated_properties = match &input.command {
        commands::Request::DrainRobotWater | commands::Request::CleanStation => {
            commands::MAINTENANCE_READINESS_PROPERTIES.to_vec()
        }
        commands::Request::Wetness { .. } => vec![commands::WETNESS],
        commands::Request::Suction { .. } => vec![
            commands::SUCTION,
            commands::ROUTE,
            commands::MODE,
            commands::CUSTOMIZED_CLEANING,
        ],
        commands::Request::Mode { .. } | commands::Request::CleanGenius { .. } => {
            vec![commands::MODE, commands::ROUTE]
        }
        commands::Request::CleanGeniusMode { .. } => vec![commands::GENIUS_MODE, commands::ROUTE],
        commands::Request::Route { .. } => vec![commands::MODE, commands::ROUTE, commands::WETNESS],
        commands::Request::Setting { setting } => setting.refresh_properties(),
        commands::Request::ResetConsumable { id } => {
            dreame_model::codec::consumables::Consumable::from_siid(*id)
                .map_or_else(Vec::new, |part| vec![part.percent_prop(), part.time_prop()])
        }
        _ => Vec::new(),
    };
    drop(_gate);
    if expedite {
        crate::exclusion_run::recover_if_needed(app, input.device_id, epoch, &robot);
    }
    let app = Arc::clone(app);
    if receipt.is_ok() {
        tokio::spawn(async move {
            let observed = Instant::now();
            let read_after = async {
                if updated_properties.is_empty() {
                    let (status, cache) = telemetry::read(&robot).await?;
                    Ok::<_, anyhow::Error>((status, Observation::Http(cache)))
                } else {
                    Ok((
                        commands::fresh(&robot, &updated_properties).await?,
                        Observation::Command,
                    ))
                }
            };
            if let Ok(Ok((status, source))) =
                tokio::time::timeout(Duration::from_secs(3), read_after).await
            {
                publish_status(&app, epoch, &robot, &status, observed, source);
            }
        });
    }
    receipt.map(Json)
}

#[cfg(test)]
mod admission_tests {
    use super::*;

    #[tokio::test]
    async fn queued_public_command_rechecks_stop_selection_and_binding_before_dispatch() {
        let folder = std::env::temp_dir().join(format!("dreame-admission-{}", Uuid::new_v4()));
        let app = Bridge::new(
            "127.0.0.1:38731".into(),
            std::path::PathBuf::new(),
            folder.clone(),
        );
        let device = Uuid::new_v4();
        let epoch = app.reset(json!({"device":{"id":device}, "connection":"online"}));
        let input = || CommandRequest {
            expected_hold: None,
            id: Uuid::new_v4(),
            device_id: device,
            issued_at: timestamp(),
            interrupt: false,
            command: commands::Request::Start,
        };
        // No robot transport exists: a valid unbound request would reach the
        // unavailable check. A stale request must fail earlier at admission.
        assert!(matches!(
            execute_with_permit(&app, input(), None, Some((epoch, 0))).await,
            Err(StatusCode::SERVICE_UNAVAILABLE)
        ));
        app.stop.send_modify(|generation| *generation += 1);
        assert!(matches!(
            execute_with_permit(&app, input(), None, Some((epoch, 0))).await,
            Err(StatusCode::CONFLICT)
        ));
        assert!(matches!(
            execute_with_permit(&app, input(), None, Some((epoch - 1, 1))).await,
            Err(StatusCode::CONFLICT)
        ));
        let armed = crate::exclusion_run::arm_coordinated(State(app.clone()), Path(device))
            .await
            .unwrap();
        assert_eq!(armed.0, json!({"armed": true}));
        assert!(matches!(
            execute_with_permit(&app, input(), None, Some((epoch, 1))).await,
            Err(StatusCode::CONFLICT)
        ));
        std::fs::remove_dir_all(folder).unwrap();
    }
}
