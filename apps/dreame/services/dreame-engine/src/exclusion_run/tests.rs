use super::*;

#[test]
fn a_local_authority_marker_from_another_windows_installation_fails_closed() {
    let folder = std::env::temp_dir().join(format!("dreame-local-owner-{}", Uuid::new_v4()));
    let device = Uuid::new_v4();
    fs::create_dir_all(arm_file(&folder).parent().unwrap()).unwrap();
    fs::write(
        arm_file(&folder),
        json!({"device": device, "local": true, "owner": "another installation"}).to_string(),
    )
    .unwrap();
    assert!(!local_execution(&folder, device));
    assert!(coordination_armed(&folder, device));
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn local_shortcut_controls_survive_reconciliation_until_stop_is_verified() {
    let mut record = recovery_fixture();
    record.coordinated = None;
    record.phase = "recovery".into();
    let guard = release::ShortcutHold {
        request: Uuid::new_v4(),
        stages: 2,
        held: Some(10),
        admitted: Some(20),
        stopped: None,
    };
    record.local_shortcut = Some(guard);
    assert!(record.local_shortcut_controls());
    record.local_shortcut = Some(release::ShortcutHold {
        stopped: Some(30),
        ..guard
    });
    assert!(!record.local_shortcut_controls());
}

#[tokio::test]
async fn an_unreadable_binding_fails_closed_and_is_never_rewritten() {
    let folder = std::env::temp_dir().join(format!("dreame-binding-{}", Uuid::new_v4()));
    let app = Bridge::new("127.0.0.1:38731".into(), PathBuf::new(), folder.clone());
    let device = Uuid::new_v4();
    app.reset(json!({"device":{"id":device}, "connection":"online"}));
    for _ in 0..2 {
        // Arming the already bound robot again is an idempotent success.
        let armed = arm_coordinated(State(app.clone()), Path(device))
            .await
            .unwrap();
        assert_eq!(armed.0, json!({"armed": true}));
    }
    let oversized = vec![b' '; 4097];
    let nil = br#"{"device":"00000000-0000-0000-0000-000000000000"}"#;
    for broken in [&b"{"[..], &nil[..], &oversized[..]] {
        fs::write(arm_file(&folder), broken).unwrap();
        assert!(matches!(
            arm_coordinated(State(app.clone()), Path(device)).await,
            Err(StatusCode::CONFLICT)
        ));
        assert!(matches!(
            disarm_coordinated(State(app.clone()), Path(device)).await,
            Err(StatusCode::CONFLICT)
        ));
        assert!(coordination_armed(&folder, device));
        assert!(!coordination_bound(&folder, device));
        assert_eq!(fs::read(arm_file(&folder)).unwrap(), broken);
    }
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn terminal_recovery_proof_must_cover_the_exact_local_attempt() {
    let link = StageLink {
        run: Uuid::new_v4(),
        epoch: 3,
        stage: 1,
        permit: Uuid::new_v4(),
    };
    let mut proof = ClosedRun {
        run: link.run,
        epoch: 3,
        stage: 1,
        state: ClosedRunState::Complete,
        device_proof: String::new(),
    };
    assert!(!proof.covers(&link));
    proof.stage = 2;
    assert!(proof.covers(&link));
    proof.epoch = 2;
    assert!(!proof.covers(&link));
    proof.epoch = 4;
    proof.state = ClosedRunState::Cancelled;
    proof.stage = 1;
    assert!(proof.covers(&link));
    proof.run = Uuid::new_v4();
    assert!(!proof.covers(&link));
}

#[test]
fn a_zone_written_by_another_computer_makes_this_one_read_the_map_again() {
    let hold = |id: &str, state: &str| json!({"id": id, "mapHold": state});
    let changed = observation::temporary_zone_changed;
    // Nothing is on the map yet while the zone is being applied.
    assert!(!changed(&Value::Null, &hold("a", "applying")));
    assert!(changed(&hold("a", "applying"), &hold("a", "held")));
    assert!(changed(&hold("a", "review"), &hold("a", "held")));
    // This computer started, or connected, after the zone was already on the map.
    assert!(changed(&Value::Null, &hold("a", "held")));
    assert!(!changed(&hold("a", "held"), &hold("a", "held")));
    assert!(!changed(&hold("a", "held"), &hold("a", "removing")));
    assert!(changed(&hold("a", "removing"), &Value::Null));
    assert!(changed(&hold("a", "held"), &hold("b", "applying")));
    assert!(!changed(&json!({"id": "plan"}), &Value::Null));
}

fn hold_document() -> Value {
    json!({
        "format":4,
        "shortcut":{
            "format":2, "id":Uuid::new_v4(), "name":"Living rooms", "mode":"mop", "sweepPasses":1,
            "settings":{"suction":null,"route":null,"water":null,"wetness":null},
            "baseSignature":Uuid::new_v4(), "strategy":null,
            "calibration":{"revision":"map","roomIds":[1,6],"tableExclusion":[120,340,600,730],"marginMm":0,"mopPasses":2}
        }
    })
}

#[test]
fn a_hold_made_for_a_shortcut_run_carries_its_marker_and_a_plain_hold_does_not() {
    let plain: ExecutionPlan = serde_json::from_value(hold_document()).unwrap();
    assert!(plain.map_only());
    assert!(matches!(&plain, ExecutionPlan::MapHold(plan) if !plan.release));
    // The marker is absent, not false, so a plan sealed before it existed keeps its proof.
    assert!(
        serde_json::to_value(&plain)
            .unwrap()
            .get("release")
            .is_none()
    );
    let mut document = hold_document();
    document["release"] = json!(true);
    let marked: ExecutionPlan = serde_json::from_value(document.clone()).unwrap();
    assert!(marked.map_only());
    assert!(matches!(&marked, ExecutionPlan::MapHold(plan) if plan.release));
    assert_eq!(
        serde_json::to_value(&marked).unwrap()["release"],
        json!(true)
    );
    assert_ne!(
        snapshot_proof(&plain).unwrap(),
        snapshot_proof(&marked).unwrap()
    );
    document["unknown"] = json!(true);
    assert!(serde_json::from_value::<ExecutionPlan>(document).is_err());
}

#[test]
fn a_hold_authority_ends_with_a_shortcut_only_when_marked() {
    let authority = |release: Option<bool>| {
        let mut value = json!({
            "snapshot":{"schema":1,"link":{"run":Uuid::new_v4(),"epoch":1,"stage":0,"permit":Uuid::new_v4()},
                "floor":"5","plan":Uuid::new_v4(),"planProof":"a","topology":"t","originalProof":"b","added":[1,2,3,4],
                "restoreCustomized":false,"mapOnly":true},
            "deviceProof":"c"
        });
        if let Some(release) = release {
            value["release"] = json!(release);
        }
        serde_json::from_value::<HoldAuthority>(value).unwrap()
    };
    assert!(!authority(None).release);
    assert!(!authority(Some(false)).release);
    assert!(authority(Some(true)).release);
}

#[test]
fn a_zone_the_person_added_takes_a_shortcut_that_names_that_exact_hold() {
    let run = Uuid::new_v4();
    let authority = |release: bool| {
        serde_json::from_value::<HoldAuthority>(json!({
            "snapshot":{"schema":1,"link":{"run":run,"epoch":1,"stage":0,"permit":Uuid::new_v4()},
                "floor":"5","plan":Uuid::new_v4(),"planProof":"a","topology":"t","originalProof":"b","added":[1,2,3,4],
                "restoreCustomized":false,"mapOnly":true},
            "deviceProof":"c","release":release
        }))
        .unwrap()
    };
    let permits = |hold: &HoldAuthority, target| {
        hold.consent(
            target,
            Uuid::new_v4(),
            Uuid::new_v4(),
            (32, Some(1)),
            "revision",
            "map",
        )
        .is_some()
    };
    let manual = authority(false);
    assert!(permits(&manual, Some(run)));
    // A start that does not name the hold, or names another one, was approved for another map.
    assert!(!permits(&manual, None));
    assert!(!permits(&manual, Some(Uuid::new_v4())));
    // It stays the person's zone: no shortcut owns it, so nothing removes it afterwards.
    assert!(!manual.guarded_shortcut());
    // A hold that ends with a shortcut is never opened without that shortcut's own consent.
    assert!(!permits(&authority(true), Some(run)));
}

#[test]
fn a_named_refusal_survives_anyhow_and_only_a_busy_robot_is_retried() {
    let check = |ready: bool| -> anyhow::Result<()> {
        anyhow::ensure!(ready, StageRefusal::MapChanged);
        Ok(())
    };
    let error = check(false).unwrap_err();
    assert_eq!(StageRefusal::of(&error), Some(StageRefusal::MapChanged));
    assert_eq!(StageRefusal::MapChanged.reason(), "shortcutMapChanged");
    let wrapped: anyhow::Error = StageRefusal::ZoneCovered.into();
    assert_eq!(StageRefusal::of(&wrapped), Some(StageRefusal::ZoneCovered));
    assert_eq!(StageRefusal::of(&anyhow::anyhow!("map read failed")), None);
    assert!(!StageRefusal::RobotBusy.permanent());
    for refusal in [
        StageRefusal::ScheduleEnabled,
        StageRefusal::MapChanged,
        StageRefusal::RoomUnavailable,
        StageRefusal::ZoneCovered,
        StageRefusal::InvalidZone,
        StageRefusal::CustomizedCleaning,
        StageRefusal::ConsentExpired,
    ] {
        assert!(refusal.permanent());
    }
}

#[tokio::test]
async fn a_refused_stage_start_names_its_reason_for_that_exact_attempt() {
    let folder = std::env::temp_dir().join(format!("dreame-refusal-{}", Uuid::new_v4()));
    let app = Bridge::new("127.0.0.1:38731".into(), PathBuf::new(), folder.clone());
    let device = Uuid::new_v4();
    app.reset(json!({"device":{"id":device}, "connection":"online"}));
    assert!(matches!(
        read_refusal(State(app.clone()), Path(device)).await,
        Err(StatusCode::NO_CONTENT)
    ));
    let link = json!({"run":Uuid::new_v4(),"epoch":2,"stage":0,"permit":Uuid::new_v4()});
    let start: CoordinatedStart =
        serde_json::from_value(json!({"link":link,"plan":hold_document()})).unwrap();
    // No robot is attached, so the start is refused before anything is read or sent.
    assert!(matches!(
        start_coordinated(State(app.clone()), Path((device, 5)), Json(start)).await,
        Err(StatusCode::SERVICE_UNAVAILABLE)
    ));
    let refused = read_refusal(State(app.clone()), Path(device))
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&refused.0).unwrap(),
        json!({"link":link,"reason":"robotUnavailable","permanent":false})
    );
    // Another robot's coordinator never sees this refusal.
    assert!(matches!(
        read_refusal(State(app.clone()), Path(Uuid::new_v4())).await,
        Err(StatusCode::NO_CONTENT)
    ));
    let _ = fs::remove_dir_all(folder);
}

