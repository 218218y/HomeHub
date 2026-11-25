use dreame_model::Status;
use dreame_model::codec::consumables::{Consumable, ConsumableLife};
use serde_json::{Value, json};

pub fn report(status: &Status) -> Vec<Value> {
    status.consumables.iter().filter_map(|(part, life)| {
        let percent = life.percent.filter(|percent| (0..=100).contains(percent));
        let hours = life.time_left.filter(|hours| *hours >= 0);
        if percent.is_none() && hours.is_none() {
            return None;
        }
        let name = match part {
            Consumable::MainBrush => "mainBrush",
            Consumable::SideBrush => "sideBrush",
            Consumable::Filter => "filter",
            Consumable::Sensor => "sensors",
            Consumable::TankFilter => "tankFilter",
            Consumable::MopPad => "mopPad",
            Consumable::SilverIon => "silverIon",
            Consumable::Detergent => "detergent",
            Consumable::Squeegee => "squeegee",
            Consumable::DirtyWaterChannel => "dirtyWaterChannel",
            Consumable::OnboardDirtyWaterTank => "onboardDirtyWaterTank",
            Consumable::Deodorizer => "deodorizer",
            Consumable::Wheel => "wheel",
            Consumable::ScaleInhibitor => "scaleInhibitor",
            Consumable::FluffingRoller => "fluffingRoller",
            Consumable::RollerMopFilter => "rollerMopFilter",
            Consumable::WaterOutletFilter => "waterOutletFilter",
            Consumable::Track => "track",
            Consumable::Washboard => "washboard",
            Consumable::DockFilter => "dockFilter",
        };
        Some(json!({ "id": part.siid(), "name": name, "percent": percent, "hours": hours, "canReset": true }))
    }).collect()
}

pub fn counter_refreshed(before: ConsumableLife, after: ConsumableLife) -> bool {
    after.percent == Some(100)
        || before
            .percent
            .zip(after.percent)
            .is_some_and(|(before, after)| after > before && after <= 100)
        || before
            .time_left
            .zip(after.time_left)
            .is_some_and(|(before, after)| after > before)
}

#[cfg(test)]
mod tests {
    use super::*;
    use dreame_cloud::RawValue;

    #[test]
    fn reports_zero_and_keeps_detergent_and_sensor_counters_separate() {
        let mut status = Status::default();
        status.update(Consumable::Detergent.percent_prop(), &RawValue::Int(0));
        status.update(Consumable::Detergent.time_prop(), &RawValue::Int(0));
        status.update(Consumable::Sensor.percent_prop(), &RawValue::Int(27));
        status.update(Consumable::Sensor.time_prop(), &RawValue::Int(8));
        let parts = report(&status);
        assert_eq!(
            parts[0],
            json!({"id":16,"name":"sensors","percent":27,"hours":8,"canReset":true})
        );
        assert_eq!(
            parts[1],
            json!({"id":20,"name":"detergent","percent":0,"hours":0,"canReset":true})
        );
        let before = status.consumables[&Consumable::Sensor];
        assert!(!counter_refreshed(before, before));
        assert!(counter_refreshed(
            before,
            ConsumableLife {
                percent: Some(100),
                time_left: Some(30)
            }
        ));
    }
}
