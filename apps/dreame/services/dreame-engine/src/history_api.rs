use crate::fault::Intact;
use crate::{Api, App, maps, robot_context};
use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use dreame::history;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::time::Duration;
use uuid::Uuid;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HandoffHistory {
    version: u8,
    device_proof: String,
    sample_proof: String,
    missing_event_ids: usize,
    unusable_event_ids: usize,
    start_events: Option<usize>,
    start_events_with_id: Option<usize>,
    records: Vec<EndRecord>,
}

#[derive(PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct EndRecord {
    event_proof: String,
    started: Option<i64>,
    minutes: Option<i64>,
    area: Option<i64>,
    status_code: Option<i64>,
    mop_marker: Option<i64>,
    outcome: &'static str,
}

pub(super) async fn handoff_history(
    State(app): State<App>,
    headers: HeaderMap,
) -> Api<HandoffHistory> {
    // The gateway allows neither this route nor the diagnostic header.
    let challenge = headers
        .get("x-homehub-history-challenge")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| Uuid::parse_str(value).ok())
        .filter(|id| id.get_version_num() == 4)
        .ok_or(StatusCode::BAD_REQUEST)?;
    let (robot, epoch) = robot_context(&app)?;
    let cloud = robot.cloud_link();
    let did = &cloud.device.did;
    let timeout = Duration::from_secs(10);
    let since = (crate::timestamp() / 1000) as i64 - 90 * 24 * 3600;
    // These are history reads. An optional record of the start event tells us
    // about availability in the cloud, without assuming a link to the end event.
    let (ends, starts) = tokio::join!(
        tokio::time::timeout(timeout, cloud.client.event_history(did, 4, 1, since, 40)),
        tokio::time::timeout(timeout, cloud.client.event_history(did, 2, 3, since, 40)),
    );
    let ends = ends
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let starts = starts.ok().and_then(Result::ok);
    if app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    Ok(Json(handoff_report(
        challenge,
        did,
        &ends,
        starts.as_deref(),
    )))
}

fn event_id(entry: &Value) -> Option<Cow<'_, str>> {
    match entry.get("id")? {
        Value::String(id)
            if !id.is_empty()
                && id.len() <= 32
                && !id.starts_with('0')
                && id.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            Some(Cow::Borrowed(id))
        }
        Value::Number(id) => id
            .as_u64()
            .filter(|id| *id != 0)
            .map(|id| Cow::Owned(id.to_string())),
        _ => None,
    }
}

fn history_proof(label: &[u8], challenge: Uuid, did: &str, data: &[u8]) -> String {
    let mut hash = Sha256::new();
    hash.update(b"homehub-dreame-handoff-history-v1\0");
    hash.update(label);
    hash.update(challenge.as_bytes());
    hash.update((did.len() as u64).to_be_bytes());
    hash.update(did);
    hash.update(data);
    format!("{:x}", hash.finalize())
}

pub(crate) fn device_proof(robot: &dreame::Robot, run: Uuid) -> String {
    history_proof(b"device", run, &robot.cloud_link().device.did, b"")
}

pub(crate) async fn completion_proofs(
    robot: &dreame::Robot,
    run: Uuid,
    matches: impl Fn(&history::Job) -> bool,
) -> anyhow::Result<Vec<String>> {
    let cloud = robot.cloud_link();
    let did = &cloud.device.did;
    let since = (crate::timestamp() / 1000) as i64 - 90 * 24 * 3600;
    let entries = tokio::time::timeout(
        Duration::from_secs(10),
        cloud.client.event_history(did, 4, 1, since, 40),
    )
    .await??;
    let report = handoff_report(run, did, &entries, None);
    Ok(report
        .records
        .into_iter()
        .filter(|record| record.outcome == "completed")
        .filter(|record| {
            entries.iter().any(|entry| {
                event_id(entry).is_some_and(|id| {
                    history_proof(b"end", run, did, id.as_bytes()) == record.event_proof
                }) && history::job_from_entry(entry).is_ok_and(|job| matches(&job))
            })
        })
        .map(|record| record.event_proof)
        .collect())
}

