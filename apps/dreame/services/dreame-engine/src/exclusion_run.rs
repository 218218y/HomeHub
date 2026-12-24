//! A device-owned cleaning transaction. No browser timer, no map cloning, no
//! automatic resumption of motion after a restart. The recovery record precedes
//! the first map write and remains until the original restriction group is read back.
use crate::fault::Intact;
use crate::pass_presets::{StageMode, Target};
use crate::{
    Api, App, Bridge, commands, journal,
    living_kitchen::{self, PlanMode},
    maps, robot_context, timestamp,
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use dreame::{
    Robot, history,
    mapedit::{self, Edit},
};
use dreame_cloud::{ActionId, PropId, RawValue};
use dreame_map::{
    Map,
    edit::{self, EditCommand},
    model::Rect,
};
use dreame_model::{
    Command, Feature,
    enums::{AutoEmptyStatus, CleaningMode, VacuumStatus},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path as FsPath, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot, watch};
use uuid::Uuid;

mod authority;
pub(crate) use authority::*;
mod coordinated;
pub(crate) use coordinated::*;
mod direct;
pub(crate) use direct::*;
mod held_access;
pub(crate) use held_access::*;
mod live_stage;
pub(crate) use live_stage::*;
mod local;
pub(crate) use local::*;
mod map_restriction;
pub(crate) use map_restriction::*;
mod observation;
pub(crate) use observation::*;
mod preparation;
pub(crate) use preparation::*;
mod record;
pub(crate) use record::*;
mod refusal;
pub(crate) use refusal::*;
mod release;
pub(crate) use release::*;
mod stage_execution;
pub(crate) use stage_execution::*;
mod stages;
use stages::*;
mod stopping;
pub(crate) use stopping::*;

// Called by the device worker, not by the web page. After a restart or an
// uncertain write, wait for cloud propagation and recover only when idle.
pub(crate) fn recover_if_needed(app: &App, device: Uuid, epoch: u64, robot: &Arc<Robot>) {
    if !blocked(&app.data_dir, device) {
        return;
    }
    let Ok(gate) = app.commands.clone().try_lock_owned() else {
        return;
    };
    let Ok(Some(mut record)) = load(&app.data_dir, device) else {
        return;
    };
    if record.coordinated.is_some() {
        return;
    }
    if record.local_shortcut.is_some()
        && release::Activity::of(&app.live.read().intact().snapshot) != release::Activity::Quiet
    {
        return;
    }
    if !recovery_due(&record, timestamp()) {
        return;
    }
    let app = app.clone();
    let robot = robot.clone();
    tokio::spawn(async move {
        let _gate = gate;
        if app.live.read().intact().epoch != epoch {
            return;
        }
        let stop = app.stop.subscribe();
        let expedited = record.retry_at.is_some();
        if tokio::time::timeout(
            Duration::from_secs(280),
            restore(&app, device, &robot, &mut record, "interrupted", &stop),
        )
        .await
        .is_ok_and(|r| r.is_ok())
        {
            return;
        }
        // Read-only failures after a verified Stop can retry promptly. Once
        // restoration attempted a write, preserve the propagation grace period.
        record.phase = "recovery".into();
        record.updated = timestamp();
        record.retry_at =
            (expedited && record.writes_settled).then(|| record.updated.saturating_add(5_000));
        let _ = persist(&app, device, &record);
    });
}

fn recovery_due(record: &Recovery, now: u64) -> bool {
    record.phase != "held"
        && now
            >= record
                .retry_at
                .filter(|_| record.writes_settled)
                .unwrap_or_else(|| record.updated.saturating_add(60_000))
}

#[cfg(test)]
mod tests;
