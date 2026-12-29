//! The cleaning mode, the route, and how strong and how wet the robot cleans.
use super::property;
use crate::commands::status::{
    GENIUS_MODE, ROUTE, SUCTION_MAX_KEY, genius, genius_mode, maximum_suction_available, mode,
    mode_key, modes, route_options, water_write, wetness_level,
};
use crate::commands::verify::{CompositeControl, Verify};
use crate::living_kitchen::PlanMode;
use dreame::Robot;
use dreame_cloud::RawValue;
use dreame_model::codec::auto_switch::{AutoSwitchSettings, keys};
use dreame_model::enums::{CleaningMode, CodeEnum, SuctionLevel, WaterVolume};
use dreame_model::{Command, Status, commands as wire};

type Prepared = anyhow::Result<(Command, Verify)>;

pub(super) fn clean_genius(status: Status, value: &str) -> Prepared {
    anyhow::ensure!(
        status.ctx.self_wash_base && genius(&status).is_some(),
        "CleanGenius unavailable"
    );
    let code = match value {
        "off" => 0,
        "routine" => 1,
        "deep" => 2,
        _ => anyhow::bail!("unsupported CleanGenius level"),
    };
    Ok((
        genius_write(code),
        Verify::Route(keys::SMART_HOST, code, status),
    ))
}

pub(super) fn clean_genius_mode(status: &Status, value: &str) -> Prepared {
    anyhow::ensure!(
        status.ctx.self_wash_base && genius(status).is_some() && genius_mode(status).is_some(),
        "CleanGenius mode unavailable"
    );
    let code = match value {
        "both" => 2,
        "sweepThenMop" => 3,
        _ => anyhow::bail!("unsupported CleanGenius mode"),
    };
    Ok(property(Command::write(GENIUS_MODE, RawValue::Int(code))))
}

pub(super) fn cleaning_mode(robot: &Robot, status: Status, value: &str) -> Prepared {
    let control = CompositeControl::Mode;
    let switch = control.observed_switch(&status, &robot.status())?;
    let chosen = modes(robot, &status)
        .into_iter()
        .find(|m| mode_key(*m) == value)
        .ok_or_else(|| anyhow::anyhow!("unsupported mode"))?;
    let current = status
        .cleaning_mode
        .ok_or_else(|| anyhow::anyhow!("current mode unavailable"))?;
    let command = wire::set_mop_mode(&current, chosen, status.ctx.polarity)?;
    let Command::SetProperty { value, .. } = &command else {
        unreachable!()
    };
    let verify = Verify::Composite {
        control,
        expected: value.clone(),
        switch,
        before: status,
    };
    Ok((command, verify))
}

pub(super) fn route(status: Status, value: &str, expected_mode: Option<&PlanMode>) -> Prepared {
    if let Some(expected) = expected_mode {
        let required = match expected {
            PlanMode::Sweep => CleaningMode::Sweeping,
            PlanMode::Mop => CleaningMode::Mopping,
        };
        anyhow::ensure!(
            mode(&status) == Some(required),
            "cleaning mode changed before route write"
        );
    }
    let route = route_options(&status).ok_or_else(|| anyhow::anyhow!("route is unavailable"))?;
    let target = route
        .options
        .iter()
        .find(|(key, _)| *key == value)
        .ok_or_else(|| anyhow::anyhow!("unsupported route"))?
        .1;
    Ok((
        Command::write(
            ROUTE,
            AutoSwitchSettings::encode_single(route.property_key, target),
        ),
        Verify::Route(route.property_key, target, status),
    ))
}

/// The route that a newly chosen mode starts with. A mode that mops alone or after vacuuming starts with the
/// route that was `chosen` in it before, and else with the thorough one. Vacuuming and mopping together starts
/// with the standard route. Vacuuming alone keeps its route, unless the robot does not offer that route there.
/// `None`: the robot already has it, or has no routes.
pub(in crate::commands) fn starting_route(
    status: Status,
    chosen: Option<&str>,
) -> Option<(Command, Verify)> {
    let route = route_options(&status)?;
    let wanted = match mode(&status)? {
        CleaningMode::Mopping | CleaningMode::MoppingAfterSweeping => [chosen, Some("intensive")],
        CleaningMode::Sweeping if route.options.iter().any(|(_, code)| *code == route.current) => {
            return None;
        }
        _ => [None, Some("standard")],
    };
    let (key, target) = wanted
        .into_iter()
        .flatten()
        .find_map(|key| route.options.iter().find(|(name, _)| *name == key))
        .map(|(_, code)| (route.property_key, *code))?;
    (target != route.current).then(|| {
        (
            Command::write(ROUTE, AutoSwitchSettings::encode_single(key, target)),
            Verify::Route(key, target, status),
        )
    })
}

pub(super) fn suction(robot: &Robot, status: Status, value: &str) -> Prepared {
    if value == "maximum" {
        return maximum_suction(robot, status);
    }
    anyhow::ensure!(status.suction.is_some(), "suction unavailable");
    let control = CompositeControl::Suction;
    let switch = control.observed_switch(&status, &robot.status())?;
    let command = wire::set_suction(parse_level::<SuctionLevel>(value)?);
    if switch.is_none() {
        Ok(property(command))
    } else {
        let Command::SetProperty { value, .. } = &command else {
            unreachable!()
        };
        let verify = Verify::Composite {
            control,
            expected: value.clone(),
            switch,
            before: status,
        };
        Ok((command, verify))
    }
}

fn maximum_suction(robot: &Robot, status: Status) -> Prepared {
    anyhow::ensure!(
        maximum_suction_available(&status),
        "maximum suction unavailable in current settings"
    );
    let control = CompositeControl::Suction;
    anyhow::ensure!(
        control.observed_switch(&status, &robot.status())?.is_some(),
        "maximum suction observation unavailable"
    );
    Ok((
        Command::write(ROUTE, AutoSwitchSettings::encode_single(SUCTION_MAX_KEY, 1)),
        Verify::Route(SUCTION_MAX_KEY, 1, status),
    ))
}

pub(super) fn water(robot: &Robot, status: &Status, value: &str) -> Prepared {
    anyhow::ensure!(wetness_level(robot, status).is_none(), "water unavailable");
    Ok(property(water_write(
        status,
        parse_level::<WaterVolume>(value)?,
    )?))
}

pub(super) fn wetness(robot: &Robot, status: &Status, value: u8) -> Prepared {
    anyhow::ensure!(
        wetness_level(robot, status).is_some(),
        "wetness unavailable"
    );
    Ok(property(wire::set_wetness(value)?))
}

fn parse_level<T: CodeEnum>(label: &str) -> anyhow::Result<T> {
    T::ALL
        .iter()
        .copied()
        .find(|v| v.label() == label)
        .ok_or_else(|| anyhow::anyhow!("unsupported setting"))
}

fn genius_write(code: i64) -> Command {
    Command::write(
        ROUTE,
        AutoSwitchSettings::encode_single(keys::SMART_HOST, code),
    )
}
