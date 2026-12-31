//! The recovery record of a run: written before the first change and kept until the map is restored.
use super::*;
use crate::fault::Intact;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Recovery {
    pub(super) floor: i64,
    pub(super) plan: Uuid,
    pub(super) topology: String,
    pub(super) original: Value,
    pub(super) added: Option<[i64; 4]>,
    pub(super) phase: String,
    pub(super) updated: u64,
    #[serde(default)]
    pub(super) restore_customized: bool,
    // Old records and records with an unverified map/settings write must use
    // the conservative propagation delay. Only a fully observed preparation
    // can be restored immediately after a verified explicit Stop.
    #[serde(default)]
    pub(super) writes_settled: bool,
    #[serde(default)]
    pub(super) retry_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) progress: Option<RunProgress>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) coordinated: Option<StageLink>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) history_evidence: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) station_service_pending: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) shared_intent: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) intent_acknowledged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) stage_witness: Option<StageWitness>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) dust_service: Option<DustService>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) plan_proof: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) map_only: bool,
    // Set only by a hold that was made for one native shortcut run. Such a hold
    // is removed once the robot has finished and gone quiet; see `release`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) release_after_cleaning: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) local_shortcut: Option<release::ShortcutHold>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct StageLink {
    pub(super) run: Uuid,
    pub(super) epoch: u64,
    pub(super) stage: usize,
    pub(super) permit: Uuid,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RecoverySnapshot {
    pub(super) schema: u8,
    pub(super) link: StageLink,
    pub(super) floor: String,
    pub(super) plan: Uuid,
    pub(super) plan_proof: String,
    pub(super) topology: String,
    pub(super) original_proof: String,
    pub(super) added: Option<[i64; 4]>,
    pub(super) restore_customized: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) map_only: bool,
}

impl Recovery {
    pub(super) fn local_shortcut_controls(&self) -> bool {
        matches!(self.phase.as_str(), "native" | "recovery")
            && self
                .local_shortcut
                .is_some_and(|guard| guard.admitted.is_some() && guard.stopped.is_none())
    }

    pub(super) fn snapshot(&self) -> anyhow::Result<RecoverySnapshot> {
        Ok(RecoverySnapshot {
            schema: 1,
            link: self
                .coordinated
                .clone()
                .ok_or_else(|| anyhow::anyhow!("missing stage link"))?,
            floor: self.floor.to_string(),
            plan: self.plan,
            plan_proof: self
                .plan_proof
                .clone()
                .ok_or_else(|| anyhow::anyhow!("missing plan proof"))?,
            topology: self.topology.clone(),
            original_proof: snapshot_proof(&self.original)?,
            added: self.added,
            restore_customized: self.restore_customized,
            map_only: self.map_only,
        })
    }
}

pub(super) fn snapshot_proof(value: &impl Serialize) -> anyhow::Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(value)?)))
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StageIntent {
    pub(super) command_id: Uuid,
    pub(super) sent_at_secs: i64,
    pub(super) history_before: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct StageWitness {
    pub(super) intent_proof: String,
    pub(super) seen_at_secs: i64,
    pub(super) station_required: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RunProgress {
    pub(super) run_id: Uuid,
    pub(super) stages: Vec<(StageMode, u8)>,
    pub(super) intent: Option<StageIntent>,
    pub(super) completed: Vec<String>,
}

impl RunProgress {
    pub(super) fn begin(&mut self, intent: StageIntent) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.intent.is_none() && self.completed.len() < self.stages.len(),
            "previous stage is unresolved"
        );
        self.intent = Some(intent);
        Ok(())
    }

    pub(super) fn settle(&mut self, id: Uuid, proof: String) -> anyhow::Result<()> {
        let intent = self
            .intent
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("missing stage intent"))?;
        anyhow::ensure!(
            intent.command_id == id
                && !intent.history_before.contains(&proof)
                && !self.completed.contains(&proof)
                && self.completed.len() < self.stages.len(),
            "cleaning evidence does not match stage"
        );
        self.completed.push(proof);
        self.intent = None;
        Ok(())
    }

    pub(super) fn running(&self) -> Option<Value> {
        let (stage, total) = (self.completed.len(), self.stages.len());
        let kinds: Vec<_> = self.stages.iter().map(|(mode, _)| mode.key()).collect();
        let first = *kinds.first()?;
        let program = if kinds.iter().all(|kind| *kind == first) {
            Some(first)
        } else if kinds.is_sorted_by_key(|kind| *kind == "mop") && !kinds.contains(&"both") {
            Some("sweepThenMop")
        } else {
            None
        };
        (stage < total).then(|| json!({"stage": stage, "total": total, "program": program}))
    }

    pub(super) fn view(&self) -> Value {
        json!({"runId": self.run_id, "completedStages": self.completed.len(), "totalStages": self.stages.len(),
            "awaitingEvidence": self.intent.is_some()})
    }
}