#[test]
fn a_regular_room_plan_preserves_both_native_pass_counts_without_an_exclusion() {
    let mut saved = json!({
        "format":1, "id":Uuid::new_v4(), "name":"Room plan", "mode":"sweepThenMop",
        "sweepPasses":1, "mopPasses":3, "mapRevision":"test",
        "target":{"scope":"rooms","rooms":[6,1]}
    });
    let plan: ExecutionPlan = serde_json::from_value(saved.clone()).unwrap();
    assert!(matches!(plan.target(), StageTarget::Rooms([6, 1])));
    assert_eq!(
        plan.coordinated_stages(),
        Some(vec![(StageMode::Sweep, 1), (StageMode::Mop, 3)])
    );
    saved["target"] = json!({"scope":"all"});
    let plan: ExecutionPlan = serde_json::from_value(saved).unwrap();
    assert!(plan.coordinated_stages().is_none());
}

#[test]
fn a_regular_plan_can_attach_an_area_without_using_legacy_cleaning_settings() {
    let area = json!({"format":2,"id":Uuid::new_v4(),"name":"Table","mode":"mop","sweepPasses":2,"settings":{},"baseSignature":Uuid::new_v4(),
        "calibration":{"revision":"old","roomIds":[5],"tableExclusion":[100.,100.,400.,400.],"marginMm":0,"mopPasses":2}});
    let plan: ExecutionPlan = serde_json::from_value(json!({"format":3,"id":Uuid::new_v4(),"name":"Regular","mode":"sweepThenMop",
        "sweepPasses":1,"mopPasses":3,"mapRevision":"new","target":{"scope":"rooms","rooms":[6,1]},"area":area})).unwrap();
    assert!(matches!(plan.target(), StageTarget::Rooms([6, 1])));
    assert_eq!(
        plan.coordinated_stages(),
        Some(vec![(StageMode::Sweep, 1), (StageMode::Mop, 3)])
    );
}

