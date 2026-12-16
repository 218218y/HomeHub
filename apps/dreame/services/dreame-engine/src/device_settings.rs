use dreame::Setting;
use dreame_cloud::{PropId, RawValue};
use dreame_model::codec::ai_obstacle::{AiFlags, AiObstacle};
use dreame_model::codec::{
    HhMm,
    dnd::{DND_ENABLED, DND_END, DND_START, DND_TASK, decode_tasks},
    off_peak::OffPeakCharging,
};
use dreame_model::{
    Command, Status,
    codec::auto_switch::{AutoSwitchSettings, keys},
    enums::{CarpetSensitivity, CleaningMode},
};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum DeviceSetting {
    Volume {
        value: u8,
    },
    OffPeakCharging {
        value: ChargingWindow,
    },
    DndTaskWindow {
        value: ChargingWindow,
    },
    DndTaskEdit {
        value: DndTaskEdit,
    },
    DndTaskAdd {
        value: DndTaskAdd,
    },
    DndTaskDelete {
        value: DndTaskDelete,
    },
    DndEnabled {
        value: bool,
    },
    DndDisableResumeCleaning {
        value: bool,
    },
    DndDisableAutoEmpty {
        value: bool,
    },
    DndReduceVolume {
        value: bool,
    },
    DndStart {
        #[serde(deserialize_with = "canonical_clock")]
        value: HhMm,
    },
    DndEnd {
        #[serde(deserialize_with = "canonical_clock")]
        value: HhMm,
    },
    ChildLock {
        value: bool,
    },
    CarpetBoost {
        value: bool,
    },
    CleanCarpetsFirst {
        value: bool,
    },
    SideBrushCarpetRotate {
        value: bool,
    },
    CarpetStrategy {
        value: CarpetStrategy,
    },
    AutoMountMop {
        value: bool,
    },
    AutoAddDetergent {
        value: bool,
    },
    MoppingWithDetergent {
        value: bool,
    },
    CarpetSensitivity {
        value: CarpetSensitivityLevel,
    },
    ResumeCleaning {
        value: bool,
    },
    CustomizedCleaning {
        value: bool,
    },
    SelfClean {
        value: bool,
    },
    SmartMopWashing {
        value: bool,
    },
    SilentDrying {
        value: bool,
    },
    DryingTime {
        value: u8,
    },
    MopPressure {
        value: MopPressure,
    },
    MopTemperature {
        value: MopTemperature,
    },
    BatteryChargeLimit {
        value: u8,
    },
    WaterTemperature {
        value: WaterTemperature,
    },
    MopWashLevel {
        value: MopWashLevel,
    },
    HotWashing {
        value: bool,
    },
    UltraCleanMode {
        value: bool,
    },
    StainAvoidance {
        value: bool,
    },
    AutoEmptyFrequency {
        value: u8,
    },
    AutoDry {
        value: bool,
    },
    MopExtend {
        value: bool,
    },
    SideReach {
        value: bool,
    },
    CollisionAvoidance {
        value: bool,
    },
    FloorDirection {
        value: bool,
    },
    IntensiveCarpet {
        value: bool,
    },
    GapCleaning {
        value: bool,
    },
    MopUnderFurniture {
        value: bool,
    },
    SmartDrying {
        value: bool,
    },
    FillLight {
        value: bool,
    },
    PetFocusedCleaning {
        value: bool,
    },
    MopExtendFrequency {
        value: MopExtendFrequency,
    },
    MopPadSwing {
        value: MopPadSwing,
    },
    AutoRecleaning {
        value: SecondCleaning,
    },
    AutoRewashing {
        value: SecondCleaning,
    },
}

pub(crate) const OFF_PEAK_CHARGING: PropId = PropId::new(3, 3);

/// A daily wall-clock window in the robot's local time. No host timezone conversion.
#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ChargingWindow {
    pub enabled: bool,
    #[serde(deserialize_with = "canonical_clock")]
    pub start: HhMm,
    #[serde(deserialize_with = "canonical_clock")]
    pub end: HhMm,
}

fn canonical_clock<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<HhMm, D::Error> {
    let text = String::deserialize(deserializer)?;
    let clock = HhMm::parse(&text).map_err(serde::de::Error::custom)?;
    if clock.to_string() != text {
        return Err(serde::de::Error::custom("expected HH:MM"));
    }
    Ok(clock)
}

pub(crate) fn off_peak_charging(status: &Status) -> Option<OffPeakCharging> {
    OffPeakCharging::decode(status.raw.get(&OFF_PEAK_CHARGING)?).ok()
}

impl ChargingWindow {
    fn from_report(report: OffPeakCharging) -> Self {
        Self {
            enabled: report.enable,
            start: report.start,
            end: report.end,
        }
    }

    fn write(self, status: &Status) -> anyhow::Result<OffPeakCharging> {
        anyhow::ensure!(
            !self.enabled || self.start != self.end,
            "charging window must not be empty"
        );
        let mut current = off_peak_charging(status)
            .ok_or_else(|| anyhow::anyhow!("off-peak charging unavailable"))?;
        current.enable = self.enabled;
        current.start = self.start;
        current.end = self.end;
        // Retain all unknown firmware fields from the fresh observation.
        Ok(current)
    }
}

// DND is either a legacy three-property window or a task-list property.
// A usable task list has priority, including empty and weekly lists. A
// successful read of 5:4 alone is not proof of that protocol: some firmware
// reports an undecodable value alongside a complete, usable 5:1–5:3 window.
// Never reconstruct a list from legacy fields or write an invalid list.
const DND_WINDOW_PROPERTIES: &[PropId] = &[DND_ENABLED, DND_START, DND_END, DND_TASK];
const DND_DISABLE_RESUME: PropId = PropId::new(28, 14);
const DND_DISABLE_EMPTY: PropId = PropId::new(28, 15);
const DND_REDUCE_VOLUME: PropId = PropId::new(28, 16);
const DND_POLICY_PROPERTIES: &[PropId] =
    &[DND_DISABLE_RESUME, DND_DISABLE_EMPTY, DND_REDUCE_VOLUME];
pub(crate) const DND_SETTINGS: &[PropId] = &[
    DND_ENABLED,
    DND_START,
    DND_END,
    DND_TASK,
    DND_DISABLE_RESUME,
    DND_DISABLE_EMPTY,
    DND_REDUCE_VOLUME,
];

fn dnd_policy(status: &Status, id: PropId) -> Option<bool> {
    let enabled = if let Some((_, tasks)) = editable_dnd_list(status) {
        tasks
            .iter()
            .any(|task| task.enabled && task.start != task.end)
            && tasks
                .iter()
                .all(|task| !task.enabled || task.start != task.end)
    } else {
        let window = legacy_dnd(status)?;
        window.enabled && window.start != window.end
    };
    if !enabled {
        return None;
    }
    reported_switch(status, id)
}

fn decoded_dnd_list(raw: &RawValue) -> Option<(Value, Vec<dreame_model::codec::dnd::DndTask>)> {
    // Tasshack treats an explicitly reported empty string as an empty task
    // list. Missing observations, nulls, whitespace and malformed lists do
    // not grant support. Preserve the full original JSON for revision/proof.
    if matches!(raw, RawValue::Str(text) if text.is_empty()) {
        return Some((json!([]), Vec::new()));
    }
    let tasks = decode_tasks(raw).ok()?;
    let list = match raw {
        RawValue::Str(text) => serde_json::from_str(text).ok()?,
        RawValue::Json(value) => value.clone(),
        _ => return None,
    };
    Some((list, tasks))
}

pub(crate) fn dnd_task_json(raw: &RawValue) -> Option<Value> {
    decoded_dnd_list(raw).map(|(list, _)| list)
}

fn daily_task(status: &Status) -> Option<(ChargingWindow, Value)> {
    let (list, tasks) = editable_dnd_list(status)?;
    let window = match tasks.as_slice() {
        // Upstream initializes an empty list with one daily task (id 1).
        [] => ChargingWindow {
            enabled: false,
            start: HhMm::new(22, 0).ok()?,
            end: HhMm::new(8, 0).ok()?,
        },
        [task] if task.weekdays == 127 && (1..=i64::from(u32::MAX)).contains(&task.id) => {
            ChargingWindow {
                enabled: task.enabled,
                start: task.start,
                end: task.end,
            }
        }
        _ => return None,
    };
    Some((window, list))
}

fn legacy_dnd(status: &Status) -> Option<ChargingWindow> {
    if editable_dnd_list(status).is_some() {
        return None;
    }
    Some(ChargingWindow {
        enabled: reported_switch(status, DND_ENABLED)?,
        start: HhMm::decode(status.raw.get(&DND_START)?).ok()?,
        end: HhMm::decode(status.raw.get(&DND_END)?).ok()?,
    })
}

fn dnd_schedule(status: &Status) -> Option<Value> {
    let (source, window) = if editable_dnd_list(status).is_some() {
        ("task", daily_task(status)?.0)
    } else {
        ("legacy", legacy_dnd(status)?)
    };
    Some(json!({"source":source, "enabled":window.enabled, "start":window.start, "end":window.end}))
}

pub(crate) fn known_task_dnd(robot: &dreame::Robot) -> bool {
    robot.has(dreame_model::Feature::DndTask) == Some(true)
        || robot
            .capabilities()
            .is_some_and(|caps| caps.present(DND_TASK))
}

#[derive(Clone, Copy)]
enum DndChange {
    Enabled(bool),
    Start(HhMm),
    End(HhMm),
}

impl DndChange {
    fn property(self) -> PropId {
        match self {
            Self::Enabled(_) => DND_ENABLED,
            Self::Start(_) => DND_START,
            Self::End(_) => DND_END,
        }
    }
    fn command(self, status: &Status) -> anyhow::Result<Command> {
        let mut current =
            legacy_dnd(status).ok_or_else(|| anyhow::anyhow!("legacy DND unavailable"))?;
        let value = match self {
            Self::Enabled(value) => {
                current.enabled = value;
                match status.raw.get(&DND_ENABLED) {
                    Some(RawValue::Bool(_)) => RawValue::Bool(value),
                    Some(RawValue::Int(_)) => RawValue::Int(i64::from(value)),
                    _ => anyhow::bail!("DND switch type unavailable"),
                }
            }
            Self::Start(value) => {
                current.start = value;
                RawValue::Str(value.to_string())
            }
            Self::End(value) => {
                current.end = value;
                RawValue::Str(value.to_string())
            }
        };
        anyhow::ensure!(
            !current.enabled || current.start != current.end,
            "DND window must not be empty"
        );
        Ok(Command::write(self.property(), value))
    }
}

// Existing multi-window/weekly schedules can be edited by stable task ID.
// Do not infer the weekday bit order. New tasks use the established daily mask.
// The revision covers the full raw list, including unknown firmware fields.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DndTaskEdit {
    pub id: u32,
    pub revision: uuid::Uuid,
    pub window: ChargingWindow,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DndTaskAdd {
    pub revision: uuid::Uuid,
    pub window: ChargingWindow,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DndTaskDelete {
    pub id: u32,
    pub revision: uuid::Uuid,
}

// Local payload sanity limit, not a claim about the robot's maximum task count.
const DND_LIST_LIMIT: usize = 128;

fn editable_dnd_list(status: &Status) -> Option<(Value, Vec<dreame_model::codec::dnd::DndTask>)> {
    let raw = status.raw.get(&DND_TASK)?;
    let (list, tasks) = decoded_dnd_list(raw)?;
    let mut ids = std::collections::HashSet::new();
    if tasks.len() > DND_LIST_LIMIT
        || tasks.iter().any(|task| {
            !(1..=i64::from(u32::MAX)).contains(&task.id)
                || !(1..=127).contains(&task.weekdays)
                || !ids.insert(task.id)
        })
    {
        return None;
    }
    Some((list, tasks))
}

fn dnd_list_revision(list: &Value) -> uuid::Uuid {
    uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_OID, list.to_string().as_bytes())
}

fn dnd_task_list(status: &Status) -> Option<Value> {
    let (list, tasks) = editable_dnd_list(status)?;
    if tasks.is_empty() {
        return None;
    }
    Some(
        json!({"revision": dnd_list_revision(&list), "managementSupported": true, "tasks": tasks.iter().map(|task|
        json!({"id":task.id,"enabled":task.enabled,"start":task.start,"end":task.end,"weekdays":task.weekdays})
    ).collect::<Vec<_>>() }),
    )
}

// Preserve the v1 non-empty list contract for older web clients. An explicit
// empty revision distinguishes a genuinely empty list from missing telemetry.
fn empty_dnd_revision(status: &Status) -> Option<uuid::Uuid> {
    let (list, tasks) = editable_dnd_list(status)?;
    tasks.is_empty().then(|| dnd_list_revision(&list))
}

fn checked_dnd_list(
    status: &Status,
    revision: uuid::Uuid,
) -> anyhow::Result<(Value, Vec<dreame_model::codec::dnd::DndTask>)> {
    let (list, tasks) =
        editable_dnd_list(status).ok_or_else(|| anyhow::anyhow!("DND task list unavailable"))?;
    anyhow::ensure!(
        dnd_list_revision(&list) == revision,
        "DND task list changed; refresh first"
    );
    Ok((list, tasks))
}

fn edit_dnd_task(edit: DndTaskEdit, status: &Status) -> anyhow::Result<Command> {
    anyhow::ensure!(
        !edit.window.enabled || edit.window.start != edit.window.end,
        "DND window must not be empty"
    );
    let (mut list, _) = checked_dnd_list(status, edit.revision)?;
    let task = list
        .as_array_mut()
        .and_then(|tasks| {
            tasks
                .iter_mut()
                .find(|task| task.get("id").and_then(Value::as_i64) == Some(i64::from(edit.id)))
        })
        .and_then(Value::as_object_mut)
        .ok_or_else(|| anyhow::anyhow!("DND task unavailable"))?;
    task.insert("en".into(), json!(edit.window.enabled));
    task.insert("st".into(), json!(edit.window.start));
    task.insert("et".into(), json!(edit.window.end));
    Ok(Command::write(
        DND_TASK,
        RawValue::Str(serde_json::to_string(&list)?),
    ))
}

// The observed 5:4 task-list wire format supports adding/removing entries.
// Follow the upstream daily default (wk=127, ss=0); never invent partial
// weekday masks or reconstruct the other tasks. The firmware may impose a
// lower maximum; a rejected or altered list is never treated as verified.
fn add_dnd_task(add: DndTaskAdd, status: &Status) -> anyhow::Result<Command> {
    anyhow::ensure!(
        add.window.start != add.window.end,
        "DND window must not be empty"
    );
    let (mut list, tasks) = checked_dnd_list(status, add.revision)?;
    anyhow::ensure!(tasks.len() < DND_LIST_LIMIT, "DND task list limit reached");
    anyhow::ensure!(
        !tasks.iter().any(|task| task.weekdays == 127
            && task.start == add.window.start
            && task.end == add.window.end),
        "duplicate daily DND window"
    );
    let id = tasks.iter().map(|task| task.id).max().unwrap_or(0) + 1;
    anyhow::ensure!(id <= i64::from(u32::MAX), "DND task identity limit reached");
    list.as_array_mut().ok_or_else(|| anyhow::anyhow!("invalid DND list"))?.push(json!({
        "id":id,"en":add.window.enabled,"st":add.window.start,"et":add.window.end,"wk":127,"ss":0
    }));
    Ok(Command::write(
        DND_TASK,
        RawValue::Str(serde_json::to_string(&list)?),
    ))
}

fn delete_dnd_task(delete: DndTaskDelete, status: &Status) -> anyhow::Result<Command> {
    let (mut list, tasks) = checked_dnd_list(status, delete.revision)?;
    let index = tasks
        .iter()
        .position(|task| task.id == i64::from(delete.id))
        .ok_or_else(|| anyhow::anyhow!("DND task unavailable"))?;
    list.as_array_mut()
        .ok_or_else(|| anyhow::anyhow!("invalid DND list"))?
        .remove(index);
    Ok(Command::write(
        DND_TASK,
        RawValue::Str(serde_json::to_string(&list)?),
    ))
}

fn dnd_task_command(window: ChargingWindow, status: &Status) -> anyhow::Result<Command> {
    anyhow::ensure!(
        !window.enabled || window.start != window.end,
        "DND window must not be empty"
    );
    let (_, mut list) =
        daily_task(status).ok_or_else(|| anyhow::anyhow!("daily DND task unavailable"))?;
    let tasks = list
        .as_array_mut()
        .ok_or_else(|| anyhow::anyhow!("invalid DND list"))?;
    if tasks.is_empty() {
        tasks.push(
            json!({"id":1,"en":window.enabled,"st":window.start,"et":window.end,"wk":127,"ss":0}),
        );
    } else {
        let task = tasks[0]
            .as_object_mut()
            .ok_or_else(|| anyhow::anyhow!("invalid DND task"))?;
        // Preserve the exact task identity, days, and all unknown fields.
        task.insert("en".into(), json!(window.enabled));
        task.insert("st".into(), json!(window.start));
        task.insert("et".into(), json!(window.end));
    }
    Ok(Command::write(
        DND_TASK,
        RawValue::Str(serde_json::to_string(&list)?),
    ))
}

// Auto-switch keys are individual fields in property 4:50, not separate
// MIoT properties. Keep their mapping in one place and never write a whole blob.
const AUTO_DRY: &str = "AutoDry";
const MOP_EXTEND: &str = "MopExtrSwitch";
const SIDE_REACH: &str = "SbrushExtrSwitch";
const COLLISION_AVOIDANCE: &str = "LessColl";
const FLOOR_DIRECTION: &str = "MaterialDirectionClean";
const INTENSIVE_CARPET: &str = "CarpetFineClean";
const GAP_CLEANING: &str = "LacuneMopScalable";
const MOP_UNDER_FURNITURE: &str = "MopScalable2";
const SMART_DRYING: &str = "SmartDrying";
const FILL_LIGHT: &str = "FillinLight";
const PET_FOCUSED_CLEANING: &str = "PetPartClean";
const MOP_EXTEND_FREQUENCY: &str = "ExtrFreq";

// The public API uses semantic names, never arbitrary vendor codes.
#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MopExtendFrequency {
    Standard,
    Intelligent,
    High,
}

impl MopExtendFrequency {
    fn code(self) -> i64 {
        match self {
            Self::Standard => 7,
            Self::Intelligent => 1,
            Self::High => 2,
        }
    }

    fn from_code(code: i64) -> Option<Self> {
        match code {
            7 => Some(Self::Standard),
            1 => Some(Self::Intelligent),
            2 => Some(Self::High),
            _ => None,
        }
    }
}

// Unlike boolean auto-switches, disabled second-cleaning settings can retain
// the previous mode as a negative value. Never normalize that value to zero.
#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SecondCleaning {
    Off,
    DeepMode,
    AllModes,
}

