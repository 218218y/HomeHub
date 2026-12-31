mod aftermath;
mod coordinated;
mod execution;
mod ledger;
mod receipts;

use crate::fault::Intact;
use crate::manual_control::{Admission, DecisionResult, Denial, Permit, ShortcutProof};
use crate::{App, commands, timestamp};
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::time::Duration;
use uuid::Uuid;

pub(super) use execution::execute;
use execution::{Fence, execute_with_permit};
pub(super) use ledger::Recorded;
pub(super) use receipts::{command_receipt, recent_receipts, review_receipt};

#[derive(Clone, Copy, Serialize)]
pub(super) struct Receipt {
    id: Uuid,
    status: commands::Outcome,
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

/// Whether this setting goes to a robot that works or belongs to a run. Such a setting changes nothing
/// that the job decides, so it needs no turn in the shared ledger and does not wait for the end of a
/// stage. On a free robot it goes the ordinary way.
fn beside_work(app: &App, input: &CommandRequest) -> Result<bool, IssueError> {
    let commands::Request::Setting { setting } = &input.command else {
        return Ok(false);
    };
    if input.interrupt || !setting.can_set_while_busy() {
        return Ok(false);
    }
    let (working, run, map_held) = {
        let live = app.live.read().intact();
        let run = &live.snapshot["sharedRun"];
        let working = live.snapshot["workActive"] == true;
        (working, !run.is_null(), !run["mapHold"].is_null())
    };
    let run = run || crate::exclusion_run::controls_locked(&app.data_dir, input.device_id);
    // A run sets the mode, the suction and the water of its next stage while the robot stands, and then
    // checks every switch of this property. No other write may come between. One that only holds a zone
    // on the map has no stages.
    if run && !map_held && !working && setting.property() == commands::ROUTE {
        return Err(IssueError(StatusCode::CONFLICT, Some("betweenStages")));
    }
    Ok(run || working)
}

async fn issue_for_device(app: App, input: CommandRequest) -> Result<Json<Receipt>, IssueError> {
    let pause_or_resume = matches!(
        input.command,
        commands::Request::Pause | commands::Request::Resume
    );
    let in_shortcut = app.run.controls.lock().intact().is_some();
    let armed = crate::exclusion_run::coordination_armed(&app.data_dir, input.device_id);
    if let Some(run) = input.expected_hold
        && (!armed
            || input.interrupt
            || (!matches!(input.command, commands::Request::Stop)
                && !input.command.edits_furniture())
            || app.live.read().intact().snapshot["sharedRun"]["id"].as_str()
                != Some(run.to_string().as_str()))
    {
        return Ok(Json(run_changed(input.id)));
    }
    let fence = {
        let live = app.live.read().intact();
        Fence {
            epoch: live.epoch,
            stops: *app.stop.borrow(),
            beside_work: false,
        }
    };
    if matches!(input.command, commands::Request::StartAllStage { .. }) {
        return Err(StatusCode::FORBIDDEN.into());
    }
    if let Some(receipt) = coordinated::control_run(&app, &input).await? {
        return Ok(Json(receipt));
    }
    if let Some((floor, document)) = coordinated::document(&input)? {
        return coordinated::start(app, input, floor, document, fence.epoch).await;
    }
    if pause_or_resume && in_shortcut && !armed {
        let id = input.id;
        let status = crate::exclusion_run::request_shortcut_control(&app, input, false).await?;
        return Ok(Json(Receipt { id, status }));
    }
    if let Some(answer) = ledger::earlier_answer(&app, &input) {
        return answer.map(Json).map_err(Into::into);
    }
    if app
        .journal
        .get(input.id)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .is_some()
    {
        return Err(StatusCode::CONFLICT.into());
    }
    let fence = Fence {
        beside_work: beside_work(&app, &input)?,
        ..fence
    };
    let permit = if !fence.beside_work && needs_dispatch_permit(armed, &input) {
        match request_turn(&app, &input, fence.epoch).await? {
            Turn::Granted(permit) => Some(permit),
            Turn::Answered(receipt) => return Ok(Json(receipt)),
        }
    } else {
        None
    };
    let native_start = matches!(input.command, commands::Request::StartNativeShortcut { .. });
    // Keep processing even if the initiating tab closed after the request was dispatched.
    tokio::spawn(run(app, input, permit, fence))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .map(Json)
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

fn run_changed(id: Uuid) -> Receipt {
    Receipt {
        id,
        status: commands::Outcome::RunChanged,
    }
}

enum Turn {
    Granted(Box<Permit>),
    Answered(Receipt),
}

/// Asks the shared run ledger whether this computer may write to the robot now.
async fn request_turn(app: &App, input: &CommandRequest, epoch: u64) -> Result<Turn, IssueError> {
    if app.live.read().intact().selected_device() != Some(input.device_id) {
        return Err(StatusCode::CONFLICT.into());
    }
    // A recovery Stop targets one map hold. Never give a legacy control
    // queue permission to stop whatever run happens to be active now.
    let action = (!input.interrupt && input.expected_hold.is_none())
        .then_some(input.command.kind())
        .filter(|kind| matches!(*kind, "pause" | "resume" | "stop"));
    let budget = command_budget(input)?.min(Duration::from_secs(
        if action == Some("stop") || input.expected_hold.is_some() {
            8
        } else {
            5
        },
    ));
    let command = if input.interrupt {
        "interrupt"
    } else if input.command.edits_furniture() {
        "editFurniture"
    } else {
        input.command.kind()
    };
    let decision = app
        .manual_control
        .request(
            app,
            Admission {
                epoch,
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
        DecisionResult::Manual(permit) => Ok(Turn::Granted(permit)),
        DecisionResult::Controlled(status) => {
            if input.expected_hold.is_some() {
                return Ok(Turn::Answered(run_changed(input.id)));
            }
            if action == Some("stop") && matches!(status, commands::Outcome::Verified) {
                let _ = tokio::time::timeout(
                    Duration::from_secs(3),
                    crate::native_shortcuts::resolve_coordinated_stop(
                        app,
                        input.device_id,
                        epoch,
                        input.issued_at,
                    ),
                )
                .await;
            }
            Ok(Turn::Answered(Receipt {
                id: input.id,
                status,
            }))
        }
        DecisionResult::Denied(reason) => Err(Denial::refusal(reason)),
    }
}

/// Carries out the command and tells the ledger how the turn ended.
async fn run(
    app: App,
    input: CommandRequest,
    permit: Option<Box<Permit>>,
    fence: Fence,
) -> Result<Receipt, StatusCode> {
    let permit = permit.as_deref();
    let (device, request) = (input.device_id, input.id);
    let hold = permit.and_then(|permit| permit.hold.as_ref());
    // A draft opened before a hold changed must never inherit the new map authority.
    let changed = if input.command.edits_furniture() {
        match (input.expected_hold, hold) {
            (None, None) => false,
            (Some(run), Some(held)) => !held.targets_manual_hold(run),
            _ => true,
        }
    } else {
        input
            .expected_hold
            .is_some_and(|run| !hold.is_some_and(|held| held.targets_guarded_shortcut(run)))
    };
    if changed {
        if let Some(permit) = permit {
            app.manual_control.finish(device, request, permit);
        }
        return Ok(run_changed(request));
    }
    let held_shortcut = matches!(
        input.command,
        commands::Request::StartNativeShortcut {
            hold_run: Some(_),
            ..
        }
    );
    let stop = matches!(input.command, commands::Request::Stop);
    let result = execute_with_permit(&app, input, permit, Some(fence))
        .await
        .map(|Json(receipt)| receipt);
    if let Some(permit) = permit {
        // Only a hold made for this shortcut waits for proof of what became of it.
        let guarded = hold.is_some_and(crate::exclusion_run::HoldAuthority::guarded_shortcut);
        let not_dispatched = || {
            app.journal.get(request).is_ok_and(|entry| {
                entry.is_none_or(|entry| {
                    entry.device_id == device && entry.dispatched == Some(false)
                })
            })
        };
        let proof = match &result {
            Err(_) if held_shortcut && guarded && not_dispatched() => {
                Some(ShortcutProof::NotDispatched)
            }
            Ok(receipt)
                if stop && guarded && matches!(receipt.status, commands::Outcome::Verified) =>
            {
                Some(ShortcutProof::StopVerified)
            }
            _ => None,
        };
        app.manual_control
            .finish_with_proof(device, request, permit, proof);
    }
    result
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
