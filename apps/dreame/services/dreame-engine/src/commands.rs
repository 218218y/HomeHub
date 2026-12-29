mod prepare;
pub(crate) use prepare::MAX_CLEANING_ZONES;
pub(crate) fn check_cleaning_zones(
    map: &dreame_map::Map,
    areas: &[[f64; 4]],
) -> anyhow::Result<()> {
    prepare::build_zone_command(map, areas, Default::default()).map(|_| ())
}
mod request;
mod route_choice;
mod station_maintenance;
mod status;
pub(crate) use station_maintenance::READINESS_PROPERTIES as MAINTENANCE_READINESS_PROPERTIES;
mod verify;

use crate::journal::{Entry, Journal};
use crate::schedules;
use axum::http::StatusCode;
use dreame::Robot;
use dreame::control;
use dreame::robot::Link;
use dreame_cloud::{PropId, RawValue};
use dreame_model::codec::station::StationOp;
use dreame_model::enums::{SelfWashBaseStatus, State, TaskStatus};
use dreame_model::{Command, Status, commands as wire};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashSet, time::Duration};

use prepare::{prepare, starting_route, station_command};
pub(crate) use request::NativeSelection;
pub use request::Request;
pub(crate) use request::i64_string::Id as MapId;
pub(crate) async fn sequence_status(robot: &Robot) -> anyhow::Result<(bool, Option<&'static str>)> {
    let s = fresh(robot, status::ACTIVITY).await?;
    Ok((status::free_for_work(&s), status::cleaning_scope(&s)))
}

pub(crate) struct SequenceObservation {
    pub idle: bool,
    pub scope: Option<&'static str>,
    pub phase: &'static str,
    pub control: Option<status::JobControl>,
    pub dust: Option<dreame_model::enums::AutoEmptyStatus>,
}

pub(crate) async fn sequence_observation(
    robot: &Robot,
    observe_dust: bool,
) -> anyhow::Result<SequenceObservation> {
    let mut properties = ACTIVITY.to_vec();
    if observe_dust {
        properties.push(AUTO_EMPTY_STATUS);
    }
    let s = fresh(robot, &properties).await?;
    Ok(SequenceObservation {
        idle: free_for_work(&s),
        scope: status::cleaning_scope(&s),
        phase: status::phase(&s),
        control: status::job_control(&s),
        dust: s.station.auto_empty.and_then(|value| value.known()),
    })
}
// A fresh idle observation is also valid away from the charging dock.
pub(crate) async fn idle_observation(robot: &Robot) -> anyhow::Result<Status> {
    let status = fresh(robot, ACTIVITY).await?;
    let cached = robot.status();
    anyhow::ensure!(
        free_for_work(&status)
            && (cached.task_status.is_none() || status.task_status.is_some())
            && (cached.station.self_wash_base.is_none()
                || station_state(&status) == Some(SelfWashBaseStatus::Idle)),
        "robot not confirmed idle"
    );
    Ok(status)
}

pub(crate) async fn recovered_map_observation(robot: &Robot) -> anyhow::Result<Status> {
    let status = fresh(robot, ACTIVITY).await?;
    let cached = robot.status();
    anyhow::ensure!(
        status::docked_only_drying(&status)
            || (free_for_work(&status)
                && (cached.task_status.is_none() || status.task_status.is_some())
                && (cached.station.self_wash_base.is_none()
                    || station_state(&status) == Some(SelfWashBaseStatus::Idle))),
        "robot not confirmed idle for map recovery"
    );
    Ok(status)
}
pub(crate) use route_choice::RouteChoices;
pub(crate) use status::JobControl;
use status::{ACTIVITY, CLEANING_PAUSED, can_cancel, free_for_work, station_state};
pub(crate) use status::{
    AUTO_EMPTY_STATUS, CUSTOMIZED_CLEANING, DRAINAGE_STATUS, DRYING_PROGRESS, DUST_COLLECTION,
    GENIUS_MODE, MODE, ROUTE, SUCTION, WATER_TANK, WETNESS, cleaning_job, cleaning_program,
    cleaning_scope, dock_exit_status, drive_qualification_status, drive_recovery_ready,
    drive_status_safe, drying, drying_progress, floor_activity, motion_readiness_properties,
    reported_mode, robot_supports_wetness, task_scope, vacuum_routes, wetness_level,
};
pub(crate) use status::{phase, read_hardware_probe, route_probe, snapshot};
pub(crate) async fn shortcut_qualification_ready(robot: &Robot) -> anyhow::Result<bool> {
    let fresh = fresh(robot, &status::shortcut_readiness_properties()).await?;
    let faults = PropId::new(4, 18);
    if robot.status().raw.contains_key(&faults) && !fresh.raw.contains_key(&faults) {
        return Ok(false);
    }
    Ok(status::shortcut_status_safe(
        &fresh,
        &robot.cloud_link().device.model,
    ))
}
pub use verify::Check;
use verify::{Verification, Verify, verify_after};

#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Accepted,
    Verified,
    Unknown,
    Submitted,
    SettingsChanged,
    StopUnconfirmed,
    RunChanged,
    Partial,
    /// The rooms are being cleaned, but the robot did not show that it saved their order.
    RoomOrderUnconfirmed,
}

#[derive(Debug)]
pub struct Failure(pub StatusCode);

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "command failed ({})", self.0)
    }
}
impl std::error::Error for Failure {}

pub struct Dispatch<'a> {
    pub id: uuid::Uuid,
    pub deadline: tokio::time::Instant,
    pub journal: &'a Journal,
    pub entry: &'a mut Entry,
    pub authorize: Option<&'a (dyn Fn() -> anyhow::Result<()> + Sync)>,
    /// The routes that a person chose. `None`: a step of a run, which brings its own.
    pub routes: Option<&'a RouteChoices>,
}

