use super::*;
use crate::commands::Request;
use dreame_model::DecodeContext;

#[test]
fn maximum_suction_report_never_infers_an_unknown_switch() {
    let mut status = Status::default();
    assert_eq!(maximum_suction_active(&status), None);
    for (raw, expected) in [(0, Some(false)), (1, Some(true)), (9, None)] {
        status.update(
            ROUTE,
            &RawValue::Str(format!(r#"[{{"k":"SuctionMax","v":{raw}}}]"#)),
        );
        assert_eq!(maximum_suction_active(&status), expected);
        assert!(!maximum_suction_available(&status));
    }
    status.update(
        ROUTE,
        &RawValue::Str(r#"[{"k":"SuctionMax","v":"unknown"}]"#.into()),
    );
    assert_eq!(maximum_suction_active(&status), None);
}

#[test]
fn a_job_can_be_paused_or_continued_for_as_long_as_it_lasts() {
    use JobControl::{Pause, Resume};
    use SelfWashBaseStatus as Base;
    use TaskStatus::*;
    for (state, task, base, waits, expected) in [
        (State::Sweeping, SegmentCleaning, Base::Idle, 0, Some(Pause)),
        (
            State::Paused,
            SegmentCleaningPaused,
            Base::Idle,
            0,
            Some(Resume),
        ),
        // On the way to the station and at it, in the middle of a job.
        (
            State::ReturningToWash,
            SegmentCleaning,
            Base::Returning,
            0,
            Some(Pause),
        ),
        (
            State::Washing,
            SegmentCleaning,
            Base::Washing,
            0,
            Some(Pause),
        ),
        (
            State::CleanAddWater,
            AutoCleaning,
            Base::CleanAddWater,
            0,
            Some(Pause),
        ),
        (
            State::WashingPaused,
            SegmentCleaning,
            Base::Paused,
            0,
            Some(Resume),
        ),
        (
            State::Washing,
            CustomCleaningWashingPaused,
            Base::Idle,
            0,
            Some(Pause),
        ),
        (
            State::WashingPaused,
            CustomCleaningWashingPaused,
            Base::Paused,
            0,
            Some(Resume),
        ),
        (
            State::ReturningAutoEmpty,
            ZoneCleaning,
            Base::Idle,
            0,
            Some(Pause),
        ),
        (
            State::AutoEmptying,
            ZoneCleaning,
            Base::Idle,
            0,
            Some(Pause),
        ),
        (
            State::AutoEmptying,
            ZoneCleaningPaused,
            Base::Idle,
            0,
            Some(Resume),
        ),
        (
            State::InstallingMop,
            ReturningInstallMop,
            Base::Idle,
            0,
            Some(Pause),
        ),
        // Asleep in the middle of a job, and charging to go on with it.
        (
            State::Idle,
            SegmentCleaningPaused,
            Base::Idle,
            0,
            Some(Resume),
        ),
        (State::Charging, AutoCleaning, Base::Idle, 1, Some(Resume)),
        // Between two stages the robot reports no task while it washes the pads.
        (State::Washing, Completed, Base::Washing, 0, Some(Pause)),
        (
            State::WashingPaused,
            Completed,
            Base::Paused,
            0,
            Some(Resume),
        ),
        // Nothing of a cleaning, or a fault that comes first.
        (State::Charging, Completed, Base::Idle, 0, None),
        (State::Returning, Completed, Base::Idle, 0, None),
        (
            State::Drying,
            ReturningInstallMop,
            Base::Drying,
            0,
            Some(Pause),
        ),
        (State::Drying, Completed, Base::Drying, 0, None),
        (State::Error, SegmentCleaning, Base::Idle, 0, None),
    ] {
        let mut status = Status::default();
        status.update(STATE, &RawValue::Int(state.code()));
        status.update(TASK, &RawValue::Int(task.code()));
        status.update(STATION, &RawValue::Int(base.code()));
        status.update(CLEANING_PAUSED, &RawValue::Int(waits));
        assert_eq!(job_control(&status), expected, "{state:?} {task:?}");
    }
}

#[test]
fn maximum_suction_requires_manual_sweeping_and_explicitly_disabled_customization() {
    use dreame_model::codec::cleaning_mode::ModePolarity;
    let mut status = Status::new(DecodeContext {
        polarity: ModePolarity::Tasshack,
        mop_pad_lifting: true,
        ..DecodeContext::default()
    });
    status.update(STATE, &RawValue::Int(State::Idle.code()));
    status.update(TASK, &RawValue::Int(TaskStatus::Completed.code()));
    status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Idle.code()));
    status.update(CLEANING_PAUSED, &RawValue::Int(0));
    status.update(MODE, &RawValue::Int(0x02_0a_02));
    status.update(SUCTION, &RawValue::Int(1));
    status.update(
        ROUTE,
        &RawValue::Str(r#"[{"k":"SuctionMax","v":0},{"k":"SmartHost","v":0}]"#.into()),
    );
    assert!(!maximum_suction_available(&status));
    status.update(CUSTOMIZED_CLEANING, &RawValue::Int(0));
    assert!(maximum_suction_available(&status));
    status.update(CUSTOMIZED_CLEANING, &RawValue::Int(1));
    assert!(!maximum_suction_available(&status));
    status.update(CUSTOMIZED_CLEANING, &RawValue::Int(0));
    status.update(MODE, &RawValue::Int(0x02_0a_00));
    assert!(!maximum_suction_available(&status));
    status.update(MODE, &RawValue::Int(0x02_0a_02));
    status.update(
        ROUTE,
        &RawValue::Str(r#"[{"k":"SuctionMax","v":0},{"k":"SmartHost","v":2}]"#.into()),
    );
    assert!(!maximum_suction_available(&status));
}

#[test]
fn reported_cleaning_scope_does_not_invent_whole_home() {
    let mut status = Status::default();
    status.update(STATE, &RawValue::Int(State::Sweeping.code()));
    assert_eq!(cleaning_scope(&status), None);
    for (task, expected) in [
        (TaskStatus::AutoCleaning, Some("all")),
        (TaskStatus::AutoMoppingPaused, Some("all")),
        (TaskStatus::SegmentCleaning, Some("rooms")),
        (TaskStatus::SegmentDockingPaused, Some("rooms")),
        (TaskStatus::CustomCleaningWashingPaused, Some("rooms")),
        (TaskStatus::ZoneCleaning, Some("zone")),
        (TaskStatus::ZoneCleaningPaused, Some("zone")),
        (TaskStatus::AreaCleaningWashingPaused, Some("zone")),
        (TaskStatus::SpotCleaning, None),
        (TaskStatus::Completed, None),
    ] {
        status.update(TASK, &RawValue::Int(task.code()));
        assert_eq!(cleaning_scope(&status), expected);
    }
}

#[test]
fn a_running_shortcut_is_a_cleaning_that_can_be_followed_and_paused() {
    let mut status = Status::default();
    status.update(STATE, &RawValue::Int(State::Shortcut.code()));
    assert_eq!(phase(&status), "cleaning");
    for (task, expected) in [
        (TaskStatus::SegmentCleaning, "cleaning"),
        (TaskStatus::SegmentCleaningPaused, "paused"),
        (TaskStatus::ZoneMoppingPaused, "paused"),
        (TaskStatus::AutoCleaning, "cleaning"),
    ] {
        status.update(TASK, &RawValue::Int(task.code()));
        assert_eq!(phase(&status), expected);
        assert!(cleaning_job(&status) && active_work(&status) && !free_for_work(&status));
    }
    // The station still explains what it does in the middle of the shortcut.
    status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Washing.code()));
    assert_eq!(phase(&status), "stationBusy");
    // A state that nobody classified is not called cleaning.
    let mut other = Status::default();
    other.update(STATE, &RawValue::Int(State::RemoteControl.code()));
    assert_eq!(phase(&other), "unknown");
}

#[test]
fn station_service_during_cleaning_never_requires_cancel() {
    assert!(!Request::Wash.can_replace_work());
    assert!(!Request::Empty.can_replace_work());
    let mut status = Status::default();
    status.update(STATE, &RawValue::Int(State::Sweeping.code()));
    status.update(TASK, &RawValue::Int(TaskStatus::AutoCleaning.code()));
    status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Idle.code()));
    status.update(WATER_TANK, &RawValue::Int(1));
    status.update(DUST_COLLECTION, &RawValue::Int(1));
    status.update(AUTO_EMPTY_STATUS, &RawValue::Int(0));
    assert_eq!(
        mid_job_station_options(&status, true, true),
        vec!["wash", "empty"]
    );
    status.update(DUST_COLLECTION, &RawValue::Int(0));
    assert_eq!(mid_job_station_options(&status, true, true), vec!["wash"]);
    status.update(AUTO_EMPTY_STATUS, &RawValue::Int(3));
    assert!(mid_job_station_options(&status, true, true).is_empty());
    status.update(AUTO_EMPTY_STATUS, &RawValue::Int(0));
    status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Washing.code()));
    assert!(mid_job_station_options(&status, true, true).is_empty());
}

