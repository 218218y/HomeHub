use super::{Deserialize, Edit, Frame, Line, Map, Rect, Value, VerifyEdit, mapedit};
use dreame_map::{edit, model::CarpetShape};
use std::hash::{DefaultHasher, Hash, Hasher};
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Layer {
    SavedCarpet,
    IgnoredCarpet,
    Thresholds,
    ImpassableThresholds,
    Ramps,
}
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum LayerChange {
    Add {
        layer: Layer,
        points: [f64; 4],
        angle: Option<i64>,
    },
    Remove {
        layer: Layer,
        index: usize,
    },
}

pub(crate) fn layer_revision(map: &Map) -> String {
    let mut hash = DefaultHasher::new();
    serde_json::to_string(&(&map.stored_vw, &map.stored_vws))
        .ok()
        .hash(&mut hash);
    super::super::overlay_revision(map).hash(&mut hash);
    format!("{:016x}", hash.finish())
}

fn current(map: &Map, carpets: bool) -> anyhow::Result<Value> {
    let state = if carpets {
        edit::carpets(map)?
    } else {
        edit::thresholds(map)?
    };
    Ok(state.value().clone())
}
pub(super) fn matches(map: &Map, frame: &Frame, carpets: bool, expected: &Value) -> bool {
    let present = if carpets {
        frame
            .trailer
            .vw
            .as_ref()
            .is_some_and(|v| v.addcpt.is_some() || v.nocpt.is_some())
    } else {
        frame.trailer.vws.is_some()
    };
    present && current(map, carpets).is_ok_and(|value| value == *expected)
}
impl LayerChange {
    pub(super) fn prepare(
        &self,
        map: &Map,
        live: Option<&Frame>,
        revision: &str,
    ) -> anyhow::Result<(Value, VerifyEdit)> {
        anyhow::ensure!(revision == layer_revision(map), "layer changed");
        let layer = match *self {
            Self::Add { layer, .. } | Self::Remove { layer, .. } => layer,
        };
        let carpets = matches!(layer, Layer::SavedCarpet | Layer::IgnoredCarpet);
        if carpets {
            anyhow::ensure!(
                live.and_then(|f| f.trailer.vw.as_ref())
                    .is_none_or(|vw| Some(vw) == map.stored_vw.as_ref()),
                "live carpets changed"
            );
            if let Some(vw) = &map.stored_vw {
                anyhow::ensure!(
                    vw.nocpt
                        .iter()
                        .flatten()
                        .all(|q| q.rest.is_empty() && !q.float_coords)
                        && vw
                            .addcpt
                            .iter()
                            .flatten()
                            .all(|c| matches!(c.ellipse, 0 | 1)),
                    "unsupported carpet data"
                );
            }
        } else {
            anyhow::ensure!(
                live.and_then(|f| f.trailer.vws.as_ref())
                    .is_none_or(|v| Some(v) == map.stored_vws.as_ref()),
                "live thresholds changed"
            );
            anyhow::ensure!(
                map.stored_vws
                    .as_ref()
                    .and_then(|v| v.ramp.as_ref())
                    .is_none_or(|rows| rows.iter().all(|row| row.len() >= 5)),
                "unknown ramp data"
            );
        }
        let before = current(map, carpets)?;
        let op = match *self {
            Self::Remove { index, .. } => match layer {
                Layer::SavedCarpet => Edit::RemoveCarpet(
                    map.carpet_areas
                        .iter()
                        .enumerate()
                        .filter(|(_, c)| matches!(c.shape, CarpetShape::Rect(_)))
                        .nth(index)
                        .ok_or_else(|| anyhow::anyhow!("carpet missing"))?
                        .0,
                ),
                Layer::IgnoredCarpet => Edit::RemoveIgnoredCarpet(index),
                Layer::Thresholds => Edit::RemoveThreshold(index),
                Layer::ImpassableThresholds => Edit::RemoveImpassableThreshold(index),
                Layer::Ramps => Edit::RemoveRamp(index),
            },
            Self::Add { points, angle, .. } => {
                let [x, y, x1, y1] = points;
                anyhow::ensure!(
                    points.iter().all(|v| v.is_finite())
                        && (angle.is_some() == matches!(layer, Layer::Ramps)),
                    "invalid shape"
                );
                if matches!(layer, Layer::Thresholds | Layer::ImpassableThresholds) {
                    let line = Line::new(x, y, x1, y1);
                    let q = line.to_quad();
                    anyhow::ensure!(
                        line.length() >= 100.
                            && map.bounds().contains(line.a)
                            && map.bounds().contains(line.b)
                            && !map
                                .restrictions
                                .thresholds
                                .iter()
                                .chain(&map.restrictions.impassable_thresholds)
                                .any(
                                    |l| l.to_quad() == q || l.to_quad() == [q[2], q[3], q[0], q[1]]
                                ),
                        "invalid or duplicate threshold"
                    );
                    if layer == Layer::Thresholds {
                        Edit::AddThreshold(line)
                    } else {
                        Edit::AddImpassableThreshold(line)
                    }
                } else {
                    let rect = Rect::new(x, y, x1, y1);
                    anyhow::ensure!(
                        rect.width() >= 100.
                            && rect.height() >= 100.
                            && map.bounds().contains_rect(&rect)
                            && map
                                .room_at(super::Point::new((x + x1) / 2., (y + y1) / 2.))
                                .is_some(),
                        "invalid area"
                    );
                    if carpets {
                        let q = map.snap_to_cells(&rect).to_quad();
                        anyhow::ensure!(
                            !map.carpet_areas.iter().any(|c| c.shape.to_quad() == q)
                                && !map.ignored_carpet.iter().any(|r| r.to_quad() == q),
                            "duplicate carpet"
                        );
                        if layer == Layer::SavedCarpet {
                            Edit::AddCarpet(rect)
                        } else {
                            Edit::AddIgnoredCarpet(rect)
                        }
                    } else {
                        let angle = angle.ok_or_else(|| anyhow::anyhow!("missing angle"))?;
                        anyhow::ensure!(
                            matches!(angle, 0 | 90 | 180 | 270)
                                && !map
                                    .restrictions
                                    .ramps
                                    .iter()
                                    .any(|r| r.rect.to_quad() == rect.to_quad()),
                            "invalid ramp"
                        );
                        Edit::AddRamp(rect, angle)
                    }
                }
            }
        };
        let payload = mapedit::build(map, &op)?;
        anyhow::ensure!(*payload.value() != before, "unchanged layer");
        Ok((
            payload.action_in(),
            VerifyEdit::Layer {
                carpets,
                expected: payload.value().clone(),
            },
        ))
    }
}