impl Dispatch<'_> {
    pub fn check(&self, stop: Option<&tokio::sync::watch::Receiver<u64>>) -> anyhow::Result<()> {
        if tokio::time::Instant::now() >= self.deadline {
            return Err(Failure(StatusCode::REQUEST_TIMEOUT).into());
        }
        if stop.is_some_and(|signal| signal.has_changed().unwrap_or(true)) {
            return Err(Failure(StatusCode::CONFLICT).into());
        }
        if let Some(authorize) = self.authorize {
            authorize()?;
        }
        Ok(())
    }

    pub fn before_send(
        &mut self,
        stop: Option<&tokio::sync::watch::Receiver<u64>>,
    ) -> anyhow::Result<()> {
        self.check(stop)?;
        if self.entry.dispatched != Some(true) {
            self.entry.dispatched = Some(true);
            self.journal
                .finish(self.id, self.entry)
                .map_err(|_| Failure(StatusCode::SERVICE_UNAVAILABLE))?;
        }
        self.check(stop)
    }

    fn persist_check(
        &mut self,
        verify: &Verify,
        stop: &tokio::sync::watch::Receiver<u64>,
    ) -> anyhow::Result<()> {
        self.check(Some(stop))?;
        self.entry.check = verify.check();
        if self.entry.dispatched == Some(true) {
            self.journal
                .finish(self.id, self.entry)
                .map_err(|_| Failure(StatusCode::SERVICE_UNAVAILABLE))?;
        }
        self.check(Some(stop))
    }

    fn record_check(
        &mut self,
        verify: &Verify,
        stop: &tokio::sync::watch::Receiver<u64>,
    ) -> anyhow::Result<()> {
        self.persist_check(verify, stop)?;
        self.before_send(Some(stop))
    }
}

pub async fn execute(
    robot: &Robot,
    request: &Request,
    interrupt: bool,
    force_navigation_stop: bool,
    mut stop: tokio::sync::watch::Receiver<u64>,
    dispatch: &mut Dispatch<'_>,
) -> anyhow::Result<Outcome> {
    if let Request::Schedule { revision, change } = request {
        anyhow::ensure!(!interrupt, "a schedule cannot replace a task");
        return schedules::execute(robot, *revision, change, stop, dispatch).await;
    }
    let outcome = carry_out(
        robot,
        request,
        interrupt,
        force_navigation_stop,
        &mut stop,
        dispatch,
    )
    .await?;
    match (request, outcome) {
        (
            Request::Mode {
                value,
                thorough_route: true,
            },
            Outcome::Verified | Outcome::SettingsChanged,
        ) => {
            let mode = (value.as_str(), outcome);
            Ok(choose_starting_route(robot, request, mode, &mut stop, dispatch).await)
        }
        (
            Request::Route {
                value,
                expected_mode: None,
            },
            Outcome::Verified,
        ) => {
            keep_route(robot, value, dispatch).await;
            Ok(outcome)
        }
        _ => Ok(outcome),
    }
}

/// Remembers a route that a person chose, for the mode that the robot has now.
async fn keep_route(robot: &Robot, route: &str, dispatch: &Dispatch<'_>) {
    let Some(routes) = dispatch.routes else {
        return;
    };
    let read = tokio::time::timeout_at(dispatch.deadline, fresh(robot, &[MODE])).await;
    if let Ok(Ok(status)) = read
        && let Some(mode) = reported_mode(&status)
    {
        routes.keep(mode, route);
    }
}

/// Completes a new mode with the route that it starts with. The mode itself is already set.
async fn choose_starting_route(
    robot: &Robot,
    request: &Request,
    (mode, mode_outcome): (&str, Outcome),
    stop: &mut tokio::sync::watch::Receiver<u64>,
    dispatch: &mut Dispatch<'_>,
) -> Outcome {
    let properties = [MODE, ROUTE, status::WATER, WETNESS];
    let read = tokio::select! {
        biased;
        _ = stop.changed() => return Outcome::Partial,
        result = tokio::time::timeout_at(dispatch.deadline, fresh(robot, &properties)) => result,
    };
    let Ok(Ok(status)) = read else {
        return Outcome::Partial;
    };
    let chosen = dispatch.routes.and_then(|routes| routes.last(mode));
    let Some((command, verify)) = starting_route(status, chosen.as_deref()) else {
        return mode_outcome;
    };
    let last = LastStep {
        command: &command,
        verify,
        second_step: false,
        partial: true,
    };
    match send_and_verify(robot, request, last, stop, dispatch).await {
        Ok(Outcome::Verified) => mode_outcome,
        Ok(outcome @ (Outcome::Accepted | Outcome::SettingsChanged)) => outcome,
        _ => Outcome::Partial,
    }
}