#[test]
fn map_recovery_during_drying_requires_a_parked_robot_and_finished_task() {
    let mut status = Status::default();
    status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Drying.code()));
    status.update(CHARGING, &RawValue::Int(ChargingStatus::Charging.code()));
    status.update(TASK, &RawValue::Int(TaskStatus::Completed.code()));
    status.update(CLEANING_PAUSED, &RawValue::Int(0));
    assert!(docked_only_drying(&status));
    status.update(
        TASK,
        &RawValue::Int(TaskStatus::SegmentMoppingPaused.code()),
    );
    assert!(!docked_only_drying(&status));
    status.update(TASK, &RawValue::Int(TaskStatus::Completed.code()));
    status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Washing.code()));
    assert!(!docked_only_drying(&status));
}

#[test]
fn clean_tank_checking_counts_as_fitted_but_explicit_warnings_remain() {
    let clean = PropId::new(27, 1);
    for (raw, expected) in [
        (0, "installed"),
        (1, "missing"),
        (2, "lowSupply"),
        (3, "installed"),
    ] {
        let mut status = Status::default();
        status.update(clean, &RawValue::Int(raw));
        assert_eq!(
            station_supplies(&status),
            vec![json!({ "name": "cleanTank", "state": expected })]
        );
    }
}

#[test]
fn vacuum_routes_require_clean_route_and_allow_only_standard_and_quick() {
    use dreame_model::codec::cleaning_mode::ModePolarity;
    // 4:23 encodes modes 0/2 differently for the two supported polarities.
    // Set both the context and the actual packed wire value explicitly.
    for (polarity, sweep_raw, both_raw) in [
        (ModePolarity::Tasshack, 0x02_0a_02, 0x02_0a_00),
        (ModePolarity::NodeDreame, 0x02_0a_00, 0x02_0a_02),
    ] {
        let mut s = Status::new(DecodeContext {
            polarity,
            mop_pad_lifting: true,
            ..DecodeContext::default()
        });
        s.update(MODE, &RawValue::Int(sweep_raw));
        assert_eq!(mode(&s), Some(CleaningMode::Sweeping));
        assert!(route_options(&s).is_none());
        s.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"CleanType","v":0},{"k":"MopEffectSwitch","v":1}]"#.into()),
        );
        assert!(route_options(&s).is_none());
        assert!(vacuum_routes(&s).is_empty());
        for current in 1..=4 {
            s.update(ROUTE, &RawValue::Str(format!(r#"[{{"k":"CleanRoute","v":{current}}},{{"k":"CleanType","v":0}},{{"k":"MopEffectSwitch","v":1}}]"#)));
            let route = route_options(&s).unwrap();
            assert_eq!(route.property_key, keys::CLEAN_ROUTE);
            assert_eq!(route.options, &[("standard", 1), ("quick", 4)]);
            assert_eq!(route.current, current);
            assert_eq!(vacuum_routes(&s), vec!["standard", "quick"]);
        }
        s.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"CleanRoute","v":0}]"#.into()),
        );
        assert!(route_options(&s).is_none());
        s.update(
            ROUTE,
            &RawValue::Str(r#"[{"k":"CleanRoute","v":4}]"#.into()),
        );
        for (raw, expected_mode, expected_routes) in [
            (both_raw, CleaningMode::SweepingAndMopping, 2),
            (0x02_0a_01, CleaningMode::Mopping, 4),
            (0x02_0a_03, CleaningMode::MoppingAfterSweeping, 4),
        ] {
            s.update(MODE, &RawValue::Int(raw));
            assert_eq!(mode(&s), Some(expected_mode));
            let route = route_options(&s).unwrap();
            assert_eq!(route.property_key, keys::CLEAN_ROUTE);
            assert_eq!(route.options.len(), expected_routes);
            assert_eq!(vacuum_routes(&s), vec!["standard", "quick"]);
            assert!(route.options.contains(&("standard", 1)));
            assert!(route.options.contains(&("quick", 4)));
            assert_eq!(
                route.options.contains(&("intensive", 2)),
                expected_routes == 4
            );
            assert_eq!(route.options.contains(&("slow", 3)), expected_routes == 4);
        }
    }
}

