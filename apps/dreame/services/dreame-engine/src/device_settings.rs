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
    AutoEmptyMode {
        value: AutoEmptyMode,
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

mod dnd;
pub(crate) use dnd::*;
mod station;
pub(crate) use station::*;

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
pub(crate) const SELF_CLEAN: PropId = PropId::new(4, 34);
const AUTO_WATER_REFILLING: PropId = PropId::new(4, 51);
const SMART_MOP_WASHING: PropId = PropId::new(28, 22);
const SILENT_DRYING: PropId = PropId::new(28, 27);
pub(crate) const DRYING_TIME: PropId = PropId::new(4, 40);
const WATER_TEMPERATURE: PropId = PropId::new(28, 8);
pub(crate) const MOP_WASH_LEVEL: PropId = PropId::new(4, 46);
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
    AutoEmptyMode(AutoEmptyMode),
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
            Self::AutoEmptyMode { value } => SettingTarget::AutoEmptyMode(value),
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
            | SettingTarget::AutoEmptyMode(_)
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
            SettingTarget::AutoEmptyMode(_) => AUTO_EMPTY_MODE,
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
            Self::MopWashLevel { .. } => StationGuard::MopWashLevel.properties().to_vec(),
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
            Self::MopWashLevel { .. } => Some(StationGuard::MopWashLevel),
            Self::AutoEmptyMode { .. } => Some(StationGuard::AutoEmptyMode),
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
        if matches!(self, Self::SmartDrying { .. }) {
            anyhow::ensure!(
                !l20_station(robot),
                "no independent smart drying control on this firmware"
            );
        }
        if matches!(self, Self::AutoEmptyMode { .. }) {
            anyhow::ensure!(
                native_empty_policy(robot),
                "native auto-empty mode unavailable"
            );
        }
        if matches!(self, Self::AutoEmptyFrequency { .. }) {
            anyhow::ensure!(
                !native_empty_policy(robot),
                "use the native auto-empty mode"
            );
        }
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

    pub fn command_for_robot(
        &self,
        robot: &dreame::Robot,
        status: &Status,
    ) -> anyhow::Result<Command> {
        self.validate_observation(robot, status)?;
        self.command_with_station(status, l20_station(robot))
    }

    #[cfg(test)]
    pub fn command(&self, status: &Status) -> anyhow::Result<Command> {
        self.command_with_station(status, false)
    }

    fn command_with_station(&self, status: &Status, l20: bool) -> anyhow::Result<Command> {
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
                    (2..=4).contains(&value) && manual_drying_time(status, l20).is_some(),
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
            SettingTarget::AutoEmptyMode(value) => {
                anyhow::ensure!(
                    auto_empty_mode(status).is_some(),
                    "auto-empty observation unavailable"
                );
                return Ok(Command::write(AUTO_EMPTY_MODE, RawValue::Int(value.code())));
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
        ("selfClean", &[SELF_CLEAN][..]),
        ("autoEmptyMode", &[AUTO_EMPTY_MODE][..]),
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
    if is_stale(DRYING_TIME) {
        fields.remove("storedDryingTime");
    }
    if is_stale(MOP_WASH_LEVEL) {
        fields.remove("storedMopWashLevel");
    }
    if StationGuard::MopWashLevel.properties().iter().any(|id| {
        (status.raw.contains_key(id) || ![SMART_MOP_WASHING, WATER_TEMPERATURE].contains(id))
            && is_stale(*id)
    }) {
        fields.insert("mopWashLevel".into(), Value::Null);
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
    if reads_manual_drying(robot)
        && let Some(hours) = stored_drying_time(status)
    {
        settings["storedDryingTime"] = json!(hours);
    }
    let l20 = l20_station(robot);
    if l20 {
        settings["smartDrying"] = Value::Null;
    }
    if drying_profile(robot, status) {
        settings["dryingTime"] = json!(manual_drying_time(status, l20));
    }
    suppress_unobserved_task_fallback(&mut settings, status, known_task_dnd(robot));
    if robot.has(dreame_model::Feature::MopExtend) == Some(true) {
        settings["mopPadSwing"] = Value::Null;
    }
    if legacy_station_supported(robot)
        && !status.raw.contains_key(&SMART_MOP_WASHING)
        && !status.raw.contains_key(&WATER_TEMPERATURE)
        && let Some(level) = stored_mop_wash_level(status)
    {
        settings["storedMopWashLevel"] = json!(level);
    } else {
        settings["mopWashLevel"] = Value::Null;
    }
    if native_empty_policy(robot) {
        settings["autoEmptyMode"] = json!(auto_empty_mode(status));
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
            ("selfClean", json!(reported_switch(status, SELF_CLEAN))),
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
mod tests;