async fn carry_out(
    robot: &Robot,
    request: &Request,
    interrupt: bool,
    force_navigation_stop: bool,
    stop: &mut tokio::sync::watch::Receiver<u64>,
    dispatch: &mut Dispatch<'_>,
) -> anyhow::Result<Outcome> {
    let explicit_stop = matches!(request, Request::Stop);
    let mut partial = false;
    if interrupt {
        anyhow::ensure!(
            request.can_replace_work(),
            "this command cannot replace a task"
        );
        // Validate the requested settings or map selection before ending any work.
        tokio::select! {
            biased;
            _ = stop.changed() => return Err(Failure(StatusCode::CONFLICT).into()),
            result = tokio::time::timeout_at(dispatch.deadline, prepare(robot, request, true)) => {
                result.map_err(|_| Failure(StatusCode::REQUEST_TIMEOUT))??;
            }
        }
    }
    if explicit_stop || interrupt {
        let Some(stopped) = cancel_work(
            robot,
            (!explicit_stop).then_some(&mut *stop),
            force_navigation_stop,
            dispatch,
        )
        .await?
        else {
            return Ok(Outcome::StopUnconfirmed);
        };
        if explicit_stop || (matches!(request, Request::Dock) && phase(&stopped) == "docked") {
            return Ok(Outcome::Verified);
        }
        partial = dispatch.entry.dispatched == Some(true);
    }
    let prepared = tokio::select! {
        biased;
        _ = stop.changed() => Err(Failure(StatusCode::CONFLICT).into()),
        result = tokio::time::timeout_at(dispatch.deadline, prepare(robot, request, false)) => {
            result.map_err(|_| anyhow::Error::from(Failure(StatusCode::REQUEST_TIMEOUT))).and_then(|result| result)
        },
    };
    let (mut command, mut verify) = match prepared.and_then(|prepared| {
        dispatch.check(Some(stop))?;
        Ok(prepared)
    }) {
        Ok(prepared) => prepared,
        Err(_) if partial => return Ok(Outcome::Partial),
        Err(error) => return Err(error),
    };
    if let Verify::Rooms { order } = &mut verify
        && let Some(order) = order.take()
    {
        return clean_in_order(robot, request, *order, partial, stop, dispatch).await;
    }
    let prerequisite = match &verify {
        Verify::Composite {
            control,
            switch: Some(1 | 2),
            ..
        } => Some(*control),
        _ => None,
    };
    if let Some(control) = prerequisite {
        // Record the conservative final proof before the first write. If
        // the firmware changes packed fields on shutdown, only a fresh,
        // guarded re-plan may replace this proof before the second write.
        if let Err(error) = dispatch.record_check(&verify, stop) {
            return if partial {
                Ok(Outcome::Partial)
            } else {
                Err(error)
            };
        }
        let off_result = tokio::time::timeout_at(
            dispatch
                .deadline
                .min(tokio::time::Instant::now() + Duration::from_secs(8)),
            send_once(robot, &control.disable()),
        )
        .await;
        if let Ok(Ok(Some(code))) = off_result
            && code != 0
        {
            return if partial {
                Ok(Outcome::Partial)
            } else {
                Err(Failure(StatusCode::UNPROCESSABLE_ENTITY).into())
            };
        }
        // Re-read the switch and rebuild the manual write from the latest packed value.
        let next = tokio::select! {
            biased;
            _ = stop.changed() => return Ok(if partial { Outcome::Partial } else { Outcome::Unknown }),
            result = tokio::time::timeout_at(dispatch.deadline, prepare(robot, request, false)) => result,
        };
        let Ok(Ok((
            new_command,
            new_verify @ Verify::Composite {
                switch: Some(0), ..
            },
        ))) = next
        else {
            return Ok(if partial {
                Outcome::Partial
            } else {
                Outcome::Unknown
            });
        };
        partial = true;
        let (
            Verify::Composite { before, .. },
            Verify::Composite {
                control: next_control,
                before: observed,
                expected,
                ..
            },
        ) = (&verify, &new_verify)
        else {
            return Ok(Outcome::Partial);
        };
        if control != *next_control
            || !verify::composite_switch_preserved(control, before, observed)
        {
            return Ok(Outcome::Partial);
        }
        // A no-op second step still needs a durable full-result proof.
        if verify::composite_verification(control, expected, Some(0), observed, observed)
            == Verification::Passed
        {
            if dispatch.persist_check(&new_verify, stop).is_err() {
                return Ok(Outcome::Partial);
            }
            return Ok(Outcome::Verified);
        }
        command = new_command;
        verify = new_verify;
    }
    let last = LastStep {
        command: &command,
        verify,
        second_step: prerequisite.is_some(),
        partial,
    };
    send_and_verify(robot, request, last, stop, dispatch).await
}

/// Saves the chosen order of the rooms on the robot, and then starts cleaning them. The robot is read again in
/// between. An order that the robot refuses or does not show does not keep the rooms from being cleaned; the
/// outcome says so.
async fn clean_in_order(
    robot: &Robot,
    request: &Request,
    (write, saved): (Command, crate::maps::VerifyEdit),
    replaced_work: bool,
    stop: &mut tokio::sync::watch::Receiver<u64>,
    dispatch: &mut Dispatch<'_>,
) -> anyhow::Result<Outcome> {
    let Request::Rooms { map_id, .. } = request else {
        anyhow::bail!("only rooms have an order");
    };
    if let Err(error) = dispatch.before_send(Some(stop)) {
        return if replaced_work {
            Ok(Outcome::Partial)
        } else {
            Err(error)
        };
    }
    // The start needs a part of the time that is left.
    let last_moment = dispatch.deadline - Duration::from_secs(8);
    let by = |seconds| last_moment.min(tokio::time::Instant::now() + Duration::from_secs(seconds));
    let sent = tokio::time::timeout_at(by(8), send_once(robot, &write)).await;
    let confirmed = if matches!(sent, Ok(Ok(Some(code))) if code != 0) {
        false
    } else {
        let check = verify_after(robot, Verify::MapEdit(map_id.0, saved));
        tokio::select! {
            biased;
            _ = stop.changed() => return Ok(Outcome::Partial),
            result = tokio::time::timeout_at(by(6), check) => {
                matches!(result, Ok(Ok(Verification::Passed)))
            }
        }
    };
    let prepared = tokio::select! {
        biased;
        _ = stop.changed() => return Ok(Outcome::Partial),
        result = tokio::time::timeout_at(dispatch.deadline, prepare(robot, request, false)) => result,
    };
    let Ok(Ok((command, verify))) = prepared else {
        return Ok(Outcome::Partial);
    };
    let last = LastStep {
        command: &command,
        verify,
        second_step: false,
        partial: true,
    };
    Ok(
        match send_and_verify(robot, request, last, stop, dispatch).await? {
            Outcome::Verified | Outcome::Accepted if !confirmed => Outcome::RoomOrderUnconfirmed,
            outcome => outcome,
        },
    )
}

/// The write that completes a request, and what the robot already did for it.
struct LastStep<'a> {
    command: &'a Command,
    verify: Verify,
    /// A switch was turned off first, so this is the second half of one change.
    second_step: bool,
    /// Something was already done, so a failure from here on is a partial result.
    partial: bool,
}

