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
    assert_eq!(manual_drying_time(&status, false), Some(3));
    assert_eq!(
        request.command(&status).unwrap(),
        Command::write(DRYING_TIME, RawValue::Int(4))
    );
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
        serde_json::from_value::<DeviceSetting>(json!({"kind":"dryingTime","value":2.5})).is_err()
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
fn l20_station_modes_decode_only_documented_wire_values() {
    let mut status = Status::new(dreame_model::DecodeContext {
        self_wash_base: true,
        ..Default::default()
    });
    status.update(SELF_CLEAN, &RawValue::Bool(false));
    status.update(
        crate::commands::ROUTE,
        &RawValue::Str(r#"[{"k":"AutoDry","v":1},{"k":"SmartDrying","v":1}]"#.into()),
    );
    status.update(DRYING_TIME, &RawValue::Int(3));
    assert_eq!(stored_drying_time(&status), Some(3));
    assert!(manual_drying_time(&status, false).is_none());
    assert_eq!(manual_drying_time(&status, true), Some(3));
    let hours = DeviceSetting::DryingTime { value: 4 };
    assert_eq!(
        hours.command_with_station(&status, true).unwrap(),
        Command::write(DRYING_TIME, RawValue::Int(4))
    );
    status.update(SILENT_DRYING, &RawValue::Int(1));
    assert!(hours.command_with_station(&status, true).is_err());
    status.update(SILENT_DRYING, &RawValue::Int(0));
    status.update(
        crate::commands::ROUTE,
        &RawValue::Str(r#"[{"k":"AutoDry","v":1},{"k":"SmartDrying","v":9}]"#.into()),
    );
    assert!(hours.command_with_station(&status, true).is_err());
    for (code, level) in [
        (0, MopWashLevel::WaterSaving),
        (1, MopWashLevel::Daily),
        (2, MopWashLevel::Deep),
    ] {
        status.update(MOP_WASH_LEVEL, &RawValue::Int(code));
        assert_eq!(stored_mop_wash_level(&status), Some(level));
        assert!(
            DeviceSetting::MopWashLevel { value: level }
                .command(&status)
                .is_err()
        );
    }
    status.update(SELF_CLEAN, &RawValue::Bool(true));
    assert_eq!(
        DeviceSetting::MopWashLevel {
            value: MopWashLevel::Daily
        }
        .command(&status)
        .unwrap(),
        Command::write(MOP_WASH_LEVEL, RawValue::Int(1))
    );

    for (code, mode) in [
        (0, AutoEmptyMode::Off),
        (1, AutoEmptyMode::Standard),
        (2, AutoEmptyMode::High),
        (3, AutoEmptyMode::Low),
    ] {
        status.update(AUTO_EMPTY_MODE, &RawValue::Int(code));
        assert_eq!(auto_empty_mode(&status), Some(mode));
        assert_eq!(
            DeviceSetting::AutoEmptyMode { value: mode }
                .command(&status)
                .unwrap(),
            Command::write(AUTO_EMPTY_MODE, RawValue::Int(code))
        );
    }
    for raw in [
        RawValue::Int(4),
        RawValue::Int(5),
        RawValue::Bool(false),
        RawValue::Str("2".into()),
    ] {
        status.update(AUTO_EMPTY_MODE, &raw);
        assert!(
            DeviceSetting::AutoEmptyMode {
                value: AutoEmptyMode::Off
            }
            .command(&status)
            .is_err()
        );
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
    assert!(
        serde_json::from_value::<DeviceSetting>(json!({"kind":"dndStart","value":"8:00"})).is_err()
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
            retain_fresh_dnd(&mut projection, &status, |_| false);
            assert_eq!(
                projection["dndSchedule"],
                json!({"source":"legacy","enabled":true,"start":"22:00","end":"08:00"})
            );
            assert!(projection["dndUnavailable"].is_null());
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
            retain_fresh_dnd(&mut projection, &status, |id| id == DND_START);
            assert!(projection["dndSchedule"].is_null());
            assert!(projection["dndDisableAutoEmpty"].is_null());
            assert_eq!(projection["dndUnavailable"], "stale");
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
        retain_fresh_dnd(&mut projection, &status, |id| id == DND_TASK);
        assert_eq!(projection["dndUnavailable"], "stale");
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
        retain_fresh_dnd(&mut projection, &status, |_| false);
        assert!(projection["dndUnavailable"].is_null());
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
        retain_fresh_dnd(&mut projection, &status, |id| id == DND_TASK);
        assert_eq!(projection["dndUnavailable"], "stale");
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
fn missing_quiet_hours_name_why_they_cannot_be_shown() {
    let reason = |status: &Status, stale: Option<PropId>| {
        let mut settings = values(status);
        retain_fresh_dnd(&mut settings, status, |id| Some(id) == stale);
        settings["dndUnavailable"].clone()
    };
    let mut status = Status::default();
    assert_eq!(reason(&status, None), "notReported");
    status.update(DND_TASK, &RawValue::Str("not a list".into()));
    assert_eq!(reason(&status, None), "unreadable");
    assert_eq!(reason(&status, Some(DND_TASK)), "stale");
    status.update(DND_TASK, &RawValue::Str("[]".into()));
    assert_eq!(reason(&status, None), Value::Null);
    assert_eq!(reason(&status, Some(DND_TASK)), "stale");
}

#[test]
fn expired_optional_dnd_reports_do_not_remain_editable() {
    let mut settings = json!({"dndSchedule":{"source":"legacy","enabled":true,"start":"22:00","end":"08:00"},"dndReduceVolume":true,"volume":50});
    retain_fresh_dnd(&mut settings, &Status::default(), |id| {
        id == DND_REDUCE_VOLUME
    });
    assert!(settings["dndSchedule"].is_object());
    assert!(settings["dndReduceVolume"].is_null());
    settings["dndReduceVolume"] = json!(true);
    retain_fresh_dnd(&mut settings, &Status::default(), |id| id == DND_END);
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
            retain_fresh_dnd(&mut fresh, &status, |id| id == DND_END);
            assert_eq!(fresh["dndDisableAutoEmpty"], false);
            retain_fresh_dnd(&mut fresh, &status, |id| id == DND_DISABLE_EMPTY);
            assert!(fresh["dndDisableAutoEmpty"].is_null());
            let mut stale = projection;
            retain_fresh_dnd(&mut stale, &status, |id| id == DND_TASK);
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
    assert!(
        serde_json::from_value::<DeviceSetting>(json!({"kind":"moppingWithDetergent","value":1}))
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
    retain_fresh_dnd(&mut settings, &status, |id| id == DND_TASK);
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
    retain_fresh_dnd(&mut projection, &status, |id| id == DND_TASK);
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
    let empty: DeviceSetting = serde_json::from_value(
        json!({"kind":"offPeakCharging","value":{"enabled":true,"start":"08:00","end":"08:00"}}),
    )
    .unwrap();
    assert!(empty.command(&status).is_err());
    let disabled: DeviceSetting = serde_json::from_value(
        json!({"kind":"offPeakCharging","value":{"enabled":false,"start":"08:00","end":"08:00"}}),
    )
    .unwrap();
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
            serde_json::from_value::<DeviceSetting>(json!({"kind":"mopPadSwing","value":label}))
                .unwrap(),
            request
        );
        assert_eq!(request.property(), route);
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
        serde_json::from_value::<DeviceSetting>(json!({"kind":"mopPadSwing","value":7})).is_err()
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
            serde_json::from_value::<DeviceSetting>(json!({"kind": field, "value": true})).unwrap(),
            request
        );
        assert!(
            serde_json::from_value::<DeviceSetting>(json!({"kind": field, "value": 1})).is_err()
        );
        assert_eq!(request.property(), crate::commands::ROUTE);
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
        let on: DeviceSetting = serde_json::from_value(json!({"kind":field,"value":true})).unwrap();
        let off: DeviceSetting =
            serde_json::from_value(json!({"kind":field,"value":false})).unwrap();
        assert_eq!(on.property(), id);
        assert!(serde_json::from_value::<DeviceSetting>(json!({"kind":field,"value":1})).is_err());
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
        let on: DeviceSetting = serde_json::from_value(json!({"kind":field,"value":true})).unwrap();
        let off: DeviceSetting =
            serde_json::from_value(json!({"kind":field,"value":false})).unwrap();
        assert_eq!(on.property(), id);
        assert_eq!(
            on.read_properties(),
            vec![id, CARPET_RECOGNITION, CARPET_CLEANING]
        );
        assert!(serde_json::from_value::<DeviceSetting>(json!({"kind":field,"value":1})).is_err());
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
        serde_json::from_value::<DeviceSetting>(json!({"kind":"autoMountMop","value":1})).is_err()
    );
}

#[test]
fn detergent_switch_refuses_unavailable_and_extended_codes() {
    let on = DeviceSetting::AutoAddDetergent { value: true };
    let off = DeviceSetting::AutoAddDetergent { value: false };
    let mut status = Status::default();
    assert_eq!(on.read_properties(), vec![AUTO_ADD_DETERGENT]);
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
        serde_json::from_value::<DeviceSetting>(json!({"kind":"autoAddDetergent","value":true}))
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
}

/// The web page names what waits for a free robot. Both sides must name the same settings.
#[test]
fn the_page_locks_exactly_the_settings_that_a_working_robot_does_not_take() {
    let contract = include_str!("../../../../packages/api-contracts/index.ts");
    let (_, list) = contract.split_once("idleOnlySettings").unwrap();
    let (list, _) = list.split_once(']').unwrap();
    let idle_only: Vec<&str> = list.split('\'').skip(1).step_by(2).collect();
    assert_eq!(idle_only.len(), 7);
    let window = json!({"enabled":true, "start":"22:00", "end":"07:00"});
    let revision = uuid::Uuid::nil();
    let mut settings = vec![
        json!({"kind":"volume", "value":30}),
        json!({"kind":"offPeakCharging", "value":window}),
        json!({"kind":"dndTaskWindow", "value":window}),
        json!({"kind":"dndTaskAdd", "value":{"revision":revision, "window":window}}),
        json!({"kind":"dndTaskEdit", "value":{"id":1, "revision":revision, "window":window}}),
        json!({"kind":"dndTaskDelete", "value":{"id":1, "revision":revision}}),
        json!({"kind":"dndStart", "value":"22:00"}),
        json!({"kind":"dndEnd", "value":"07:00"}),
        json!({"kind":"carpetStrategy", "value":"avoid"}),
        json!({"kind":"carpetSensitivity", "value":"low"}),
        json!({"kind":"dryingTime", "value":3}),
        json!({"kind":"mopPressure", "value":"normal"}),
        json!({"kind":"mopTemperature", "value":"normal"}),
        json!({"kind":"batteryChargeLimit", "value":80}),
        json!({"kind":"waterTemperature", "value":"warm"}),
        json!({"kind":"mopWashLevel", "value":"daily"}),
        json!({"kind":"autoEmptyFrequency", "value":1}),
        json!({"kind":"autoEmptyMode", "value":"standard"}),
        json!({"kind":"mopExtendFrequency", "value":"high"}),
        json!({"kind":"mopPadSwing", "value":"daily"}),
        json!({"kind":"autoRecleaning", "value":"off"}),
        json!({"kind":"autoRewashing", "value":"off"}),
    ];
    settings.extend(
        [
            "dndEnabled",
            "dndDisableResumeCleaning",
            "dndDisableAutoEmpty",
            "dndReduceVolume",
            "childLock",
            "carpetBoost",
            "cleanCarpetsFirst",
            "sideBrushCarpetRotate",
            "autoMountMop",
            "autoAddDetergent",
            "moppingWithDetergent",
            "resumeCleaning",
            "customizedCleaning",
            "selfClean",
            "smartMopWashing",
            "silentDrying",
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
        ]
        .map(|kind| json!({"kind":kind, "value":true})),
    );
    for value in settings {
        let kind = value["kind"].as_str().unwrap().to_owned();
        let setting: DeviceSetting = serde_json::from_value(value).expect(&kind);
        assert_eq!(
            setting.can_set_while_busy(),
            !idle_only.contains(&kind.as_str()),
            "{kind}"
        );
    }
}