/// Read one complete history sample. An undecodable entry can hide a competing
/// job, so it makes this sample unsuitable for recovery.
pub(crate) async fn recovery_completion_proof(
    robot: &dreame::Robot,
    run: Uuid,
    choose: impl FnOnce(&[history::Job]) -> Option<usize>,
) -> anyhow::Result<Option<String>> {
    let cloud = robot.cloud_link();
    let did = &cloud.device.did;
    let since = (crate::timestamp() / 1000) as i64 - 90 * 24 * 3600;
    let entries = tokio::time::timeout(
        Duration::from_secs(10),
        cloud.client.event_history(did, 4, 1, since, 21),
    )
    .await??;
    let jobs = entries
        .iter()
        .map(history::job_from_entry)
        .collect::<Result<Vec<_>, _>>()?;
    let Some(index) = choose(&jobs) else {
        return Ok(None);
    };
    let Some(id) = entries.get(index).and_then(event_id) else {
        return Ok(None);
    };
    if entries
        .iter()
        .filter(|entry| event_id(entry).as_ref() == Some(&id))
        .count()
        != 1
    {
        return Ok(None);
    }
    Ok(Some(history_proof(b"end", run, did, id.as_bytes())))
}

fn handoff_report(
    challenge: Uuid,
    did: &str,
    ends: &[Value],
    starts: Option<&[Value]>,
) -> HandoffHistory {
    let mut evidence = BTreeMap::new();
    let mut missing_event_ids = 0;
    for entry in ends {
        let Some(id) = event_id(entry) else {
            missing_event_ids += 1;
            continue;
        };
        let event_proof = history_proof(b"end", challenge, did, id.as_bytes());
        let record = history::job_from_entry(entry).ok().map(|job| EndRecord {
            event_proof: event_proof.clone(),
            // Stored time is useful for display but says nothing about when
            // this physical job started.
            started: job.record.start_time.filter(|time| *time > 0),
            minutes: job.record.cleaning_time_min,
            area: job.record.cleaned_area_m2,
            status_code: job.record.status.map(|status| status.code()),
            mop_marker: job
                .record
                .properties
                .as_ref()
                .and_then(|props| props.mop_clean),
            outcome: history::outcome(&job.record),
        });
        evidence
            .entry(event_proof)
            .and_modify(|previous| {
                if *previous != record {
                    *previous = None;
                }
            })
            .or_insert(record);
    }
    let unique_ids = evidence.len();
    let records: Vec<_> = evidence.into_values().flatten().collect();
    #[expect(clippy::expect_used, reason = "the records hold only plain values")]
    let sample =
        serde_json::to_vec(&records).expect("history report contains serializable primitives");
    HandoffHistory {
        version: 1,
        device_proof: history_proof(b"device", challenge, did, b""),
        sample_proof: history_proof(b"sample", challenge, did, &sample),
        missing_event_ids,
        unusable_event_ids: unique_ids - records.len(),
        start_events: starts.map(<[_]>::len),
        start_events_with_id: starts.map(|entries| {
            entries
                .iter()
                .filter(|entry| event_id(entry).is_some())
                .count()
        }),
        records,
    }
}

pub(super) async fn get_cleaning_totals(State(app): State<App>) -> Api<Value> {
    use dreame_cloud::PropId;

    let (robot, epoch) = robot_context(&app)?;
    let status = tokio::time::timeout(
        Duration::from_secs(8),
        crate::commands::fresh(
            &robot,
            &[PropId::new(12, 2), PropId::new(12, 3), PropId::new(12, 4)],
        ),
    )
    .await
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
    .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    let totals = status.totals;
    let count = |value: Option<i64>| value.filter(|n| (0..=i64::from(u32::MAX)).contains(n));
    Ok(Json(json!({
        "minutes": count(totals.cleaning_time_min),
        "jobs": count(totals.cleaning_count),
        "area": count(totals.cleaned_area_m2),
    })))
}

pub(super) async fn get_history(State(app): State<App>) -> Api<Vec<Value>> {
    let (robot, epoch) = {
        let live = app.live.read().intact();
        (live.robot.clone().ok_or(StatusCode::CONFLICT)?, live.epoch)
    };
    let jobs = tokio::time::timeout(
        Duration::from_secs(10),
        history::jobs(robot.cloud_link(), 40),
    )
    .await
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
    .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let mut live = app.live.write().intact();
    if live.epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    let mut latest = HashMap::new();
    let records = jobs.into_iter().map(|job| {
        let id = live.history.iter().find(|(id, other)| !latest.contains_key(*id) && *other == &job)
            .map_or_else(Uuid::new_v4, |(id, _)| *id);
        let outcome = match history::outcome(&job.record) {
            "completed" => "complete",
            "failed" => "error",
            _ => "interrupted",
        };
        let record = json!({ "id": id, "started": job.started(), "minutes": job.record.cleaning_time_min,
            "area": job.record.cleaned_area_m2, "outcome": outcome });
        latest.insert(id, job);
        record
    }).collect();
    // Keep an older list usable in another open tab when a new job finishes.
    if live.history.len() + latest.len() > 160 {
        live.history.retain(|id, _| latest.contains_key(id));
    }
    live.history.extend(latest);
    Ok(Json(records))
}