async fn send_and_verify(
    robot: &Robot,
    request: &Request,
    step: LastStep<'_>,
    stop: &mut tokio::sync::watch::Receiver<u64>,
    dispatch: &mut Dispatch<'_>,
) -> anyhow::Result<Outcome> {
    let LastStep {
        command,
        verify,
        second_step,
        partial,
    } = step;
    if let Err(error) = dispatch.record_check(&verify, stop) {
        return if partial {
            Ok(Outcome::Partial)
        } else {
            Err(error)
        };
    }
    // Once sending starts, transport errors and timeouts can both mean the command ran.
    let send_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let native_start = matches!(request, Request::StartNativeShortcut { .. });
    let send_deadline = if second_step || native_start {
        send_deadline.min(dispatch.deadline)
    } else {
        send_deadline
    };
    let (code, uncertain) =
        match tokio::time::timeout_at(send_deadline, send_once(robot, command)).await {
            Ok(Ok(value)) => (value, false),
            Ok(Err(error))
                if !native_start
                    && matches!(
                        error.downcast_ref::<dreame_cloud::Error>(),
                        Some(dreame_cloud::Error::Api { .. })
                    ) =>
            {
                if partial {
                    return Ok(Outcome::Partial);
                }
                return Err(error);
            }
            _ => (None, true),
        };
    if partial && code.is_some_and(|code| code != 0) {
        return Ok(Outcome::Partial);
    }
    anyhow::ensure!(
        code.is_none_or(|code| code == 0),
        "robot rejected the command"
    );
    let verify_seconds = if matches!(verify, Verify::MapEdit(..)) {
        6
    } else if native_start {
        7
    } else {
        3
    };
    let verify_deadline = tokio::time::Instant::now() + Duration::from_secs(verify_seconds);
    let verify_deadline = if second_step {
        verify_deadline.min(dispatch.deadline)
    } else {
        verify_deadline
    };
    let verification = tokio::select! {
        biased;
        _ = stop.changed() => None,
        result = tokio::time::timeout_at(verify_deadline, verify_after(robot, verify)) => result.ok(),
    };
    Ok(match (verification, code) {
        (Some(Ok(Verification::Passed)), _) => Outcome::Verified,
        (Some(Ok(Verification::OtherSettingsChanged)), _) => Outcome::SettingsChanged,
        // A completed first step and unverified final step are not a
        // successful composite action, even if transport acknowledged it.
        _ if second_step || partial && uncertain => Outcome::Partial,
        _ if uncertain => Outcome::Unknown,
        (_, Some(0)) => Outcome::Accepted,
        _ => Outcome::Submitted,
    })
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum CancelAction {
    Job,
    Drying,
}

fn cancel_action(s: &Status) -> Option<CancelAction> {
    if !can_cancel(s) {
        return None;
    }
    if station_state(s) == Some(SelfWashBaseStatus::Drying)
        || s.state.is_some_and(|state| state.is(State::Drying))
    {
        Some(CancelAction::Drying)
    } else {
        Some(CancelAction::Job)
    }
}

async fn cancel_work(
    robot: &Robot,
    mut stop: Option<&mut tokio::sync::watch::Receiver<u64>>,
    force_navigation_stop: bool,
    dispatch: &mut Dispatch<'_>,
) -> anyhow::Result<Option<Status>> {
    let explicit = stop.is_none();
    let initial_read = Duration::from_secs(if explicit { 2 } else { 3 });
    let status = until_stop(
        &mut stop,
        tokio::time::timeout(initial_read, fresh(robot, ACTIVITY)),
    )
    .await
    .and_then(Result::ok)
    .and_then(Result::ok)
    .filter(|status| status.state.is_some());
    if status.is_none() && !explicit {
        dispatch.check(stop.as_deref())?;
        return Ok(None);
    }
    let cached = robot.status();
    let observes_task =
        status.as_ref().is_some_and(|s| s.task_status.is_some()) || cached.task_status.is_some();
    let observes_station = status
        .as_ref()
        .is_some_and(|s| s.station.self_wash_base.is_some())
        || cached.station.self_wash_base.is_some();
    let mut sent = HashSet::new();
    let mut idle_reads = 0;
    let mut navigation_stop_ack = !force_navigation_stop;
    let mut deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut current = status;
    // For an explicit stop, a failed status read still permits a single
    // stop attempt over the command transport.
    let mut fallback =
        explicit && current.is_none() && status::maintenance_activity(&cached).is_none();
    loop {
        if stop
            .as_ref()
            .is_some_and(|stop| stop.has_changed().unwrap_or(true))
        {
            return Ok(None);
        }
        let step = if let Some(status) = current {
            let navigation_idle = !force_navigation_stop
                || (status.task_status.and_then(|v| v.known()) == Some(TaskStatus::Completed)
                    && status.charging.and_then(|v| v.known()).is_some()
                    && matches!(
                        status.raw.get(&CLEANING_PAUSED),
                        Some(RawValue::Bool(false) | RawValue::Int(0))
                    )
                    && station_state(&status) == Some(SelfWashBaseStatus::Idle));
            if navigation_stop_ack
                && navigation_idle
                && free_for_work(&status)
                && (!observes_task || status.task_status.is_some())
                && (!observes_station || station_state(&status) == Some(SelfWashBaseStatus::Idle))
            {
                idle_reads += 1;
                if idle_reads == 2 {
                    return Ok(Some(status));
                }
            } else {
                idle_reads = 0;
            }
            cancel_action(&status).or_else(|| {
                (!navigation_stop_ack
                    && status::maintenance_activity(&status).is_none()
                    && !sent.contains(&CancelAction::Job))
                .then_some(CancelAction::Job)
            })
        } else {
            idle_reads = 0;
            std::mem::take(&mut fallback)
                .then(|| cancel_action(&cached).unwrap_or(CancelAction::Job))
        };
        if let Some(step) = step.filter(|step| !sent.contains(step)) {
            if let Err(error) = dispatch.before_send(stop.as_deref()) {
                return if sent.is_empty() {
                    Err(error)
                } else {
                    Ok(None)
                };
            }
            let command = match step {
                CancelAction::Job => wire::stop(),
                CancelAction::Drying => station_command(robot, StationOp::StopDrying),
            };
            let result =
                tokio::time::timeout(Duration::from_secs(8), send_once(robot, &command)).await;
            if force_navigation_stop && step == CancelAction::Job {
                if !matches!(result, Ok(Ok(Some(0)))) {
                    return Ok(None);
                }
                navigation_stop_ack = true;
            }
            if matches!(result, Ok(Ok(Some(code))) if code != 0) && sent.is_empty() {
                return if explicit {
                    Err(Failure(StatusCode::UNPROCESSABLE_ENTITY).into())
                } else {
                    Ok(None)
                };
            }
            sent.insert(step);
            deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        }
        if tokio::time::Instant::now() >= deadline {
            return Ok(None);
        }
        current = until_stop(&mut stop, async {
            tokio::time::sleep(Duration::from_millis(650)).await;
            tokio::time::timeout_at(deadline, fresh(robot, ACTIVITY)).await
        })
        .await
        .and_then(Result::ok)
        .and_then(Result::ok);
    }
}

async fn until_stop<T>(
    stop: &mut Option<&mut tokio::sync::watch::Receiver<u64>>,
    work: impl std::future::Future<Output = T>,
) -> Option<T> {
    match stop {
        Some(stop) => tokio::select! {
            biased;
            _ = stop.changed() => None,
            result = work => Some(result),
        },
        None => Some(work.await),
    }
}

#[cfg(test)]
#[tokio::test]
async fn stop_preempts_a_pending_verification_read() {
    let (sender, mut receiver) = tokio::sync::watch::channel(0_u64);
    let task = tokio::spawn(async move {
        until_stop(&mut Some(&mut receiver), std::future::pending::<()>()).await
    });
    sender.send_replace(1);
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap(),
        None
    );
}

