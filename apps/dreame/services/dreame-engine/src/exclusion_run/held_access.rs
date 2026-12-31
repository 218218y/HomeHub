//! What a person may still do by hand while a run or a temporary zone holds the map.
use super::*;

// Manual holds reserve ownership of a map edit, not the whole robot. The
// caller holds the command gate throughout authorization and dispatch. Other
// phases (including uncertain recovery) retain the original exclusive lock.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum HeldAccess {
    Allow,
    VerifyMap,
    Deny,
}

pub(super) fn held_access(request: &commands::Request) -> HeldAccess {
    use commands::Request::*;
    match request {
        Start | Resume | Rooms { .. } | Zone { .. } | StartNativeShortcut { .. } => {
            HeldAccess::VerifyMap
        }
        EditMap { .. } if request.edits_furniture() => HeldAccess::VerifyMap,
        EditMap { .. }
        | Schedule { .. }
        | GoTo { .. }
        | ExclusionClean { .. }
        | StartAllStage { .. }
        | CoordinatedClean { .. }
        | CoordinatedShortcut { .. }
        | CoordinatedPause { .. }
        | CoordinatedResume { .. }
        | CoordinatedStop { .. }
        | RemoveMapHold { .. }
        | DrainRobotWater
        | CleanStation => HeldAccess::Deny,
        Pause
        | Stop
        | Dock
        | Locate { .. }
        | Wash
        | Dry
        | Empty
        | StopWash
        | StopDry
        | Mode { .. }
        | Route { .. }
        | Suction { .. }
        | Water { .. }
        | Wetness { .. }
        | CleanGenius { .. }
        | CleanGeniusMode { .. }
        | Setting { .. }
        | ResetConsumable { .. } => HeldAccess::Allow,
    }
}

pub(crate) async fn authorize_command(
    data: &FsPath,
    device: Uuid,
    robot: &Robot,
    request: &commands::Request,
) -> anyhow::Result<()> {
    if !blocked(data, device) {
        return Ok(());
    }
    let record = load(data, device)?.ok_or_else(|| anyhow::anyhow!("missing recovery record"))?;
    if record.local_shortcut_controls() && local_execution(data, device) {
        if matches!(request, commands::Request::Pause) {
            return Ok(());
        }
        if matches!(request, commands::Request::Resume) {
            let (_, position) = observe(robot, &record).await?;
            anyhow::ensure!(
                position
                    == if record.added.is_some() {
                        Position::Temporary
                    } else {
                        Position::Original
                    },
                "local shortcut restrictions changed"
            );
            return Ok(());
        }
    }
    if record.map_only && matches!(request, commands::Request::StopDry) {
        return Ok(());
    }
    anyhow::ensure!(
        record.phase == "held" && !record.map_only,
        "coordinated transaction owns the command gate"
    );
    match held_access(request) {
        HeldAccess::Allow => Ok(()),
        HeldAccess::Deny => anyhow::bail!("command would conflict with manual exclusion ownership"),
        HeldAccess::VerifyMap => {
            use commands::Request::*;
            if let Rooms { map_id, .. }
            | Zone { map_id, .. }
            | StartNativeShortcut { map_id, .. }
            | EditMap { map_id, .. } = request
            {
                anyhow::ensure!(
                    map_id.0 == record.floor,
                    "manual exclusion belongs to another floor"
                );
            }
            let (_, position) = observe(robot, &record).await?;
            anyhow::ensure!(
                position == Position::Temporary,
                "manual exclusion not verified"
            );
            Ok(())
        }
    }
}

// The durable record, not a browser timer or a robot phase, owns this lock.
// A manually held restriction deliberately permits ordinary cleaning.
pub(crate) fn controls_locked(data: &FsPath, device: Uuid) -> bool {
    local_access(data, device).0
}

fn local_access(data: &FsPath, device: Uuid) -> (bool, bool) {
    match load(data, device) {
        Ok(None) => (false, false),
        Ok(Some(record)) if record.phase == "held" && !record.map_only => (false, true),
        _ => (true, false),
    }
}

