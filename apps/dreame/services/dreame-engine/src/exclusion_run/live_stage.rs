//! Pause and resume of the stage that this process runs now.
use super::*;
use crate::commands::JobControl;
use crate::fault::Intact;

pub(super) struct ShortcutCommand {
    pub(super) input: crate::command_api::CommandRequest,
    pub(super) read_only: bool,
    pub(super) result: oneshot::Sender<Result<commands::Outcome, StatusCode>>,
}

pub(crate) struct ShortcutControl {
    pub(super) device: Uuid,
    pub(super) sender: mpsc::Sender<ShortcutCommand>,
}

pub(crate) async fn request_shortcut_control(
    app: &Bridge,
    input: crate::command_api::CommandRequest,
    read_only: bool,
) -> Result<commands::Outcome, StatusCode> {
    if input.interrupt
        || !matches!(
            input.command,
            commands::Request::Pause | commands::Request::Resume
        )
    {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let (result, receive) = oneshot::channel();
    {
        let control = app.run.controls.lock().intact();
        let control = control
            .as_ref()
            .filter(|active| active.device == input.device_id)
            .ok_or(StatusCode::CONFLICT)?;
        control
            .sender
            .try_send(ShortcutCommand {
                input,
                read_only,
                result,
            })
            .map_err(|_| StatusCode::CONFLICT)?;
    }
    tokio::time::timeout(Duration::from_secs(22), receive)
        .await
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        .map_err(|_| StatusCode::CONFLICT)?
}

pub(super) struct LiveShortcutStage<'a> {
    pub(super) app: &'a Bridge,
    pub(super) device: Uuid,
    pub(super) floor: i64,
    pub(super) link: Option<StageLink>,
    pub(super) target: StageTarget<'a>,
    pub(super) mode: StageMode,
    pub(super) controls: mpsc::Receiver<ShortcutCommand>,
}

impl<'a> LiveShortcutStage<'a> {
    pub(super) fn open(
        app: &'a Bridge,
        device: Uuid,
        recovery: &Recovery,
        target: StageTarget<'a>,
        mode: StageMode,
    ) -> Self {
        let (sender, controls) = mpsc::channel(1);
        *app.run.controls.lock().intact() = Some(ShortcutControl { device, sender });
        let epoch = app.live.read().intact().epoch;
        app.update(epoch, |live| {
            live.snapshot["exclusionCanPause"] = json!(true)
        });
        Self {
            app,
            device,
            floor: recovery.floor,
            link: recovery.coordinated.clone(),
            target,
            mode,
            controls,
        }
    }

    pub(super) async fn control(
        &self,
        robot: &Robot,
        stop: &watch::Receiver<u64>,
        message: ShortcutCommand,
    ) {
        let ShortcutCommand {
            input,
            read_only,
            result,
        } = message;
        let now = timestamp();
        let ttl = input.command.ttl().as_millis() as u64;
        let outcome = if input.issued_at > now.saturating_add(3000)
            || now.saturating_sub(input.issued_at) >= ttl
        {
            Err(StatusCode::REQUEST_TIMEOUT)
        } else {
            let selection = tokio::time::timeout(
                Duration::from_secs(10),
                observed_stage(robot, self.floor, self.target, self.mode),
            );
            if matches!(interruptible_read(stop, selection).await, Ok(Ok(Ok(true))))
                && timestamp().saturating_sub(input.issued_at) < ttl
            {
                let authorize = || {
                    anyhow::ensure!(
                        timestamp().saturating_sub(input.issued_at) < ttl,
                        "Dreame pause or resume expired"
                    );
                    check_lease(self.app, self.device, self.link.as_ref())
                };
                // What the button offers once the wanted state is reached.
                let wanted = if matches!(input.command, commands::Request::Pause) {
                    JobControl::Resume
                } else {
                    JobControl::Pause
                };
                let already = tokio::time::timeout(
                    Duration::from_secs(3),
                    commands::sequence_observation(robot, false),
                );
                match interruptible_read(stop, already).await {
                    Ok(Ok(Ok(observed)))
                        if observed.control == Some(wanted)
                            && observed.scope == Some(self.target.scope()) =>
                    {
                        authorize()
                            .map(|()| commands::Outcome::Verified)
                            .map_err(|_| StatusCode::CONFLICT)
                    }
                    Ok(_) if read_only => Ok(commands::Outcome::Unknown),
                    Ok(_) => authorized_step(
                        self.app,
                        self.device,
                        robot,
                        input.id,
                        input.command,
                        stop,
                        &authorize,
                    )
                    .await
                    .map_err(|_| StatusCode::CONFLICT),
                    Err(_) => Err(StatusCode::CONFLICT),
                }
            } else {
                Err(StatusCode::CONFLICT)
            }
        };
        let _ = result.send(outcome);
    }
}

impl Drop for LiveShortcutStage<'_> {
    fn drop(&mut self) {
        *self.app.run.controls.lock().intact() = None;
        let epoch = self.app.live.read().intact().epoch;
        self.app.update(epoch, |live| {
            live.snapshot["exclusionCanPause"] = json!(false)
        });
    }
}