pub(crate) async fn send_once(robot: &Robot, command: &Command) -> anyhow::Result<Option<i64>> {
    match command {
        Command::Action { .. } => Ok(control::result_code(&robot.link().send(command).await?)),
        Command::SetProperty { id, value } => {
            // The upstream set_properties helper retries missing replies. Use its underlying
            // relay with retries disabled for potentially delivered writes.
            let link = robot.cloud_link();
            let params = json!([{ "did": link.device.did, "siid": id.siid, "piid": id.piid, "value": value }]);
            let result = link
                .client
                .send_command(&link.device, "set_properties", params, false)
                .await?;
            Ok(result
                .pointer("/data/result")
                .or_else(|| result.get("result"))
                .and_then(Value::as_array)
                .filter(|items| items.len() == 1)
                .and_then(|items| items[0].get("code"))
                .and_then(Value::as_i64))
        }
    }
}

pub(crate) async fn fresh(robot: &Robot, ids: &[PropId]) -> anyhow::Result<Status> {
    let mut result = Status::new(robot.status().ctx);
    let (dnd, ordinary): (Vec<_>, Vec<_>) = ids
        .iter()
        .copied()
        .partition(|id| crate::device_settings::DND_SETTINGS.contains(id));
    // Read the separate drainage indicator alongside activity when discovery
    // or a prior report establishes that it is available. Do not indiscriminately
    // query an unsupported property on other models.
    let mut ordinary = ordinary;
    if ids.contains(&status::STATE)
        && ids.contains(&status::STATION)
        && !ordinary.contains(&DRAINAGE_STATUS)
        && station_maintenance::observes_drainage(robot)
    {
        ordinary.push(DRAINAGE_STATUS);
    }
    if !ordinary.is_empty() {
        for property in robot.link().read(&ordinary).await? {
            if let (0, Some(value)) = (property.code, property.value)
                && !crate::device_settings::DND_SETTINGS.contains(&property.id)
            {
                result.update(property.id, &value);
            }
        }
    }
    if !dnd.is_empty() {
        // The pinned library's discovery reader tolerates error items without
        // siid/piid, unlike get_properties. Some robots return those for the
        // *other* DND protocol. Never accept an unaddressed success or cache.
        use dreame_model::PropertyReader;
        let link = robot.cloud_link();
        let reader = dreame_model::discovery::CloudReader::new(&link.client, &link.device);
        let properties = reader.read(&dnd).await?;
        // The upstream reader reports positional assumptions. An ambiguous
        // successful value is not evidence for a property, even if its array
        // position happens to match. Fail closed rather than choosing legacy.
        anyhow::ensure!(
            !reader.issues().iter().any(|issue| issue.code == Some(0)),
            "ambiguous DND property response"
        );
        for property in properties {
            if let (0, Some(value)) = (property.code, property.value)
                && dnd.contains(&property.id)
            {
                result.update(property.id, &value);
            }
        }
    }
    Ok(result)
}