pub(crate) fn project_local_access(data: &FsPath, device: Uuid, snapshot: &mut serde_json::Value) {
    let (busy, held) = local_access(data, device);
    snapshot["exclusionBusy"] = json!(busy);
    snapshot["localMapHeld"] = json!(held);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HoldAuthority {
    pub(super) snapshot: RecoverySnapshot,
    pub(super) device_proof: String,
    // The coordinator read it from the sealed plan: the hold was made for one
    // native shortcut run and ends with it.
    #[serde(default)]
    pub(super) release: bool,
    #[serde(default)]
    pub(super) native: Option<ShortcutIntent>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ShortcutIntent {
    pub(super) request: Uuid,
    pub(super) engine: Uuid,
    pub(super) shortcut_id: u32,
    pub(super) stages: usize,
    pub(super) revision: String,
    pub(super) base_revision: String,
    pub(super) expires: u64,
}

impl HoldAuthority {
    pub(crate) fn targets_manual_hold(&self, run: Uuid) -> bool {
        !self.release && self.native.is_none() && self.snapshot.link.run == run
    }

    pub(crate) fn guarded_shortcut(&self) -> bool {
        self.release && self.native.is_some()
    }

    pub(crate) fn targets_guarded_shortcut(&self, run: Uuid) -> bool {
        self.guarded_shortcut() && self.snapshot.link.run == run
    }

    pub(crate) fn consent(
        &self,
        run: Option<Uuid>,
        request: Uuid,
        engine: Uuid,
        selection: (u32, Option<usize>),
        revision: &str,
        map_revision: &str,
    ) -> Option<Duration> {
        let Some(intent) = self.native.as_ref() else {
            // A zone the person added on its own carries no shortcut. Naming that exact
            // hold is the consent to clean around it, and nothing ends the hold afterwards.
            // The caller still verifies the shortcut, the map and the live restriction.
            return (!self.release && run == Some(self.snapshot.link.run))
                .then_some(Duration::from_millis(150_000));
        };
        let remaining = intent.expires.saturating_sub(timestamp());
        (self.release
            && run == Some(self.snapshot.link.run)
            && request == intent.request
            && engine == intent.engine
            && selection == (intent.shortcut_id, Some(intent.stages))
            && revision == intent.revision
            && map_revision != intent.base_revision
            && (1..=150_000).contains(&remaining))
        .then(|| Duration::from_millis(remaining))
    }
}

pub(crate) async fn authorize_held_native(
    data: &FsPath,
    device: Uuid,
    robot: &Robot,
    request: &commands::Request,
    interrupt: bool,
    hold: &HoldAuthority,
) -> anyhow::Result<()> {
    use commands::Request::*;
    let snapshot = &hold.snapshot;
    anyhow::ensure!(
        !interrupt
            && snapshot.schema == 1
            && snapshot.map_only
            && snapshot.added.is_some()
            && snapshot.link.stage == 0
            && crate::history_api::device_proof(robot, snapshot.link.run) == hold.device_proof,
        "held restriction authority does not match the device"
    );
    if let Some(local) = load(data, device)? {
        anyhow::ensure!(
            local.map_only && local.coordinated.as_ref() == Some(&snapshot.link),
            "another local recovery owns the robot"
        );
    }
    match request {
        Stop
        | Pause
        | StopWash
        | Mode { .. }
        | Suction { .. }
        | Water { .. }
        | Wetness { .. }
        | Route { .. } => Ok(()),
        // The cloud shortcut cleans on the map the hold changed, so it is
        // checked like any other cleaning that starts under the hold. Only a
        // hold made for it (`release`) ends with that cleaning; `consent`
        // decides which shortcut may start under which hold.
        Start
        | Resume
        | Rooms { .. }
        | Zone { .. }
        | StartNativeShortcut { .. }
        | Dock
        | EditMap {
            edit: crate::maps::MapEdit::Furniture { .. },
            ..
        } => {
            anyhow::ensure!(
                !request.edits_furniture() || hold.targets_manual_hold(snapshot.link.run),
                "shortcut owns the held map"
            );
            let floor = snapshot.floor.parse::<i64>()?;
            if let Rooms { map_id, .. }
            | Zone { map_id, .. }
            | StartNativeShortcut { map_id, .. }
            | EditMap { map_id, .. } = request
            {
                anyhow::ensure!(
                    map_id.0 == floor,
                    "held restriction belongs to another floor"
                );
            }
            let map = current(robot, floor).await?;
            // An ordinary cleaning pass can refresh the occupancy grid. The
            // active floor and exact restriction group remain the authority.
            anyhow::ensure!(
                recovery_position(&map, floor, snapshot)? == Position::Temporary,
                "temporary restriction is no longer verified"
            );
            Ok(())
        }
        _ => anyhow::bail!("command would conflict with shared restriction ownership"),
    }
}