#[test]
fn legacy_route_requires_existing_mop_effect_mode() {
    let mut s = Status::new(DecodeContext::default());
    s.update(MODE, &RawValue::Int(1));
    s.update(
        ROUTE,
        &RawValue::Str(r#"[{"k":"CleanType","v":0},{"k":"MopEffectSwitch","v":0}]"#.into()),
    );
    assert!(route_options(&s).is_none());
    s.update(
        ROUTE,
        &RawValue::Str(r#"[{"k":"CleanType","v":0},{"k":"MopEffectSwitch","v":1}]"#.into()),
    );
    assert_eq!(route_options(&s).unwrap().property_key, "CleanType");
}

#[test]
fn station_water_updates_only_humidity_bits() {
    let mut s = Status::new(DecodeContext::default());
    s.update(MODE, &RawValue::Int(0x02_0a_41));
    assert_eq!(water_level(&s), Some(WaterVolume::Medium));
    assert_eq!(
        water_write(&s, WaterVolume::Low).unwrap(),
        Command::write(MODE, RawValue::Int(0x01_0a_41))
    );
    s.update(MODE, &RawValue::Int(0x02_14_41));
    assert!(water_write(&s, WaterVolume::High).is_err());
}

#[test]
fn l20_numeric_wetness_requires_a_supported_build_and_a_reported_level() {
    let mut status = Status::default();
    let model = "dreame.vacuum.r2253w";
    assert_eq!(supported_wetness(model, "4.3.6_1639", false, &status), None);
    status.update(WETNESS, &RawValue::Int(32));
    assert_eq!(
        supported_wetness(model, "4.3.6_1639", false, &status),
        Some(32)
    );
    assert_eq!(supported_wetness(model, "4.3.6_1617", false, &status), None);
    assert_eq!(
        supported_wetness("dreame.vacuum.other", "4.3.6_1639", false, &status),
        None
    );
    assert_eq!(
        supported_wetness("dreame.vacuum.other", "", true, &status),
        Some(32)
    );
    status.update(WETNESS, &RawValue::Int(0));
    assert_eq!(supported_wetness(model, "4.3.6_1639", false, &status), None);
}

#[test]
fn drive_can_resume_before_remote_control_mode_expires() {
    let mut status = Status::new(Default::default());
    status.update(STATE, &RawValue::Int(State::RemoteControl.code()));
    assert!(!drive_phase_ready(&status, false));
    assert!(drive_phase_ready(&status, true));
    for docked in [ChargingStatus::Charging, ChargingStatus::ChargingCompleted] {
        status.update(CHARGING, &RawValue::Int(docked.code()));
        assert!(!drive_phase_ready(&status, true));
    }
}

#[test]
fn a_robot_that_is_only_watched_can_be_driven() {
    let watched = |changed: Option<(PropId, i64)>| {
        let mut status = Status::default();
        for (id, value) in [
            (STATE, State::Monitoring.code()),
            (CHARGING, ChargingStatus::NotCharging.code()),
            (TASK, TaskStatus::Completed.code()),
            (STATION, SelfWashBaseStatus::Idle.code()),
            (CLEANING_PAUSED, 0),
        ] {
            status.update(id, &RawValue::Int(value));
        }
        if let Some((id, value)) = changed {
            status.update(id, &RawValue::Int(value));
        }
        only_watched(&status)
    };
    assert!(watched(None));
    for busy in [
        (STATE, State::Sweeping.code()),
        (CHARGING, ChargingStatus::Charging.code()),
        (TASK, TaskStatus::CruisingPoint.code()),
        (STATION, SelfWashBaseStatus::Washing.code()),
        (CLEANING_PAUSED, 1),
    ] {
        assert!(!watched(Some(busy)), "{busy:?}");
    }
}

#[test]
fn native_navigation_allows_idle_dock_but_not_busy_or_unknown_dock() {
    let model = "dreame.vacuum.r2253w";
    let mut status = Status::default();
    let error = PropId::new(2, 2);
    let battery = PropId::new(3, 1);
    for (id, value) in [
        (STATE, State::Charging.code()),
        (CHARGING, ChargingStatus::Charging.code()),
        (TASK, TaskStatus::Completed.code()),
        (STATION, SelfWashBaseStatus::Idle.code()),
        (CLEANING_PAUSED, 0),
        (error, 0),
        (battery, 80),
    ] {
        status.update(id, &RawValue::Int(value));
    }
    assert!(navigation_status_safe(&status, model));
    assert!(!drive_phase_ready(&status, false));
    for property in [
        STATE,
        CHARGING,
        TASK,
        STATION,
        CLEANING_PAUSED,
        error,
        battery,
    ] {
        let mut partial = Status::default();
        for (key, value) in status.raw.iter().filter(|(key, _)| **key != property) {
            partial.update(*key, value);
        }
        assert!(
            !navigation_status_safe(&partial, model),
            "missing {property:?}"
        );
    }
    for (property, unsafe_value, restored) in [
        (battery, 19, 80),
        (error, 12, 0),
        (CLEANING_PAUSED, 1, 0),
        (
            STATION,
            SelfWashBaseStatus::Washing.code(),
            SelfWashBaseStatus::Idle.code(),
        ),
        (
            TASK,
            TaskStatus::AutoCleaning.code(),
            TaskStatus::Completed.code(),
        ),
    ] {
        status.update(property, &RawValue::Int(unsafe_value));
        assert!(!navigation_status_safe(&status, model));
        status.update(property, &RawValue::Int(restored));
    }
    status.update(STATE, &RawValue::Int(State::RemoteControl.code()));
    assert!(!navigation_status_safe(&status, model));
}

#[test]
fn native_shortcut_accepts_the_l20_post_mopping_notice_with_confirmed_idle_state() {
    let model = "dreame.vacuum.r2253w";
    let primary = PropId::new(2, 2);
    let extended = PropId::new(4, 18);
    let battery = PropId::new(3, 1);
    let mut observed = Status::default();
    // Fresh read of the actual docked L20 that rejected the shortcut.
    for (id, value) in [
        (STATE, 13),
        (TASK, 0),
        (CLEANING_PAUSED, 0),
        (CHARGING, 1),
        (STATION, 0),
        (primary, 114),
        (battery, 100),
    ] {
        observed.update(id, &RawValue::Int(value));
    }
    assert!(shortcut_status_safe(&observed, model));
    assert!(!navigation_status_safe(&observed, model));
    assert_eq!(visible_faults(&observed, model, true)[0].meaning, 114);
    observed.update(extended, &RawValue::Str("114,12".into()));
    assert!(!shortcut_status_safe(&observed, model));
    observed.update(extended, &RawValue::Str("114".into()));
    assert!(shortcut_status_safe(&observed, model));
    for (property, unsafe_value, restored) in [
        (primary, 12, 114),
        (STATE, State::Error.code(), 13),
        (TASK, TaskStatus::AutoCleaning.code(), 0),
        (CLEANING_PAUSED, 1, 0),
        (STATION, SelfWashBaseStatus::Washing.code(), 0),
        (battery, 19, 100),
    ] {
        observed.update(property, &RawValue::Int(unsafe_value));
        assert!(!shortcut_status_safe(&observed, model), "{property:?}");
        observed.update(property, &RawValue::Int(restored));
    }
    assert!(shortcut_status_safe(&observed, model));
}

#[test]
fn dock_exit_experiment_needs_an_idle_charging_robot_with_battery_and_no_fault() {
    let model = "dreame.vacuum.r2253w";
    let mut status = Status::default();
    let error = PropId::new(2, 2);
    let battery = PropId::new(3, 1);
    for (id, value) in [
        (STATE, State::Charging.code()),
        (CHARGING, ChargingStatus::Charging.code()),
        (TASK, TaskStatus::Completed.code()),
        (STATION, SelfWashBaseStatus::Idle.code()),
        (CLEANING_PAUSED, 0),
        (error, 0),
        (battery, 80),
    ] {
        status.update(id, &RawValue::Int(value));
    }
    assert!(dock_exit_ready(&status, model));
    // Not off the dock, so nothing to leave; and no robot that is busy, low or faulted.
    for (property, unsafe_value, restored) in [
        (battery, 29, 80),
        (error, 12, 0),
        (CLEANING_PAUSED, 1, 0),
        (
            STATION,
            SelfWashBaseStatus::Washing.code(),
            SelfWashBaseStatus::Idle.code(),
        ),
        (
            TASK,
            TaskStatus::AutoCleaning.code(),
            TaskStatus::Completed.code(),
        ),
        (
            CHARGING,
            ChargingStatus::NotCharging.code(),
            ChargingStatus::Charging.code(),
        ),
    ] {
        status.update(property, &RawValue::Int(unsafe_value));
        assert!(!dock_exit_ready(&status, model), "{property:?}");
        status.update(property, &RawValue::Int(restored));
    }
    assert!(dock_exit_ready(&status, model));
    status.update(STATE, &RawValue::Int(State::RemoteControl.code()));
    assert!(!dock_exit_ready(&status, model));
}

#[test]
fn drive_recovery_requires_explicit_rest_evidence() {
    let mut status = Status::default();
    assert!(!is_docked_for_drive_recovery(&status));
    status.update(STATE, &RawValue::Int(State::Charging.code()));
    status.update(TASK, &RawValue::Int(TaskStatus::Completed.code()));
    status.update(CLEANING_PAUSED, &RawValue::Int(0));
    status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Idle.code()));
    assert!(!is_docked_for_drive_recovery(&status));
    status.update(CHARGING, &RawValue::Int(ChargingStatus::Charging.code()));
    assert!(is_docked_for_drive_recovery(&status));
    for property in [STATE, CHARGING, TASK, CLEANING_PAUSED, STATION] {
        let mut partial = Status::default();
        for (key, value) in status.raw.iter().filter(|(key, _)| **key != property) {
            partial.update(*key, value);
        }
        assert!(
            !is_docked_for_drive_recovery(&partial),
            "missing {property:?}"
        );
    }
    for value in [RawValue::Bool(true), RawValue::Int(42)] {
        status.update(CLEANING_PAUSED, &value);
        assert!(!is_docked_for_drive_recovery(&status));
    }
    status.update(CLEANING_PAUSED, &RawValue::Bool(false));
    assert!(is_docked_for_drive_recovery(&status));
    for value in [SelfWashBaseStatus::Washing.code(), 30001] {
        status.update(STATION, &RawValue::Int(value));
        assert!(!is_docked_for_drive_recovery(&status));
    }
    status.update(STATION, &RawValue::Int(SelfWashBaseStatus::Idle.code()));
    status.update(STATE, &RawValue::Int(State::RemoteControl.code()));
    assert!(!is_docked_for_drive_recovery(&status));
}