#[test]
fn whole_home_and_zone_combined_passes_keep_the_scope_and_count() {
    use StageMode::{Both, Mop, Sweep};
    let mut saved = json!({
        "format":3, "id":Uuid::new_v4(), "name":"Coordinated", "mode":"both",
        "sweepPasses":1, "mopPasses":3, "mapRevision":"test", "target":{"scope":"all"}
    });
    let plan: ExecutionPlan = serde_json::from_value(saved.clone()).unwrap();
    assert!(matches!(plan.target(), StageTarget::All));
    assert_eq!(
        plan.coordinated_stages(),
        Some(vec![(Both, 1), (Mop, 1), (Mop, 1)])
    );
    saved["mode"] = json!("sweepThenMop");
    saved["sweepPasses"] = json!(3);
    let plan: ExecutionPlan = serde_json::from_value(saved.clone()).unwrap();
    assert_eq!(
        plan.coordinated_stages(),
        Some(vec![
            (Sweep, 1),
            (Sweep, 1),
            (Sweep, 1),
            (Mop, 1),
            (Mop, 1),
            (Mop, 1)
        ])
    );
    saved["mode"] = json!("both");
    saved["mopPasses"] = json!(1);
    saved["target"] = json!({"scope":"zone","zones":[[100,100,400,600],[500,100,900,600]]});
    let plan: ExecutionPlan = serde_json::from_value(saved).unwrap();
    let StageTarget::Zone(zones) = plan.target() else {
        panic!("expected explicit zones");
    };
    assert_eq!(plan.coordinated_stages(), Some(vec![(Both, 1), (Sweep, 2)]));
    assert!(same_zones(
        &json!({"areas":[[900,600,500,100,1],[100,100,400,600,1]]}),
        zones
    ));
    assert!(!same_zones(
        &json!({"areas":[[900,600,500,100],[100,100,399,600]]}),
        zones
    ));
    assert!(!same_zones(&Value::Null, zones));
}

#[test]
fn dust_emptying_requires_activity_followed_by_idle() {
    let waiting = DustService::Waiting;
    assert_eq!(waiting.observe(Some(AutoEmptyStatus::Idle)), waiting);
    assert_eq!(waiting.observe(Some(AutoEmptyStatus::Returning)), waiting);
    let active = waiting.observe(Some(AutoEmptyStatus::Active));
    assert_eq!(active, DustService::Emptying);
    assert_eq!(active.observe(None), active);
    assert_eq!(active.observe(Some(AutoEmptyStatus::NotPerformed)), waiting);
    assert_eq!(
        active.observe(Some(AutoEmptyStatus::Idle)),
        DustService::Complete
    );
}

#[test]
fn successor_requires_fresh_station_activity_before_accepting_idle() {
    let observation = |phase, idle, scope, dust| commands::SequenceObservation {
        control: None,
        phase,
        idle,
        scope,
        dust,
    };
    let idle = observation("docked", true, None, Some(AutoEmptyStatus::Idle));
    let active = observation("stationBusy", false, None, Some(AutoEmptyStatus::Active));
    assert_eq!(
        observed_dust_cycle(DustService::Waiting, &idle),
        Some(DustService::Waiting)
    );
    let state = observed_dust_cycle(DustService::Waiting, &active).unwrap();
    assert_eq!(state, DustService::Emptying);
    assert_eq!(
        observed_dust_cycle(state, &idle),
        Some(DustService::Complete)
    );
    assert_eq!(
        observed_dust_cycle(state, &observation("docked", true, None, None)),
        None
    );
    assert_eq!(
        observed_dust_cycle(
            state,
            &observation("docked", true, None, Some(AutoEmptyStatus::NotPerformed))
        ),
        None
    );
    assert_eq!(
        observed_dust_cycle(
            state,
            &observation("docked", true, Some("rooms"), Some(AutoEmptyStatus::Idle))
        ),
        None
    );
    assert_eq!(
        observed_dust_cycle(
            state,
            &observation("idle", true, None, Some(AutoEmptyStatus::Idle))
        ),
        None
    );
}

