//! Work that a computer of the home carries out by the shared run ledger, or this one alone.
use super::{CommandRequest, IssueError, Receipt};
use crate::commands::{NativeSelection, Outcome, Request};
use crate::exclusion_run::{self, Preflight};
use crate::fault::Intact;
use crate::manual_control::{self, Admission, DecisionResult};
use crate::{Api, App, commands, journal, robot_context, timestamp};
use axum::Json;
use axum::http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::Duration;
use uuid::Uuid;

/// A pause, resume, stop or removal of one named run. `None`: the request is something else.
pub(super) async fn control_run(
    app: &App,
    input: &CommandRequest,
) -> Result<Option<Receipt>, IssueError> {
    let (Request::CoordinatedPause { run }
    | Request::CoordinatedResume { run }
    | Request::CoordinatedStop { run }
    | Request::RemoveMapHold { run }) = &input.command
    else {
        return Ok(None);
    };
    if !exclusion_run::coordination_bound(&app.data_dir, input.device_id)
        || input.interrupt
        || run.is_nil()
        || app.live.read().intact().selected_device() != Some(input.device_id)
    {
        return Err(StatusCode::CONFLICT.into());
    }
    let status = manual_control::submit_run_control(
        app,
        input.device_id,
        input.id,
        *run,
        input.command.kind(),
        input.issued_at,
    )
    .await?;
    Ok(Some(Receipt {
        id: input.id,
        status,
    }))
}

/// The floor and the exact content of a coordinated start, whose proof makes a repeated request
/// recognizable. `None`: the request is something else.
pub(super) fn document(input: &CommandRequest) -> Result<Option<(i64, Value)>, IssueError> {
    match &input.command {
        Request::CoordinatedClean { floor, plan } => {
            if !plan.extended() || plan.execution_stages().is_none() || plan.id() != input.id {
                return Err(StatusCode::UNPROCESSABLE_ENTITY.into());
            }
            Ok(Some((
                floor.0,
                json!({"floor": floor.0.to_string(), "plan": plan}),
            )))
        }
        Request::CoordinatedShortcut {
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
            Ok(Some((floor.0, document)))
        }
        _ => Ok(None),
    }
}

/// Starts coordinated work once: an earlier submission of the same content is answered, not repeated.
pub(super) async fn start(
    app: App,
    input: CommandRequest,
    floor: i64,
    document: Value,
    request_epoch: u64,
) -> Result<Json<Receipt>, IssueError> {
    if input.interrupt {
        return Err(StatusCode::UNPROCESSABLE_ENTITY.into());
    }
    let payload_proof = format!("{:x}", Sha256::digest(document.to_string().as_bytes()));
    if app.live.read().intact().selected_device() != Some(input.device_id) {
        return Err(StatusCode::CONFLICT.into());
    }
    if let Some(entry) = app
        .journal
        .get(input.id)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
    {
        return prior_submission(input.device_id, input.id, &payload_proof, entry)
            .map_err(Into::into);
    }
    let local = exclusion_run::local_execution(&app.data_dir, input.device_id);
    if (!local && !exclusion_run::coordination_bound(&app.data_dir, input.device_id))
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
    let id = input.id;
    if local {
        exclusion_run::start_local_program(
            app,
            input.device_id,
            id,
            floor,
            input.command,
            payload_proof,
        )
        .await?;
        return Ok(Json(Receipt {
            id,
            status: Outcome::Submitted,
        }));
    }
    let payload = payload(&app, &input, floor, document, request_epoch).await?;
    // Keep processing even if the initiating tab closed after the request was dispatched.
    tokio::spawn(submit(
        app,
        input.device_id,
        id,
        input.issued_at,
        payload,
        payload_proof,
        request_epoch,
    ))
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .map_err(Into::into)
}

/// Checks the work against the robot and the map as they are now, and adds what the ledger seals.
async fn payload(
    app: &App,
    input: &CommandRequest,
    floor: i64,
    document: Value,
    request_epoch: u64,
) -> Result<Value, IssueError> {
    match &input.command {
        Request::CoordinatedShortcut {
            revision,
            shortcut,
            overrides,
            map_only,
            native,
            ..
        } => {
            let plan = exclusion_run::coordinated_shortcut(
                app,
                input.device_id,
                floor,
                revision,
                shortcut,
                overrides,
            )?;
            // For a hold made solely for a native cleaning job, check
            // the same native admission as the eventual Start before
            // allowing any map write. The actual Start checks again.
            if let Some(selection) = native {
                native_start_possible(app, floor, revision, selection).await?;
            }
            let check = Preflight::Shortcut {
                plan: &plan,
                map_only: *map_only,
            };
            preflight(app, floor, check).await?;
            let plan = if *map_only {
                let mut hold = json!({"format":4,"shortcut":plan});
                if let Some(selection) = native {
                    if app.live.read().intact().snapshot["shortcutProtocol"] != 2 {
                        return Err(conflict("mapHoldConflict"));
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
            Ok(json!({"floor": floor.to_string(), "plan": plan}))
        }
        Request::CoordinatedClean { plan, .. } => {
            if let Some(area) = plan.area() {
                let _definitions = app.maps.definitions.lock().intact();
                if !crate::living_kitchen::saved(app, input.device_id, floor)?.contains(area) {
                    return Err(conflict("zoneEditConflict"));
                }
                if app.live.read().intact().snapshot["regularAreaReady"] != true {
                    return Err(conflict("mapHoldUnavailable"));
                }
            }
            preflight(app, floor, Preflight::Regular(plan)).await?;
            Ok(document)
        }
        _ => Ok(document),
    }
}

fn conflict(reason: &'static str) -> IssueError {
    IssueError(StatusCode::CONFLICT, Some(reason))
}

async fn preflight(app: &App, floor: i64, check: Preflight<'_>) -> Result<(), IssueError> {
    match exclusion_run::preflight_coordinated(app, floor, check).await {
        Some(reason) => Err(conflict(reason)),
        None => Ok(()),
    }
}

async fn native_start_possible(
    app: &App,
    floor: i64,
    revision: &str,
    selection: &NativeSelection,
) -> Result<(), IssueError> {
    let (robot, _) = robot_context(app)?;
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
    .map_err(|_| IssueError(StatusCode::REQUEST_TIMEOUT, Some("nativeStartCheckFailed")))?;
    match (ready, prepared) {
        (Ok(false), _) => Err(conflict("nativeShortcutNotReady")),
        (Ok(true), Ok(_)) => Ok(()),
        _ => Err(conflict("nativeStartCheckFailed")),
    }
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
        status: entry.outcome.unwrap_or(Outcome::Unknown),
    }))
}

async fn submit(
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
            Admission {
                epoch: request_epoch,
                device,
                request: id,
                action: Some("submit"),
            },
            Some(payload),
        )
        .await
    {
        Ok(DecisionResult::Controlled(status @ (Outcome::Submitted | Outcome::Unknown))) => {
            Ok(status)
        }
        Err(StatusCode::SERVICE_UNAVAILABLE) => Ok(Outcome::Unknown),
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