pub(super) fn dir(data: &FsPath) -> PathBuf {
    data.join("command-receipts").join("exclusion-runs")
}

pub(super) fn path(data: &FsPath, device: Uuid) -> PathBuf {
    dir(data).join(format!("{device}.json"))
}

pub(crate) fn blocked(data: &FsPath, device: Uuid) -> bool {
    !matches!(fs::symlink_metadata(path(data, device)), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
}

pub(super) fn load(data: &FsPath, device: Uuid) -> anyhow::Result<Option<Recovery>> {
    match fs::read(path(data, device)) {
        Ok(bytes) if bytes.len() <= 256 * 1024 => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        _ => anyhow::bail!("invalid exclusion recovery record"),
    }
}

pub(super) fn publish_lock(app: &Bridge, device: Uuid) {
    let epoch = app.live.read().intact().epoch;
    app.update(epoch, |live| {
        if live.selected_device() == Some(device) {
            crate::exclusion_run::project_local_access(&app.data_dir, device, &mut live.snapshot);
        }
    });
}

pub(super) fn persist(app: &Bridge, device: Uuid, record: &Recovery) -> anyhow::Result<()> {
    let directory = dir(&app.data_dir);
    fs::create_dir_all(&directory)?;
    durable_json(&directory, &format!("{device}.json"), record)?;
    publish_lock(app, device);
    Ok(())
}

pub(crate) fn durable_json(
    directory: &FsPath,
    name: &str,
    value: &impl Serialize,
) -> anyhow::Result<()> {
    let draft = directory.join(format!("{}.pending", Uuid::new_v4()));
    let bytes = serde_json::to_vec(value)?;
    anyhow::ensure!(bytes.len() <= 256 * 1024, "exclusion record too large");
    let result = (|| -> std::io::Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&draft)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&draft, directory.join(name))
    })();
    if result.is_err() {
        let _ = fs::remove_file(draft);
    }
    Ok(result?)
}

pub(super) fn phase(
    app: &Bridge,
    device: Uuid,
    record: &mut Recovery,
    phase: &str,
) -> anyhow::Result<()> {
    record.phase = phase.into();
    record.updated = timestamp();
    record.retry_at = None;
    persist(app, device, record)
}

/// Every state of a temporary zone that a page can be told. The page refuses any other word, so the
/// names of the journal and of the receipts are translated here and never sent as they are.
pub(crate) const REPORTED_PHASES: [&str; 10] = [
    "idle",
    "preparing",
    "sweeping",
    "mopping",
    "native",
    "held",
    "restoring",
    "recovery",
    "completed",
    "interrupted",
];

fn reported(phase: &str) -> &str {
    match phase {
        "checkpoint" => "preparing",
        known if REPORTED_PHASES.contains(&known) => known,
        _ => "recovery",
    }
}

/// What the last receipt says once no journal is left. A peer writes `reconciled` when it found the
/// original map after another computer had closed the run.
pub(super) fn receipt_view(receipt: &Value) -> Value {
    let phase = match receipt["phase"].as_str() {
        Some("idle" | "restored" | "reconciled") => "idle",
        Some("cancelled" | "interrupted") => "interrupted",
        Some("completed") => "completed",
        _ => "recovery",
    };
    let mut view = json!({"phase": phase, "restriction": if phase == "recovery" { "unknown" } else { "inactive" },
        "levelOverrides": true, "shortcutRunOverrides": true, "shortcutSweepRoute": true});
    for field in ["floor", "plan", "progress"] {
        if let Some(value) = receipt.get(field) {
            view[field] = value.clone();
        }
    }
    view
}

pub(super) fn record_view(record: &Recovery, restriction: &str) -> Value {
    let phase = reported(&record.phase);
    let mut view = json!({"phase": phase, "floor": record.floor.to_string(), "plan": record.plan, "restriction": restriction, "levelOverrides": true, "shortcutRunOverrides": true, "shortcutSweepRoute": true});
    if let Some(progress) = &record.progress {
        view["progress"] = progress.view();
    }
    if let Some(dust) = record.dust_service {
        view["dustService"] = json!(dust);
    }
    view
}

pub(super) fn recovery_record(
    floor: i64,
    plan: Uuid,
    map: &Map,
    added: Option<[i64; 4]>,
) -> anyhow::Result<Recovery> {
    Ok(Recovery {
        floor,
        plan,
        topology: topology(map),
        original: group(map)?,
        added,
        phase: "preparing".into(),
        updated: timestamp(),
        restore_customized: false,
        writes_settled: false,
        retry_at: None,
        progress: None,
        coordinated: None,
        history_evidence: None,
        station_service_pending: false,
        shared_intent: false,
        intent_acknowledged: false,
        stage_witness: None,
        dust_service: None,
        plan_proof: None,
        map_only: false,
        release_after_cleaning: false,
        local_shortcut: None,
    })
}