#[test]
fn recovery_digest_removes_only_the_single_owned_rectangle() {
    let original = json!({"rect": [[1,2,3,4]], "line": [[5,6,7,8]], "mop": []});
    let added = [10, 20, 30, 40];
    let expected = snapshot_proof(&original).unwrap();
    let mut temporary = original.clone();
    temporary["rect"].as_array_mut().unwrap().push(json!(added));
    assert_eq!(
        classify_snapshot(&original, &expected, Some(added)).unwrap(),
        Position::Original
    );
    assert_eq!(
        classify_snapshot(&temporary, &expected, Some(added)).unwrap(),
        Position::Temporary
    );
    let mut changed = temporary.clone();
    changed["line"]
        .as_array_mut()
        .unwrap()
        .push(json!([4, 3, 2, 1]));
    assert_eq!(
        classify_snapshot(&changed, &expected, Some(added)).unwrap(),
        Position::Conflict
    );
    temporary["rect"].as_array_mut().unwrap().push(json!(added));
    assert_eq!(
        classify_snapshot(&temporary, &expected, Some(added)).unwrap(),
        Position::Conflict
    );
}

#[test]
fn recovery_survives_a_refreshed_grid_on_the_verified_floor() {
    use dreame_map::{
        Frame, Trailer,
        grid::Encoding,
        header::{FrameType, Header, Pose},
    };
    let mut map = Map::from_frame_with_encoding(
        &Frame {
            header: Header {
                map_id: 7,
                frame_id: 0,
                frame_type: FrameType::I,
                robot: Pose::new(0, 0, 0),
                charger: Pose::new(0, 0, 0),
                grid_size: 50,
                width: 6,
                height: 6,
                left: 25,
                top: 25,
            },
            pixels: vec![1; 36],
            aes: None,
            trailer: Trailer::from_value(json!({})).unwrap(),
        },
        2,
        Encoding::Saved,
    )
    .unwrap();
    let mut record = recovery_fixture();
    record.original = group(&map).unwrap();
    record.topology = topology(&map);
    record.added = Some([50, 50, 150, 150]);
    record.coordinated = Some(StageLink {
        run: Uuid::new_v4(),
        epoch: 2,
        stage: 0,
        permit: Uuid::new_v4(),
    });
    record.plan_proof = Some("plan".into());
    let snapshot = record.snapshot().unwrap();

    map.grid.pixels[0].carpet = !map.grid.pixels[0].carpet;
    map.restrictions.no_go.push(Rect::new(50., 50., 150., 150.));
    assert_ne!(topology(&map), record.topology);
    assert_eq!(
        recovery_position(&map, 7, &snapshot).unwrap(),
        Position::Temporary
    );
    assert!(recovery_position(&map, 8, &snapshot).is_err());
    map.restrictions
        .no_go
        .push(Rect::new(150., 150., 250., 250.));
    assert_eq!(
        recovery_position(&map, 7, &snapshot).unwrap(),
        Position::Conflict
    );

    let next = StageLink {
        stage: 1,
        ..snapshot.link.clone()
    };
    let signature = Uuid::new_v4().to_string();
    let prior = json!({"phase": "restored", "floor": "7", "link": snapshot.link, "nextMapSignature": signature});
    assert_eq!(recovered_map_for_stage(&prior, 7, &next), Some(signature));
    assert!(recovered_map_for_stage(&prior, 8, &next).is_none());
    assert!(
        recovered_map_for_stage(
            &prior,
            7,
            &StageLink {
                stage: 2,
                ..next.clone()
            }
        )
        .is_none()
    );
    assert!(
        recovered_map_for_stage(
            &prior,
            7,
            &StageLink {
                run: Uuid::new_v4(),
                ..next
            }
        )
        .is_none()
    );
}

#[test]
fn coordinated_stage_requires_the_observed_room_selection() {
    assert!(same_rooms(&[vec![6, 100], vec![1]], &[1, 6]));
    assert!(!same_rooms(&[vec![1]], &[1, 6]));
    assert!(!same_rooms(&[vec![1], vec![6], vec![7]], &[1, 6]));
    assert!(!same_rooms(&[vec![1], vec![]], &[1, 6]));
}

#[test]
fn coordinated_dispatch_requires_its_device_stage_and_both_lease_clocks() {
    let app = Bridge::new(
        "127.0.0.1:38731".into(),
        PathBuf::new(),
        std::env::temp_dir(),
    );
    let device = Uuid::new_v4();
    let link = StageLink {
        run: Uuid::new_v4(),
        epoch: 2,
        stage: 1,
        permit: Uuid::new_v4(),
    };
    assert!(check_lease(&app, device, Some(&link)).is_err());
    *app.run.lease.lock().unwrap() = Some(LocalLease {
        device,
        link: link.clone(),
        wall_deadline: timestamp() + 6000,
        monotonic_deadline: Instant::now() + Duration::from_secs(6),
        intent_proof: None,
    });
    assert!(check_lease(&app, device, Some(&link)).is_ok());
    assert!(check_lease(&app, Uuid::new_v4(), Some(&link)).is_err());
    assert!(
        check_lease(
            &app,
            device,
            Some(&StageLink {
                stage: 0,
                ..link.clone()
            })
        )
        .is_err()
    );
    app.run
        .lease
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .wall_deadline = 0;
    assert!(check_lease(&app, device, Some(&link)).is_err());
    {
        let mut guard = app.run.lease.lock().unwrap();
        let lease = guard.as_mut().unwrap();
        lease.wall_deadline = timestamp() + 6000;
        lease.monotonic_deadline = Instant::now();
    }
    assert!(check_lease(&app, device, Some(&link)).is_err());
}

