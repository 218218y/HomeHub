//! Carries out one command: waits for its turn, checks the authority again, records, sends and verifies.
use super::{CommandRequest, Receipt, aftermath, command_budget, ledger, needs_dispatch_permit};
use crate::commands::{self, Outcome, Request};
use crate::drive::{MotionRecord, NavigationRecord};
use crate::fault::Intact;
use crate::manual_control::Permit;
use crate::{Api, App, journal};
use axum::Json;
use axum::http::StatusCode;
use dreame::Robot;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{MutexGuard, watch};
use tokio::time::Instant;

/// The selection and the count of stops that a request of a person was made under.
#[derive(Clone, Copy)]
pub(super) struct Fence {
    pub(super) epoch: u64,
    pub(super) stops: u64,
    /// A setting for a robot that works. See `beside_work`.
    pub(super) beside_work: bool,
}

pub(crate) async fn execute(app: &App, input: CommandRequest) -> Api<Receipt> {
    execute_with_permit(app, input, None, None).await
}

pub(super) async fn execute_with_permit(
    app: &App,
    input: CommandRequest,
    permit: Option<&Permit>,
    fence: Option<Fence>,
) -> Api<Receipt> {
    let mut deadline = Instant::now() + command_budget(&input)?;
    if let Some(permit) = permit {
        deadline = deadline.min(permit.deadline().into());
    }
    let stop = matches!(input.command, Request::Stop);
    let stop_signal = app.stop.subscribe();
    let gate = wait_for_turn(app, &input, permit, fence, deadline).await?;
    if Instant::now() >= deadline {
        return Err(StatusCode::REQUEST_TIMEOUT);
    }
    if let Some(fence) = fence {
        still_admitted(app, &input, permit, fence)?;
    }
    // Stop takes precedence even when an ordinary request was queued first.
    if !stop && stop_signal.has_changed().unwrap_or(true) {
        return Err(StatusCode::CONFLICT);
    }
    let navigation_pending = NavigationRecord::blocked(&app.data_dir, input.device_id);
    if input.command.can_initiate_motion()
        && (navigation_pending || MotionRecord::blocked(&app.data_dir, input.device_id))
    {
        return Err(StatusCode::CONFLICT);
    }
    let (robot, epoch) = reachable_robot(app, &input)?;
    let deadline = if fence.is_some_and(|fence| fence.beside_work) {
        deadline
    } else {
        authorize(app, &input, permit, &robot, epoch, deadline).await?
    };
    if !stop {
        // Map readback can take time. Do not dispatch a now-expired command
        // or a command overtaken by Stop/device selection during verification.
        if Instant::now() >= deadline {
            return Err(StatusCode::REQUEST_TIMEOUT);
        }
        if stop_signal.has_changed().unwrap_or(true) || app.live.read().intact().epoch != epoch {
            return Err(StatusCode::CONFLICT);
        }
    }
    supported(app, &input, &robot)?;

    let mut entry = journal_entry(&input);
    if let Some(receipt) = ledger::reserve(app, &input, &entry)? {
        return Ok(Json(receipt));
    }
    let mut receipt = dispatch(
        app,
        &input,
        permit,
        &robot,
        navigation_pending,
        stop_signal,
        deadline,
        &mut entry,
    )
    .await;
    let mut expedite = false;
    if stop {
        (receipt, expedite) = aftermath::stopped(
            app,
            &input,
            &robot,
            epoch,
            deadline,
            navigation_pending,
            receipt,
        )
        .await;
    }
    aftermath::drive_accepted(app, &input, &robot, epoch, receipt);
    let receipt = record(app, &input, permit, entry, receipt);
    if matches!(input.command, Request::Schedule { .. }) {
        return receipt.map(Json);
    }
    drop(gate);
    if expedite {
        crate::exclusion_run::recover_if_needed(app, input.device_id, epoch, &robot);
    }
    if receipt.is_ok() {
        aftermath::read_again(app, robot, epoch, &input.command);
    }
    receipt.map(Json)
}

