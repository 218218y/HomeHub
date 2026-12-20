//! Reading, classifying and writing the temporary restricted zone on the robot's saved map.

use super::*;

pub(super) fn group(map: &Map) -> anyhow::Result<Value> {
    Ok(edit::restrictions(map)?.value()["vw"].clone())
}
pub(super) fn topology(map: &Map) -> String {
    let mut base = map.clone();
    base.restrictions.no_go.clear();
    base.stored_vw = None;
    maps::map_revision(&base)
}
pub(crate) fn signature(map: &Map) -> anyhow::Result<String> {
    Ok(Uuid::new_v5(
        &Uuid::NAMESPACE_OID,
        serde_json::to_string(&(topology(map), group(map)?))?.as_bytes(),
    )
    .to_string())
}

// Only the one newly added rectangle may differ. Never overwrite concurrent
// map edits, even when the added rectangle itself is still present.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Position {
    Original,
    Temporary,
    Conflict,
}
pub(super) fn classify(actual: &Value, original: &Value, added: Option<[i64; 4]>) -> Position {
    if actual == original {
        return Position::Original;
    }
    if added.and_then(|quad| without_added(actual, quad)).as_ref() == Some(original) {
        Position::Temporary
    } else {
        Position::Conflict
    }
}

pub(super) fn without_added(actual: &Value, quad: [i64; 4]) -> Option<Value> {
    let mut copy = actual.clone();
    let rects = copy.get_mut("rect")?.as_array_mut()?;
    let matches: Vec<_> = rects
        .iter()
        .enumerate()
        .filter(|(_, r)| {
            r.as_array().is_some_and(|v| {
                v.len() >= 4 && v[..4].iter().zip(quad).all(|(n, q)| n.as_i64() == Some(q))
            })
        })
        .map(|(i, _)| i)
        .collect();
    if matches.len() != 1 {
        return None;
    }
    rects.remove(matches[0]);
    Some(copy)
}

pub(super) fn classify_snapshot(
    actual: &Value,
    original_proof: &str,
    added: Option<[i64; 4]>,
) -> anyhow::Result<Position> {
    if snapshot_proof(actual)? == original_proof {
        return Ok(Position::Original);
    }
    if let Some(candidate) = added.and_then(|quad| without_added(actual, quad))
        && snapshot_proof(&candidate)? == original_proof
    {
        return Ok(Position::Temporary);
    }
    Ok(Position::Conflict)
}

pub(super) fn recovery_position(
    map: &Map,
    floor: i64,
    snapshot: &RecoverySnapshot,
) -> anyhow::Result<Position> {
    anyhow::ensure!(
        i64::from(map.map_id) == floor,
        "Dreame recovery floor changed"
    );
    // Cleaning can refresh the occupancy grid. The exact recorded rectangle
    // and original restriction digest identify the edit on the verified floor.
    // Requiring an unchanged grid here can strand an otherwise provable edit.
    classify_snapshot(&group(map)?, &snapshot.original_proof, snapshot.added)
}
pub(super) async fn current(robot: &Robot, floor: i64) -> anyhow::Result<Map> {
    let (map, live) = tokio::time::timeout(
        Duration::from_secs(10),
        maps::read_active_current(robot, floor),
    )
    .await??;
    anyhow::ensure!(
        live.as_ref()
            .and_then(|frame| frame.trailer.vw.as_ref())
            .is_none_or(|v| map.stored_vw.as_ref() == Some(v)),
        "live restrictions differ from saved map"
    );
    Ok(map)
}
pub(super) async fn observe(robot: &Robot, record: &Recovery) -> anyhow::Result<(Map, Position)> {
    let map = current(robot, record.floor).await?;
    // After a held zone or a completed/aborted stage, the occupancy grid can
    // legitimately change. The verified floor and exact restriction group
    // still identify the one edit to recover. Before dispatch keep the stricter
    // topology check so room and zone targets cannot change during preparation.
    let restoring = matches!(record.phase.as_str(), "held" | "restoring" | "recovery")
        && record.added.is_some();
    let position = if restoring || topology(&map) == record.topology {
        classify(&group(&map)?, &record.original, record.added)
    } else {
        Position::Conflict
    };
    Ok((map, position))
}
pub(super) async fn write_group(robot: &Robot, group: Value) -> anyhow::Result<()> {
    let payload = EditCommand(json!({"vw": group}));
    let command = Command::Action {
        id: ActionId::new(6, 2),
        input: vec![payload.action_in()],
    };
    let code = tokio::time::timeout(
        Duration::from_secs(10),
        commands::send_once(robot, &command),
    )
    .await??;
    anyhow::ensure!(code == Some(0), "map write not acknowledged");
    Ok(())
}
pub(super) async fn wait_position(
    robot: &Robot,
    record: &Recovery,
    wanted: Position,
    stop: &watch::Receiver<u64>,
) -> anyhow::Result<Map> {
    for _ in 0..20 {
        stopped(stop)?;
        if let Ok(Ok((map, actual))) = interruptible_read(
            stop,
            tokio::time::timeout(Duration::from_secs(10), observe(robot, record)),
        )
        .await?
        {
            if actual == wanted {
                return Ok(map);
            }
            anyhow::ensure!(
                actual != Position::Conflict,
                "map changed outside the shortcut"
            );
        }
        let mut signal = stop.clone();
        tokio::select! { _ = signal.changed() => anyhow::bail!("shortcut cancelled"), _ = tokio::time::sleep(Duration::from_secs(3)) => {} }
    }
    anyhow::bail!("map update not verified")
}