#[tokio::test]
async fn shared_intent_acknowledgement_is_bound_to_the_local_attempt() {
    let app = Bridge::new(
        "127.0.0.1:38731".into(),
        PathBuf::new(),
        std::env::temp_dir(),
    );
    let device = Uuid::new_v4();
    let link = StageLink {
        run: Uuid::new_v4(),
        epoch: 1,
        stage: 0,
        permit: Uuid::new_v4(),
    };
    let digest = "a".repeat(64);
    *app.run.lease.lock().unwrap() = Some(LocalLease {
        device,
        link: link.clone(),
        wall_deadline: timestamp() + 1000,
        monotonic_deadline: Instant::now() + Duration::from_secs(1),
        intent_proof: Some(digest.clone()),
    });
    let stop = app.stop.subscribe();
    assert!(
        await_shared_intent(&app, device, &link, &digest, &stop)
            .await
            .is_ok()
    );
    let other = StageLink {
        permit: Uuid::new_v4(),
        ..link
    };
    assert!(
        await_shared_intent(&app, device, &other, &digest, &stop)
            .await
            .is_err()
    );
    *app.run.lease.lock().unwrap() = None;
    assert!(
        await_shared_intent(&app, device, &other, &digest, &stop)
            .await
            .is_err()
    );
}

#[test]
fn recovery_history_needs_one_new_successful_job_and_a_retained_baseline() {
    let job = |start: i64, stored: i64, status: i64, result: i64| {
        history::job_from_entry(&json!({
            "time": stored, "arguments": [
                {"piid":1,"value":status}, {"piid":8,"value":start}, {"piid":13,"value":result}
            ]
        }))
        .unwrap()
    };
    let earlier = job(1_700_000_000, 1_700_000_060, 18, 1);
    let sent = 1_700_000_100;
    let intent = StageIntent {
        command_id: Uuid::new_v4(),
        sent_at_secs: sent,
        history_before: vec![history_fingerprint(&earlier)],
    };
    let witness = StageWitness {
        intent_proof: snapshot_proof(&intent).unwrap(),
        seen_at_secs: sent + 10,
        station_required: false,
    };
    let finished = job(sent + 3, sent + 45, 18, 1);
    let evaluate = |jobs: &[history::Job]| {
        recovery_history_match(
            jobs,
            &intent,
            &witness,
            VacuumStatus::SegmentCleaning,
            sent + 65,
        )
    };
    assert_eq!(evaluate(&[earlier.clone(), finished.clone()]), Some(1));
    assert_eq!(evaluate(&[finished.clone(), earlier.clone()]), Some(0));
    assert_eq!(evaluate(std::slice::from_ref(&finished)), None);
    assert_eq!(
        evaluate(&[
            earlier.clone(),
            finished.clone(),
            job(sent + 6, sent + 50, 18, 1)
        ]),
        None
    );
    assert_eq!(
        evaluate(&[earlier.clone(), finished, job(sent + 20, sent + 55, 18, 1)]),
        None
    );
    assert_eq!(
        evaluate(&[earlier.clone(), job(sent + 3, sent + 45, 18, 2)]),
        None
    );
    assert_eq!(evaluate(&[earlier, job(sent + 3, sent + 45, 19, 1)]), None);
}

fn recovery_fixture() -> Recovery {
    Recovery {
        floor: 7,
        plan: Uuid::nil(),
        topology: "test".into(),
        original: json!({"rect":[],"line":[],"mop":[]}),
        added: Some([0, 0, 100, 100]),
        phase: "recovery".into(),
        updated: 100_000,
        restore_customized: false,
        writes_settled: true,
        retry_at: None,
        progress: None,
        coordinated: None,
        history_evidence: None,
        station_service_pending: false,
        shared_intent: false,
        intent_acknowledged: false,
        stage_witness: None,
        dust_service: None,
        plan_proof: None,
        map_only: false,
        release_after_cleaning: false,
        local_shortcut: None,
    }
}

#[test]
fn durable_cleaning_evidence_does_not_authorize_advancement_before_station_service() {
    let path = std::env::temp_dir().join(format!("dreame-station-test-{}", Uuid::new_v4()));
    fs::create_dir_all(dir(&path)).unwrap();
    let app = Bridge::new("127.0.0.1:38731".into(), PathBuf::new(), path.clone());
    let device = Uuid::new_v4();
    let mut record = recovery_fixture();
    record.coordinated = Some(StageLink {
        run: Uuid::new_v4(),
        epoch: 1,
        stage: 0,
        permit: Uuid::new_v4(),
    });
    let evidence = "a".repeat(64);
    record.history_evidence = Some(evidence.clone());
    record.station_service_pending = true;
    record.dust_service = Some(DustService::Waiting);
    durable_json(&dir(&path), &format!("{device}.json"), &record).unwrap();
    assert_eq!(
        load(&path, device)
            .unwrap()
            .unwrap()
            .history_evidence
            .as_deref(),
        Some(evidence.as_str())
    );
    let pending = coordinated_receipt(&app, device, record.floor).unwrap();
    assert!(pending["observedEnd"].is_null());
    assert_eq!(pending["stationCleaningEnd"], evidence);
    assert_eq!(pending["stationVerified"], false);
    record.dust_service = Some(DustService::Complete);
    durable_json(&dir(&path), &format!("{device}.json"), &record).unwrap();
    assert_eq!(
        coordinated_receipt(&app, device, record.floor).unwrap()["stationVerified"],
        true
    );
    record.station_service_pending = false;
    durable_json(&dir(&path), &format!("{device}.json"), &record).unwrap();
    assert_eq!(
        coordinated_receipt(&app, device, record.floor).unwrap()["observedEnd"],
        evidence
    );
    fs::remove_dir_all(&path).unwrap();
}

