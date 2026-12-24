//! The commands of the last two minutes: a repeated request is answered, and a double tap is not sent twice.
use super::{CommandRequest, Receipt};
use crate::commands::{Outcome, Request};
use crate::fault::Intact;
use crate::{Bridge, journal};
use axum::http::StatusCode;
use std::time::{Duration, Instant};
use uuid::Uuid;

pub(crate) struct Recorded {
    pub(super) id: Uuid,
    device_id: Uuid,
    interrupt: bool,
    command: Request,
    pub(super) receipt: Option<Result<Receipt, StatusCode>>,
    time: Instant,
}

impl Recorded {
    /// The answer to the same request sent again. One that still runs, or whose content differs, is a conflict.
    fn answer(&self, input: &CommandRequest) -> Result<Receipt, StatusCode> {
        if self.device_id != input.device_id
            || self.command != input.command
            || self.interrupt != input.interrupt
        {
            return Err(StatusCode::CONFLICT);
        }
        self.receipt.unwrap_or(Err(StatusCode::CONFLICT))
    }
}

pub(super) fn earlier_answer(
    app: &Bridge,
    input: &CommandRequest,
) -> Option<Result<Receipt, StatusCode>> {
    let receipts = app.receipts.lock().intact();
    let entry = receipts.iter().find(|item| item.id == input.id)?;
    Some(entry.answer(input))
}

/// Writes the command to the journal and the list before anything is sent.
/// `Some`: the request was answered already and is not carried out again.
pub(super) fn reserve(
    app: &Bridge,
    input: &CommandRequest,
    entry: &journal::Entry,
) -> Result<Option<Receipt>, StatusCode> {
    let mut receipts = app.receipts.lock().intact();
    while receipts
        .front()
        .is_some_and(|item| item.time.elapsed() >= Duration::from_secs(120))
    {
        receipts.pop_front();
    }
    if let Some(entry) = receipts.iter().find(|item| item.id == input.id) {
        return entry.answer(input).map(Some);
    }
    if receipts.len() >= 800 {
        return Err(StatusCode::TOO_MANY_REQUESTS);
    }
    if receipts
        .iter()
        .rev()
        .find(|item| item.device_id == input.device_id)
        .is_some_and(|item| item.time.elapsed() < Duration::from_millis(400))
        && !matches!(input.command, Request::Stop)
    {
        return Err(StatusCode::TOO_MANY_REQUESTS);
    }
    // Pause and Resume are each checked against fresh device state. A valid
    // pause → resume → pause should not hit the duplicate-motion window.
    if !matches!(
        input.command,
        Request::Stop | Request::Pause | Request::Resume
    ) && receipts
        .iter()
        .rev()
        .take_while(|item| item.time.elapsed() < Duration::from_secs(7))
        .any(|item| {
            item.device_id == input.device_id
                && item.command == input.command
                && item.interrupt == input.interrupt
                && item.receipt.is_some_and(|result| {
                    result.is_ok_and(|receipt| !matches!(receipt.status, Outcome::StopUnconfirmed))
                })
        })
    {
        return Err(StatusCode::CONFLICT);
    }
    app.journal.reserve(input.id, entry).map_err(|error| {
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
    Ok(None)
}

pub(super) fn settle(app: &Bridge, id: Uuid, receipt: Result<Receipt, StatusCode>) {
    if let Some(record) = app
        .receipts
        .lock()
        .intact()
        .iter_mut()
        .find(|item| item.id == id)
    {
        record.receipt = Some(receipt);
    }
}
