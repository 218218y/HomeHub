//! The state of the robot as the page shows it, and what it may be asked for in that state.

use super::fresh;
use crate::{device_settings, maintenance};
use dreame::Robot;
use dreame_cloud::{PropId, RawValue};
use dreame_model::codec::auto_switch::{AutoSwitchSettings, keys};
use dreame_model::codec::faults::{FaultFilter, Faults};
use dreame_model::enums::{
    ChargingStatus, CleanWaterTankStatus, CleaningMode, CodeEnum, DetergentStatus,
    DirtyWaterTankStatus, DustBagStatus, SelfWashBaseStatus, State, TaskStatus, TaskType,
    WaterVolume,
};
use dreame_model::{Command, Feature, Status, commands as wire};
use serde_json::{Value, json};
use std::collections::HashSet;

mod options;
mod readiness;
mod stage;
#[cfg(test)]
mod tests;

pub(crate) use options::*;
pub(crate) use readiness::*;
pub(crate) use stage::*;

pub fn snapshot(robot: &Robot, s: &Status) -> Value {
    let routes = route_options(s);
    let current = routes.as_ref().and_then(|r| {
        r.options
            .iter()
            .find(|(_, code)| *code == r.current)
            .map(|p| p.0)
    });
    let levels = if s.suction.is_some() {
        vec!["quiet", "standard", "strong", "turbo"]
    } else {
        vec![]
    };
    let wetness = wetness_level(robot, s);
    let water_levels: Vec<_> = [WaterVolume::Low, WaterVolume::Medium, WaterVolume::High]
        .into_iter()
        .filter(|value| wetness.is_none() && water_write(s, *value).is_ok())
        .map(|value| value.label())
        .collect();
    let faults = visible_faults(
        s,
        &robot.cloud_link().device.model,
        robot.has(Feature::SelfWashBase) == Some(true) || s.station.self_wash_base.is_some(),
    );
    // As in device_settings::values, avoid a recursive object macro for
    // the growing snapshot schema. Every key remains at the same API level.
    Value::Object(
        [
            ("phase", json!(phase(s))),
            (
                "battery",
                json!(s.battery.filter(|n| (0..=100).contains(n))),
            ),
            (
                "charging",
                json!(
                    s.charging
                        .map(|v| v.known() == Some(ChargingStatus::Charging))
                ),
            ),
            ("warning", json!(faults.first().map(|fault| fault.code))),
            ("faults", json!(faults)),
            ("area", json!(s.cleaned_area_m2)),
            ("minutes", json!(s.cleaning_time_min)),
            ("updatedAt", json!(crate::timestamp())),
            ("independentNativePassGuard", json!(true)),
            ("mode", json!(mode(s).map(mode_key))),
            (
                "modes",
                json!(
                    modes(robot, s)
                        .into_iter()
                        .map(mode_key)
                        .collect::<Vec<_>>()
                ),
            ),
            ("suction", json!(s.suction.and_then(|v| v.label()))),
            ("suctionLevels", json!(levels)),
            ("maximumSuctionActive", json!(maximum_suction_active(s))),
            (
                "maximumSuctionAvailable",
                json!(maximum_suction_available(s)),
            ),
            (
                "water",
                json!(
                    water_level(s)
                        .filter(|_| wetness.is_none())
                        .map(|value| value.label())
                ),
            ),
            ("waterLevels", json!(water_levels)),
            ("wetness", json!(wetness)),
            ("vacuumRoutes", json!(vacuum_routes(s))),
            ("route", json!(current)),
            (
                "routes",
                json!(
                    routes
                        .map(|r| r.options.iter().map(|p| p.0).collect::<Vec<_>>())
                        .unwrap_or_default()
                ),
            ),
            ("workActive", json!(active_work(s))),
            ("canCancel", json!(can_cancel(s))),
            ("cleaningJob", json!(cleaning_job(s))),
            ("jobControl", json!(job_control(s).map(JobControl::key))),
            ("cleaningScope", json!(cleaning_scope(s))),
            ("station", json!(station_options(robot, s, false))),
            (
                "stationMaintenance",
                super::station_maintenance::snapshot(robot, s),
            ),
            (
                "stationAfterCancel",
                json!(if can_cancel(s) {
                    station_options(robot, s, true)
                } else {
                    vec![]
                }),
            ),
            (
                "stationStatus",
                json!(if let Some(activity) = maintenance_activity(s) {
                    Some(activity)
                } else if washing_paused(s) {
                    Some("stationPaused")
                } else {
                    station_state(s).map(|value| match value {
                        SelfWashBaseStatus::Idle => "stationIdle",
                        SelfWashBaseStatus::Washing => "stationWashing",
                        SelfWashBaseStatus::Drying => "stationDrying",
                        SelfWashBaseStatus::Paused => "stationPaused",
                        SelfWashBaseStatus::CleanAddWater => "stationRinsing",
                        _ => "stationReturning",
                    })
                }),
            ),
            ("dryingProgress", json!(drying_progress(s))),
            ("supplies", json!(station_supplies(s))),
            (
                "deviceSettings",
                device_settings::values_for_robot(robot, s),
            ),
            (
                "cleanGenius",
                json!(genius(s).filter(|_| s.ctx.self_wash_base).map(|code| json!({
            "level": genius_key(code),
            "mode": genius_mode(s).map(|value| if value == 2 { "both" } else { "sweepThenMop" })
        }))),
            ),
            ("consumables", json!(maintenance::report(s))),
            (
                "autoEmptyFrequency",
                json!(device_settings::auto_empty_frequency(s)),
            ),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_owned(), value))
        .collect(),
    )
}