#[test]
fn stage_intents_survive_restart_and_require_new_evidence_before_advancing() {
    let path = std::env::temp_dir().join(format!("dreame-checkpoint-test-{}", Uuid::new_v4()));
    fs::create_dir_all(dir(&path)).unwrap();
    let device = Uuid::new_v4();
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let mut record = recovery_fixture();
    record.progress = Some(RunProgress {
        run_id: Uuid::new_v4(),
        stages: vec![(StageMode::Sweep, 1), (StageMode::Mop, 2)],
        intent: None,
        completed: Vec::new(),
    });
    let intent = StageIntent {
        command_id: first,
        sent_at_secs: 10,
        history_before: vec!["past".into()],
    };
    record
        .progress
        .as_mut()
        .unwrap()
        .begin(intent.clone())
        .unwrap();
    durable_json(&dir(&path), &format!("{device}.json"), &record).unwrap();
    let mut recovered = load(&path, device).unwrap().unwrap();
    assert_eq!(
        record_view(&recovered, "unknown")["progress"]["awaitingEvidence"],
        true
    );
    let progress = recovered.progress.as_mut().unwrap();
    assert!(progress.begin(intent).is_err());
    assert!(progress.settle(second, "new".into()).is_err());
    assert!(progress.settle(first, "past".into()).is_err());
    progress.settle(first, "new".into()).unwrap();
    progress
        .begin(StageIntent {
            command_id: second,
            sent_at_secs: 15,
            history_before: Vec::new(),
        })
        .unwrap();
    assert!(progress.settle(second, "new".into()).is_err());
    assert_eq!(progress.completed.len(), 1);
    assert!(progress.intent.is_some());
    fs::remove_dir_all(&path).unwrap();
}

#[test]
fn recovery_preserves_grace_period_for_uncertain_writes_and_legacy_records() {
    let mut record = recovery_fixture();
    assert!(!recovery_due(&record, 159_999));
    assert!(recovery_due(&record, 160_000));
    record.retry_at = Some(100_000);
    assert!(recovery_due(&record, 100_000));
    record.writes_settled = false;
    assert!(!recovery_due(&record, 100_000));
    let mut old = serde_json::to_value(&record).unwrap();
    old.as_object_mut().unwrap().remove("writesSettled");
    old.as_object_mut().unwrap().remove("retryAt");
    let old: Recovery = serde_json::from_value(old).unwrap();
    assert!(!recovery_due(&old, 100_000));
    record.writes_settled = true;
    record.phase = "held".into();
    assert!(!recovery_due(&record, u64::MAX));
}

#[test]
fn verified_stop_expedites_only_settled_recovery_and_publishes_lock() {
    let data = std::env::temp_dir().join(format!("dreame-stop-recovery-{}", Uuid::new_v4()));
    let app = Bridge::new("127.0.0.1:38731".into(), PathBuf::new(), data.clone());
    let device = Uuid::new_v4();
    app.reset(json!({"device":{"id":device}}));
    let mut record = recovery_fixture();
    record.writes_settled = false;
    persist(&app, device, &record).unwrap();
    assert_eq!(app.live.read().unwrap().snapshot["exclusionBusy"], true);
    assert!(!expedite_verified_stop(&app, device).unwrap());
    record.writes_settled = true;
    persist(&app, device, &record).unwrap();
    assert!(expedite_verified_stop(&app, device).unwrap());
    let expedited = load(&data, device).unwrap().unwrap();
    assert_eq!(expedited.phase, "restoring");
    assert!(recovery_due(&expedited, timestamp()));
    record.phase = "held".into();
    persist(&app, device, &record).unwrap();
    assert!(!expedite_verified_stop(&app, device).unwrap());
    assert_eq!(app.live.read().unwrap().snapshot["exclusionBusy"], false);
    std::fs::remove_file(path(&data, device)).unwrap();
    publish_lock(&app, device);
    assert!(!controls_locked(&data, device));
    std::fs::remove_dir_all(data).unwrap();
}