#[test]
fn visible_faults_hide_station_mop_removal_and_keep_other_codes() {
    let mut status = Status::default();
    let error = PropId::new(2, 2);
    let faults = PropId::new(4, 18);
    let model = "dreame.vacuum.r2253w";
    status.update(error, &RawValue::Int(68));
    assert!(visible_faults(&status, model, true).is_empty());
    assert_eq!(
        visible_faults(&status, model, false),
        vec![FaultAlert {
            code: 68,
            meaning: 68
        }]
    );
    status.update(faults, &RawValue::Str("68,12,999,12,84".into()));
    assert_eq!(
        visible_faults(&status, model, true),
        vec![
            FaultAlert {
                code: 12,
                meaning: 12
            },
            FaultAlert {
                code: 999,
                meaning: 999
            },
            FaultAlert {
                code: 84,
                meaning: 85
            },
        ]
    );
    status.update(faults, &RawValue::Str("20,68".into()));
    status.update(
        PropId::new(3, 2),
        &RawValue::Int(ChargingStatus::Charging.code()),
    );
    assert!(visible_faults(&status, model, true).is_empty());
}

#[test]
fn station_fault_68_remains_visible_in_an_actual_error_state() {
    let mut status = Status::default();
    let error = PropId::new(2, 2);
    let faults = PropId::new(4, 18);
    let model = "dreame.vacuum.r2253w";
    status.update(STATE, &RawValue::Int(State::Error.code()));
    status.update(error, &RawValue::Int(68));
    let mop = FaultAlert {
        code: 68,
        meaning: 68,
    };
    assert_eq!(
        visible_faults(&status, model, true),
        vec![FaultAlert {
            code: 68,
            meaning: 68
        }]
    );
    status.update(faults, &RawValue::Str("12".into()));
    assert_eq!(
        visible_faults(&status, model, true),
        vec![
            FaultAlert {
                code: 12,
                meaning: 12
            },
            FaultAlert {
                code: 68,
                meaning: 68
            }
        ]
    );
    status.update(faults, &RawValue::Str("68,68,12".into()));
    assert_eq!(
        visible_faults(&status, model, true),
        vec![
            mop,
            FaultAlert {
                code: 12,
                meaning: 12
            }
        ]
    );
    status.update(STATE, &RawValue::Int(State::Charging.code()));
    assert_eq!(
        visible_faults(&status, model, true),
        vec![FaultAlert {
            code: 12,
            meaning: 12
        }]
    );
    status.update(faults, &RawValue::Str("68".into()));
    assert!(visible_faults(&status, model, true).is_empty());
    assert_eq!(status.error.map(|e| e.code()), Some(68));
    assert_eq!(status.faults.as_ref().unwrap().codes, vec![68]);
    assert_eq!(
        visible_faults(&status, model, false),
        vec![FaultAlert {
            code: 68,
            meaning: 68
        }]
    );
}

#[test]
fn l20_offers_native_vacuum_then_mop_and_keeps_wash_settings() {
    let mut status = Status::new(DecodeContext::default());
    status.update(MODE, &RawValue::Int(0x02_0a_00));
    let sequence = CleaningMode::MoppingAfterSweeping;
    assert!(supported_modes("dreame.vacuum.r2253w", false, &status).contains(&sequence));
    assert!(!supported_modes("dreame.vacuum.unknown", false, &status).contains(&sequence));
    assert_eq!(
        wire::set_mop_mode(
            &status.cleaning_mode.unwrap(),
            sequence,
            status.ctx.polarity
        )
        .unwrap(),
        Command::write(MODE, RawValue::Int(0x02_0a_03)),
    );
    status.update(MODE, &RawValue::Int(2563));
    status.update(
        ROUTE,
        &RawValue::Str(r#"[{"k":"CleanRoute","v":2}]"#.into()),
    );
    assert!(supported_modes("dreame.vacuum.unknown", false, &status).contains(&sequence));
    let route = route_options(&status).unwrap();
    assert!(route.options.contains(&("intensive", 2)));
}