/// One command at a time. A stop first ends whatever holds the turn.
async fn wait_for_turn<'a>(
    app: &'a App,
    input: &CommandRequest,
    permit: Option<&Permit>,
    fence: Option<Fence>,
    deadline: Instant,
) -> Result<MutexGuard<'a, ()>, StatusCode> {
    if matches!(input.command, Request::Stop) {
        {
            let live = app.live.read().intact();
            if live.selected_device() != Some(input.device_id)
                || fence.is_some_and(|fence| live.epoch != fence.epoch)
            {
                return Err(StatusCode::CONFLICT);
            }
            if fence.is_some()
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
        return tokio::time::timeout_at(deadline, app.commands.lock())
            .await
            .map_err(|_| StatusCode::REQUEST_TIMEOUT);
    }
    // Brief telemetry/receipt contention is not a competing cleaning job.
    // Wait only within this request's original budget; never replay a write.
    let admission = deadline.min(Instant::now() + Duration::from_secs(2));
    let turn = if fence.is_some_and(|fence| fence.beside_work) {
        &app.settings
    } else {
        &*app.commands
    };
    tokio::time::timeout_at(admission, turn.lock())
        .await
        .map_err(|_| {
            if Instant::now() >= deadline {
                StatusCode::REQUEST_TIMEOUT
            } else {
                StatusCode::CONFLICT
            }
        })
}

/// Rechecks authority after acquiring the gate: the coordinator could have
/// armed this robot while the browser command was waiting for admission.
fn still_admitted(
    app: &App,
    input: &CommandRequest,
    permit: Option<&Permit>,
    fence: Fence,
) -> Result<(), StatusCode> {
    let armed = crate::exclusion_run::coordination_armed(&app.data_dir, input.device_id);
    if app.live.read().intact().epoch != fence.epoch
        || (!matches!(input.command, Request::Stop) && *app.stop.borrow() != fence.stops)
        || (!fence.beside_work && needs_dispatch_permit(armed, input) && permit.is_none())
        || (permit.is_some()
            && !crate::exclusion_run::coordination_bound(&app.data_dir, input.device_id))
    {
        return Err(StatusCode::CONFLICT);
    }
    Ok(())
}

/// The connected robot and its selection. Only a stop is still tried when the last reading is old.
fn reachable_robot(app: &App, input: &CommandRequest) -> Result<(Arc<Robot>, u64), StatusCode> {
    let stop = matches!(input.command, Request::Stop);
    let live = app.live.read().intact();
    if live.snapshot["connection"] != "online" && !(stop && live.snapshot["connection"] == "stale")
    {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    if live.selected_device() != Some(input.device_id) {
        return Err(StatusCode::CONFLICT);
    }
    Ok((
        live.robot.clone().ok_or(StatusCode::SERVICE_UNAVAILABLE)?,
        live.epoch,
    ))
}

/// Checks the command against the map that is held for a run. Returns the deadline, which a consent may shorten.
async fn authorize(
    app: &App,
    input: &CommandRequest,
    permit: Option<&Permit>,
    robot: &Robot,
    epoch: u64,
    mut deadline: Instant,
) -> Result<Instant, StatusCode> {
    let authority = permit.and_then(|permit| permit.hold.as_ref());
    if let Request::StartNativeShortcut {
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
            deadline = deadline.min(Instant::now() + consent);
        }
    }
    if let Some(hold) = authority {
        tokio::time::timeout_at(
            deadline,
            crate::exclusion_run::authorize_held_native(
                &app.data_dir,
                input.device_id,
                robot,
                &input.command,
                input.interrupt,
                hold,
            ),
        )
        .await
        .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
        .map_err(|_| StatusCode::PRECONDITION_FAILED)?;
    } else if !matches!(input.command, Request::Stop) {
        tokio::time::timeout_at(
            deadline,
            crate::exclusion_run::authorize_command(
                &app.data_dir,
                input.device_id,
                robot,
                &input.command,
            ),
        )
        .await
        .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
        .map_err(|_| StatusCode::CONFLICT)?;
    }
    Ok(deadline)
}

