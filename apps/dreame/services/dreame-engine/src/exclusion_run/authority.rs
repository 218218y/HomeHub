//! Whether the coordinator of the home, or this computer alone, may run work on a robot now.
use super::*;
use crate::fault::Intact;

pub(crate) struct LocalLease {
    pub(super) device: Uuid,
    pub(super) link: StageLink,
    pub(super) wall_deadline: u64,
    pub(super) monotonic_deadline: Instant,
    pub(super) intent_proof: Option<String>,
}

pub(super) fn arm_file(data: &FsPath) -> PathBuf {
    data.join("command-receipts").join("coordinated.lock")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CoordinationBinding {
    pub(super) device: Uuid,
    #[serde(default)]
    pub(super) local: bool,
    #[serde(default)]
    pub(super) owner: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum CoordinationState {
    Unarmed,
    Bound(Uuid),
    Local(Uuid),
    Unreadable,
}

pub(super) fn local_owner() -> Option<String> {
    let sid = std::env::var("HOMEHUB_WINDOWS_SID").ok()?;
    let machine = std::env::var("COMPUTERNAME").ok()?;
    if !sid.starts_with("S-1-") || machine.is_empty() {
        return None;
    }
    Some(format!(
        "{:x}",
        Sha256::digest(format!("{sid}\n{}", machine.to_ascii_uppercase()))
    ))
}

pub(super) fn coordination_state(data: &FsPath) -> CoordinationState {
    let marker = arm_file(data);
    // A dangling symlink, directory or oversized marker is not evidence of
    // an unbound robot. Preserve the fail-closed behavior of the old marker.
    match fs::symlink_metadata(&marker) {
        Ok(meta) if meta.is_file() && meta.len() <= 4096 => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return CoordinationState::Unarmed;
        }
        _ => return CoordinationState::Unreadable,
    }
    match fs::read(marker) {
        Ok(bytes) if bytes.len() <= 4096 => {
            match serde_json::from_slice::<CoordinationBinding>(&bytes) {
                Ok(binding) if !binding.device.is_nil() => {
                    if binding.local && binding.owner.is_some() && binding.owner == local_owner() {
                        CoordinationState::Local(binding.device)
                    } else if binding.local || binding.owner.is_some() {
                        CoordinationState::Unreadable
                    } else {
                        CoordinationState::Bound(binding.device)
                    }
                }
                _ => CoordinationState::Unreadable,
            }
        }
        _ => CoordinationState::Unreadable,
    }
}

// The existing durable marker already records the supervisor's local device.
// Selecting another robot must not transfer this authority or delete the marker.
// Unknown/corrupt ownership never grants permission to dispatch a local write.
pub(crate) fn coordination_armed(data: &FsPath, device: Uuid) -> bool {
    match coordination_state(data) {
        CoordinationState::Unarmed | CoordinationState::Local(_) => false,
        CoordinationState::Bound(bound) => bound == device,
        CoordinationState::Unreadable => true,
    }
}

pub(crate) fn coordination_bound(data: &FsPath, device: Uuid) -> bool {
    coordination_state(data) == CoordinationState::Bound(device)
}

pub(crate) fn local_execution(data: &FsPath, device: Uuid) -> bool {
    coordination_state(data) == CoordinationState::Local(device)
}

pub(crate) fn project_authority(data: &FsPath, device: Uuid, snapshot: &mut Value) {
    let state = coordination_state(data);
    snapshot["coordinationArmed"] =
        json!(state == CoordinationState::Bound(device) || state == CoordinationState::Unreadable);
    snapshot["localExecution"] = json!(state == CoordinationState::Local(device));
    snapshot["localNativeActive"] = json!(
        state == CoordinationState::Local(device)
            && load(data, device)
                .ok()
                .flatten()
                .is_some_and(|record| record.local_shortcut_controls())
    );
    // Stages this computer runs by itself, without the shared run ledger.
    snapshot["localRun"] = load(data, device)
        .ok()
        .flatten()
        .filter(|record| record.coordinated.is_none())
        .and_then(|record| record.progress?.running())
        .unwrap_or(Value::Null);
}

pub(super) fn check_lease(
    app: &Bridge,
    device: Uuid,
    link: Option<&StageLink>,
) -> anyhow::Result<()> {
    if let Some(link) = link {
        let state = app.dreame_run_lease.lock().intact();
        anyhow::ensure!(
            state.as_ref().is_some_and(|lease| lease.device == device
                && &lease.link == link
                && timestamp() < lease.wall_deadline
                && Instant::now() < lease.monotonic_deadline),
            "coordinated stage lease expired"
        );
    }
    Ok(())
}

pub(super) async fn await_shared_intent(
    app: &Bridge,
    device: Uuid,
    link: &StageLink,
    digest: &str,
    stop: &watch::Receiver<u64>,
) -> anyhow::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(22);
    loop {
        stopped(stop)?;
        check_lease(app, device, Some(link))?;
        anyhow::ensure!(
            Instant::now() < deadline,
            "shared cleaning intent was not acknowledged"
        );
        if app
            .dreame_run_lease
            .lock()
            .intact()
            .as_ref()
            .is_some_and(|lease| {
                lease.device == device
                    && &lease.link == link
                    && lease.intent_proof.as_deref() == Some(digest)
            })
        {
            return Ok(());
        }
        interruptible_read(stop, tokio::time::sleep(Duration::from_millis(200))).await?;
    }
}