#[tokio::test]
async fn cancellation_interrupts_pending_history_or_status_read() {
    let (tx, rx) = watch::channel(0);
    let task =
        tokio::spawn(async move { interruptible_read(&rx, std::future::pending::<()>()).await });
    tx.send_modify(|n| *n += 1);
    assert!(
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap()
            .is_err()
    );
}
#[test]
fn sequence_uses_independent_passes_and_applies_settings_before_each_stage() {
    use commands::Request;
    assert_eq!(
        stages(PlanMode::Mop, Some(1), 2, None),
        vec![(StageMode::Sweep, 1), (StageMode::Mop, 2)]
    );
    assert_eq!(
        stages(PlanMode::Mop, Some(1), 2, Some(1)),
        vec![(StageMode::Sweep, 1), (StageMode::Mop, 1)]
    );
    assert_eq!(
        stages(PlanMode::Sweep, None, 2, None),
        vec![(StageMode::Sweep, 2)]
    );
    let settings = living_kitchen::PlanSettings {
        suction: Some("strong".into()),
        route: Some("intensive".into()),
        sweep_route: None,
        wetness: Some(20),
        water: None,
    };
    assert_eq!(
        stage_settings(PlanMode::Sweep, &settings),
        vec![
            Request::Mode {
                value: "sweep".into(),
                thorough_route: false,
            },
            Request::Suction {
                value: "strong".into()
            }
        ]
    );
    assert_eq!(
        stage_settings(PlanMode::Mop, &settings),
        vec![
            Request::Mode {
                value: "mop".into(),
                thorough_route: false,
            },
            Request::Route {
                value: "intensive".into(),
                expected_mode: Some(PlanMode::Mop)
            },
            Request::Wetness { value: 20 }
        ]
    );
    assert_eq!(
        stage_settings(PlanMode::Mop, &Default::default()),
        vec![
            Request::Mode {
                value: "mop".into(),
                thorough_route: false,
            },
            Request::Route {
                value: "slow".into(),
                expected_mode: Some(PlanMode::Mop)
            }
        ]
    );
    assert!(settings.valid());
    let mut separate = settings.clone();
    separate.sweep_route = Some("quick".into());
    assert_eq!(
        stage_settings(PlanMode::Sweep, &separate),
        vec![
            Request::Mode {
                value: "sweep".into(),
                thorough_route: false,
            },
            Request::Suction {
                value: "strong".into()
            },
            Request::Route {
                value: "quick".into(),
                expected_mode: Some(PlanMode::Sweep)
            }
        ]
    );
    assert_eq!(
        stage_settings(PlanMode::Mop, &separate),
        stage_settings(PlanMode::Mop, &settings)
    );
    let mut invalid = settings.clone();
    invalid.water = Some("high".into());
    assert!(!invalid.valid());
}
#[test]
fn run_levels_override_only_requested_stages_without_mutating_saved_defaults() {
    let saved = living_kitchen::PlanSettings {
        suction: Some("strong".into()),
        route: Some("slow".into()),
        sweep_route: None,
        water: None,
        wetness: Some(24),
    };
    let request = |fields: Value| {
        let mut fields = fields;
        fields["id"] = json!(Uuid::nil());
        serde_json::from_value::<Start>(fields).unwrap()
    };
    let input = request(json!({"suction":"quiet", "route":"quick", "passes":1}));
    let actual = effective_settings(PlanMode::Mop, Some(1), &saved, &input).unwrap();
    assert_eq!(actual.suction.as_deref(), Some("quiet"));
    assert_eq!(actual.route(), "quick");
    assert_eq!(actual.wetness, Some(24));
    assert_eq!(saved.suction.as_deref(), Some("strong"));
    assert_eq!(saved.route(), "slow");
    assert_eq!(
        effective_settings(PlanMode::Mop, Some(1), &saved, &request(json!({}))).unwrap(),
        saved
    );
    assert!(effective_settings(PlanMode::Mop, None, &saved, &input).is_err());
    assert!(effective_settings(PlanMode::Sweep, None, &saved, &input).is_err());
    let water = effective_settings(
        PlanMode::Mop,
        Some(1),
        &saved,
        &request(json!({"water":"high"})),
    )
    .unwrap();
    assert_eq!(water.water.as_deref(), Some("high"));
    assert_eq!(water.wetness, None);
    let wetness =
        effective_settings(PlanMode::Mop, None, &water, &request(json!({"wetness":12}))).unwrap();
    assert_eq!(wetness.wetness, Some(12));
    assert_eq!(wetness.water, None);
    assert_eq!(saved.wetness, Some(24));
    let separate = effective_settings(
        PlanMode::Mop,
        Some(1),
        &saved,
        &request(json!({"sweepRoute":"quick"})),
    )
    .unwrap();
    assert_eq!(separate.sweep_route.as_deref(), Some("quick"));
    assert_eq!(separate.route(), "slow");
    assert!(saved.sweep_route.is_none());
    assert!(
        effective_settings(
            PlanMode::Mop,
            None,
            &saved,
            &request(json!({"sweepRoute":"quick"}))
        )
        .is_err()
    );
    assert!(
        effective_settings(
            PlanMode::Sweep,
            None,
            &saved,
            &request(json!({"sweepRoute":"intensive"}))
        )
        .is_err()
    );
    assert!(
        effective_settings(
            PlanMode::Sweep,
            None,
            &saved,
            &request(json!({"action":"apply","sweepRoute":"quick"}))
        )
        .is_err()
    );
    let sequence = request(json!({"sweepPasses":2,"passes":1}));
    assert!(effective_settings(PlanMode::Mop, Some(1), &saved, &sequence).is_ok());
    assert_eq!(
        stages(
            PlanMode::Mop,
            sequence.sweep_passes.or(Some(1)),
            2,
            sequence.passes
        ),
        vec![(StageMode::Sweep, 2), (StageMode::Mop, 1)]
    );
    assert!(effective_settings(PlanMode::Mop, None, &saved, &sequence).is_err());
    assert!(
        effective_settings(
            PlanMode::Sweep,
            None,
            &saved,
            &request(json!({"wetness":12}))
        )
        .is_err()
    );
    for fields in [
        json!({"wetness":0}),
        json!({"wetness":33}),
        json!({"water":"bad"}),
        json!({"water":"high","wetness":10}),
        json!({"sweepPasses":3}),
        json!({"action":"apply","water":"low"}),
        json!({"action":"remove","sweepPasses":2}),
    ] {
        assert!(effective_settings(PlanMode::Mop, Some(1), &saved, &request(fields)).is_err());
    }
    for fields in [
        json!({"suction":"bad"}),
        json!({"route":"bad"}),
        json!({"passes":3}),
        json!({"action":"apply","suction":"quiet"}),
        json!({"action":"remove","route":"quick"}),
    ] {
        assert!(effective_settings(PlanMode::Mop, Some(1), &saved, &request(fields)).is_err());
    }
}
#[test]
fn coordinated_override_serialization_preserves_legacy_request_proof() {
    let legacy = json!({"passes":1,"suction":null,"route":"quick","water":null,"wetness":22});
    let overrides: ShortcutOverrides = serde_json::from_value(legacy.clone()).unwrap();
    assert_eq!(serde_json::to_value(&overrides).unwrap(), legacy);
    let new: ShortcutOverrides = serde_json::from_value(json!({"sweepPasses":2})).unwrap();
    assert_eq!(serde_json::to_value(new).unwrap()["sweepPasses"], 2);
    let route: ShortcutOverrides = serde_json::from_value(json!({"sweepRoute":"quick"})).unwrap();
    assert_eq!(serde_json::to_value(route).unwrap()["sweepRoute"], "quick");
    assert!(
        !serde_json::to_value(living_kitchen::PlanSettings::default())
            .unwrap()
            .as_object()
            .unwrap()
            .contains_key("sweepRoute")
    );
}
#[test]
fn manual_hold_allows_normal_cleaning_but_preserves_map_ownership() {
    use commands::Request;
    let edit = |value| {
        serde_json::from_value::<Request>(json!({
            "kind": "editMap", "mapId": "7", "revision":"floor", "edit":value
        }))
        .unwrap()
    };
    let furniture = edit(
        json!({"kind":"furniture","furnitureRevision":"layer","change":{"action":"remove","index":0}}),
    );
    assert_eq!(held_access(&furniture), HeldAccess::VerifyMap);
    assert_eq!(
        held_access(&edit(json!({"kind":"renameRoom","roomId":1,"name":"room"}))),
        HeldAccess::Deny
    );
    assert_eq!(held_access(&Request::Start), HeldAccess::VerifyMap);
    assert_eq!(held_access(&Request::Resume), HeldAccess::VerifyMap);
    assert_eq!(
        held_access(&Request::Rooms {
            map_id: commands::MapId(1),
            revision: "r".into(),
            rooms: vec![1],
            passes: Some(1),
            expected_mode: None
        }),
        HeldAccess::VerifyMap
    );
    assert_eq!(
        held_access(&Request::Zone {
            map_id: commands::MapId(1),
            revision: "r".into(),
            zone: Some([0., 0., 100., 100.]),
            zones: None,
            passes: Some(1),
            expected_mode: None
        }),
        HeldAccess::VerifyMap
    );
    assert_eq!(
        held_access(&Request::StartNativeShortcut {
            shortcut_id: 32,
            revision: "a".repeat(64),
            map_id: commands::MapId(1),
            map_revision: "r".into(),
            hold_run: None,
            stages: Some(1),
        }),
        HeldAccess::VerifyMap
    );
    assert_eq!(held_access(&Request::Pause), HeldAccess::Allow);
    assert_eq!(held_access(&Request::Dock), HeldAccess::Allow);
    assert_eq!(held_access(&Request::Locate {}), HeldAccess::Allow);
    assert_eq!(held_access(&Request::DrainRobotWater), HeldAccess::Deny);
    assert_eq!(held_access(&Request::CleanStation), HeldAccess::Deny);
    assert_eq!(
        held_access(&Request::Mode {
            value: "mop".into(),
            thorough_route: false,
        }),
        HeldAccess::Allow
    );
    assert_eq!(
        held_access(&Request::GoTo {
            map_id: commands::MapId(1),
            revision: "r".into(),
            point: [0., 0.]
        }),
        HeldAccess::Deny
    );
}
#[test]
fn recovery_never_overwrites_other_map_edits() {
    let original = json!({"rect":[[0,0,10,10,0]],"line":[],"mop":[],"vendor":9});
    let temporary = json!({"rect":[[0,0,10,10,0],[20,20,30,30,0]],"line":[],"mop":[],"vendor":9});
    let added = Some([20, 20, 30, 30]);
    assert_eq!(classify(&original, &original, added), Position::Original);
    assert_eq!(classify(&temporary, &original, added), Position::Temporary);
    let mut changed = temporary.clone();
    changed["vendor"] = json!(10);
    assert_eq!(classify(&changed, &original, added), Position::Conflict);
    changed = temporary.clone();
    changed["rect"]
        .as_array_mut()
        .unwrap()
        .push(json!([20, 20, 30, 30]));
    assert_eq!(classify(&changed, &original, added), Position::Conflict);
}