impl SecondCleaning {
    fn from_code(code: i64) -> Option<Self> {
        match code {
            -2..=0 => Some(Self::Off),
            1 => Some(Self::DeepMode),
            2 => Some(Self::AllModes),
            _ => None,
        }
    }

    fn write_code(self, current: i64) -> Option<i64> {
        Self::from_code(current)?;
        Some(match self {
            Self::Off if current > 0 => -current,
            Self::Off => current,
            Self::DeepMode => 1,
            Self::AllModes => 2,
        })
    }
}

// The older swing mechanism uses signed off values and a different code
// table from physical mop extension. Never expose both mechanisms together.
#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MopPadSwing {
    Off,
    Auto,
    Daily,
    Weekly,
}

impl MopPadSwing {
    fn from_code(code: i64) -> Option<Self> {
        match code {
            -7 | -2 | -1 | 0 => Some(Self::Off),
            1 => Some(Self::Auto),
            2 => Some(Self::Daily),
            7 => Some(Self::Weekly),
            _ => None,
        }
    }
    fn write_code(self, current: i64) -> Option<i64> {
        Self::from_code(current)?;
        Some(match self {
            Self::Off if current > 0 => -current,
            Self::Off => current,
            Self::Auto => 1,
            Self::Daily => 2,
            Self::Weekly => 7,
        })
    }
}

fn mop_pad_swing_code(status: &Status) -> Option<i64> {
    let settings = status.settings.as_ref()?;
    // Even a disabled or malformed extension field proves that the legacy
    // selector is not safe to offer. Do not infer absence from its value.
    if [MOP_EXTEND, MOP_EXTEND_FREQUENCY]
        .iter()
        .any(|key| settings.values.contains_key(*key) || settings.other.contains_key(*key))
    {
        return None;
    }
    if settings.other.contains_key(keys::MOP_SCALABLE) {
        return None;
    }
    let code = settings.get(keys::MOP_SCALABLE)?;
    MopPadSwing::from_code(code)?;
    Some(code)
}

fn mop_pad_swing(status: &Status) -> Option<MopPadSwing> {
    MopPadSwing::from_code(mop_pad_swing_code(status)?)
}

fn second_cleaning(status: &Status, key: &str) -> Option<SecondCleaning> {
    SecondCleaning::from_code(status.settings.as_ref()?.get(key)?)
}

// Independent MIoT properties, not fields of the 4:50 settings blob.
const CARPET_BOOST: PropId = PropId::new(4, 12);
const CARPET_SENSITIVITY: PropId = PropId::new(4, 28);
const CARPET_RECOGNITION: PropId = PropId::new(4, 33);
const CARPET_CLEANING: PropId = PropId::new(4, 36);
const AUTO_ADD_DETERGENT: PropId = PropId::new(4, 37);
const MOPPING_WITH_DETERGENT: PropId = PropId::new(28, 52);
const DETERGENT_STATUS: PropId = PropId::new(27, 4);

// The independent floor-dose switch is only exposed on the binary profile.
// A valid station dose setting and a present/low cartridge are required.
fn mopping_with_detergent(status: &Status) -> Option<bool> {
    if !status.ctx.self_wash_base {
        return None;
    }
    auto_add_detergent(status)?;
    if !matches!(
        status.raw.get(&DETERGENT_STATUS),
        Some(RawValue::Int(0 | 2))
    ) {
        return None;
    }
    match status.raw.get(&MOPPING_WITH_DETERGENT)? {
        RawValue::Int(0) => Some(false),
        RawValue::Int(1) => Some(true),
        _ => None,
    }
}
const AUTO_MOUNT_MOP: PropId = PropId::new(4, 45);

// Only the three strategies shared by the mop-unmounting family are exposed.
// Other codes have different capability requirements and are not guessed.
#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CarpetStrategy {
    Avoid,
    Adaptive,
    RemoveMop,
}

impl CarpetStrategy {
    fn code(self) -> i64 {
        match self {
            Self::Avoid => 1,
            Self::Adaptive => 2,
            Self::RemoveMop => 3,
        }
    }
}

fn carpet_strategy(status: &Status) -> Option<CarpetStrategy> {
    if reported_switch(status, CARPET_RECOGNITION) != Some(true) {
        return None;
    }
    let auto_mount = reported_switch(status, AUTO_MOUNT_MOP)?;
    match status.raw.get(&CARPET_CLEANING)? {
        RawValue::Int(1) => Some(CarpetStrategy::Avoid),
        RawValue::Int(2) => Some(CarpetStrategy::Adaptive),
        RawValue::Int(3) if auto_mount => Some(CarpetStrategy::RemoveMop),
        _ => None,
    }
}

fn auto_mount_mop(status: &Status) -> Option<bool> {
    carpet_strategy(status)?;
    reported_switch(status, AUTO_MOUNT_MOP)
}

fn auto_add_detergent(status: &Status) -> Option<bool> {
    // 2 means unavailable; 3 has extended semantics. Do not overwrite it
    // with the legacy binary setting. The property is integer-valued.
    match status.raw.get(&AUTO_ADD_DETERGENT)? {
        RawValue::Int(0) => Some(false),
        RawValue::Int(1) => Some(true),
        _ => None,
    }
}
const CLEAN_CARPETS_FIRST: PropId = PropId::new(28, 2);
const SIDE_BRUSH_CARPET_ROTATE: PropId = PropId::new(28, 29);
pub(crate) const ADVANCED_CARPET_SETTINGS: &[PropId] =
    &[CLEAN_CARPETS_FIRST, SIDE_BRUSH_CARPET_ROTATE];
pub(crate) const AI_OBSTACLE: PropId = PropId::new(4, 22);
const SELF_CLEAN: PropId = PropId::new(4, 34);
const AUTO_WATER_REFILLING: PropId = PropId::new(4, 51);
const SMART_MOP_WASHING: PropId = PropId::new(28, 22);
const SILENT_DRYING: PropId = PropId::new(28, 27);
pub(crate) const DRYING_TIME: PropId = PropId::new(4, 40);
const WATER_TEMPERATURE: PropId = PropId::new(28, 8);
const MOP_WASH_LEVEL: PropId = PropId::new(4, 46);
pub(crate) const ADVANCED_STATION_SETTINGS: &[PropId] = &[
    SMART_MOP_WASHING,
    SILENT_DRYING,
    WATER_TEMPERATURE,
    MOPPING_WITH_DETERGENT,
    DETERGENT_STATUS,
];

// Independent vendor integer properties. A known live value is required;
// never derive their availability from a robot model name or a cached value.
const MOP_PRESSURE: PropId = PropId::new(28, 86);
const MOP_TEMPERATURE: PropId = PropId::new(28, 46);
const BATTERY_CHARGE_LIMIT: PropId = PropId::new(28, 47);
pub(crate) const ADVANCED_CLEANING_SETTINGS: &[PropId] =
    &[MOP_PRESSURE, MOP_TEMPERATURE, BATTERY_CHARGE_LIMIT];

pub(crate) fn requires_direct_observation(id: PropId) -> bool {
    DND_SETTINGS.contains(&id)
        || ADVANCED_CLEANING_SETTINGS.contains(&id)
        || [
            AI_OBSTACLE,
            crate::commands::WATER_TANK,
            crate::commands::CUSTOMIZED_CLEANING,
            crate::commands::MODE,
            crate::commands::ROUTE,
        ]
        .contains(&id)
}