/// Refuses what this model cannot do, and a second shortcut before the first one is settled.
fn supported(app: &App, input: &CommandRequest, robot: &Robot) -> Result<(), StatusCode> {
    if matches!(input.command, Request::GoTo { .. }) {
        let attached = &robot.cloud_link().device;
        if !crate::drive::go_to_enabled(input.device_id, &attached.model, &attached.firmware) {
            return Err(StatusCode::FORBIDDEN);
        }
    }
    if matches!(input.command, Request::StartNativeShortcut { .. }) {
        if crate::native_shortcuts::editor::pending(app, input.device_id) {
            return Err(StatusCode::CONFLICT);
        }
        if !crate::native_shortcuts::known_model(robot) {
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
    Ok(())
}

fn journal_entry(input: &CommandRequest) -> journal::Entry {
    journal::Entry {
        device_id: input.device_id,
        kind: Some(input.command.kind().into()),
        payload_proof: match &input.command {
            Request::StartNativeShortcut {
                hold_run: Some(run),
                ..
            } => Some(run.to_string()),
            _ => None,
        },
        issued_at: input.issued_at,
        dispatched: Some(false),
        ..journal::Entry::default()
    }
}

#[allow(clippy::too_many_arguments)]
async fn dispatch(
    app: &App,
    input: &CommandRequest,
    permit: Option<&Permit>,
    robot: &Robot,
    navigation_pending: bool,
    stop_signal: watch::Receiver<u64>,
    deadline: Instant,
    entry: &mut journal::Entry,
) -> Result<Receipt, StatusCode> {
    let authorize = || permit.map_or(Ok(()), Permit::check);
    let routes = commands::RouteChoices::of(&app.data_dir, input.device_id);
    let mut dispatch = commands::Dispatch {
        routes: Some(&routes),
        authorize: permit.map(|_| &authorize as &(dyn Fn() -> anyhow::Result<()> + Sync)),
        id: input.id,
        deadline,
        journal: &app.journal,
        entry: &mut *entry,
    };
    let record = if matches!(input.command, Request::GoTo { .. }) {
        NavigationRecord::begin(&app.data_dir, input.device_id).map(Some)
    } else {
        Ok(None)
    };
    if let Some(permit) = permit {
        permit.track_transport();
    }
    let Ok(record) = record else {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    };
    let receipt = commands::execute(
        robot,
        &input.command,
        input.interrupt,
        matches!(input.command, Request::Stop) && navigation_pending,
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
    });
    // A rejected preparation never sent motion. A dispatched/unknown command
    // must leave the record in place, including across process restarts.
    if entry.dispatched == Some(false)
        && let Some(record) = record
        && record.clear().is_err()
    {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    receipt
}

/// Writes the result to the journal and the list, and tells the coordinator that the exchange ended.
fn record(
    app: &App,
    input: &CommandRequest,
    permit: Option<&Permit>,
    mut entry: journal::Entry,
    mut receipt: Result<Receipt, StatusCode>,
) -> Result<Receipt, StatusCode> {
    entry.outcome = receipt.ok().map(|receipt| receipt.status);
    entry.rejected = receipt.is_err();
    if let Some(permit) = permit {
        // A positive device reply completes the transport exchange. The next
        // command still validates fresh physical state before it can write.
        if entry.dispatched == Some(false)
            || matches!(
                entry.outcome,
                Some(
                    Outcome::Accepted
                        | Outcome::Verified
                        | Outcome::SettingsChanged
                        | Outcome::RoomOrderUnconfirmed
                )
            )
        {
            permit.mark_settled();
        }
    }
    if app.journal.finish(input.id, &entry).is_err() {
        // The journal has reported it.
        if matches!(input.command, Request::StartNativeShortcut { .. }) {
            receipt = Err(StatusCode::SERVICE_UNAVAILABLE);
        }
    }
    if receipt.is_ok() && matches!(input.command, Request::EditMap { .. }) {
        app.maps.updates.send_modify(|n| *n += 1);
    }
    ledger::settle(app, input.id, receipt);
    receipt
}

#[cfg(test)]
mod admission_tests {
    use super::*;
    use crate::{Bridge, timestamp};
    use axum::extract::{Path, State};
    use serde_json::json;
    use uuid::Uuid;

    fn fence(epoch: u64, stops: u64) -> Fence {
        Fence {
            epoch,
            stops,
            beside_work: false,
        }
    }

    #[tokio::test]
    async fn a_setting_that_the_job_does_not_use_waits_neither_for_its_end_nor_for_a_permit() {
        let folder = std::env::temp_dir().join(format!("dreame-beside-{}", Uuid::new_v4()));
        let app = Bridge::new("127.0.0.1:0".into(), Default::default(), folder.clone());
        let device = Uuid::new_v4();
        app.reset(json!({"device":{"id":device}, "connection":"online"}));
        let _ = crate::exclusion_run::arm_coordinated(State(app.clone()), Path(device))
            .await
            .unwrap();
        let ask = |setting: serde_json::Value| CommandRequest {
            expected_hold: None,
            id: Uuid::new_v4(),
            device_id: device,
            issued_at: timestamp(),
            interrupt: false,
            command: serde_json::from_value(json!({"kind":"setting", "setting":setting})).unwrap(),
        };
        let volume = || ask(json!({"kind":"volume", "value":30}));
        let lock = || ask(json!({"kind":"childLock", "value":true}));
        let light = || ask(json!({"kind":"fillLight", "value":true}));
        let beside = |input| super::super::beside_work(&app, &input);
        let report = |key: &str, value| {
            app.live.write().unwrap().snapshot[key] = value;
        };
        // A free robot: the ordinary way, with its turn among the computers.
        assert_eq!(beside(volume()), Ok(false));

        // A stage of a run holds the gate until the robot has finished it.
        let _stage = app.commands.lock().await;
        report("sharedRun", json!({"id": Uuid::new_v4()}));
        report("workActive", json!(true));
        for input in [volume(), lock(), light()] {
            assert_eq!(beside(input), Ok(true));
        }
        for input in [
            ask(json!({"kind":"customizedCleaning", "value":true})),
            CommandRequest {
                interrupt: true,
                ..volume()
            },
            CommandRequest {
                command: Request::Dock,
                ..volume()
            },
        ] {
            assert_eq!(beside(input), Ok(false));
        }
        // It passes admission at once, and is refused only because this test has no robot.
        let sent = super::super::issue_for_device(app.clone(), volume()).await;
        assert_eq!(sent.err(), Some(StatusCode::SERVICE_UNAVAILABLE.into()));

        // Between two stages the run writes the property that this switch shares.
        report("workActive", json!(false));
        assert_eq!(beside(volume()), Ok(true));
        assert_eq!(beside(light()).unwrap_err().1, Some("betweenStages"));
        report(
            "sharedRun",
            json!({"id": Uuid::new_v4(), "mapHold": "held"}),
        );
        assert_eq!(beside(light()), Ok(true));
        std::fs::remove_dir_all(folder).unwrap();
    }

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
            command: Request::Start,
        };
        // No robot transport exists: a valid unbound request would reach the
        // unavailable check. A stale request must fail earlier at admission.
        assert!(matches!(
            execute_with_permit(&app, input(), None, Some(fence(epoch, 0))).await,
            Err(StatusCode::SERVICE_UNAVAILABLE)
        ));
        app.stop.send_modify(|generation| *generation += 1);
        assert!(matches!(
            execute_with_permit(&app, input(), None, Some(fence(epoch, 0))).await,
            Err(StatusCode::CONFLICT)
        ));
        assert!(matches!(
            execute_with_permit(&app, input(), None, Some(fence(epoch - 1, 1))).await,
            Err(StatusCode::CONFLICT)
        ));
        let armed = crate::exclusion_run::arm_coordinated(State(app.clone()), Path(device))
            .await
            .unwrap();
        assert_eq!(armed.0, json!({"armed": true}));
        assert!(matches!(
            execute_with_permit(&app, input(), None, Some(fence(epoch, 1))).await,
            Err(StatusCode::CONFLICT)
        ));
        std::fs::remove_dir_all(folder).unwrap();
    }
}