pub(super) async fn get_history_map(State(app): State<App>, Path(id): Path<Uuid>) -> Api<Value> {
    let (robot, job, epoch) = {
        let live = app.live.read().intact();
        (
            live.robot.clone().ok_or(StatusCode::CONFLICT)?,
            live.history
                .get(&id)
                .cloned()
                .ok_or(StatusCode::NOT_FOUND)?,
            live.epoch,
        )
    };
    let name = job.started().map(history::utc).unwrap_or_default();
    let map = maps::historical_map(&robot, &job)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if app.live.read().intact().epoch != epoch {
        return Err(StatusCode::CONFLICT);
    }
    Ok(Json(map.map_or(Value::Null, |map| {
        let path = maps::path_svg(&map.path);
        let coverage = maps::coverage(&map.path);
        let floor = maps::Floor {
            furniture_layer: false,
            id: i64::from(map.map_id),
            name,
            map,
        };
        json!({ "map": maps::geometry(floor), "path": path, "coverage": coverage })
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn end(id: Value, result: i32, started: Option<i64>) -> Value {
        let mut arguments = vec![
            json!({ "piid": 1, "value": 18 }),
            json!({ "piid": 13, "value": result }),
        ];
        if let Some(started) = started {
            arguments.push(json!({ "piid": 8, "value": started }));
        }
        json!({ "id": id, "history": Value::Array(arguments).to_string(), "createTime": 1_794_941_500_000_i64 })
    }

    #[test]
    fn handoff_history_matches_across_sessions_without_exporting_vendor_ids() {
        let challenge = Uuid::new_v4();
        let device = "private-vendor-device";
        // Both representations of the cloud ID are exact, even above the JS
        // maximum safe integer. Record order does not affect the report proof.
        let first = end(json!("9207199254740993123"), 1, Some(1_794_940_000));
        let second = end(json!(9207199254740993124_u64), 1, Some(1_794_940_000));
        let alternate = end(json!(9207199254740993123_u64), 1, Some(1_794_940_000));
        let pc1 = handoff_report(challenge, device, &[first.clone(), second.clone()], None);
        let pc2 = handoff_report(challenge, device, &[second.clone(), alternate], Some(&[]));
        assert_eq!(pc1.device_proof, pc2.device_proof);
        assert_eq!(pc1.sample_proof, pc2.sample_proof);
        assert_eq!(pc1.records.len(), 2);
        assert_ne!(pc1.records[0].event_proof, pc1.records[1].event_proof);
        assert_eq!(pc2.start_events, Some(0));
        assert_eq!(pc1.start_events, None);
        let encoded = serde_json::to_string(&pc1).unwrap();
        assert!(!encoded.contains(device));
        assert!(!encoded.contains("9207199254740993123"));
        let other_device = handoff_report(
            challenge,
            "another-device",
            std::slice::from_ref(&first),
            None,
        );
        let other_challenge = handoff_report(Uuid::new_v4(), device, &[first, second], None);
        assert_ne!(pc1.device_proof, other_device.device_proof);
        assert_ne!(pc1.sample_proof, other_challenge.sample_proof);
    }

    #[test]
    fn handoff_history_excludes_conflicting_records_and_preserves_non_success() {
        let complete = end(json!("40"), 1, Some(1_794_940_000));
        let interrupted = end(json!("40"), 3, Some(1_794_940_000));
        let manual_end = end(json!("41"), 2, None);
        let report = handoff_report(
            Uuid::new_v4(),
            "device",
            &[
                complete.clone(),
                interrupted,
                complete,
                manual_end.clone(),
                manual_end,
                json!({ "id": "42", "history": "invalid" }),
                end(Value::Null, 1, None),
            ],
            Some(&[json!({ "id": "80" }), json!({ "createTime": 12 })]),
        );
        assert_eq!(report.missing_event_ids, 1);
        assert_eq!(report.unusable_event_ids, 2);
        assert_eq!(report.records.len(), 1);
        assert_ne!(report.records[0].outcome, "completed");
        assert_eq!(report.records[0].started, None);
        assert_eq!(report.start_events, Some(2));
        assert_eq!(report.start_events_with_id, Some(1));
    }
}