pub(crate) fn advanced_level_probe(status: &Status) -> [(&'static str, Option<i64>); 3] {
    [
        ("mopPressureRaw", integer_setting(status, MOP_PRESSURE)),
        (
            "mopTemperatureRaw",
            integer_setting(status, MOP_TEMPERATURE),
        ),
        (
            "batteryChargeLimitRaw",
            integer_setting(status, BATTERY_CHARGE_LIMIT),
        ),
    ]
    .map(|(key, value)| {
        (
            key,
            value
                .filter(|number| (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(number)),
        )
    })
}

#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MopPressure {
    Light,
    Normal,
}
impl MopPressure {
    fn from_code(code: i64) -> Option<Self> {
        match code {
            0 => Some(Self::Light),
            2 => Some(Self::Normal),
            _ => None,
        }
    }
    fn code(self) -> i64 {
        match self {
            Self::Light => 0,
            Self::Normal => 2,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MopTemperature {
    Normal,
    Warm,
}
impl MopTemperature {
    fn from_code(code: i64) -> Option<Self> {
        match code {
            0 => Some(Self::Normal),
            1 => Some(Self::Warm),
            _ => None,
        }
    }
    fn code(self) -> i64 {
        match self {
            Self::Normal => 0,
            Self::Warm => 1,
        }
    }
}

fn integer_setting(status: &Status, id: PropId) -> Option<i64> {
    match status.raw.get(&id)? {
        RawValue::Int(value) => Some(*value),
        _ => None,
    }
}

// Conservative manual mop context. Do not infer a missing SmartHost or tank
// observation as a disabled feature. This deliberately excludes sweep-only,
// sweep-then-mop, customized rooms and CleanGenius.
fn manual_mop_dependencies(status: &Status) -> Option<Value> {
    let packed = integer_setting(status, crate::commands::MODE)?;
    if !status.ctx.self_wash_base || packed < 0 || !status.raw.contains_key(&crate::commands::ROUTE)
    {
        return None;
    }
    let mode = status.cleaning_mode?.logical(status.ctx.polarity).known()?;
    let store = status.settings.as_ref()?;
    if !matches!(
        mode,
        CleaningMode::Mopping | CleaningMode::SweepingAndMopping
    ) || store.other.contains_key(keys::SMART_HOST)
        || store.get(keys::SMART_HOST) != Some(0)
        || reported_switch(status, crate::commands::CUSTOMIZED_CLEANING) != Some(false)
    {
        return None;
    }
    let tank = integer_setting(status, crate::commands::WATER_TANK)?;
    if !matches!(tank, 1..=3) {
        return None;
    }
    Some(json!({"mode":packed, "smartHost":0,
        "customized":false, "tank":tank}))
}

fn mop_pressure(status: &Status) -> Option<MopPressure> {
    manual_mop_dependencies(status)?;
    MopPressure::from_code(integer_setting(status, MOP_PRESSURE)?)
}
fn mop_temperature(status: &Status) -> Option<MopTemperature> {
    manual_mop_dependencies(status)?;
    MopTemperature::from_code(integer_setting(status, MOP_TEMPERATURE)?)
}
fn battery_charge_limit(status: &Status) -> Option<u8> {
    match integer_setting(status, BATTERY_CHARGE_LIMIT)? {
        value @ (80 | 90 | 100) => Some(value as u8),
        _ => None,
    }
}

// The optional fifth temperature is model-specific. Do not offer or replace
// it until the firmware's supported values are known, not just its current value.
#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum WaterTemperature {
    Normal,
    Mild,
    Warm,
    Hot,
}

impl WaterTemperature {
    fn from_code(code: i64) -> Option<Self> {
        match code {
            0 => Some(Self::Normal),
            1 => Some(Self::Mild),
            2 => Some(Self::Warm),
            3 => Some(Self::Hot),
            _ => None,
        }
    }
    fn code(self) -> i64 {
        match self {
            Self::Normal => 0,
            Self::Mild => 1,
            Self::Warm => 2,
            Self::Hot => 3,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MopWashLevel {
    WaterSaving,
    Daily,
    Deep,
}

impl MopWashLevel {
    fn from_code(code: i64) -> Option<Self> {
        match code {
            0 => Some(Self::WaterSaving),
            1 => Some(Self::Daily),
            2 => Some(Self::Deep),
            _ => None,
        }
    }
    fn code(self) -> i64 {
        match self {
            Self::WaterSaving => 0,
            Self::Daily => 1,
            Self::Deep => 2,
        }
    }
}

// The default 2/3/4-hour station range is documented by upstream and observed
// on these model families. A known family alone is insufficient: require a
// valid live duration and auto-dry store, and never guess a new model's range.
fn drying_profile(robot: &dreame::Robot, status: &Status) -> bool {
    let cached = robot.status();
    let quiet_known = cached.raw.contains_key(&SILENT_DRYING)
        || robot
            .capabilities()
            .is_some_and(|caps| caps.present(SILENT_DRYING));
    let smart_known = cached
        .settings
        .as_ref()
        .is_some_and(|s| s.get(SMART_DRYING).is_some() || s.other.contains_key(SMART_DRYING));
    matches!(
        robot.cloud_link().device.model.as_str(),
        "dreame.vacuum.r2253w" | "dreame.vacuum.r2416c"
    ) && (!quiet_known || reported_switch(status, SILENT_DRYING).is_some())
        && (!smart_known || auto_switch_value(status, SMART_DRYING).is_some())
}

fn manual_drying_time(status: &Status) -> Option<u8> {
    let store = status.settings.as_ref()?;
    if !status.ctx.self_wash_base
        || store.get(AUTO_DRY) != Some(1)
        || store.other.contains_key(AUTO_DRY)
        || store.other.contains_key(SMART_DRYING)
        || !matches!(store.get(SMART_DRYING), None | Some(0))
        || (status.raw.contains_key(&SILENT_DRYING)
            && reported_switch(status, SILENT_DRYING) != Some(false))
    {
        return None;
    }
    match status.raw.get(&DRYING_TIME)? {
        RawValue::Int(hours @ 2..=4) => Some(*hours as u8),
        _ => None,
    }
}

// BackWashType is only meaningful with the packed cleaning mode. Expose the
// reported method and interval without guessing writable firmware ranges.
fn wash_frequency(status: &Status) -> Option<Value> {
    if !status.ctx.self_wash_base || reported_switch(status, SELF_CLEAN) != Some(true) {
        return None;
    }
    let store = status.settings.as_ref()?;
    if store.other.contains_key(keys::BACK_WASH_TYPE) {
        return None;
    }
    let method = store.get(keys::BACK_WASH_TYPE)?;
    let interval = status.cleaning_mode.as_ref()?.mid;
    match method {
        1 if interval > 0 => Some(json!({"method":"area", "interval":interval})),
        2 if interval > 0 => Some(json!({"method":"time", "interval":interval})),
        3 if interval == 0 => Some(json!({"method":"room", "interval":null})),
        4 => Some(json!({"method":"smart", "interval":null})),
        _ => None,
    }
}

// Fixed property sets keep persisted proofs compact and prevent arbitrary
// property reads from journal records. The first ID is always the write target.
#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StationGuard {
    DryingTime,
    WaterTemperature,
    FloorDetergent,
    MopPressure,
    MopTemperature,
    BatteryChargeLimit,
}
impl StationGuard {
    pub(crate) fn properties(self) -> &'static [PropId] {
        match self {
            Self::DryingTime => &[DRYING_TIME, crate::commands::ROUTE, SILENT_DRYING],
            Self::WaterTemperature => &[WATER_TEMPERATURE, SELF_CLEAN, SMART_MOP_WASHING],
            Self::FloorDetergent => &[MOPPING_WITH_DETERGENT, AUTO_ADD_DETERGENT, DETERGENT_STATUS],
            Self::MopPressure => &[
                MOP_PRESSURE,
                crate::commands::MODE,
                crate::commands::ROUTE,
                crate::commands::CUSTOMIZED_CLEANING,
                crate::commands::WATER_TANK,
            ],
            Self::MopTemperature => &[
                MOP_TEMPERATURE,
                crate::commands::MODE,
                crate::commands::ROUTE,
                crate::commands::CUSTOMIZED_CLEANING,
                crate::commands::WATER_TANK,
            ],
            Self::BatteryChargeLimit => &[BATTERY_CHARGE_LIMIT],
        }
    }
    pub(crate) fn dependencies(self, status: &Status) -> Option<Value> {
        match self {
            Self::DryingTime => {
                let store = status.settings.as_ref()?;
                if store.other.contains_key(AUTO_DRY) || store.other.contains_key(SMART_DRYING) {
                    return None;
                }
                auto_switch_value(status, AUTO_DRY)?;
                if store.get(SMART_DRYING).is_some() {
                    auto_switch_value(status, SMART_DRYING)?;
                }
                if status.raw.contains_key(&SILENT_DRYING) {
                    reported_switch(status, SILENT_DRYING)?;
                }
                Some(json!({"values":store.values, "other":store.other,
                    "silent":reported_switch(status, SILENT_DRYING)}))
            }
            Self::WaterTemperature => {
                Some(json!({"selfClean":reported_switch(status, SELF_CLEAN)?,
                    "smartWash":reported_switch(status, SMART_MOP_WASHING)?}))
            }
            Self::BatteryChargeLimit => {
                // No neighboring settings are required, but retain strict
                // integer readback using the existing compact journal check.
                battery_charge_limit(status)?;
                Some(json!({}))
            }
            Self::MopPressure => {
                mop_pressure(status)?;
                manual_mop_dependencies(status)
            }
            Self::MopTemperature => {
                mop_temperature(status)?;
                manual_mop_dependencies(status)
            }
            Self::FloorDetergent => {
                // Verify the neighbouring dose switch and cartridge code, not
                // merely the new floor-dose value. Unknown states fail closed.
                mopping_with_detergent(status)?;
                Some(json!({"stationDose":auto_add_detergent(status)?,
                    "cartridge":status.raw.get(&DETERGENT_STATUS)?.as_i64()?}))
            }
        }
    }
}

fn water_temperature(status: &Status) -> Option<WaterTemperature> {
    if reported_switch(status, SELF_CLEAN) != Some(true)
        || reported_switch(status, SMART_MOP_WASHING) != Some(false)
    {
        return None;
    }
    match status.raw.get(&WATER_TEMPERATURE)? {
        RawValue::Int(code) => WaterTemperature::from_code(*code),
        _ => None,
    }
}

// A legacy HotWash switch must not compete with modern temperature controls.
fn legacy_washing_controls(robot: &dreame::Robot) -> bool {
    robot.capabilities().is_some_and(|caps| {
        !caps.has_flag("SMART_MOP_WASHING")
            && !caps.present(SMART_MOP_WASHING)
            && !caps.present(WATER_TEMPERATURE)
    })
}

fn hot_washing(status: &Status) -> Option<bool> {
    if reported_switch(status, SELF_CLEAN) != Some(true)
        || status.raw.contains_key(&SMART_MOP_WASHING)
        || status.raw.contains_key(&WATER_TEMPERATURE)
    {
        return None;
    }
    auto_switch_value(status, keys::HOT_WASH)
}

// SuperWash is the legacy intensive station-wash mode, not CleanGenius or
// the global cleaning route. Upstream requires self-clean and auto water refill.
fn ultra_clean_mode(status: &Status) -> Option<bool> {
    if reported_switch(status, SELF_CLEAN) != Some(true)
        || reported_switch(status, AUTO_WATER_REFILLING) != Some(true)
        || status.raw.contains_key(&SMART_MOP_WASHING)
        || status.raw.contains_key(&WATER_TEMPERATURE)
    {
        return None;
    }
    auto_switch_value(status, keys::SUPER_WASH)
}

pub(crate) fn ai_obstacle_mask(status: &Status) -> Option<u32> {
    u32::try_from(integer_setting(status, AI_OBSTACLE)?).ok()
}

// StainIdentify is NOT a binary 0/1 setting: 1 = off, 2 = on.
// Only expose the verified integer AI representation, and only while fluid
// detection is actually enabled. Never turn on the AI sensor implicitly.
fn stain_avoidance(status: &Status) -> Option<bool> {
    let raw = status.raw.get(&AI_OBSTACLE)?;
    ai_obstacle_mask(status)?;
    let AiObstacle::Bits(flags) = AiObstacle::decode(raw).ok()? else {
        return None;
    };
    if !flags.has(AiFlags::FLUID) {
        return None;
    }
    let store = status.settings.as_ref()?;
    if store.other.contains_key(keys::STAIN_IDENTIFY) {
        return None;
    }
    match store.get(keys::STAIN_IDENTIFY)? {
        1 => Some(false),
        2 => Some(true),
        _ => None,
    }
}

fn legacy_station_supported(robot: &dreame::Robot) -> bool {
    // A failed optional read must not resurrect a legacy selector on a known
    // smart station. Discovery/cache presence and known model flags veto it.
    legacy_washing_controls(robot)
        && robot
            .capabilities()
            .is_some_and(|caps| caps.present(MOP_WASH_LEVEL))
}

fn mop_wash_level(status: &Status) -> Option<MopWashLevel> {
    // The legacy wash level is distinct from smart station washing. A model
    // reporting either new property must use its own settings. Never implicitly
    // turn off SuperWash (the upstream legacy setter sometimes does so).
    if reported_switch(status, SELF_CLEAN) != Some(true)
        || status.raw.contains_key(&SMART_MOP_WASHING)
        || status.raw.contains_key(&WATER_TEMPERATURE)
    {
        return None;
    }
    let settings = status.settings.as_ref()?;
    if settings.other.contains_key(keys::SUPER_WASH)
        || settings.get(keys::SUPER_WASH).is_some_and(|code| code != 0)
    {
        return None;
    }
    match status.raw.get(&MOP_WASH_LEVEL)? {
        RawValue::Int(code) => MopWashLevel::from_code(*code),
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CarpetSensitivityLevel {
    Low,
    Medium,
    High,
}

impl CarpetSensitivityLevel {
    fn from_code(code: i64) -> Option<Self> {
        match code {
            1 => Some(Self::Low),
            2 => Some(Self::Medium),
            3 => Some(Self::High),
            _ => None,
        }
    }

    fn upstream(self) -> CarpetSensitivity {
        match self {
            Self::Low => CarpetSensitivity::Low,
            Self::Medium => CarpetSensitivity::Medium,
            Self::High => CarpetSensitivity::High,
        }
    }
}

fn reported_switch(status: &Status, id: PropId) -> Option<bool> {
    match status.raw.get(&id)? {
        RawValue::Bool(value) => Some(*value),
        RawValue::Int(0) => Some(false),
        RawValue::Int(1) => Some(true),
        _ => None,
    }
}

fn carpet_sensitivity(status: &Status) -> Option<CarpetSensitivityLevel> {
    // The legacy sensitivity selector is not the carpet-recognition strategy
    // used by newer models. Do not expose it when that property is reported.
    if reported_switch(status, CARPET_BOOST) != Some(true)
        || status.raw.contains_key(&CARPET_RECOGNITION)
    {
        return None;
    }
    match status.raw.get(&CARPET_SENSITIVITY)? {
        RawValue::Int(code) => CarpetSensitivityLevel::from_code(*code),
        _ => None,
    }
}

fn carpet_cleaning_enabled(status: &Status) -> bool {
    // Shared prerequisite for carpet-only controls; never silently enable
    // recognition or change the strategy as part of a setting write.
    reported_switch(status, CARPET_RECOGNITION) == Some(true)
        && matches!(status.raw.get(&CARPET_CLEANING), Some(RawValue::Int(2..=5)))
}

fn intensive_carpet(status: &Status) -> Option<bool> {
    if !carpet_cleaning_enabled(status) {
        return None;
    }
    auto_switch_value(status, INTENSIVE_CARPET)
}

fn direct_switch(status: &Status, id: PropId) -> Option<bool> {
    if DND_POLICY_PROPERTIES.contains(&id) {
        return dnd_policy(status, id);
    }
    if ADVANCED_CARPET_SETTINGS.contains(&id) && !carpet_cleaning_enabled(status) {
        return None;
    }
    if id == AUTO_MOUNT_MOP {
        return auto_mount_mop(status);
    }
    if id == AUTO_ADD_DETERGENT {
        return auto_add_detergent(status);
    }
    if id == MOPPING_WITH_DETERGENT {
        return mopping_with_detergent(status);
    }
    if id == SMART_MOP_WASHING && reported_switch(status, SELF_CLEAN) != Some(true) {
        return None;
    }
    reported_switch(status, id)
}

// All auto-switch variants share one single-key write and exact verification.
enum SettingTarget {
    Property(Setting),
    OffPeakCharging(ChargingWindow),
    DndTaskWindow(ChargingWindow),
    DndTaskEdit(DndTaskEdit),
    DndTaskAdd(DndTaskAdd),
    DndTaskDelete(DndTaskDelete),
    DndLegacy(DndChange),
    DirectSwitch(PropId, bool),
    WaterTemperature(WaterTemperature),
    DryingTime(u8),
    DirectLevel(PropId, i64),
    MopWashLevel(MopWashLevel),
    CarpetStrategy(CarpetStrategy),
    AutoSwitch(&'static str, bool),
    HotWashing(bool),
    UltraCleanMode(bool),
    StainAvoidance(bool),
    MopExtendFrequency(MopExtendFrequency),
    MopPadSwing(MopPadSwing),
    IntensiveCarpet(bool),
    SecondCleaning(&'static str, SecondCleaning),
}

fn mop_extend_frequency(status: &Status) -> Option<MopExtendFrequency> {
    // A known frequency alone is not proof that this device can extend its mop.
    // Only permit configuration while extension is reported enabled.
    if auto_switch_value(status, MOP_EXTEND) != Some(true) {
        return None;
    }
    MopExtendFrequency::from_code(status.settings.as_ref()?.get(MOP_EXTEND_FREQUENCY)?)
}

fn auto_switch_value(status: &Status, key: &str) -> Option<bool> {
    match status.settings.as_ref()?.get(key)? {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    }
}

pub const AUTO_EMPTY_FREQUENCY: PropId = PropId::new(15, 2);

pub fn auto_empty_frequency(status: &Status) -> Option<i64> {
    status
        .raw
        .get(&AUTO_EMPTY_FREQUENCY)
        .and_then(RawValue::as_i64)
        .filter(|count| (0..=10).contains(count))
}

impl DeviceSetting {
    fn target(&self) -> SettingTarget {
        use SettingTarget::{AutoSwitch, Property};
        match *self {
            Self::Volume { value } => Property(Setting::Volume(value)),
            Self::OffPeakCharging { value } => SettingTarget::OffPeakCharging(value),
            Self::DndTaskWindow { value } => SettingTarget::DndTaskWindow(value),
            Self::DndTaskEdit { value } => SettingTarget::DndTaskEdit(value),
            Self::DndTaskAdd { value } => SettingTarget::DndTaskAdd(value),
            Self::DndTaskDelete { value } => SettingTarget::DndTaskDelete(value),
            Self::DndEnabled { value } => SettingTarget::DndLegacy(DndChange::Enabled(value)),
            Self::DndDisableResumeCleaning { value } => {
                SettingTarget::DirectSwitch(DND_DISABLE_RESUME, value)
            }
            Self::DndDisableAutoEmpty { value } => {
                SettingTarget::DirectSwitch(DND_DISABLE_EMPTY, value)
            }
            Self::DndReduceVolume { value } => {
                SettingTarget::DirectSwitch(DND_REDUCE_VOLUME, value)
            }
            Self::DndStart { value } => SettingTarget::DndLegacy(DndChange::Start(value)),
            Self::DndEnd { value } => SettingTarget::DndLegacy(DndChange::End(value)),
            Self::ChildLock { value } => Property(Setting::ChildLock(value)),
            Self::CarpetBoost { value } => Property(Setting::CarpetBoost(value)),
            Self::CleanCarpetsFirst { value } => {
                SettingTarget::DirectSwitch(CLEAN_CARPETS_FIRST, value)
            }
            Self::SideBrushCarpetRotate { value } => {
                SettingTarget::DirectSwitch(SIDE_BRUSH_CARPET_ROTATE, value)
            }
            Self::CarpetStrategy { value } => SettingTarget::CarpetStrategy(value),
            Self::AutoMountMop { value } => SettingTarget::DirectSwitch(AUTO_MOUNT_MOP, value),
            Self::AutoAddDetergent { value } => {
                SettingTarget::DirectSwitch(AUTO_ADD_DETERGENT, value)
            }
            Self::MoppingWithDetergent { value } => {
                SettingTarget::DirectSwitch(MOPPING_WITH_DETERGENT, value)
            }
            Self::CarpetSensitivity { value } => {
                Property(Setting::CarpetSensitivity(value.upstream()))
            }
            Self::ResumeCleaning { value } => Property(Setting::ResumeCleaning(value)),
            Self::CustomizedCleaning { value } => Property(Setting::CustomizedCleaning(value)),
            Self::SelfClean { value } => Property(Setting::SelfClean(value)),
            Self::SmartMopWashing { value } => {
                SettingTarget::DirectSwitch(SMART_MOP_WASHING, value)
            }
            Self::SilentDrying { value } => SettingTarget::DirectSwitch(SILENT_DRYING, value),
            Self::DryingTime { value } => SettingTarget::DryingTime(value),
            Self::MopPressure { value } => SettingTarget::DirectLevel(MOP_PRESSURE, value.code()),
            Self::MopTemperature { value } => {
                SettingTarget::DirectLevel(MOP_TEMPERATURE, value.code())
            }
            Self::BatteryChargeLimit { value } => {
                SettingTarget::DirectLevel(BATTERY_CHARGE_LIMIT, i64::from(value))
            }
            Self::WaterTemperature { value } => SettingTarget::WaterTemperature(value),
            Self::MopWashLevel { value } => SettingTarget::MopWashLevel(value),
            Self::HotWashing { value } => SettingTarget::HotWashing(value),
            Self::UltraCleanMode { value } => SettingTarget::UltraCleanMode(value),
            Self::StainAvoidance { value } => SettingTarget::StainAvoidance(value),
            Self::AutoEmptyFrequency { value } => Property(Setting::AutoEmptyFrequency(value)),
            Self::AutoDry { value } => AutoSwitch(AUTO_DRY, value),
            Self::MopExtend { value } => AutoSwitch(MOP_EXTEND, value),
            Self::SideReach { value } => AutoSwitch(SIDE_REACH, value),
            Self::CollisionAvoidance { value } => AutoSwitch(COLLISION_AVOIDANCE, value),
            Self::FloorDirection { value } => AutoSwitch(FLOOR_DIRECTION, value),
            Self::IntensiveCarpet { value } => SettingTarget::IntensiveCarpet(value),
            Self::GapCleaning { value } => AutoSwitch(GAP_CLEANING, value),
            Self::MopUnderFurniture { value } => AutoSwitch(MOP_UNDER_FURNITURE, value),
            Self::SmartDrying { value } => AutoSwitch(SMART_DRYING, value),
            Self::FillLight { value } => AutoSwitch(FILL_LIGHT, value),
            Self::PetFocusedCleaning { value } => AutoSwitch(PET_FOCUSED_CLEANING, value),
            Self::MopExtendFrequency { value } => SettingTarget::MopExtendFrequency(value),
            Self::MopPadSwing { value } => SettingTarget::MopPadSwing(value),
            Self::AutoRecleaning { value } => {
                SettingTarget::SecondCleaning(keys::SMART_AUTO_MOP, value)
            }
            Self::AutoRewashing { value } => {
                SettingTarget::SecondCleaning(keys::SMART_AUTO_WASH, value)
            }
        }
    }

    pub fn auto_switch_write(
        &self,
        status: &Status,
    ) -> anyhow::Result<Option<(&'static str, i64)>> {
        Ok(match self.target() {
            SettingTarget::AutoSwitch(key, value) => {
                anyhow::ensure!(
                    auto_switch_value(status, key).is_some(),
                    "setting unavailable"
                );
                Some((key, if value { 1 } else { 0 }))
            }
            SettingTarget::HotWashing(value) => {
                anyhow::ensure!(
                    hot_washing(status).is_some(),
                    "legacy hot washing unavailable"
                );
                Some((keys::HOT_WASH, i64::from(value)))
            }
            SettingTarget::UltraCleanMode(value) => {
                anyhow::ensure!(
                    ultra_clean_mode(status).is_some(),
                    "legacy intensive washing unavailable"
                );
                Some((keys::SUPER_WASH, i64::from(value)))
            }
            SettingTarget::StainAvoidance(value) => {
                anyhow::ensure!(
                    stain_avoidance(status).is_some(),
                    "stain avoidance unavailable"
                );
                Some((keys::STAIN_IDENTIFY, if value { 2 } else { 1 }))
            }
            SettingTarget::IntensiveCarpet(value) => {
                anyhow::ensure!(
                    intensive_carpet(status).is_some(),
                    "intensive carpet cleaning unavailable"
                );
                Some((INTENSIVE_CARPET, i64::from(value)))
            }
            SettingTarget::MopPadSwing(value) => {
                let code = mop_pad_swing_code(status)
                    .and_then(|current| value.write_code(current))
                    .ok_or_else(|| anyhow::anyhow!("legacy mop swing unavailable"))?;
                Some((keys::MOP_SCALABLE, code))
            }
            SettingTarget::MopExtendFrequency(value) => {
                anyhow::ensure!(
                    mop_extend_frequency(status).is_some(),
                    "mop extension frequency unavailable"
                );
                Some((MOP_EXTEND_FREQUENCY, value.code()))
            }
            SettingTarget::SecondCleaning(key, value) => {
                let current = status
                    .settings
                    .as_ref()
                    .and_then(|settings| settings.get(key));
                let code = current
                    .and_then(|code| value.write_code(code))
                    .ok_or_else(|| anyhow::anyhow!("second cleaning setting unavailable"))?;
                Some((key, code))
            }
            SettingTarget::Property(_)
            | SettingTarget::OffPeakCharging(_)
            | SettingTarget::DndTaskWindow(_)
            | SettingTarget::DndTaskEdit(_)
            | SettingTarget::DndTaskAdd(_)
            | SettingTarget::DndTaskDelete(_)
            | SettingTarget::DndLegacy(_)
            | SettingTarget::DirectSwitch(..)
            | SettingTarget::CarpetStrategy(_)
            | SettingTarget::WaterTemperature(_)
            | SettingTarget::MopWashLevel(_)
            | SettingTarget::DryingTime(_)
            | SettingTarget::DirectLevel(..) => None,
        })
    }

    pub fn requires_saved_map(&self) -> bool {
        matches!(self.target(), SettingTarget::SecondCleaning(..))
    }

    pub fn property(&self) -> PropId {
        match self.target() {
            SettingTarget::Property(setting) => setting.properties()[0],
            SettingTarget::OffPeakCharging(_) => OFF_PEAK_CHARGING,
            SettingTarget::DndTaskWindow(_)
            | SettingTarget::DndTaskEdit(_)
            | SettingTarget::DndTaskAdd(_)
            | SettingTarget::DndTaskDelete(_) => DND_TASK,
            SettingTarget::DndLegacy(change) => change.property(),
            SettingTarget::DirectSwitch(id, _) | SettingTarget::DirectLevel(id, _) => id,
            SettingTarget::CarpetStrategy(_) => CARPET_CLEANING,
            SettingTarget::WaterTemperature(_) => WATER_TEMPERATURE,
            SettingTarget::DryingTime(_) => DRYING_TIME,
            SettingTarget::MopWashLevel(_) => MOP_WASH_LEVEL,
            SettingTarget::AutoSwitch(..)
            | SettingTarget::HotWashing(_)
            | SettingTarget::UltraCleanMode(_)
            | SettingTarget::StainAvoidance(_)
            | SettingTarget::MopExtendFrequency(_)
            | SettingTarget::MopPadSwing(_)
            | SettingTarget::IntensiveCarpet(_)
            | SettingTarget::SecondCleaning(..) => crate::commands::ROUTE,
        }
    }

    pub fn read_properties(&self) -> Vec<PropId> {
        match self {
            Self::DndTaskWindow { .. }
            | Self::DndTaskEdit { .. }
            | Self::DndTaskAdd { .. }
            | Self::DndTaskDelete { .. } => vec![DND_TASK],
            Self::DndEnabled { .. } | Self::DndStart { .. } | Self::DndEnd { .. } => {
                DND_WINDOW_PROPERTIES.to_vec()
            }
            Self::DndDisableResumeCleaning { .. }
            | Self::DndDisableAutoEmpty { .. }
            | Self::DndReduceVolume { .. } => [DND_WINDOW_PROPERTIES, &[self.property()]].concat(),
            Self::CarpetSensitivity { .. } => {
                vec![CARPET_SENSITIVITY, CARPET_BOOST, CARPET_RECOGNITION]
            }
            Self::SmartMopWashing { .. } => vec![SMART_MOP_WASHING, SELF_CLEAN],
            Self::WaterTemperature { .. } => StationGuard::WaterTemperature.properties().to_vec(),
            Self::DryingTime { .. } => StationGuard::DryingTime.properties().to_vec(),
            Self::MoppingWithDetergent { .. } => StationGuard::FloorDetergent.properties().to_vec(),
            Self::MopPressure { .. } => StationGuard::MopPressure.properties().to_vec(),
            Self::MopTemperature { .. } => StationGuard::MopTemperature.properties().to_vec(),
            Self::HotWashing { .. } => vec![
                crate::commands::ROUTE,
                SELF_CLEAN,
                SMART_MOP_WASHING,
                WATER_TEMPERATURE,
            ],
            Self::StainAvoidance { .. } => vec![crate::commands::ROUTE, AI_OBSTACLE],
            Self::IntensiveCarpet { .. } => {
                vec![crate::commands::ROUTE, CARPET_RECOGNITION, CARPET_CLEANING]
            }
            Self::UltraCleanMode { .. } => vec![
                crate::commands::ROUTE,
                SELF_CLEAN,
                AUTO_WATER_REFILLING,
                SMART_MOP_WASHING,
                WATER_TEMPERATURE,
            ],
            Self::MopWashLevel { .. } => vec![
                MOP_WASH_LEVEL,
                SELF_CLEAN,
                SMART_MOP_WASHING,
                WATER_TEMPERATURE,
                crate::commands::ROUTE,
            ],
            Self::CleanCarpetsFirst { .. } | Self::SideBrushCarpetRotate { .. } => {
                vec![self.property(), CARPET_RECOGNITION, CARPET_CLEANING]
            }
            Self::CarpetStrategy { .. } => {
                vec![CARPET_CLEANING, CARPET_RECOGNITION, AUTO_MOUNT_MOP]
            }
            Self::AutoMountMop { .. } => vec![AUTO_MOUNT_MOP, CARPET_RECOGNITION, CARPET_CLEANING],
            _ => vec![self.property()],
        }
    }

    pub(crate) fn station_guard(&self) -> Option<StationGuard> {
        match self {
            Self::DryingTime { .. } => Some(StationGuard::DryingTime),
            Self::WaterTemperature { .. } => Some(StationGuard::WaterTemperature),
            Self::MoppingWithDetergent { .. } => Some(StationGuard::FloorDetergent),
            Self::MopPressure { .. } => Some(StationGuard::MopPressure),
            Self::MopTemperature { .. } => Some(StationGuard::MopTemperature),
            Self::BatteryChargeLimit { .. } => Some(StationGuard::BatteryChargeLimit),
            _ => None,
        }
    }

    pub fn refresh_properties(&self) -> Vec<PropId> {
        if matches!(
            self,
            Self::DndTaskWindow { .. }
                | Self::DndTaskEdit { .. }
                | Self::DndTaskAdd { .. }
                | Self::DndTaskDelete { .. }
                | Self::DndEnabled { .. }
                | Self::DndStart { .. }
                | Self::DndEnd { .. }
        ) {
            return DND_SETTINGS.to_vec();
        }
        if matches!(self, Self::SmartMopWashing { .. }) {
            // Keep the existing pre-write request small; the manual selector
            // should use a fresh temperature after the smart mode changes.
            vec![SMART_MOP_WASHING, SELF_CLEAN, WATER_TEMPERATURE]
        } else {
            self.read_properties()
        }
    }

    pub fn validate_robot(&self, robot: &dreame::Robot) -> anyhow::Result<()> {
        // DND protocol selection belongs to command() and its fresh report,
        // not discovery presence. Presence does not imply a decodable list.
        if matches!(self, Self::MopPadSwing { .. }) {
            anyhow::ensure!(
                robot.has(dreame_model::Feature::MopExtend) != Some(true),
                "legacy mop swing unavailable on extending mop"
            );
        }
        if matches!(self, Self::MopWashLevel { .. }) {
            anyhow::ensure!(
                legacy_station_supported(robot),
                "legacy station capability unavailable"
            );
        }
        if matches!(self, Self::HotWashing { .. } | Self::UltraCleanMode { .. }) {
            anyhow::ensure!(
                legacy_washing_controls(robot),
                "legacy station capability unavailable"
            );
        }
        Ok(())
    }

    pub fn validate_observation(
        &self,
        robot: &dreame::Robot,
        status: &Status,
    ) -> anyhow::Result<()> {
        if matches!(self, Self::DryingTime { .. }) {
            anyhow::ensure!(
                drying_profile(robot, status),
                "drying duration profile unavailable"
            );
        }
        // A missing fresh response on known task firmware is not evidence for
        // switching protocols. An explicitly returned but unusable value is
        // different: the complete independently reported legacy window may
        // be used, and command() still rejects legacy writes for usable lists.
        if (matches!(self.target(), SettingTarget::DndLegacy(_))
            || DND_POLICY_PROPERTIES.contains(&self.property()))
            && known_task_dnd(robot)
        {
            anyhow::ensure!(
                status.raw.contains_key(&DND_TASK),
                "DND task observation unavailable"
            );
        }
        Ok(())
    }

    pub fn can_set_while_busy(&self) -> bool {
        matches!(self, Self::Volume { .. } | Self::ChildLock { .. })
    }

    pub fn command(&self, status: &Status) -> anyhow::Result<Command> {
        if let Some((key, code)) = self.auto_switch_write(status)? {
            return Ok(Command::write(
                crate::commands::ROUTE,
                AutoSwitchSettings::encode_single(key, code),
            ));
        }
        let upstream = match self.target() {
            SettingTarget::DndTaskWindow(window) => return dnd_task_command(window, status),
            SettingTarget::DndTaskEdit(edit) => return edit_dnd_task(edit, status),
            SettingTarget::DndTaskAdd(add) => return add_dnd_task(add, status),
            SettingTarget::DndTaskDelete(delete) => return delete_dnd_task(delete, status),
            SettingTarget::DndLegacy(change) => return change.command(status),
            SettingTarget::OffPeakCharging(window) => {
                let expected = window.write(status)?;
                return Ok(Command::write(OFF_PEAK_CHARGING, expected.encode()));
            }
            SettingTarget::DryingTime(value) => {
                anyhow::ensure!(
                    (2..=4).contains(&value) && manual_drying_time(status).is_some(),
                    "manual drying duration unavailable"
                );
                return Ok(Command::write(DRYING_TIME, RawValue::Int(i64::from(value))));
            }
            SettingTarget::WaterTemperature(value) => {
                anyhow::ensure!(
                    water_temperature(status).is_some(),
                    "manual water temperature unavailable"
                );
                return Ok(Command::write(
                    WATER_TEMPERATURE,
                    RawValue::Int(value.code()),
                ));
            }
            SettingTarget::MopWashLevel(value) => {
                anyhow::ensure!(
                    mop_wash_level(status).is_some(),
                    "legacy mop wash level unavailable"
                );
                return Ok(Command::write(MOP_WASH_LEVEL, RawValue::Int(value.code())));
            }
            SettingTarget::CarpetStrategy(value) => {
                anyhow::ensure!(
                    carpet_strategy(status).is_some(),
                    "carpet strategy unavailable"
                );
                anyhow::ensure!(
                    value != CarpetStrategy::RemoveMop || auto_mount_mop(status) == Some(true),
                    "enable automatic mop mounting before selecting removal"
                );
                return Ok(Command::write(CARPET_CLEANING, RawValue::Int(value.code())));
            }
            SettingTarget::DirectLevel(id, value) => {
                let allowed = if id == MOP_PRESSURE {
                    mop_pressure(status).is_some() && MopPressure::from_code(value).is_some()
                } else if id == MOP_TEMPERATURE {
                    mop_temperature(status).is_some() && MopTemperature::from_code(value).is_some()
                } else if id == BATTERY_CHARGE_LIMIT {
                    battery_charge_limit(status).is_some() && matches!(value, 80 | 90 | 100)
                } else {
                    false
                };
                anyhow::ensure!(
                    allowed,
                    "setting value or manual cleaning context unavailable"
                );
                return Ok(Command::write(id, RawValue::Int(value)));
            }
            SettingTarget::DirectSwitch(id, value) => {
                anyhow::ensure!(
                    direct_switch(status, id).is_some(),
                    "direct setting unavailable"
                );
                anyhow::ensure!(
                    id != AUTO_MOUNT_MOP
                        || value
                        || carpet_strategy(status) != Some(CarpetStrategy::RemoveMop),
                    "select another carpet strategy before disabling automatic mop mounting"
                );
                let raw = match status.raw.get(&id) {
                    Some(RawValue::Bool(_)) => RawValue::Bool(value),
                    Some(RawValue::Int(_)) => RawValue::Int(i64::from(value)),
                    _ => anyhow::bail!("direct setting type unavailable"),
                };
                return Ok(Command::write(id, raw));
            }
            SettingTarget::Property(setting) => setting,
            _ => anyhow::bail!("expected a direct property setting"),
        };
        if matches!(self, Self::CarpetSensitivity { .. }) {
            anyhow::ensure!(
                carpet_sensitivity(status).is_some(),
                "carpet sensitivity unavailable"
            );
        }
        let id = self.property();
        let reported = status.raw.get(&id).and_then(RawValue::as_i64);
        let range = if matches!(self, Self::Volume { .. }) {
            0..=100
        } else if matches!(self, Self::AutoEmptyFrequency { .. }) {
            0..=10
        } else if matches!(self, Self::CarpetSensitivity { .. }) {
            1..=3
        } else {
            0..=1
        };
        anyhow::ensure!(
            reported.is_some_and(|n| range.contains(&n)),
            "setting unavailable"
        );
        let mut commands = upstream.commands(status)?;
        anyhow::ensure!(commands.len() == 1, "expected a single setting write");
        Ok(commands.remove(0))
    }
}

/// Do not keep an expired optional DND observation visible while the rest of
/// the robot remains online. Preflight independently requires fresh values.
pub(crate) fn retain_fresh_dnd(settings: &mut Value, is_stale: impl Fn(PropId) -> bool) {
    let Some(fields) = settings.as_object_mut() else {
        return;
    };
    let task_list_reported = ["dndTaskList", "dndTaskEmptyRevision"]
        .iter()
        .any(|key| fields.get(*key).is_some_and(|value| !value.is_null()));
    if is_stale(DND_TASK) {
        for key in ["dndTaskList", "dndTaskEmptyRevision"] {
            if fields.contains_key(key) {
                fields.insert(key.into(), Value::Null);
            }
        }
    }
    let valid_window = match fields
        .get("dndSchedule")
        .and_then(|value| value.get("source"))
        .and_then(Value::as_str)
    {
        Some("task") => !is_stale(DND_TASK),
        Some("legacy") => [DND_ENABLED, DND_START, DND_END]
            .into_iter()
            .all(|id| !is_stale(id)),
        _ => false,
    };
    if !valid_window && fields.contains_key("dndSchedule") {
        fields.insert("dndSchedule".into(), Value::Null);
    }
    // A task-list can be valid even when the compatibility daily projection
    // is null. Do not let a legacy window override a reported list.
    let policy_window = if let Some(tasks) = fields
        .get("dndTaskList")
        .and_then(|list| list.get("tasks"))
        .and_then(Value::as_array)
    {
        !is_stale(DND_TASK)
            && tasks
                .iter()
                .any(|task| task["enabled"] == true && task["start"] != task["end"])
            && tasks
                .iter()
                .all(|task| task["enabled"] != true || task["start"] != task["end"])
    } else if task_list_reported {
        false
    } else {
        valid_window
            && fields
                .get("dndSchedule")
                .is_some_and(|window| window["enabled"] == true && window["start"] != window["end"])
    };
    let available = ["dndSchedule", "dndTaskList", "dndTaskEmptyRevision"]
        .iter()
        .any(|key| fields.get(*key).is_some_and(|value| !value.is_null()));
    fields.insert("dndReadUnavailable".into(), json!(!available));
    for (field, id) in [
        ("dndDisableResumeCleaning", DND_DISABLE_RESUME),
        ("dndDisableAutoEmpty", DND_DISABLE_EMPTY),
        ("dndReduceVolume", DND_REDUCE_VOLUME),
    ] {
        if (!policy_window || is_stale(id)) && fields.contains_key(field) {
            fields.insert(field.into(), Value::Null);
        }
    }
}

pub(crate) fn dnd_probe(
    status: &Status,
    is_stale: impl Fn(PropId) -> bool,
    known_task: bool,
) -> Value {
    let fields = [
        ("legacyEnabled", DND_ENABLED),
        ("legacyStart", DND_START),
        ("legacyEnd", DND_END),
        ("taskList", DND_TASK),
        ("disableResume", DND_DISABLE_RESUME),
        ("disableEmpty", DND_DISABLE_EMPTY),
        ("reduceVolume", DND_REDUCE_VOLUME),
    ];
    let mut probe = serde_json::Map::new();
    for (name, id) in fields {
        let observation = match status.raw.get(&id) {
            None => "missing",
            Some(_) if is_stale(id) => "stale",
            Some(_) if id == DND_TASK => {
                if editable_dnd_list(status).is_some() {
                    "valid"
                } else {
                    "invalid"
                }
            }
            Some(raw) if id == DND_START || id == DND_END => {
                if HhMm::decode(raw).is_ok() {
                    "valid"
                } else {
                    "invalid"
                }
            }
            Some(_) => {
                if reported_switch(status, id).is_some() {
                    "valid"
                } else {
                    "invalid"
                }
            }
        };
        probe.insert(name.into(), json!(observation));
    }
    // Distinguish an unsupported/unknown wire shape from a structurally
    // decoded list rejected by safety constraints, without exporting times
    // or raw task contents. Report the actual usable source after freshness.
    let shape = match status.raw.get(&DND_TASK) {
        None => "missing",
        Some(_) if is_stale(DND_TASK) => "stale",
        Some(_) if editable_dnd_list(status).is_some() => "usable",
        Some(raw) if decoded_dnd_list(raw).is_some() => "invalidListConstraints",
        Some(RawValue::Str(text)) => match serde_json::from_str::<Value>(text) {
            Ok(Value::Array(_)) => "invalidArray",
            Ok(Value::Object(_)) => "object",
            Ok(Value::Null) => "null",
            Ok(_) => "scalar",
            Err(_) => "invalidText",
        },
        Some(RawValue::Json(Value::Array(_))) => "invalidArray",
        Some(RawValue::Json(Value::Object(_))) => "object",
        Some(RawValue::Json(Value::Null)) => "null",
        Some(_) => "scalar",
    };
    probe.insert("taskListShape".into(), json!(shape));
    let mut projection = json!({
        "dndSchedule": dnd_schedule(status),
        "dndTaskList": dnd_task_list(status),
        "dndTaskEmptyRevision": empty_dnd_revision(status),
    });
    suppress_unobserved_task_fallback(&mut projection, status, known_task);
    retain_fresh_dnd(&mut projection, is_stale);
    let source =
        if !projection["dndTaskList"].is_null() || !projection["dndTaskEmptyRevision"].is_null() {
            "task"
        } else {
            projection["dndSchedule"]["source"]
                .as_str()
                .unwrap_or("unavailable")
        };
    probe.insert("selectedSource".into(), json!(source));
    Value::Object(probe)
}

pub(crate) fn retain_fresh_station(
    settings: &mut Value,
    status: &Status,
    is_stale: impl Fn(PropId) -> bool,
) {
    let Some(fields) = settings.as_object_mut() else {
        return;
    };
    for (field, ids) in [
        (
            "waterTemperature",
            StationGuard::WaterTemperature.properties(),
        ),
        ("mopPressure", StationGuard::MopPressure.properties()),
        ("mopTemperature", StationGuard::MopTemperature.properties()),
        ("batteryChargeLimit", &[BATTERY_CHARGE_LIMIT][..]),
        ("stainAvoidance", &[AI_OBSTACLE, crate::commands::ROUTE][..]),
        (
            "moppingWithDetergent",
            StationGuard::FloorDetergent.properties(),
        ),
        ("autoAddDetergent", &[AUTO_ADD_DETERGENT][..]),
        ("smartMopWashing", &[SMART_MOP_WASHING, SELF_CLEAN][..]),
        ("silentDrying", &[SILENT_DRYING][..]),
        ("autoDry", &[crate::commands::ROUTE][..]),
        ("smartDrying", &[crate::commands::ROUTE][..]),
        (
            "washFrequency",
            &[SELF_CLEAN, crate::commands::MODE, crate::commands::ROUTE][..],
        ),
    ] {
        if ids.iter().any(|id| is_stale(*id)) && fields.contains_key(field) {
            fields.insert(field.into(), Value::Null);
        }
    }
    if (is_stale(DRYING_TIME)
        || is_stale(crate::commands::ROUTE)
        || (status.raw.contains_key(&SILENT_DRYING) && is_stale(SILENT_DRYING)))
        && fields.contains_key("dryingTime")
    {
        fields.insert("dryingTime".into(), Value::Null);
    }
}

fn suppress_unobserved_task_fallback(settings: &mut Value, status: &Status, known_task: bool) {
    if known_task && !status.raw.contains_key(&DND_TASK) {
        for key in [
            "dndSchedule",
            "dndDisableResumeCleaning",
            "dndDisableAutoEmpty",
            "dndReduceVolume",
        ] {
            settings[key] = Value::Null;
        }
    }
}

pub fn values_for_robot(robot: &dreame::Robot, status: &Status) -> Value {
    let mut settings = values(status);
    if drying_profile(robot, status) {
        settings["dryingTime"] = json!(manual_drying_time(status));
    }
    suppress_unobserved_task_fallback(&mut settings, status, known_task_dnd(robot));
    if robot.has(dreame_model::Feature::MopExtend) == Some(true) {
        settings["mopPadSwing"] = Value::Null;
    }
    if !legacy_station_supported(robot) {
        settings["mopWashLevel"] = Value::Null;
    }
    if !legacy_washing_controls(robot) {
        settings["hotWashing"] = Value::Null;
        settings["ultraCleanMode"] = Value::Null;
    }
    settings
}

fn values(status: &Status) -> Value {
    let reported_bool = |siid, piid| {
        status
            .raw
            .get(&PropId::new(siid, piid))
            .and_then(RawValue::as_i64)
            .and_then(|value| match value {
                0 => Some(false),
                1 => Some(true),
                _ => None,
            })
    };
    // Serialize each field independently: serde_json's object macro recursively
    // expands its entire field list and exceeds the default recursion limit as
    // this API grows. Keep the flat wire shape (including explicit nulls).
    Value::Object(
        [
            (
                "volume",
                json!(status.volume.filter(|n| (0..=100).contains(n))),
            ),
            ("mopPressure", json!(mop_pressure(status))),
            ("mopTemperature", json!(mop_temperature(status))),
            ("batteryChargeLimit", json!(battery_charge_limit(status))),
            (
                "offPeakCharging",
                json!(off_peak_charging(status).map(ChargingWindow::from_report)),
            ),
            ("dndSchedule", json!(dnd_schedule(status))),
            ("dndTaskList", json!(dnd_task_list(status))),
            ("dndTaskEmptyRevision", json!(empty_dnd_revision(status))),
            (
                "dndDisableResumeCleaning",
                json!(dnd_policy(status, DND_DISABLE_RESUME)),
            ),
            (
                "dndDisableAutoEmpty",
                json!(dnd_policy(status, DND_DISABLE_EMPTY)),
            ),
            (
                "dndReduceVolume",
                json!(dnd_policy(status, DND_REDUCE_VOLUME)),
            ),
            ("childLock", json!(reported_bool(4, 27))),
            ("carpetBoost", json!(reported_bool(4, 12))),
            (
                "cleanCarpetsFirst",
                json!(direct_switch(status, CLEAN_CARPETS_FIRST)),
            ),
            (
                "sideBrushCarpetRotate",
                json!(direct_switch(status, SIDE_BRUSH_CARPET_ROTATE)),
            ),
            ("carpetStrategy", json!(carpet_strategy(status))),
            ("autoMountMop", json!(auto_mount_mop(status))),
            ("autoAddDetergent", json!(auto_add_detergent(status))),
            (
                "moppingWithDetergent",
                json!(mopping_with_detergent(status)),
            ),
            ("carpetSensitivity", json!(carpet_sensitivity(status))),
            ("resumeCleaning", json!(reported_bool(4, 11))),
            ("customizedCleaning", json!(reported_bool(4, 26))),
            ("selfClean", json!(reported_bool(4, 34))),
            (
                "smartMopWashing",
                json!(direct_switch(status, SMART_MOP_WASHING)),
            ),
            ("silentDrying", json!(direct_switch(status, SILENT_DRYING))),
            ("waterTemperature", json!(water_temperature(status))),
            ("washFrequency", json!(wash_frequency(status))),
            ("mopWashLevel", json!(mop_wash_level(status))),
            ("hotWashing", json!(hot_washing(status))),
            ("ultraCleanMode", json!(ultra_clean_mode(status))),
            ("stainAvoidance", json!(stain_avoidance(status))),
            ("autoDry", json!(auto_switch_value(status, AUTO_DRY))),
            ("mopExtend", json!(auto_switch_value(status, MOP_EXTEND))),
            ("sideReach", json!(auto_switch_value(status, SIDE_REACH))),
            (
                "collisionAvoidance",
                json!(auto_switch_value(status, COLLISION_AVOIDANCE)),
            ),
            (
                "floorDirection",
                json!(auto_switch_value(status, FLOOR_DIRECTION)),
            ),
            ("intensiveCarpet", json!(intensive_carpet(status))),
            (
                "gapCleaning",
                json!(auto_switch_value(status, GAP_CLEANING)),
            ),
            (
                "mopUnderFurniture",
                json!(auto_switch_value(status, MOP_UNDER_FURNITURE)),
            ),
            (
                "smartDrying",
                json!(auto_switch_value(status, SMART_DRYING)),
            ),
            ("fillLight", json!(auto_switch_value(status, FILL_LIGHT))),
            (
                "petFocusedCleaning",
                json!(auto_switch_value(status, PET_FOCUSED_CLEANING)),
            ),
            ("mopExtendFrequency", json!(mop_extend_frequency(status))),
            ("mopPadSwing", json!(mop_pad_swing(status))),
            (
                "autoRecleaning",
                json!(second_cleaning(status, keys::SMART_AUTO_MOP)),
            ),
            (
                "autoRewashing",
                json!(second_cleaning(status, keys::SMART_AUTO_WASH)),
            ),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_owned(), value))
        .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_projection_preserves_flat_wire_contract_and_explicit_nulls() {
        let mut status = Status {
            volume: None,
            ..Status::default()
        };
        let empty = values(&status);
        let fields = empty.as_object().expect("settings object");
        let expected = [
            "volume",
            "mopPressure",
            "mopTemperature",
            "batteryChargeLimit",
            "offPeakCharging",
            "dndSchedule",
            "dndTaskList",
            "dndTaskEmptyRevision",
            "dndDisableResumeCleaning",
            "dndDisableAutoEmpty",
            "dndReduceVolume",
            "childLock",
            "carpetBoost",
            "cleanCarpetsFirst",
            "sideBrushCarpetRotate",
            "carpetStrategy",
            "autoMountMop",
            "autoAddDetergent",
            "moppingWithDetergent",
            "carpetSensitivity",
            "resumeCleaning",
            "customizedCleaning",
            "selfClean",
            "smartMopWashing",
            "silentDrying",
            "waterTemperature",
            "washFrequency",
            "mopWashLevel",
            "hotWashing",
            "ultraCleanMode",
            "stainAvoidance",
            "autoDry",
            "mopExtend",
            "sideReach",
            "collisionAvoidance",
            "floorDirection",
            "intensiveCarpet",
            "gapCleaning",
            "mopUnderFurniture",
            "smartDrying",
            "fillLight",
            "petFocusedCleaning",
            "mopExtendFrequency",
            "mopPadSwing",
            "autoRecleaning",
            "autoRewashing",
        ];
        assert_eq!(fields.len(), expected.len());
        for key in expected {
            assert_eq!(
                fields.get(key),
                Some(&Value::Null),
                "missing or non-null {key}"
            );
        }

        status.volume = Some(55);
        status.update(PropId::new(4, 27), &RawValue::Int(0));
        status.update(CARPET_BOOST, &RawValue::Int(1));
        status.update(CARPET_SENSITIVITY, &RawValue::Int(2));
        status.update(DND_TASK, &RawValue::Str("[]".into()));
        let reported = values(&status);
        assert_eq!(reported.as_object().unwrap().len(), fields.len());
        assert_eq!(reported["volume"], json!(55));
        assert_eq!(reported["childLock"], json!(false));
        assert_eq!(reported["carpetBoost"], json!(true));
        assert_eq!(reported["carpetSensitivity"], json!("medium"));
        assert_eq!(reported["dndSchedule"]["source"], json!("task"));
        assert_eq!(reported["dndSchedule"]["enabled"], json!(false));
        assert!(reported["dndTaskEmptyRevision"].is_string());
        assert!(reported["dndTaskList"].is_null());
        assert!(reported["waterTemperature"].is_null());

        status.volume = Some(101);
        assert!(values(&status)["volume"].is_null());
    }

    #[test]
    fn advanced_levels_require_live_known_integer_values_and_manual_mop_context() {
        let mut status = Status::new(dreame_model::DecodeContext {
            self_wash_base: true,
            ..Default::default()
        });
        let pressure = DeviceSetting::MopPressure {
            value: MopPressure::Normal,
        };
        let temperature = DeviceSetting::MopTemperature {
            value: MopTemperature::Warm,
        };
        let limit = DeviceSetting::BatteryChargeLimit { value: 80 };
        assert!(pressure.command(&status).is_err());
        assert!(temperature.command(&status).is_err());
        assert!(limit.command(&status).is_err());
        status.update(BATTERY_CHARGE_LIMIT, &RawValue::Int(100));
        assert_eq!(
            limit.command(&status).unwrap(),
            Command::write(BATTERY_CHARGE_LIMIT, RawValue::Int(80))
        );
        for value in [0, 79, 85, 95, 101] {
            assert!(
                DeviceSetting::BatteryChargeLimit { value }
                    .command(&status)
                    .is_err()
            );
        }
        status.update(BATTERY_CHARGE_LIMIT, &RawValue::Int(85));
        assert!(limit.command(&status).is_err());
        status.update(MOP_PRESSURE, &RawValue::Int(0));
        status.update(MOP_TEMPERATURE, &RawValue::Int(0));
        status.update(crate::commands::MODE, &RawValue::Int(0x02_0a_01));
        status.update(
            crate::commands::ROUTE,
            &RawValue::Str(json!([{"k":keys::SMART_HOST,"v":0}]).to_string()),
        );
        status.update(crate::commands::CUSTOMIZED_CLEANING, &RawValue::Int(0));
        assert!(pressure.command(&status).is_err());
        status.update(crate::commands::WATER_TANK, &RawValue::Int(1));
        assert_eq!(
            pressure.command(&status).unwrap(),
            Command::write(MOP_PRESSURE, RawValue::Int(2))
        );
        assert_eq!(
            temperature.command(&status).unwrap(),
            Command::write(MOP_TEMPERATURE, RawValue::Int(1))
        );
        let before = StationGuard::MopPressure.dependencies(&status).unwrap();
        status.update(MOP_PRESSURE, &RawValue::Int(2));
        assert_eq!(
            StationGuard::MopPressure.dependencies(&status).unwrap(),
            before
        );
        let mut projection = values(&status);
        retain_fresh_station(&mut projection, &status, |id| {
            id == crate::commands::WATER_TANK
        });
        assert!(projection["mopPressure"].is_null());
        assert!(projection["mopTemperature"].is_null());
        status.update(crate::commands::CUSTOMIZED_CLEANING, &RawValue::Int(1));
        assert!(pressure.command(&status).is_err());
        status.update(crate::commands::CUSTOMIZED_CLEANING, &RawValue::Int(0));
        status.update(
            crate::commands::ROUTE,
            &RawValue::Str(json!([{"k":keys::SMART_HOST,"v":1}]).to_string()),
        );
        assert!(temperature.command(&status).is_err());
        status.update(
            crate::commands::ROUTE,
            &RawValue::Str(json!([{"k":keys::SMART_HOST,"v":0}]).to_string()),
        );
        status.update(MOP_PRESSURE, &RawValue::Int(1));
        assert!(pressure.command(&status).is_err());
        status.update(MOP_TEMPERATURE, &RawValue::Bool(false));
        assert!(temperature.command(&status).is_err());
    }

    #[test]
    fn ai_mask_requires_unsigned_integer_and_stale_sensor_hides_liquid_avoidance() {
        let mut status = Status::default();
        status.update(AI_OBSTACLE, &RawValue::Int(2056));
        assert_eq!(ai_obstacle_mask(&status), Some(2056));
        status.update(
            crate::commands::ROUTE,
            &RawValue::Str(r#"[{"k":"StainIdentify","v":2}]"#.into()),
        );
        let mut projection = values(&status);
        assert_eq!(projection["stainAvoidance"], json!(true));
        retain_fresh_station(&mut projection, &status, |id| id == AI_OBSTACLE);
        assert!(projection["stainAvoidance"].is_null());
        for raw in [
            RawValue::Int(-1),
            RawValue::Int(i64::from(u32::MAX) + 1),
            RawValue::Bool(true),
            RawValue::Str("2056".into()),
        ] {
            status.update(AI_OBSTACLE, &raw);
            assert!(ai_obstacle_mask(&status).is_none());
            assert!(stain_avoidance(&status).is_none());
        }
    }

    #[test]
    fn drying_duration_is_bounded_and_requires_compatible_observed_settings() {
        let mut status = Status::new(dreame_model::DecodeContext {
            self_wash_base: true,
            ..Default::default()
        });
        let request = DeviceSetting::DryingTime { value: 4 };
        assert!(request.command(&status).is_err());
        status.update(DRYING_TIME, &RawValue::Int(3));
        status.update(
            crate::commands::ROUTE,
            &RawValue::Str(r#"[{"k":"AutoDry","v":1},{"k":"SmartDrying","v":0}]"#.into()),
        );
        status.update(SILENT_DRYING, &RawValue::Int(0));
        assert_eq!(manual_drying_time(&status), Some(3));
        assert_eq!(
            request.command(&status).unwrap(),
            Command::write(DRYING_TIME, RawValue::Int(4))
        );
        assert!(!request.can_set_while_busy());
        for value in [0, 1, 5, 12, 255] {
            assert!(
                DeviceSetting::DryingTime { value }
                    .command(&status)
                    .is_err()
            );
        }
        status.update(SILENT_DRYING, &RawValue::Int(1));
        assert!(request.command(&status).is_err());
        status.update(SILENT_DRYING, &RawValue::Int(2));
        assert!(request.command(&status).is_err());
        status.update(SILENT_DRYING, &RawValue::Int(0));
        for (auto, smart) in [(0, 0), (1, 1), (1, 9)] {
            status.update(
                crate::commands::ROUTE,
                &RawValue::Str(
                    json!([{"k":"AutoDry","v":auto},{"k":"SmartDrying","v":smart}]).to_string(),
                ),
            );
            assert!(request.command(&status).is_err());
        }
        assert!(
            serde_json::from_value::<DeviceSetting>(json!({"kind":"dryingTime","value":2.5}))
                .is_err()
        );
    }

    #[test]
    fn wash_frequency_is_read_only_and_requires_a_consistent_packed_report() {
        let mut status = Status::new(dreame_model::DecodeContext {
            self_wash_base: true,
            ..Default::default()
        });
        status.update(SELF_CLEAN, &RawValue::Int(1));
        for (method, interval, expected) in [
            (1, 10, json!({"method":"area","interval":10})),
            (2, 15, json!({"method":"time","interval":15})),
            (3, 0, json!({"method":"room","interval":null})),
            (4, 15, json!({"method":"smart","interval":null})),
            (3, 15, Value::Null),
            (1, 0, Value::Null),
            (9, 15, Value::Null),
        ] {
            status.update(
                crate::commands::ROUTE,
                &RawValue::Str(json!([{"k":keys::BACK_WASH_TYPE,"v":method}]).to_string()),
            );
            status.update(
                crate::commands::MODE,
                &RawValue::Int(0x020000 | (interval << 8)),
            );
            assert_eq!(values(&status)["washFrequency"], expected);
        }
    }

    #[test]
    fn stale_station_dependencies_hide_their_selectors() {
        let mut status = Status::default();
        status.update(SILENT_DRYING, &RawValue::Int(0));
        let mut settings = json!({"dryingTime":3,"waterTemperature":"warm","washFrequency":{"method":"time","interval":10},"autoDry":true});
        retain_fresh_station(&mut settings, &status, |id| {
            id == SILENT_DRYING || id == SMART_MOP_WASHING || id == crate::commands::MODE
        });
        assert!(settings["dryingTime"].is_null());
        assert!(settings["waterTemperature"].is_null());
        assert!(settings["washFrequency"].is_null());
        assert_eq!(settings["autoDry"], true);
    }

    #[test]
    fn legacy_dnd_changes_one_field_and_rejects_conflicting_or_unknown_windows() {
        let mut status = Status::default();
        let start = DeviceSetting::DndStart {
            value: HhMm::new(23, 30).unwrap(),
        };
        let end = DeviceSetting::DndEnd {
            value: HhMm::new(22, 0).unwrap(),
        };
        assert!(start.command(&status).is_err());
        status.update(DND_ENABLED, &RawValue::Int(1));
        status.update(DND_START, &RawValue::Str("22:00".into()));
        status.update(DND_END, &RawValue::Str("08:00".into()));
        assert_eq!(
            values(&status)["dndSchedule"],
            json!({"source":"legacy","enabled":true,"start":"22:00","end":"08:00"})
        );
        assert_eq!(start.read_properties(), DND_WINDOW_PROPERTIES.to_vec());
        assert_eq!(
            start.command(&status).unwrap(),
            Command::write(DND_START, RawValue::Str("23:30".into()))
        );
        assert!(end.command(&status).is_err());
        assert_eq!(
            DeviceSetting::DndEnabled { value: false }
                .command(&status)
                .unwrap(),
            Command::write(DND_ENABLED, RawValue::Int(0))
        );
        assert!(!start.can_set_while_busy());
        assert!(
            serde_json::from_value::<DeviceSetting>(json!({"kind":"dndStart","value":"8:00"}))
                .is_err()
        );
        status.update(DND_TASK, &RawValue::Str("[]".into()));
        assert!(start.command(&status).is_err());
    }

    #[test]
    fn valid_legacy_window_survives_unusable_task_observation_as_in_both_hardware_reports() {
        // Both exported diagnostics report valid 5:1–5:3 and invalid 5:4.
        // The exports omit raw values; these inputs exercise representative
        // invalid shapes, not purported captures of the devices' raw payloads.
        for raw in [
            RawValue::Int(0),
            RawValue::Json(Value::Null),
            RawValue::Str("null".into()),
            RawValue::Str("{}".into()),
            RawValue::Str("not-json".into()),
            RawValue::Str(r#"[{"id":1}]"#.into()),
        ] {
            for policies_reported in [false, true] {
                let mut status = Status::default();
                status.update(DND_ENABLED, &RawValue::Bool(true));
                status.update(DND_START, &RawValue::Str("22:00".into()));
                status.update(DND_END, &RawValue::Str("08:00".into()));
                status.update(DND_TASK, &raw);
                for id in DND_POLICY_PROPERTIES {
                    if policies_reported {
                        status.update(*id, &RawValue::Int(0));
                    }
                }
                let mut projection = values(&status);
                retain_fresh_dnd(&mut projection, |_| false);
                assert_eq!(
                    projection["dndSchedule"],
                    json!({"source":"legacy","enabled":true,"start":"22:00","end":"08:00"})
                );
                assert_eq!(projection["dndReadUnavailable"], false);
                assert!(projection["dndTaskList"].is_null());
                assert!(projection["dndTaskEmptyRevision"].is_null());
                let probe = dnd_probe(&status, |_| false, true);
                assert_eq!(probe["taskList"], "invalid");
                assert_eq!(probe["selectedSource"], "legacy");
                let enabled = DeviceSetting::DndEnabled { value: false };
                let start = DeviceSetting::DndStart {
                    value: HhMm::new(23, 30).unwrap(),
                };
                let end = DeviceSetting::DndEnd {
                    value: HhMm::new(7, 0).unwrap(),
                };
                assert_eq!(
                    enabled.command(&status).unwrap(),
                    Command::write(DND_ENABLED, RawValue::Bool(false))
                );
                assert_eq!(
                    start.command(&status).unwrap(),
                    Command::write(DND_START, RawValue::Str("23:30".into()))
                );
                assert_eq!(
                    end.command(&status).unwrap(),
                    Command::write(DND_END, RawValue::Str("07:00".into()))
                );
                for (request, id, field) in [
                    (
                        DeviceSetting::DndDisableResumeCleaning { value: true },
                        DND_DISABLE_RESUME,
                        "dndDisableResumeCleaning",
                    ),
                    (
                        DeviceSetting::DndDisableAutoEmpty { value: true },
                        DND_DISABLE_EMPTY,
                        "dndDisableAutoEmpty",
                    ),
                    (
                        DeviceSetting::DndReduceVolume { value: true },
                        DND_REDUCE_VOLUME,
                        "dndReduceVolume",
                    ),
                ] {
                    assert_eq!(
                        projection[field].as_bool(),
                        policies_reported.then_some(false)
                    );
                    if policies_reported {
                        assert_eq!(
                            request.command(&status).unwrap(),
                            Command::write(id, RawValue::Int(1))
                        );
                    } else {
                        assert!(request.command(&status).is_err());
                    }
                }
                // Never initialize or overwrite the undecodable task list.
                let task: DeviceSetting = serde_json::from_value(json!({"kind":"dndTaskWindow","value":{"enabled":true,"start":"23:30","end":"07:00"}})).unwrap();
                assert!(task.command(&status).is_err());
                retain_fresh_dnd(&mut projection, |id| id == DND_START);
                assert!(projection["dndSchedule"].is_null());
                assert!(projection["dndDisableAutoEmpty"].is_null());
                assert_eq!(projection["dndReadUnavailable"], true);
                assert_eq!(
                    dnd_probe(&status, |id| id == DND_START, true)["selectedSource"],
                    "unavailable"
                );
            }
        }
    }

    #[test]
    fn usable_task_list_always_wins_over_legacy_even_when_empty_weekly_or_disabled() {
        let mut status = Status::default();
        status.update(DND_ENABLED, &RawValue::Int(1));
        status.update(DND_START, &RawValue::Str("22:00".into()));
        status.update(DND_END, &RawValue::Str("08:00".into()));
        status.update(DND_DISABLE_EMPTY, &RawValue::Int(0));
        let legacy = DeviceSetting::DndEnabled { value: false };
        for (raw, policy_available) in [
            ("", false),
            ("[]", false),
            (
                r#"[{"id":1,"en":false,"st":"22:00","et":"08:00","wk":127}]"#,
                false,
            ),
            (
                r#"[{"id":1,"en":true,"st":"22:00","et":"08:00","wk":31}]"#,
                true,
            ),
            (
                r#"[{"id":1,"en":true,"st":"22:00","et":"08:00","wk":127},{"id":2,"en":false,"st":"14:00","et":"16:00","wk":127}]"#,
                true,
            ),
        ] {
            status.update(DND_TASK, &RawValue::Str(raw.into()));
            let mut projection = values(&status);
            assert!(legacy.command(&status).is_err());
            assert_ne!(projection["dndSchedule"]["source"], "legacy");
            assert_eq!(
                projection["dndDisableAutoEmpty"].as_bool(),
                policy_available.then_some(false)
            );
            assert_eq!(
                dnd_probe(&status, |_| false, true)["selectedSource"],
                "task"
            );
            retain_fresh_dnd(&mut projection, |id| id == DND_TASK);
            assert_eq!(projection["dndReadUnavailable"], true);
            assert!(projection["dndDisableAutoEmpty"].is_null());
            assert_eq!(
                dnd_probe(&status, |id| id == DND_TASK, true)["selectedSource"],
                "unavailable"
            );
        }
    }

    #[test]
    fn invalid_task_and_incomplete_legacy_observations_never_enable_writes() {
        let mut status = Status::default();
        status.update(DND_TASK, &RawValue::Str("{}".into()));
        status.update(DND_ENABLED, &RawValue::Bool(true));
        status.update(DND_START, &RawValue::Str("22:00".into()));
        assert!(values(&status)["dndSchedule"].is_null());
        assert!(
            DeviceSetting::DndEnabled { value: false }
                .command(&status)
                .is_err()
        );
        status.update(DND_END, &RawValue::Str("08:00".into()));
        status.update(DND_ENABLED, &RawValue::Int(2));
        assert!(values(&status)["dndSchedule"].is_null());
        assert!(
            DeviceSetting::DndEnabled { value: false }
                .command(&status)
                .is_err()
        );
        status.update(DND_ENABLED, &RawValue::Bool(true));
        status.raw.remove(&DND_TASK);
        assert_eq!(
            dnd_probe(&status, |_| false, false)["selectedSource"],
            "legacy"
        );
        assert_eq!(
            dnd_probe(&status, |_| false, true)["selectedSource"],
            "unavailable"
        );
    }

    #[test]
    fn explicitly_empty_dnd_task_text_supports_creation_but_invalid_text_does_not() {
        let mut status = Status::default();
        assert!(values(&status)["dndTaskEmptyRevision"].is_null());
        for raw in [
            RawValue::Str(String::new()),
            RawValue::Str("[]".into()),
            RawValue::Json(json!([])),
        ] {
            status.update(DND_TASK, &raw);
            assert_eq!(dnd_task_json(&raw), Some(json!([])));
            let mut projection = values(&status);
            let revision = empty_dnd_revision(&status).unwrap();
            assert_eq!(projection["dndTaskEmptyRevision"], json!(revision));
            retain_fresh_dnd(&mut projection, |_| false);
            assert_eq!(projection["dndReadUnavailable"], false);
            let command = DeviceSetting::DndTaskAdd {
                value: DndTaskAdd {
                    revision,
                    window: ChargingWindow {
                        enabled: true,
                        start: HhMm::new(22, 0).unwrap(),
                        end: HhMm::new(8, 0).unwrap(),
                    },
                },
            }
            .command(&status)
            .unwrap();
            let Command::SetProperty { id, value } = command else {
                panic!("expected list write")
            };
            assert_eq!(id, DND_TASK);
            assert_eq!(
                dnd_task_json(&value),
                Some(json!([{"id":1,"en":true,"st":"22:00","et":"08:00","wk":127,"ss":0}]))
            );
            retain_fresh_dnd(&mut projection, |id| id == DND_TASK);
            assert_eq!(projection["dndReadUnavailable"], true);
        }
        for raw in [
            RawValue::Str(" ".into()),
            RawValue::Str("null".into()),
            RawValue::Str("{}".into()),
            RawValue::Json(Value::Null),
        ] {
            status.update(DND_TASK, &raw);
            assert!(dnd_task_json(&raw).is_none());
            assert!(empty_dnd_revision(&status).is_none());
            assert_eq!(dnd_probe(&status, |_| false, true)["taskList"], "invalid");
        }
        assert!(
            DND_SETTINGS
                .iter()
                .all(|id| requires_direct_observation(*id))
        );
    }

    #[test]
    fn expired_optional_dnd_reports_do_not_remain_editable() {
        let mut settings = json!({"dndSchedule":{"source":"legacy","enabled":true,"start":"22:00","end":"08:00"},"dndReduceVolume":true,"volume":50});
        retain_fresh_dnd(&mut settings, |id| id == DND_REDUCE_VOLUME);
        assert!(settings["dndSchedule"].is_object());
        assert!(settings["dndReduceVolume"].is_null());
        settings["dndReduceVolume"] = json!(true);
        retain_fresh_dnd(&mut settings, |id| id == DND_END);
        assert!(settings["dndSchedule"].is_null());
        assert!(settings["dndReduceVolume"].is_null());
        assert_eq!(settings["volume"], json!(50));
    }

    #[test]
    fn dnd_policies_require_an_enabled_known_window_and_binary_property() {
        for (request, id, field) in [
            (
                DeviceSetting::DndDisableResumeCleaning { value: true },
                DND_DISABLE_RESUME,
                "dndDisableResumeCleaning",
            ),
            (
                DeviceSetting::DndDisableAutoEmpty { value: true },
                DND_DISABLE_EMPTY,
                "dndDisableAutoEmpty",
            ),
            (
                DeviceSetting::DndReduceVolume { value: true },
                DND_REDUCE_VOLUME,
                "dndReduceVolume",
            ),
        ] {
            let mut status = Status::default();
            status.update(id, &RawValue::Int(0));
            assert!(request.command(&status).is_err());
            status.update(
                DND_TASK,
                &RawValue::Str(
                    r#"[{"id":1,"en":true,"st":"22:00","et":"08:00","wk":127,"ss":0}]"#.into(),
                ),
            );
            assert_eq!(values(&status)[field], json!(false));
            assert_eq!(
                request.command(&status).unwrap(),
                Command::write(id, RawValue::Int(1))
            );
            assert!(request.read_properties().contains(&DND_TASK));
            status.update(id, &RawValue::Int(2));
            assert!(request.command(&status).is_err());
        }
    }

    #[test]
    fn dnd_policies_follow_the_full_task_list_and_independent_freshness() {
        let request = DeviceSetting::DndDisableAutoEmpty { value: true };
        let mut status = Status::default();
        status.update(DND_DISABLE_EMPTY, &RawValue::Int(0));
        for (raw, allowed) in [
            (
                r#"[{"id":1,"en":true,"st":"22:00","et":"08:00","wk":31},{"id":2,"en":false,"st":"14:00","et":"16:00","wk":127}]"#,
                true,
            ),
            (
                r#"[{"id":1,"en":true,"st":"22:00","et":"08:00","wk":31}]"#,
                true,
            ),
            (
                r#"[{"id":1,"en":false,"st":"22:00","et":"08:00","wk":31}]"#,
                false,
            ),
            (
                r#"[{"id":1,"en":true,"st":"22:00","et":"22:00","wk":127}]"#,
                false,
            ),
            (
                r#"[{"id":1,"en":true,"st":"22:00","et":"08:00","wk":127},{"id":1,"en":true,"st":"14:00","et":"16:00","wk":127}]"#,
                false,
            ),
            ("[]", false),
            ("{}", false),
        ] {
            status.update(DND_TASK, &RawValue::Str(raw.into()));
            let projection = values(&status);
            assert_eq!(
                projection["dndDisableAutoEmpty"].as_bool(),
                allowed.then_some(false)
            );
            assert_eq!(request.command(&status).is_ok(), allowed);
            if allowed {
                assert_eq!(
                    request.command(&status).unwrap(),
                    Command::write(DND_DISABLE_EMPTY, RawValue::Int(1))
                );
                let mut fresh = projection.clone();
                retain_fresh_dnd(&mut fresh, |id| id == DND_END);
                assert_eq!(fresh["dndDisableAutoEmpty"], false);
                retain_fresh_dnd(&mut fresh, |id| id == DND_DISABLE_EMPTY);
                assert!(fresh["dndDisableAutoEmpty"].is_null());
                let mut stale = projection;
                retain_fresh_dnd(&mut stale, |id| id == DND_TASK);
                assert!(stale["dndDisableAutoEmpty"].is_null());
            }
        }
    }

    #[test]
    fn floor_detergent_requires_an_independent_binary_setting_and_valid_cartridge() {
        let on = DeviceSetting::MoppingWithDetergent { value: true };
        let off = DeviceSetting::MoppingWithDetergent { value: false };
        let mut status = Status::new(dreame_model::DecodeContext {
            self_wash_base: true,
            ..Default::default()
        });
        status.update(AUTO_ADD_DETERGENT, &RawValue::Int(0));
        status.update(MOPPING_WITH_DETERGENT, &RawValue::Int(0));
        assert!(on.command(&status).is_err());
        for (cartridge, allowed) in [(0, true), (1, false), (2, true), (9, false)] {
            status.update(DETERGENT_STATUS, &RawValue::Int(cartridge));
            assert_eq!(
                values(&status)["moppingWithDetergent"].as_bool(),
                allowed.then_some(false)
            );
            assert_eq!(on.command(&status).is_ok(), allowed);
        }
        status.update(DETERGENT_STATUS, &RawValue::Int(0));
        assert_eq!(
            on.read_properties(),
            vec![MOPPING_WITH_DETERGENT, AUTO_ADD_DETERGENT, DETERGENT_STATUS]
        );
        assert_eq!(
            on.command(&status).unwrap(),
            Command::write(MOPPING_WITH_DETERGENT, RawValue::Int(1))
        );
        assert_eq!(
            off.command(&status).unwrap(),
            Command::write(MOPPING_WITH_DETERGENT, RawValue::Int(0))
        );
        let mut projection = values(&status);
        retain_fresh_station(&mut projection, &status, |id| id == DETERGENT_STATUS);
        assert!(projection["moppingWithDetergent"].is_null());
        for code in [2, 3, 9] {
            status.update(AUTO_ADD_DETERGENT, &RawValue::Int(code));
            assert!(on.command(&status).is_err());
        }
        status.update(AUTO_ADD_DETERGENT, &RawValue::Int(1));
        status.update(MOPPING_WITH_DETERGENT, &RawValue::Int(2));
        assert!(on.command(&status).is_err());
        assert!(!on.can_set_while_busy());
        assert!(
            serde_json::from_value::<DeviceSetting>(
                json!({"kind":"moppingWithDetergent","value":1})
            )
            .is_err()
        );
    }

    #[test]
    fn daily_dnd_task_preserves_identity_and_vendor_fields_and_never_overwrites_other_schedules() {
        let request: DeviceSetting = serde_json::from_value(
            json!({"kind":"dndTaskWindow","value":{"enabled":true,"start":"23:30","end":"06:15"}}),
        )
        .unwrap();
        for (raw, allowed) in [
            (
                r#"[{"id":9,"en":false,"st":"22:00","et":"08:00","wk":127,"ss":3,"vendor":{"x":1}}]"#,
                true,
            ),
            ("[]", true),
            (
                r#"[{"id":9,"en":true,"st":"22:00","et":"08:00","wk":31,"ss":0}]"#,
                false,
            ),
            (
                r#"[{"id":1,"en":true,"st":"22:00","et":"08:00","wk":127},{"id":2,"en":false,"st":"14:00","et":"16:00","wk":127}]"#,
                false,
            ),
            ("{}", false),
        ] {
            let mut status = Status::default();
            status.update(DND_TASK, &RawValue::Str(raw.into()));
            assert_eq!(values(&status)["dndSchedule"].is_object(), allowed);
            assert_eq!(request.command(&status).is_ok(), allowed);
            if allowed {
                let Command::SetProperty { id, value } = request.command(&status).unwrap() else {
                    panic!("expected DND write")
                };
                assert_eq!(id, DND_TASK);
                let output = dnd_task_json(&value).unwrap();
                assert_eq!(output[0]["en"], json!(true));
                assert_eq!(output[0]["st"], json!("23:30"));
                assert_eq!(output[0]["et"], json!("06:15"));
                assert_eq!(output[0]["wk"], json!(127));
                if raw != "[]" {
                    assert_eq!(output[0]["id"], json!(9));
                    assert_eq!(output[0]["ss"], json!(3));
                    assert_eq!(output[0]["vendor"], json!({"x":1}));
                } else {
                    assert_eq!(output[0]["id"], json!(1));
                }
            }
        }
    }

    #[test]
    fn existing_dnd_list_edits_one_task_with_revision_and_preserves_other_data() {
        let mut status = Status::default();
        let original = json!([{"id":1,"en":true,"st":"22:00","et":"08:00","wk":31,"ss":0,"vendor":1},
            {"id":2,"en":false,"st":"14:00","et":"16:00","wk":127,"ss":3,"vendor":{"x":2}}]);
        status.update(DND_TASK, &RawValue::Str(original.to_string()));
        let projection = values(&status)["dndTaskList"].clone();
        assert_eq!(projection["tasks"][0]["weekdays"], json!(31));
        assert!(projection["tasks"][0].get("vendor").is_none());
        let request: DeviceSetting = serde_json::from_value(json!({"kind":"dndTaskEdit","value":{
            "id":2,"revision":projection["revision"],"window":{"enabled":true,"start":"13:30","end":"16:00"}}})).unwrap();
        let Command::SetProperty { id, value } = request.command(&status).unwrap() else {
            panic!("expected write")
        };
        assert_eq!(id, DND_TASK);
        let mut expected = original.clone();
        expected[1]["en"] = json!(true);
        expected[1]["st"] = json!("13:30");
        assert_eq!(dnd_task_json(&value), Some(expected));
        let mut changed = original.clone();
        changed[0]["vendor"] = json!(2);
        status.update(DND_TASK, &RawValue::Str(changed.to_string()));
        assert!(request.command(&status).is_err());
        changed[1]["id"] = json!(1);
        status.update(DND_TASK, &RawValue::Str(changed.to_string()));
        assert!(values(&status)["dndTaskList"].is_null());
        let mut settings = json!({"dndTaskList":projection});
        retain_fresh_dnd(&mut settings, |id| id == DND_TASK);
        assert!(settings["dndTaskList"].is_null());
    }

    #[test]
    fn dnd_management_preserves_other_tasks_and_requires_the_full_revision() {
        let mut status = Status::default();
        let original =
            json!([{"id":9,"en":true,"st":"22:00","et":"08:00","wk":31,"ss":3,"vendor":{"x":1}}]);
        status.update(DND_TASK, &RawValue::Str(original.to_string()));
        let projection = values(&status)["dndTaskList"].clone();
        assert_eq!(projection["managementSupported"], json!(true));
        let add: DeviceSetting = serde_json::from_value(json!({"kind":"dndTaskAdd","value":{
            "revision":projection["revision"],"window":{"enabled":true,"start":"14:00","end":"16:00"}}})).unwrap();
        assert_eq!(add.read_properties(), vec![DND_TASK]);
        assert!(add.refresh_properties().contains(&DND_TASK));
        assert!(!add.can_set_while_busy());
        assert!(add.command(&Status::default()).is_err());
        let Command::SetProperty { id, value } = add.command(&status).unwrap() else {
            panic!("expected write")
        };
        assert_eq!(id, DND_TASK);
        let expected =
            json!([original[0], {"id":10,"en":true,"st":"14:00","et":"16:00","wk":127,"ss":0}]);
        assert_eq!(dnd_task_json(&value), Some(expected.clone()));
        status.update(DND_TASK, &value);
        assert!(add.command(&status).is_err()); // stale add cannot be replayed
        let current = values(&status)["dndTaskList"].clone();
        let delete: DeviceSetting = serde_json::from_value(
            json!({"kind":"dndTaskDelete","value":{"id":10,"revision":current["revision"]}}),
        )
        .unwrap();
        let Command::SetProperty { id, value } = delete.command(&status).unwrap() else {
            panic!("expected write")
        };
        assert_eq!(id, DND_TASK);
        assert_eq!(dnd_task_json(&value), Some(original.clone()));
        let mut changed = expected.clone();
        changed[0]["vendor"] = json!(2);
        status.update(DND_TASK, &RawValue::Str(changed.to_string()));
        assert!(delete.command(&status).is_err());
        status.update(DND_TASK, &value);
        assert!(delete.command(&status).is_err());
    }

    #[test]
    fn empty_dnd_revision_and_last_task_deletion_are_distinct_from_missing_reports() {
        let mut status = Status::default();
        assert!(values(&status)["dndTaskEmptyRevision"].is_null());
        status.update(DND_TASK, &RawValue::Str("[]".into()));
        let mut projection = values(&status);
        assert!(projection["dndTaskList"].is_null());
        let revision = projection["dndTaskEmptyRevision"].clone();
        assert!(revision.is_string());
        retain_fresh_dnd(&mut projection, |id| id == DND_TASK);
        assert!(projection["dndTaskEmptyRevision"].is_null());
        let add: DeviceSetting = serde_json::from_value(json!({"kind":"dndTaskAdd","value":{
            "revision":revision,"window":{"enabled":false,"start":"14:00","end":"16:00"}}}))
        .unwrap();
        let Command::SetProperty { value, .. } = add.command(&status).unwrap() else {
            panic!("expected write")
        };
        status.update(DND_TASK, &value);
        let projection = values(&status);
        assert_eq!(projection["dndTaskList"]["tasks"][0]["id"], json!(1));
        assert!(projection["dndTaskEmptyRevision"].is_null());
        let delete: DeviceSetting = serde_json::from_value(json!({"kind":"dndTaskDelete","value":{
            "id":1,"revision":projection["dndTaskList"]["revision"]}}))
        .unwrap();
        let Command::SetProperty { value, .. } = delete.command(&status).unwrap() else {
            panic!("expected write")
        };
        assert_eq!(dnd_task_json(&value), Some(json!([])));
        status.update(DND_TASK, &value);
        assert!(delete.command(&status).is_err());
    }

    #[test]
    fn charging_window_requires_report_and_preserves_firmware_fields() {
        let request: DeviceSetting = serde_json::from_value(json!({
            "kind":"offPeakCharging", "value":{"enabled":true,"start":"23:30","end":"06:15"}
        }))
        .unwrap();
        assert_eq!(request.read_properties(), vec![OFF_PEAK_CHARGING]);
        assert!(!request.can_set_while_busy());
        assert!(request.command(&Status::default()).is_err());
        let mut status = Status::default();
        status.update(
            OFF_PEAK_CHARGING,
            &RawValue::Str(
                r#"{"enable":false,"startTime":"22:00","endTime":"08:00","vendor":{"version":2}}"#
                    .into(),
            ),
        );
        assert_eq!(
            values(&status)["offPeakCharging"],
            json!({"enabled":false,"start":"22:00","end":"08:00"})
        );
        let Command::SetProperty { id, value } = request.command(&status).unwrap() else {
            panic!("expected write")
        };
        assert_eq!(id, OFF_PEAK_CHARGING);
        let decoded = OffPeakCharging::decode(&value).unwrap();
        assert!(decoded.enable);
        assert_eq!(decoded.start.to_string(), "23:30");
        assert_eq!(decoded.end.to_string(), "06:15");
        assert_eq!(decoded.extra["vendor"], json!({"version":2}));
        let empty: DeviceSetting = serde_json::from_value(json!({"kind":"offPeakCharging","value":{"enabled":true,"start":"08:00","end":"08:00"}})).unwrap();
        assert!(empty.command(&status).is_err());
        let disabled: DeviceSetting = serde_json::from_value(json!({"kind":"offPeakCharging","value":{"enabled":false,"start":"08:00","end":"08:00"}})).unwrap();
        assert!(disabled.command(&status).is_ok());
        for malformed in [
            json!({"enabled":true,"start":"8:00","end":"08:00"}),
            json!({"enabled":true,"start":"24:00","end":"08:00"}),
            json!({"enabled":true,"start":"22:00","end":"08:60"}),
            json!({"enabled":true,"start":"22:00"}),
            json!({"enabled":1,"start":"22:00","end":"08:00"}),
            json!({"enabled":true,"start":"22:00","end":"08:00","vendor":1}),
        ] {
            assert!(
                serde_json::from_value::<DeviceSetting>(
                    json!({"kind":"offPeakCharging","value":malformed})
                )
                .is_err()
            );
        }
        let mut malformed = Status::default();
        malformed.update(
            OFF_PEAK_CHARGING,
            &RawValue::Str(r#"{"enable":1,"startTime":"22:00","endTime":"08:00"}"#.into()),
        );
        assert!(values(&malformed)["offPeakCharging"].is_null());
        assert!(request.command(&malformed).is_err());
    }

    #[test]
    fn legacy_mop_swing_preserves_signed_off_codes_and_excludes_extension() {
        let route = crate::commands::ROUTE;
        let mut status = Status::default();
        for (label, value, target) in [
            ("off", MopPadSwing::Off, 0),
            ("auto", MopPadSwing::Auto, 1),
            ("daily", MopPadSwing::Daily, 2),
            ("weekly", MopPadSwing::Weekly, 7),
        ] {
            let request = DeviceSetting::MopPadSwing { value };
            assert_eq!(
                serde_json::from_value::<DeviceSetting>(
                    json!({"kind":"mopPadSwing","value":label})
                )
                .unwrap(),
                request
            );
            assert_eq!(request.property(), route);
            assert!(!request.can_set_while_busy());
            for current in [-8, -7, -3, -2, -1, 0, 1, 2, 3, 7, 8] {
                status.update(
                    route,
                    &RawValue::Str(
                        json!([{"k":keys::MOP_SCALABLE,"v":current},{"k":"CleanRoute","v":4}])
                            .to_string(),
                    ),
                );
                if let Some(observed) = MopPadSwing::from_code(current) {
                    let expected = if target == 0 {
                        if current > 0 { -current } else { current }
                    } else {
                        target
                    };
                    assert_eq!(values(&status)["mopPadSwing"], json!(observed));
                    assert_eq!(
                        request.auto_switch_write(&status).unwrap(),
                        Some((keys::MOP_SCALABLE, expected))
                    );
                    assert_eq!(
                        request.command(&status).unwrap(),
                        Command::write(
                            route,
                            AutoSwitchSettings::encode_single(keys::MOP_SCALABLE, expected)
                        )
                    );
                } else {
                    assert!(values(&status)["mopPadSwing"].is_null());
                    assert!(request.command(&status).is_err());
                }
            }
            for (key, raw) in [
                (MOP_EXTEND, json!(0)),
                (MOP_EXTEND, json!(1)),
                (MOP_EXTEND, json!("unknown")),
                (MOP_EXTEND_FREQUENCY, json!(7)),
            ] {
                status.update(
                    route,
                    &RawValue::Str(
                        json!([{"k":keys::MOP_SCALABLE,"v":2},{"k":key,"v":raw}]).to_string(),
                    ),
                );
                assert!(values(&status)["mopPadSwing"].is_null());
                assert!(request.command(&status).is_err());
            }
            assert!(request.command(&Status::default()).is_err());
        }
        assert!(
            serde_json::from_value::<DeviceSetting>(json!({"kind":"mopPadSwing","value":7}))
                .is_err()
        );
    }

    #[test]
    fn intensive_carpet_requires_fresh_recognition_and_compatible_strategy() {
        let route = crate::commands::ROUTE;
        let mut status = Status::default();
        status.update(
            route,
            &RawValue::Str(json!([{"k":INTENSIVE_CARPET,"v":0}]).to_string()),
        );
        let on = DeviceSetting::IntensiveCarpet { value: true };
        let off = DeviceSetting::IntensiveCarpet { value: false };
        assert_eq!(
            on.read_properties(),
            vec![route, CARPET_RECOGNITION, CARPET_CLEANING]
        );
        assert!(on.command(&status).is_err());
        for recognition in [0, 1, 2] {
            status.update(CARPET_RECOGNITION, &RawValue::Int(recognition));
            for strategy in [0, 1, 2, 3, 4, 5, 6, 7, 8] {
                status.update(CARPET_CLEANING, &RawValue::Int(strategy));
                if recognition == 1 && (2..=5).contains(&strategy) {
                    assert_eq!(values(&status)["intensiveCarpet"], json!(false));
                    assert_eq!(
                        on.auto_switch_write(&status).unwrap(),
                        Some((INTENSIVE_CARPET, 1))
                    );
                    assert_eq!(
                        off.auto_switch_write(&status).unwrap(),
                        Some((INTENSIVE_CARPET, 0))
                    );
                } else {
                    assert!(values(&status)["intensiveCarpet"].is_null());
                    assert!(on.command(&status).is_err());
                    assert!(off.command(&status).is_err());
                }
            }
        }
        status.update(CARPET_RECOGNITION, &RawValue::Bool(true));
        status.update(CARPET_CLEANING, &RawValue::Int(2));
        status.update(
            route,
            &RawValue::Str(json!([{"k":INTENSIVE_CARPET,"v":2}]).to_string()),
        );
        assert!(values(&status)["intensiveCarpet"].is_null());
        assert!(on.command(&status).is_err());
    }

    #[test]
    fn ultra_clean_requires_legacy_station_refill_and_known_switch() {
        let on = DeviceSetting::UltraCleanMode { value: true };
        let off = DeviceSetting::UltraCleanMode { value: false };
        let route = crate::commands::ROUTE;
        let mut status = Status::default();
        assert_eq!(
            on.read_properties(),
            vec![
                route,
                SELF_CLEAN,
                AUTO_WATER_REFILLING,
                SMART_MOP_WASHING,
                WATER_TEMPERATURE
            ]
        );
        assert!(!on.can_set_while_busy());
        status.update(SELF_CLEAN, &RawValue::Int(1));
        status.update(
            route,
            &RawValue::Str(r#"[{"k":"SuperWash","v":0},{"k":"CleanRoute","v":4}]"#.into()),
        );
        assert!(on.command(&status).is_err());
        status.update(AUTO_WATER_REFILLING, &RawValue::Int(1));
        status.update(MOP_WASH_LEVEL, &RawValue::Int(1));
        assert_eq!(values(&status)["ultraCleanMode"], json!(false));
        assert_eq!(values(&status)["mopWashLevel"], json!("daily"));
        assert_eq!(
            on.command(&status).unwrap(),
            Command::write(
                route,
                AutoSwitchSettings::encode_single(keys::SUPER_WASH, 1)
            )
        );
        status.update(
            route,
            &RawValue::Str(r#"[{"k":"SuperWash","v":1},{"k":"CleanRoute","v":4}]"#.into()),
        );
        assert_eq!(values(&status)["ultraCleanMode"], json!(true));
        assert!(values(&status)["mopWashLevel"].is_null());
        assert_eq!(
            off.command(&status).unwrap(),
            Command::write(
                route,
                AutoSwitchSettings::encode_single(keys::SUPER_WASH, 0)
            )
        );
        for invalid in [-1, 2, 99] {
            status.update(
                route,
                &RawValue::Str(json!([{"k":"SuperWash","v":invalid}]).to_string()),
            );
            assert!(values(&status)["ultraCleanMode"].is_null());
            assert!(on.command(&status).is_err());
        }
        status.update(route, &RawValue::Str(r#"[{"k":"SuperWash","v":1}]"#.into()));
        status.update(AUTO_WATER_REFILLING, &RawValue::Int(0));
        assert!(off.command(&status).is_err());
        status.update(AUTO_WATER_REFILLING, &RawValue::Int(1));
        status.update(SMART_MOP_WASHING, &RawValue::Int(0));
        assert!(on.command(&status).is_err());
        assert!(
            serde_json::from_value::<DeviceSetting>(json!({"kind":"ultraCleanMode","value":1}))
                .is_err()
        );
    }

    #[test]
    fn manual_water_temperature_requires_reported_manual_washing_and_known_codes() {
        for (name, code) in [("normal", 0), ("mild", 1), ("warm", 2), ("hot", 3)] {
            let request: DeviceSetting =
                serde_json::from_value(json!({"kind":"waterTemperature", "value":name})).unwrap();
            assert_eq!(
                request.read_properties(),
                vec![WATER_TEMPERATURE, SELF_CLEAN, SMART_MOP_WASHING]
            );
            assert!(!request.can_set_while_busy());
            let mut s = Status::default();
            s.update(WATER_TEMPERATURE, &RawValue::Int(code));
            assert!(request.command(&s).is_err());
            s.update(SELF_CLEAN, &RawValue::Int(1));
            assert!(request.command(&s).is_err());
            s.update(SMART_MOP_WASHING, &RawValue::Int(1));
            assert!(request.command(&s).is_err());
            s.update(SMART_MOP_WASHING, &RawValue::Int(0));
            assert_eq!(values(&s)["waterTemperature"], json!(name));
            assert_eq!(
                request.command(&s).unwrap(),
                Command::write(WATER_TEMPERATURE, RawValue::Int(code))
            );
            for invalid in [
                RawValue::Int(-1),
                RawValue::Int(4),
                RawValue::Int(5),
                RawValue::Bool(true),
            ] {
                s.update(WATER_TEMPERATURE, &invalid);
                assert!(values(&s)["waterTemperature"].is_null());
                assert!(request.command(&s).is_err());
            }
        }
        for invalid in [json!(4), json!("max"), json!(true), json!(null)] {
            assert!(
                serde_json::from_value::<DeviceSetting>(
                    json!({"kind":"waterTemperature","value":invalid})
                )
                .is_err()
            );
        }
    }

    #[test]
    fn legacy_mop_wash_level_never_overrides_smart_or_ultra_washing() {
        for (name, code) in [("waterSaving", 0), ("daily", 1), ("deep", 2)] {
            let request: DeviceSetting =
                serde_json::from_value(json!({"kind":"mopWashLevel","value":name})).unwrap();
            assert_eq!(
                request.read_properties(),
                vec![
                    MOP_WASH_LEVEL,
                    SELF_CLEAN,
                    SMART_MOP_WASHING,
                    WATER_TEMPERATURE,
                    crate::commands::ROUTE
                ]
            );
            assert!(!request.can_set_while_busy());
            let mut s = Status::default();
            s.update(MOP_WASH_LEVEL, &RawValue::Int(code));
            s.update(SELF_CLEAN, &RawValue::Int(1));
            assert!(request.command(&s).is_err());
            s.update(
                crate::commands::ROUTE,
                &RawValue::Str(r#"[{"k":"SuperWash","v":1}]"#.into()),
            );
            assert!(request.command(&s).is_err());
            s.update(
                crate::commands::ROUTE,
                &RawValue::Str(r#"[{"k":"SuperWash","v":0}]"#.into()),
            );
            assert_eq!(values(&s)["mopWashLevel"], json!(name));
            assert_eq!(
                request.command(&s).unwrap(),
                Command::write(MOP_WASH_LEVEL, RawValue::Int(code))
            );
            s.update(MOP_WASH_LEVEL, &RawValue::Int(3));
            assert!(request.command(&s).is_err());
            s.update(MOP_WASH_LEVEL, &RawValue::Int(code));
            s.update(SMART_MOP_WASHING, &RawValue::Int(0));
            assert!(values(&s)["mopWashLevel"].is_null());
            assert!(request.command(&s).is_err());
        }
    }

    #[test]
    fn auto_switch_settings_require_a_reported_boolean_and_write_only_one_key() {
        for (request, key, field) in [
            (DeviceSetting::AutoDry { value: true }, AUTO_DRY, "autoDry"),
            (
                DeviceSetting::MopExtend { value: true },
                MOP_EXTEND,
                "mopExtend",
            ),
            (
                DeviceSetting::SideReach { value: true },
                SIDE_REACH,
                "sideReach",
            ),
            (
                DeviceSetting::CollisionAvoidance { value: true },
                COLLISION_AVOIDANCE,
                "collisionAvoidance",
            ),
            (
                DeviceSetting::FloorDirection { value: true },
                FLOOR_DIRECTION,
                "floorDirection",
            ),
            (
                DeviceSetting::GapCleaning { value: true },
                GAP_CLEANING,
                "gapCleaning",
            ),
            (
                DeviceSetting::MopUnderFurniture { value: true },
                MOP_UNDER_FURNITURE,
                "mopUnderFurniture",
            ),
            (
                DeviceSetting::SmartDrying { value: true },
                SMART_DRYING,
                "smartDrying",
            ),
            (
                DeviceSetting::FillLight { value: true },
                FILL_LIGHT,
                "fillLight",
            ),
            (
                DeviceSetting::PetFocusedCleaning { value: true },
                PET_FOCUSED_CLEANING,
                "petFocusedCleaning",
            ),
        ] {
            let mut status = Status::default();
            // The JSON boundary must recognize the public camelCase name and both values.
            let disable: DeviceSetting =
                serde_json::from_value(json!({"kind": field, "value": false})).unwrap();
            assert_eq!(
                serde_json::from_value::<DeviceSetting>(json!({"kind": field, "value": true}))
                    .unwrap(),
                request
            );
            assert!(
                serde_json::from_value::<DeviceSetting>(json!({"kind": field, "value": 1}))
                    .is_err()
            );
            assert_eq!(request.property(), crate::commands::ROUTE);
            assert!(!request.can_set_while_busy());
            assert!(request.command(&status).is_err());
            assert!(disable.command(&status).is_err());
            assert!(values(&status)[field].is_null());
            for raw in [0, 1, 2, -1] {
                status.update(
                    crate::commands::ROUTE,
                    &RawValue::Str(format!(
                        r#"[{{"k":"{key}","v":{raw}}},{{"k":"CleanRoute","v":4}}]"#
                    )),
                );
                if !matches!(raw, 0 | 1) {
                    assert!(request.command(&status).is_err());
                    assert!(disable.command(&status).is_err());
                    assert!(values(&status)[field].is_null());
                } else {
                    assert_eq!(values(&status)[field], json!(raw == 1));
                    assert_eq!(request.auto_switch_write(&status).unwrap(), Some((key, 1)));
                    assert_eq!(disable.auto_switch_write(&status).unwrap(), Some((key, 0)));
                    assert_eq!(
                        request.command(&status).unwrap(),
                        Command::write(
                            crate::commands::ROUTE,
                            RawValue::Str(json!({"k": key, "v": 1}).to_string())
                        )
                    );
                    assert_eq!(
                        disable.command(&status).unwrap(),
                        Command::write(
                            crate::commands::ROUTE,
                            RawValue::Str(json!({"k": key, "v": 0}).to_string())
                        )
                    );
                }
            }
        }
    }

    #[test]
    fn stain_avoidance_requires_live_fluid_detection_and_preserves_vendor_codes() {
        let on = DeviceSetting::StainAvoidance { value: true };
        let off = DeviceSetting::StainAvoidance { value: false };
        let mut status = Status::default();
        let route = crate::commands::ROUTE;
        assert!(on.read_properties().contains(&AI_OBSTACLE));
        assert!(!on.can_set_while_busy());
        assert!(
            serde_json::from_value::<DeviceSetting>(json!({"kind":"stainAvoidance", "value":2}))
                .is_err()
        );
        for code in [0, 1, 2, 3, -1] {
            status.update(
                route,
                &RawValue::Str(
                    json!([{"k":"StainIdentify","v":code},{"k":"CleanRoute","v":4}]).to_string(),
                ),
            );
            for flags in [0, 2, 8, 271] {
                status.update(AI_OBSTACLE, &RawValue::Int(flags));
                let supported = flags & 8 != 0 && matches!(code, 1 | 2);
                if supported {
                    assert_eq!(values(&status)["stainAvoidance"], json!(code == 2));
                    assert_eq!(
                        on.auto_switch_write(&status).unwrap(),
                        Some((keys::STAIN_IDENTIFY, 2))
                    );
                    assert_eq!(
                        off.command(&status).unwrap(),
                        Command::write(
                            route,
                            AutoSwitchSettings::encode_single(keys::STAIN_IDENTIFY, 1)
                        )
                    );
                } else {
                    assert!(values(&status)["stainAvoidance"].is_null());
                    assert!(on.command(&status).is_err());
                    assert!(off.command(&status).is_err());
                }
            }
        }
        let mut missing = Status::default();
        missing.update(
            route,
            &RawValue::Str(r#"[{"k":"StainIdentify","v":1}]"#.into()),
        );
        assert!(on.command(&missing).is_err());
        missing.update(AI_OBSTACLE, &RawValue::Str(r#"{"fluid":true}"#.into()));
        assert!(on.command(&missing).is_err());
    }

    #[test]
    fn legacy_hot_washing_requires_enabled_wash_and_no_modern_station_controls() {
        let on = DeviceSetting::HotWashing { value: true };
        let off = DeviceSetting::HotWashing { value: false };
        let route = crate::commands::ROUTE;
        assert!(!on.can_set_while_busy());
        for id in [route, SELF_CLEAN, SMART_MOP_WASHING, WATER_TEMPERATURE] {
            assert!(on.read_properties().contains(&id));
        }
        for (self_clean, smart, temp, code, supported) in [
            (None, None, None, 0, false),
            (Some(0), None, None, 1, false),
            (Some(1), None, None, 0, true),
            (Some(1), None, None, 1, true),
            (Some(1), None, None, 2, false),
            (Some(1), None, None, -1, false),
            (Some(1), Some(0), None, 1, false),
            (Some(1), Some(1), None, 1, false),
            (Some(1), None, Some(0), 0, false),
        ] {
            let mut status = Status::default();
            status.update(
                route,
                &RawValue::Str(json!([{"k":"HotWash","v":code}]).to_string()),
            );
            for (id, value) in [
                (SELF_CLEAN, self_clean),
                (SMART_MOP_WASHING, smart),
                (WATER_TEMPERATURE, temp),
            ] {
                if let Some(value) = value {
                    status.update(id, &RawValue::Int(value));
                }
            }
            if supported {
                assert_eq!(values(&status)["hotWashing"], json!(code == 1));
                assert_eq!(
                    on.command(&status).unwrap(),
                    Command::write(route, AutoSwitchSettings::encode_single(keys::HOT_WASH, 1))
                );
                assert_eq!(
                    off.auto_switch_write(&status).unwrap(),
                    Some((keys::HOT_WASH, 0))
                );
            } else {
                assert!(values(&status)["hotWashing"].is_null());
                assert!(on.command(&status).is_err());
            }
        }
    }

    #[test]
    fn mop_extend_frequency_requires_enabled_extension_and_known_codes() {
        let mut status = Status::default();
        let id = crate::commands::ROUTE;
        for (name, expected) in [("standard", 7), ("intelligent", 1), ("high", 2)] {
            let request: DeviceSetting =
                serde_json::from_value(json!({"kind":"mopExtendFrequency", "value":name})).unwrap();
            assert_eq!(request.property(), id);
            assert!(!request.can_set_while_busy());
            for (extend, current) in [
                (None, Some(1)),
                (Some(0), Some(1)),
                (Some(2), Some(1)),
                (Some(1), None),
                (Some(1), Some(-1)),
                (Some(1), Some(0)),
                (Some(1), Some(3)),
            ] {
                let mut entries = vec![json!({"k":"CleanRoute", "v":4})];
                if let Some(v) = extend {
                    entries.push(json!({"k":MOP_EXTEND, "v":v}));
                }
                if let Some(v) = current {
                    entries.push(json!({"k":MOP_EXTEND_FREQUENCY, "v":v}));
                }
                status.update(id, &RawValue::Str(json!(entries).to_string()));
                assert!(values(&status)["mopExtendFrequency"].is_null());
                assert!(request.command(&status).is_err());
            }
            for (current, current_name) in [(7, "standard"), (1, "intelligent"), (2, "high")] {
                status.update(id, &RawValue::Str(json!([
                    {"k":MOP_EXTEND,"v":1}, {"k":MOP_EXTEND_FREQUENCY,"v":current}, {"k":"CleanRoute","v":4}
                ]).to_string()));
                assert_eq!(values(&status)["mopExtendFrequency"], json!(current_name));
                assert_eq!(
                    request.auto_switch_write(&status).unwrap(),
                    Some((MOP_EXTEND_FREQUENCY, expected))
                );
                assert_eq!(
                    request.command(&status).unwrap(),
                    Command::write(
                        id,
                        RawValue::Str(json!({"k":MOP_EXTEND_FREQUENCY,"v":expected}).to_string())
                    )
                );
            }
        }
        for invalid in [json!(1), json!(false), json!("unknown"), json!(null)] {
            assert!(
                serde_json::from_value::<DeviceSetting>(
                    json!({"kind":"mopExtendFrequency", "value":invalid})
                )
                .is_err()
            );
        }
    }

    #[test]
    fn second_cleaning_preserves_signed_off_values_and_rejects_unknown_codes() {
        let id = crate::commands::ROUTE;
        for (field, key) in [
            ("autoRecleaning", keys::SMART_AUTO_MOP),
            ("autoRewashing", keys::SMART_AUTO_WASH),
        ] {
            for (name, enabled_code) in [("off", 0), ("deepMode", 1), ("allModes", 2)] {
                let request: DeviceSetting =
                    serde_json::from_value(json!({"kind":field,"value":name})).unwrap();
                assert_eq!(request.property(), id);
                assert!(request.requires_saved_map());
                assert!(!request.can_set_while_busy());
                let mut status = Status::default();
                assert!(request.command(&status).is_err());
                for (current, label) in [
                    (-2, "off"),
                    (-1, "off"),
                    (0, "off"),
                    (1, "deepMode"),
                    (2, "allModes"),
                ] {
                    status.update(
                        id,
                        &RawValue::Str(
                            json!([{"k":key,"v":current}, {"k":"CleanRoute","v":4}]).to_string(),
                        ),
                    );
                    let expected = if enabled_code == 0 {
                        if current > 0 { -current } else { current }
                    } else {
                        enabled_code
                    };
                    assert_eq!(values(&status)[field], json!(label));
                    assert_eq!(
                        request.auto_switch_write(&status).unwrap(),
                        Some((key, expected))
                    );
                    assert_eq!(
                        request.command(&status).unwrap(),
                        Command::write(id, AutoSwitchSettings::encode_single(key, expected))
                    );
                }
                for invalid in [json!(-3), json!(3), json!(true), json!("1")] {
                    status.update(
                        id,
                        &RawValue::Str(json!([{"k":key,"v":invalid}]).to_string()),
                    );
                    assert!(values(&status)[field].is_null());
                    assert!(request.command(&status).is_err());
                }
            }
            for invalid in [json!(1), json!(false), json!("unknown"), json!(null)] {
                assert!(
                    serde_json::from_value::<DeviceSetting>(json!({"kind":field,"value":invalid}))
                        .is_err()
                );
            }
        }
    }

    #[test]
    fn carpet_sensitivity_requires_legacy_capability_and_enabled_boost() {
        for (label, expected) in [("low", 1), ("medium", 2), ("high", 3)] {
            let request: DeviceSetting =
                serde_json::from_value(json!({"kind":"carpetSensitivity","value":label})).unwrap();
            assert_eq!(request.property(), CARPET_SENSITIVITY);
            assert_eq!(
                request.read_properties(),
                vec![CARPET_SENSITIVITY, CARPET_BOOST, CARPET_RECOGNITION]
            );
            assert!(!request.can_set_while_busy());
            let mut status = Status::default();
            status.update(CARPET_SENSITIVITY, &RawValue::Int(2));
            assert!(values(&status)["carpetSensitivity"].is_null());
            assert!(request.command(&status).is_err());
            status.update(CARPET_BOOST, &RawValue::Bool(false));
            assert!(request.command(&status).is_err());
            status.update(CARPET_BOOST, &RawValue::Bool(true));
            for (raw, current) in [(1, "low"), (2, "medium"), (3, "high")] {
                status.update(CARPET_SENSITIVITY, &RawValue::Int(raw));
                assert_eq!(values(&status)["carpetSensitivity"], json!(current));
                assert_eq!(
                    request.command(&status).unwrap(),
                    Command::write(CARPET_SENSITIVITY, RawValue::Int(expected))
                );
            }
            for raw in [
                RawValue::Int(0),
                RawValue::Int(4),
                RawValue::Bool(true),
                RawValue::Str("2".into()),
            ] {
                status.update(CARPET_SENSITIVITY, &raw);
                assert!(values(&status)["carpetSensitivity"].is_null());
                assert!(request.command(&status).is_err());
            }
            status.update(CARPET_SENSITIVITY, &RawValue::Int(2));
            status.update(CARPET_RECOGNITION, &RawValue::Bool(false));
            assert!(values(&status)["carpetSensitivity"].is_null());
            assert!(request.command(&status).is_err());
        }
        for invalid in [json!(1), json!(true), json!("unknown"), json!(null)] {
            assert!(
                serde_json::from_value::<DeviceSetting>(
                    json!({"kind":"carpetSensitivity","value":invalid})
                )
                .is_err()
            );
        }
    }

    #[test]
    fn station_switches_write_only_the_reported_property_and_type() {
        for (field, id) in [
            ("smartMopWashing", SMART_MOP_WASHING),
            ("silentDrying", SILENT_DRYING),
        ] {
            let on: DeviceSetting =
                serde_json::from_value(json!({"kind":field,"value":true})).unwrap();
            let off: DeviceSetting =
                serde_json::from_value(json!({"kind":field,"value":false})).unwrap();
            assert_eq!(on.property(), id);
            assert!(!on.can_set_while_busy());
            assert!(
                serde_json::from_value::<DeviceSetting>(json!({"kind":field,"value":1})).is_err()
            );
            let mut status = Status::default();
            assert!(on.command(&status).is_err());
            if id == SMART_MOP_WASHING {
                assert_eq!(on.read_properties(), vec![id, SELF_CLEAN]);
                status.update(id, &RawValue::Int(1));
                assert!(on.command(&status).is_err());
                status.update(SELF_CLEAN, &RawValue::Int(0));
                assert!(values(&status)[field].is_null());
                assert!(off.command(&status).is_err());
                status.update(SELF_CLEAN, &RawValue::Int(1));
            } else {
                assert_eq!(on.read_properties(), vec![id]);
            }
            for (raw, expected_on, expected_off, current) in [
                (RawValue::Int(0), RawValue::Int(1), RawValue::Int(0), false),
                (RawValue::Int(1), RawValue::Int(1), RawValue::Int(0), true),
                (
                    RawValue::Bool(false),
                    RawValue::Bool(true),
                    RawValue::Bool(false),
                    false,
                ),
                (
                    RawValue::Bool(true),
                    RawValue::Bool(true),
                    RawValue::Bool(false),
                    true,
                ),
            ] {
                status.update(id, &raw);
                assert_eq!(values(&status)[field], json!(current));
                assert_eq!(on.auto_switch_write(&status).unwrap(), None);
                assert_eq!(
                    on.command(&status).unwrap(),
                    Command::write(id, expected_on)
                );
                assert_eq!(
                    off.command(&status).unwrap(),
                    Command::write(id, expected_off)
                );
            }
            for invalid in [
                RawValue::Int(-1),
                RawValue::Int(2),
                RawValue::Str("1".into()),
            ] {
                status.update(id, &invalid);
                assert!(values(&status)[field].is_null());
                assert!(on.command(&status).is_err());
            }
        }
    }

    #[test]
    fn advanced_carpet_switches_require_known_cleaning_strategy_and_recognition() {
        for (field, id) in [
            ("cleanCarpetsFirst", CLEAN_CARPETS_FIRST),
            ("sideBrushCarpetRotate", SIDE_BRUSH_CARPET_ROTATE),
        ] {
            let on: DeviceSetting =
                serde_json::from_value(json!({"kind":field,"value":true})).unwrap();
            let off: DeviceSetting =
                serde_json::from_value(json!({"kind":field,"value":false})).unwrap();
            assert_eq!(on.property(), id);
            assert_eq!(
                on.read_properties(),
                vec![id, CARPET_RECOGNITION, CARPET_CLEANING]
            );
            assert!(!on.can_set_while_busy());
            assert!(
                serde_json::from_value::<DeviceSetting>(json!({"kind":field,"value":1})).is_err()
            );
            let mut status = Status::default();
            assert!(on.command(&status).is_err());
            status.update(id, &RawValue::Int(0));
            assert!(on.command(&status).is_err());
            status.update(CARPET_RECOGNITION, &RawValue::Bool(true));
            assert!(on.command(&status).is_err());
            for strategy in [-1, 0, 1, 6, 7, 8] {
                status.update(CARPET_CLEANING, &RawValue::Int(strategy));
                assert!(values(&status)[field].is_null());
                assert!(on.command(&status).is_err());
                assert!(off.command(&status).is_err());
            }
            for strategy in 2..=5 {
                status.update(CARPET_CLEANING, &RawValue::Int(strategy));
                for (raw, on_raw, off_raw, current) in [
                    (RawValue::Int(0), RawValue::Int(1), RawValue::Int(0), false),
                    (RawValue::Int(1), RawValue::Int(1), RawValue::Int(0), true),
                    (
                        RawValue::Bool(false),
                        RawValue::Bool(true),
                        RawValue::Bool(false),
                        false,
                    ),
                    (
                        RawValue::Bool(true),
                        RawValue::Bool(true),
                        RawValue::Bool(false),
                        true,
                    ),
                ] {
                    status.update(id, &raw);
                    assert_eq!(values(&status)[field], json!(current));
                    assert_eq!(on.command(&status).unwrap(), Command::write(id, on_raw));
                    assert_eq!(off.command(&status).unwrap(), Command::write(id, off_raw));
                }
            }
            for invalid in [
                RawValue::Int(-1),
                RawValue::Int(2),
                RawValue::Str("1".into()),
            ] {
                status.update(id, &invalid);
                assert!(values(&status)[field].is_null());
                assert!(on.command(&status).is_err());
            }
            status.update(id, &RawValue::Int(1));
            for invalid in [
                RawValue::Bool(false),
                RawValue::Int(3),
                RawValue::Str("1".into()),
            ] {
                status.update(CARPET_RECOGNITION, &invalid);
                assert!(values(&status)[field].is_null());
                assert!(off.command(&status).is_err());
            }
        }
    }

    #[test]
    fn carpet_strategy_and_mounting_never_silently_change_each_other() {
        let mut status = Status::default();
        let remove = DeviceSetting::CarpetStrategy {
            value: CarpetStrategy::RemoveMop,
        };
        let avoid = DeviceSetting::CarpetStrategy {
            value: CarpetStrategy::Avoid,
        };
        let adaptive = DeviceSetting::CarpetStrategy {
            value: CarpetStrategy::Adaptive,
        };
        let mount = DeviceSetting::AutoMountMop { value: true };
        let unmount = DeviceSetting::AutoMountMop { value: false };
        assert_eq!(
            remove.read_properties(),
            vec![CARPET_CLEANING, CARPET_RECOGNITION, AUTO_MOUNT_MOP]
        );
        assert_eq!(
            mount.read_properties(),
            vec![AUTO_MOUNT_MOP, CARPET_RECOGNITION, CARPET_CLEANING]
        );
        assert!(!remove.can_set_while_busy());
        assert!(!mount.can_set_while_busy());
        assert!(remove.command(&status).is_err());
        status.update(CARPET_RECOGNITION, &RawValue::Int(1));
        status.update(CARPET_CLEANING, &RawValue::Int(2));
        assert!(avoid.command(&status).is_err());
        status.update(AUTO_MOUNT_MOP, &RawValue::Int(0));
        assert_eq!(values(&status)["carpetStrategy"], json!("adaptive"));
        assert_eq!(values(&status)["autoMountMop"], json!(false));
        assert!(remove.command(&status).is_err());
        assert_eq!(
            mount.command(&status).unwrap(),
            Command::write(AUTO_MOUNT_MOP, RawValue::Int(1))
        );
        assert_eq!(
            avoid.command(&status).unwrap(),
            Command::write(CARPET_CLEANING, RawValue::Int(1))
        );
        status.update(AUTO_MOUNT_MOP, &RawValue::Int(1));
        assert_eq!(
            remove.command(&status).unwrap(),
            Command::write(CARPET_CLEANING, RawValue::Int(3))
        );
        status.update(CARPET_CLEANING, &RawValue::Int(3));
        assert_eq!(values(&status)["carpetStrategy"], json!("removeMop"));
        assert!(unmount.command(&status).is_err());
        assert_eq!(
            adaptive.command(&status).unwrap(),
            Command::write(CARPET_CLEANING, RawValue::Int(2))
        );
        status.update(CARPET_CLEANING, &RawValue::Int(2));
        assert_eq!(
            unmount.command(&status).unwrap(),
            Command::write(AUTO_MOUNT_MOP, RawValue::Int(0))
        );
        for code in [-1, 0, 4, 5, 6, 7, 99] {
            status.update(CARPET_CLEANING, &RawValue::Int(code));
            assert!(values(&status)["carpetStrategy"].is_null());
            assert!(values(&status)["autoMountMop"].is_null());
            assert!(avoid.command(&status).is_err());
            assert!(unmount.command(&status).is_err());
        }
        status.update(CARPET_CLEANING, &RawValue::Int(3));
        status.update(AUTO_MOUNT_MOP, &RawValue::Int(0));
        assert!(avoid.command(&status).is_err());
        status.update(CARPET_CLEANING, &RawValue::Int(2));
        status.update(CARPET_RECOGNITION, &RawValue::Int(0));
        assert!(mount.command(&status).is_err());
        assert_eq!(
            serde_json::from_value::<DeviceSetting>(
                json!({"kind":"carpetStrategy","value":"removeMop"})
            )
            .unwrap(),
            remove
        );
        assert!(
            serde_json::from_value::<DeviceSetting>(json!({"kind":"carpetStrategy","value":3}))
                .is_err()
        );
        assert!(
            serde_json::from_value::<DeviceSetting>(json!({"kind":"autoMountMop","value":1}))
                .is_err()
        );
    }

    #[test]
    fn detergent_switch_refuses_unavailable_and_extended_codes() {
        let on = DeviceSetting::AutoAddDetergent { value: true };
        let off = DeviceSetting::AutoAddDetergent { value: false };
        let mut status = Status::default();
        assert_eq!(on.read_properties(), vec![AUTO_ADD_DETERGENT]);
        assert!(!on.can_set_while_busy());
        assert!(on.command(&status).is_err());
        for code in [0, 1] {
            status.update(AUTO_ADD_DETERGENT, &RawValue::Int(code));
            assert_eq!(values(&status)["autoAddDetergent"], json!(code == 1));
            assert_eq!(
                on.command(&status).unwrap(),
                Command::write(AUTO_ADD_DETERGENT, RawValue::Int(1))
            );
            assert_eq!(
                off.command(&status).unwrap(),
                Command::write(AUTO_ADD_DETERGENT, RawValue::Int(0))
            );
        }
        for raw in [
            RawValue::Int(-1),
            RawValue::Int(2),
            RawValue::Int(3),
            RawValue::Bool(true),
            RawValue::Str("1".into()),
        ] {
            status.update(AUTO_ADD_DETERGENT, &raw);
            assert!(values(&status)["autoAddDetergent"].is_null());
            assert!(on.command(&status).is_err());
            assert!(off.command(&status).is_err());
        }
        assert_eq!(
            serde_json::from_value::<DeviceSetting>(
                json!({"kind":"autoAddDetergent","value":true})
            )
            .unwrap(),
            on
        );
        assert!(
            serde_json::from_value::<DeviceSetting>(json!({"kind":"autoAddDetergent","value":1}))
                .is_err()
        );
    }

    #[test]
    fn setting_writes_use_the_reported_type_and_refuse_unread_values() {
        let request = DeviceSetting::ChildLock { value: true };
        let id = request.property();
        let mut status = Status::default();
        assert!(request.command(&status).is_err());
        status.update(id, &RawValue::Bool(false));
        assert_eq!(
            request.command(&status).unwrap(),
            Command::write(id, RawValue::Bool(true))
        );
        status.update(id, &RawValue::Int(0));
        assert_eq!(
            request.command(&status).unwrap(),
            Command::write(id, RawValue::Int(1))
        );
        assert!(!DeviceSetting::SelfClean { value: true }.can_set_while_busy());
    }
}
