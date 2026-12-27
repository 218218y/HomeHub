//! Base-station settings: water temperature, washing level, drying and their guards.

use super::*;
use dreame_model::enums::{AutoEmptyMode as VendorEmptyMode, CodeEnum};

pub(crate) const AUTO_EMPTY_MODE: PropId = PropId::new(15, 1);
pub(crate) const STATION_PROBE_PROPERTIES: &[PropId] = &[
    DRYING_TIME,
    crate::commands::ROUTE,
    SILENT_DRYING,
    SELF_CLEAN,
    MOP_WASH_LEVEL,
    SMART_MOP_WASHING,
    WATER_TEMPERATURE,
    AUTO_WATER_REFILLING,
    crate::commands::MODE,
    AUTO_EMPTY_MODE,
    AUTO_EMPTY_FREQUENCY,
    PropId::new(15, 3),
    PropId::new(15, 5),
];

#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AutoEmptyMode {
    Off,
    Standard,
    High,
    Low,
}

impl AutoEmptyMode {
    fn vendor(self) -> VendorEmptyMode {
        match self {
            Self::Off => VendorEmptyMode::Off,
            Self::Standard => VendorEmptyMode::Standard,
            Self::High => VendorEmptyMode::HighFrequency,
            Self::Low => VendorEmptyMode::LowFrequency,
        }
    }

    pub(super) fn code(self) -> i64 {
        self.vendor().code()
    }
}

pub(super) fn auto_empty_mode(status: &Status) -> Option<AutoEmptyMode> {
    match status.raw.get(&AUTO_EMPTY_MODE)? {
        RawValue::Int(code) => match VendorEmptyMode::from_code(*code)? {
            VendorEmptyMode::Off => Some(AutoEmptyMode::Off),
            VendorEmptyMode::Standard => Some(AutoEmptyMode::Standard),
            VendorEmptyMode::HighFrequency => Some(AutoEmptyMode::High),
            VendorEmptyMode::LowFrequency => Some(AutoEmptyMode::Low),
        },
        _ => None,
    }
}

pub(crate) fn l20_station(robot: &dreame::Robot) -> bool {
    let device = &robot.cloud_link().device;
    device.model == "dreame.vacuum.r2253w" && device.firmware == "4.3.6_1639"
}

pub(crate) fn native_empty_policy(robot: &dreame::Robot) -> bool {
    // On this exact firmware the robot reported 15:1=2 while Dreamehome
    // showed High. Discovery did not return model flags on that device.
    // An explicitly reported intelligent profile still takes precedence.
    l20_station(robot)
        && robot.has(dreame_model::Feature::AutoEmptyBase) == Some(true)
        && robot.has(dreame_model::Feature::IntelligentAutoEmpty) != Some(true)
}

pub(crate) fn reads_manual_drying(robot: &dreame::Robot) -> bool {
    l20_station(robot) || robot.cloud_link().device.model == "dreame.vacuum.r2416c"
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
    pub(super) fn code(self) -> i64 {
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
    pub(super) fn code(self) -> i64 {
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
pub(super) fn drying_profile(robot: &dreame::Robot, status: &Status) -> bool {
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

pub(super) fn manual_drying_time(status: &Status, l20: bool) -> Option<u8> {
    let store = status.settings.as_ref()?;
    // Dreamehome changed the duration while SmartDrying remained 1 on this L20 firmware.
    let compatible = match store.get(SMART_DRYING) {
        None | Some(0) => true,
        Some(1) => l20,
        _ => false,
    };
    if !status.ctx.self_wash_base
        || store.get(AUTO_DRY) != Some(1)
        || store.other.contains_key(AUTO_DRY)
        || store.other.contains_key(SMART_DRYING)
        || !compatible
        || (status.raw.contains_key(&SILENT_DRYING)
            && reported_switch(status, SILENT_DRYING) != Some(false))
    {
        return None;
    }
    stored_drying_time(status)
}

pub(super) fn stored_drying_time(status: &Status) -> Option<u8> {
    if !status.ctx.self_wash_base {
        return None;
    }
    match status.raw.get(&DRYING_TIME)? {
        RawValue::Int(hours @ 2..=4) => Some(*hours as u8),
        _ => None,
    }
}

// BackWashType is only meaningful with the packed cleaning mode. Expose the
// reported method and interval without guessing writable firmware ranges.
pub(super) fn wash_frequency(status: &Status) -> Option<Value> {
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
    MopWashLevel,
    AutoEmptyMode,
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
            Self::AutoEmptyMode => &[AUTO_EMPTY_MODE],
            Self::MopWashLevel => &[
                MOP_WASH_LEVEL,
                SELF_CLEAN,
                SMART_MOP_WASHING,
                WATER_TEMPERATURE,
                crate::commands::ROUTE,
            ],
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
            Self::MopWashLevel => {
                mop_wash_level(status)?;
                Some(json!({"selfClean":reported_switch(status, SELF_CLEAN)?,
                    "superWash":status.settings.as_ref()?.get(keys::SUPER_WASH)}))
            }
            Self::AutoEmptyMode => {
                auto_empty_mode(status)?;
                Some(json!({}))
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

pub(super) fn water_temperature(status: &Status) -> Option<WaterTemperature> {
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
pub(super) fn legacy_washing_controls(robot: &dreame::Robot) -> bool {
    robot.capabilities().is_some_and(|caps| {
        !caps.has_flag("SMART_MOP_WASHING")
            && !caps.present(SMART_MOP_WASHING)
            && !caps.present(WATER_TEMPERATURE)
    })
}

pub(super) fn hot_washing(status: &Status) -> Option<bool> {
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
pub(super) fn ultra_clean_mode(status: &Status) -> Option<bool> {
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
pub(super) fn stain_avoidance(status: &Status) -> Option<bool> {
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

pub(super) fn legacy_station_supported(robot: &dreame::Robot) -> bool {
    // A failed optional read must not resurrect a legacy selector on a known
    // smart station. Discovery/cache presence and known model flags veto it.
    legacy_washing_controls(robot)
        && (l20_station(robot)
            || robot
                .capabilities()
                .is_some_and(|caps| caps.present(MOP_WASH_LEVEL)))
}

pub(super) fn mop_wash_level(status: &Status) -> Option<MopWashLevel> {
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
    stored_mop_wash_level(status)
}

pub(super) fn stored_mop_wash_level(status: &Status) -> Option<MopWashLevel> {
    if !status.ctx.self_wash_base {
        return None;
    }
    match status.raw.get(&MOP_WASH_LEVEL)? {
        RawValue::Int(code) => MopWashLevel::from_code(*code),
        _ => None,
    }
}