#[cfg(test)]
mod several_steps_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use dreame_model::enums::CodeEnum;

    #[tokio::test]
    async fn dnd_reads_keep_explicit_values_and_select_protocol_from_fresh_decoded_observations() {
        use dreame_cloud::http::BoxFuture;
        use dreame_cloud::{
            CloudClient, CloudConfig, DeviceInfo, HttpRequest, HttpResponse, HttpTransport, Region,
        };
        use dreame_model::codec::dnd::{DND_ENABLED, DND_END, DND_START, DND_TASK};
        use std::sync::Arc;
        #[derive(Clone, Copy)]
        enum TaskReply {
            UnaddressedError,
            UnaddressedSuccess,
            Invalid,
            Valid,
        }
        struct DndTransport {
            task: TaskReply,
        }
        impl HttpTransport for DndTransport {
            fn send(&self, req: HttpRequest) -> BoxFuture<'_, dreame_cloud::Result<HttpResponse>> {
                Box::pin(async move {
                    let reply = if req.path().ends_with("/oauth/token") {
                        json!({"access_token":"test-access","refresh_token":"test-refresh"})
                    } else {
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        assert_eq!(payload["data"]["method"], "get_properties");
                        let task = match self.task {
                            TaskReply::UnaddressedError => json!({"siid":5,"code":-1,"value":""}),
                            TaskReply::UnaddressedSuccess => json!({"siid":5,"code":0,"value":""}),
                            TaskReply::Invalid => json!({"siid":5,"piid":4,"code":0,"value":"{}"}),
                            TaskReply::Valid => {
                                json!({"siid":5,"piid":4,"code":0,"value":r#"[{"id":1,"en":true,"st":"23:00","et":"07:00","wk":31}]"#})
                            }
                        };
                        let result = json!([
                            {"siid":5,"piid":1,"code":0,"value":true},
                            {"siid":5,"piid":2,"code":0,"value":"22:00"},
                            {"siid":5,"piid":3,"code":0,"value":"08:00"},
                            task,
                        ]);
                        json!({"code":0,"success":true,"data":{"result":result}})
                    };
                    Ok(HttpResponse {
                        status: 200,
                        body: serde_json::to_vec(&reply).unwrap(),
                    })
                })
            }
        }
        for (model, firmware) in [
            ("dreame.vacuum.r2253w", "4.3.6_1639"),
            ("dreame.vacuum.r2416c", "4.3.9_1771"),
        ] {
            for task in [
                TaskReply::UnaddressedError,
                TaskReply::UnaddressedSuccess,
                TaskReply::Invalid,
                TaskReply::Valid,
            ] {
                let config = CloudConfig::default().with_transport(Arc::new(DndTransport { task }));
                let client =
                    CloudClient::login_with(config, Region::Eu, "test@example.invalid", "test")
                        .await
                        .unwrap();
                let robot = Robot::cloud(
                    Arc::new(client),
                    DeviceInfo {
                        did: "test".into(),
                        model: model.into(),
                        firmware: firmware.into(),
                        ..Default::default()
                    },
                );
                let setting = crate::device_settings::DeviceSetting::DndEnabled { value: false };
                let result = fresh(&robot, &setting.read_properties()).await;
                if matches!(task, TaskReply::UnaddressedSuccess) {
                    assert!(result.is_err());
                    continue;
                }
                let report = result.unwrap();
                assert_eq!(report.raw.get(&DND_ENABLED), Some(&RawValue::Bool(true)));
                assert_eq!(
                    report.raw.get(&DND_START),
                    Some(&RawValue::Str("22:00".into()))
                );
                assert_eq!(
                    report.raw.get(&DND_END),
                    Some(&RawValue::Str("08:00".into()))
                );
                match task {
                    TaskReply::UnaddressedError => assert!(!report.raw.contains_key(&DND_TASK)),
                    TaskReply::Invalid => {
                        assert_eq!(report.raw.get(&DND_TASK), Some(&RawValue::Str("{}".into())));
                        setting.validate_robot(&robot).unwrap();
                        setting.validate_observation(&robot, &report).unwrap();
                        assert_eq!(
                            setting.command(&report).unwrap(),
                            Command::write(DND_ENABLED, RawValue::Bool(false))
                        );
                        let settings = crate::device_settings::values_for_robot(&robot, &report);
                        assert_eq!(settings["dndSchedule"]["source"], "legacy");
                        assert!(settings["dndTaskList"].is_null());
                    }
                    TaskReply::Valid => {
                        assert!(setting.command(&report).is_err());
                        let settings = crate::device_settings::values_for_robot(&robot, &report);
                        assert!(settings["dndSchedule"].is_null());
                        assert_eq!(settings["dndTaskList"]["tasks"][0]["weekdays"], 31);
                    }
                    TaskReply::UnaddressedSuccess => unreachable!(),
                }
            }
        }
    }

    async fn execute_with_journal(
        robot: &Robot,
        request: &Request,
        interrupt: bool,
        stop: tokio::sync::watch::Receiver<u64>,
        ttl: Duration,
    ) -> anyhow::Result<Outcome> {
        let id = uuid::Uuid::new_v4();
        let dir = std::env::temp_dir().join(format!("dreame-test-{id}"));
        let journal = Journal::new(&dir);
        let mut entry = Entry {
            device_id: uuid::Uuid::new_v4(),
            outcome: None,
            rejected: false,
            kind: None,
            issued_at: 0,
            dispatched: Some(false),
            ..Entry::default()
        };
        journal.reserve(id, &entry).unwrap();
        let result = execute(
            robot,
            request,
            interrupt,
            false,
            stop,
            &mut Dispatch {
                routes: None,
                authorize: None,
                id,
                journal: &journal,
                entry: &mut entry,
                deadline: tokio::time::Instant::now() + ttl,
            },
        )
        .await;
        if entry.dispatched == Some(true)
            && matches!(request, Request::Mode { .. } | Request::Suction { .. })
        {
            let persisted = Journal::new(&dir).get(id).unwrap().unwrap();
            assert!(matches!(
                &persisted.check,
                Some(Check::CompositeFull { .. })
            ));
            if matches!(&result, Ok(Outcome::Verified)) {
                let check = persisted.check.unwrap();
                assert_eq!(check.observe(robot).await.unwrap(), Some(true));
            }
        }
        std::fs::remove_file(dir.join("command-receipts").join(format!("{id}.json"))).unwrap();
        std::fs::remove_dir(dir.join("command-receipts")).unwrap();
        std::fs::remove_dir(dir).unwrap();
        result
    }

    #[tokio::test]
    #[expect(
        clippy::too_many_lines,
        reason = "one sequence, each part of which starts from the state that the one before it left"
    )]
    async fn composite_controls_confirm_shutdown_preserve_neighbors_and_persist_final_proof() {
        use dreame_cloud::http::BoxFuture;
        use dreame_cloud::{
            CloudClient, CloudConfig, DeviceInfo, HttpRequest, HttpResponse, HttpTransport, Region,
        };
        use std::sync::{Arc, Mutex};

        struct ModeTransport {
            writes: Mutex<Vec<(i64, Value)>>,
            applies_off: bool,
            reject_primary: bool,
            slow_read: bool,
            suction_case: bool,
            change_neighbor: bool,
            ignore_primary: bool,
        }
        impl HttpTransport for ModeTransport {
            fn send(&self, req: HttpRequest) -> BoxFuture<'_, dreame_cloud::Result<HttpResponse>> {
                Box::pin(async move {
                    let reply = if req.path().ends_with("/oauth/token") {
                        json!({"access_token":"test-access","refresh_token":"test-refresh"})
                    } else {
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        let data = &payload["data"];
                        if self.slow_read && data["method"] == "get_properties" {
                            tokio::time::sleep(Duration::from_millis(500)).await;
                        }
                        let mut writes = self.writes.lock().unwrap();
                        let result = match data["method"].as_str().unwrap() {
                            "get_properties" => {
                                let off = self.applies_off && !writes.is_empty();
                                let packed = writes
                                    .last()
                                    .filter(|(id, _)| *id == 23 && !self.ignore_primary)
                                    .and_then(|(_, value)| value.as_i64())
                                    .unwrap_or(if off && !self.suction_case {
                                        0x020b00
                                    } else {
                                        0x020a00
                                    });
                                let suction = writes
                                    .last()
                                    .filter(|(id, _)| *id == 4 && !self.ignore_primary)
                                    .and_then(|(_, value)| value.as_i64())
                                    .unwrap_or(1);
                                let key = if self.suction_case {
                                    "SuctionMax"
                                } else {
                                    "SmartHost"
                                };
                                let switch = if off {
                                    0
                                } else if self.suction_case {
                                    1
                                } else {
                                    2
                                };
                                json!([
                                    {"siid":2,"piid":1,"code":0,"value":State::Charging.code()},
                                    {"siid":4,"piid":7,"code":0,"value":TaskStatus::Completed.code()},
                                    {"siid":4,"piid":25,"code":0,"value":SelfWashBaseStatus::Idle.code()},
                                    {"siid":4,"piid":23,"code":0,"value":packed},
                                    {"siid":4,"piid":4,"code":0,"value":suction},
                                    {"siid":4,"piid":50,"code":0,"value":json!([
                                        {"k":key,"v":switch},
                                        {"k":"CleanRoute","v":if off && self.change_neighbor {4} else {1}}
                                    ]).to_string()},
                                ])
                            }
                            "set_properties" => {
                                let property = &data["params"][0];
                                writes.push((
                                    property["piid"].as_i64().unwrap(),
                                    property["value"].clone(),
                                ));
                                json!([{"code":i64::from(self.reject_primary && property["piid"] != 50)}])
                            }
                            method => panic!("unexpected method: {method}"),
                        };
                        json!({"code":0,"success":true,"data":{"result":result}})
                    };
                    Ok(HttpResponse {
                        status: 200,
                        body: serde_json::to_vec(&reply).unwrap(),
                    })
                })
            }
        }
        // Both controls exercise the same executor: no replay after a lost
        // write, no second step on conflicting observations, no ACK-only success.
        for (
            suction_case,
            applies_off,
            value,
            primary_writes,
            reject_primary,
            slow_read,
            change_neighbor,
            ignore_primary,
            expected,
        ) in [
            (
                false,
                false,
                "sweepThenMop",
                0,
                false,
                false,
                false,
                false,
                "unknown",
            ),
            (
                false, true, "both", 0, false, false, false, false, "verified",
            ),
            (
                false,
                true,
                "sweepThenMop",
                1,
                false,
                false,
                false,
                false,
                "verified",
            ),
            (
                false,
                true,
                "sweepThenMop",
                1,
                true,
                false,
                false,
                false,
                "partial",
            ),
            (
                false,
                true,
                "sweepThenMop",
                0,
                false,
                true,
                false,
                false,
                "timeout",
            ),
            (
                false,
                true,
                "sweepThenMop",
                0,
                false,
                false,
                true,
                false,
                "partial",
            ),
            (
                false,
                true,
                "sweepThenMop",
                1,
                false,
                false,
                false,
                true,
                "partial",
            ),
            (
                true, false, "strong", 0, false, false, false, false, "unknown",
            ),
            (
                true, true, "standard", 0, false, false, false, false, "verified",
            ),
            (
                true, true, "strong", 1, false, false, false, false, "verified",
            ),
            (
                true, true, "strong", 0, false, false, true, false, "partial",
            ),
            (
                true, true, "strong", 1, false, false, false, true, "partial",
            ),
            (
                true, true, "strong", 1, true, false, false, false, "partial",
            ),
        ] {
            let transport = Arc::new(ModeTransport {
                writes: Default::default(),
                applies_off,
                reject_primary,
                slow_read,
                suction_case,
                change_neighbor,
                ignore_primary,
            });
            let config = CloudConfig::default().with_transport(transport.clone());
            let client =
                CloudClient::login_with(config, Region::Eu, "test@example.invalid", "test")
                    .await
                    .unwrap();
            let robot = Robot::cloud(
                Arc::new(client),
                DeviceInfo {
                    did: "test".into(),
                    model: "dreame.vacuum.r2253w".into(),
                    firmware: "4.3.6_1639".into(),
                    ..Default::default()
                },
            );
            let (_signal, stop) = tokio::sync::watch::channel(0);
            let request = if suction_case {
                Request::Suction {
                    value: value.into(),
                }
            } else {
                Request::Mode {
                    value: value.into(),
                    thorough_route: false,
                }
            };
            let receipt = execute_with_journal(
                &robot,
                &request,
                false,
                stop,
                if slow_read {
                    Duration::from_millis(75)
                } else {
                    Duration::from_secs(3)
                },
            )
            .await;
            if slow_read {
                assert_eq!(
                    receipt.unwrap_err().downcast_ref::<Failure>().unwrap().0,
                    StatusCode::REQUEST_TIMEOUT
                );
                assert!(transport.writes.lock().unwrap().is_empty());
                continue;
            }
            let receipt = receipt.unwrap();
            assert_eq!(serde_json::to_value(receipt).unwrap(), json!(expected));
            let writes = transport.writes.lock().unwrap();
            assert_eq!(writes.len(), 1 + primary_writes);
            assert_eq!(writes[0].0, 50);
            assert!(writes[0].1.as_str().unwrap().contains(if suction_case {
                "SuctionMax"
            } else {
                "SmartHost"
            }));
            if primary_writes == 1 {
                assert_eq!(
                    writes[1],
                    if suction_case {
                        (4, json!(2))
                    } else {
                        (23, json!(0x020b03))
                    }
                );
            }
        }
    }

    #[tokio::test]
    async fn replacement_waits_for_washing_and_drying_to_end() {
        use dreame_cloud::http::BoxFuture;
        use dreame_cloud::{
            CloudClient, CloudConfig, DeviceInfo, HttpRequest, HttpResponse, HttpTransport, Region,
        };
        use std::sync::{Arc, Mutex};

        struct StationTransport {
            actions: Mutex<Vec<(i64, i64)>>,
            reject_stop: bool,
        }
        impl HttpTransport for StationTransport {
            fn send(&self, req: HttpRequest) -> BoxFuture<'_, dreame_cloud::Result<HttpResponse>> {
                Box::pin(async move {
                    let reply = if req.path().ends_with("/oauth/token") {
                        json!({ "access_token": "test-access", "refresh_token": "test-refresh" })
                    } else {
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        let data = &payload["data"];
                        let mut actions = self.actions.lock().unwrap();
                        let result = match data["method"].as_str().unwrap() {
                            "get_properties" => {
                                let (state, task, station) = match actions.len() {
                                    0 => (
                                        State::Washing,
                                        TaskStatus::AreaCleaningWashingPaused,
                                        SelfWashBaseStatus::Washing,
                                    ),
                                    1 => (
                                        State::Drying,
                                        TaskStatus::Completed,
                                        SelfWashBaseStatus::Drying,
                                    ),
                                    2 => (
                                        State::Charging,
                                        TaskStatus::Completed,
                                        SelfWashBaseStatus::Idle,
                                    ),
                                    _ => (
                                        State::Sweeping,
                                        TaskStatus::AutoCleaning,
                                        SelfWashBaseStatus::Idle,
                                    ),
                                };
                                json!([
                                    {"siid":2,"piid":1,"code":0,"value":state.code()},
                                    {"siid":4,"piid":7,"code":0,"value":task.code()},
                                    {"siid":4,"piid":25,"code":0,"value":station.code()},
                                ])
                            }
                            "action" => {
                                let params = &data["params"];
                                let action = (
                                    params["siid"].as_i64().unwrap(),
                                    params["aiid"].as_i64().unwrap(),
                                );
                                if action == (4, 4) {
                                    assert_eq!(params["in"][0]["value"], "3,0");
                                }
                                actions.push(action);
                                json!({"code":i64::from(self.reject_stop && action == (4, 2))})
                            }
                            method => panic!("unexpected method: {method}"),
                        };
                        json!({"code":0,"success":true,"data":{"result":result}})
                    };
                    Ok(HttpResponse {
                        status: 200,
                        body: serde_json::to_vec(&reply).unwrap(),
                    })
                })
            }
        }

        for reject_stop in [false, true] {
            let transport = Arc::new(StationTransport {
                actions: Mutex::new(Vec::new()),
                reject_stop,
            });
            let config = CloudConfig::default().with_transport(transport.clone());
            let client =
                CloudClient::login_with(config, Region::Eu, "test@example.invalid", "test")
                    .await
                    .unwrap();
            let robot = Robot::cloud(
                Arc::new(client),
                DeviceInfo {
                    did: "test".into(),
                    model: "dreame.vacuum.r2253w".into(),
                    firmware: "4.3.6_1639".into(),
                    ..Default::default()
                },
            );
            let (_signal, stop) = tokio::sync::watch::channel(0);
            let receipt =
                execute_with_journal(&robot, &Request::Start, true, stop, Request::Start.ttl())
                    .await
                    .unwrap();
            let actions = transport.actions.lock().unwrap();
            if reject_stop {
                assert!(matches!(receipt, Outcome::StopUnconfirmed));
                assert_eq!(*actions, [(4, 2)]);
            } else {
                assert!(matches!(receipt, Outcome::Verified));
                assert_eq!(*actions, [(4, 2), (4, 4), (2, 1)]);
            }
        }
    }

    #[tokio::test]
    async fn station_maintenance_sends_one_native_action_only_after_fresh_readiness() {
        use dreame_cloud::http::BoxFuture;
        use dreame_cloud::{
            CloudClient, CloudConfig, DeviceInfo, HttpRequest, HttpResponse, HttpTransport, Region,
        };
        use dreame_model::enums::ChargingStatus;
        use std::sync::{Arc, Mutex};

        struct MaintenanceTransport {
            state: State,
            reject: bool,
            lose_reply: bool,
            actions: Mutex<Vec<Value>>,
        }
        impl HttpTransport for MaintenanceTransport {
            fn send(&self, req: HttpRequest) -> BoxFuture<'_, dreame_cloud::Result<HttpResponse>> {
                Box::pin(async move {
                    let reply = if req.path().ends_with("/oauth/token") {
                        json!({"access_token":"test-access","refresh_token":"test-refresh"})
                    } else {
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        let data = &payload["data"];
                        let result = match data["method"].as_str().unwrap() {
                            "get_properties" => json!([
                                {"siid":2,"piid":1,"code":0,"value":self.state.code()},
                                {"siid":2,"piid":2,"code":0,"value":0},
                                {"siid":3,"piid":1,"code":0,"value":80},
                                {"siid":3,"piid":2,"code":0,"value":ChargingStatus::Charging.code()},
                                {"siid":4,"piid":7,"code":0,"value":TaskStatus::Completed.code()},
                                {"siid":4,"piid":17,"code":0,"value":0},
                                {"siid":4,"piid":25,"code":0,"value":SelfWashBaseStatus::Idle.code()},
                                {"siid":15,"piid":5,"code":0,"value":0},
                            ]),
                            "action" => {
                                self.actions.lock().unwrap().push(data["params"].clone());
                                if self.lose_reply {
                                    return Err(dreame_cloud::Error::Http("lost reply".into()));
                                }
                                json!({"code":i64::from(self.reject)})
                            }
                            method => panic!("unexpected method: {method}"),
                        };
                        json!({"code":0,"success":true,"data":{"result":result}})
                    };
                    Ok(HttpResponse {
                        status: 200,
                        body: serde_json::to_vec(&reply).unwrap(),
                    })
                })
            }
        }

        for (model, firmware, request, expected) in [
            (
                "dreame.vacuum.r2253w",
                "4.3.6_1639",
                Request::DrainRobotWater,
                "9,1",
            ),
            (
                "dreame.vacuum.r2416c",
                "4.3.9_1771",
                Request::CleanStation,
                "5,1",
            ),
        ] {
            for (state, interrupt, reject, lose_reply) in [
                (State::Charging, false, false, false),
                (State::Charging, false, true, false),
                (State::Charging, false, false, true),
                (State::Charging, true, false, false),
                (State::AutoWaterDraining, false, false, false),
                (State::StationCleaning, false, false, false),
            ] {
                let transport = Arc::new(MaintenanceTransport {
                    state,
                    reject,
                    lose_reply,
                    actions: Mutex::new(Vec::new()),
                });
                let client = CloudClient::login_with(
                    CloudConfig::default().with_transport(transport.clone()),
                    Region::Eu,
                    "test@example.invalid",
                    "test",
                )
                .await
                .unwrap();
                let robot = Robot::cloud(
                    Arc::new(client),
                    DeviceInfo {
                        did: "test".into(),
                        model: model.into(),
                        firmware: firmware.into(),
                        ..Default::default()
                    },
                );
                let (_signal, stop) = tokio::sync::watch::channel(0);
                let result =
                    execute_with_journal(&robot, &request, interrupt, stop, request.ttl()).await;
                let actions = transport.actions.lock().unwrap();
                if state == State::Charging && !interrupt {
                    assert_eq!(actions.len(), 1);
                    assert_eq!(actions[0]["siid"], 4);
                    assert_eq!(actions[0]["aiid"], 4);
                    assert_eq!(actions[0]["in"], json!([{"piid":10,"value":expected}]));
                    if reject {
                        assert!(result.is_err());
                    } else if lose_reply {
                        assert!(matches!(result.unwrap(), Outcome::Unknown));
                    } else {
                        // Successful acknowledgment is not physical completion.
                        assert!(matches!(result.unwrap(), Outcome::Accepted));
                    }
                } else {
                    assert!(result.is_err());
                    assert!(actions.is_empty());
                }
            }
        }
    }
}