#[test]
fn a_closed_stage_receipt_is_read_back_only_for_its_own_floor() {
    let folder = std::env::temp_dir().join(format!("dreame-closed-receipt-{}", Uuid::new_v4()));
    let app = Bridge::new("127.0.0.1:38731".into(), PathBuf::new(), folder.clone());
    let device = Uuid::new_v4();
    let link = StageLink {
        run: Uuid::new_v4(),
        epoch: 1,
        stage: 0,
        permit: Uuid::new_v4(),
    };
    // Floors are persisted as decimal strings because map IDs exceed JavaScript integers.
    let receipt = json!({"phase": "cancelled", "floor": "7", "link": link});
    fs::create_dir_all(dir(&folder)).unwrap();
    fs::write(
        dir(&folder).join(format!("{device}.last.json")),
        receipt.to_string(),
    )
    .unwrap();
    assert_eq!(coordinated_receipt(&app, device, 7).unwrap(), receipt);
    assert_eq!(coordinated_receipt(&app, device, 8).unwrap(), Value::Null);
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn a_local_run_reports_its_current_stage_and_whole_program() {
    use crate::pass_presets::StageMode::{Both, Mop, Sweep};
    let run = |stages: Vec<(StageMode, u8)>, completed: usize| RunProgress {
        run_id: Uuid::new_v4(),
        stages,
        intent: None,
        completed: vec!["proof".into(); completed],
    };
    assert_eq!(
        run(vec![(Sweep, 1), (Mop, 2)], 0).running(),
        Some(json!({"stage":0,"total":2,"program":"sweepThenMop"}))
    );
    assert_eq!(
        run(vec![(Sweep, 1), (Mop, 2)], 1).running().unwrap()["stage"],
        1
    );
    assert_eq!(run(vec![(Mop, 2)], 0).running().unwrap()["program"], "mop");
    assert!(run(vec![(Both, 1), (Mop, 1)], 0).running().unwrap()["program"].is_null());
    assert_eq!(run(vec![(Mop, 2)], 1).running(), None);
}
