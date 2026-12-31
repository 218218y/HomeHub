begin;
do $$
declare
    h uuid := gen_random_uuid();
    device uuid := gen_random_uuid();
    hold uuid := gen_random_uuid();
    original uuid := gen_random_uuid();
    successor uuid := gen_random_uuid();
    original_user uuid := gen_random_uuid();
    successor_user uuid := gen_random_uuid();
    original_engine uuid := gen_random_uuid();
    successor_engine uuid := gen_random_uuid();
    envelope jsonb := jsonb_build_object('v',1,'keyId',repeat('A',43),'nonce',repeat('B',16),'tag',repeat('A',22),'ciphertext','abcd');
    v jsonb;
    attempt uuid;
    cleanup uuid;
    stop_request uuid := gen_random_uuid();
    native_request uuid := gen_random_uuid();
    local_request uuid := gen_random_uuid();
    shortcut_request uuid;
    regular_run homehub_private.dreame_lan_runs%rowtype;
    restored_signature uuid := gen_random_uuid();
begin
    insert into auth.users(id) values(original_user),(successor_user);
    insert into homehub_private.homes(id) values(h);
    insert into homehub_private.principals(home_id,user_id,role)
      values(h,original_user,'node'),(h,successor_user,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
      (h,original,original_user,decode(repeat('01',32),'hex'),clock_timestamp()),
      (h,successor,successor_user,decode(repeat('02',32),'hex'),clock_timestamp());
    insert into homehub_private.dreame_history_nodes(home_id,device_id,node_id,can_execute,recovery_protocol)
      values(h,device,original,true,true),(h,device,successor,true,true);
    insert into homehub_private.dreame_lan_nodes(home_id,device_id,node_id) values(h,device,original),(h,device,successor);
    insert into homehub_private.dreame_executor_priority(home_id,device_id,node_id,position)
      values(h,device,original,1),(h,device,successor,2);

    set local role authenticated;
    perform test.actor(original_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,
        'regular-plan-stop-v2',original_engine::text,null);
    perform test.check(public.homehub_dreame_map_hold_executor(h,1,device) is null,'an older executor is ineligible');
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,
        'regular-plan-map-hold-v1',original_engine::text,null);
    perform test.check(public.homehub_dreame_map_hold_executor(h,1,device)=original,'a compatible executor is eligible');
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'prepare_hold',null,null,1,envelope,original,null,null,null,null);
    perform test.check(public.homehub_dreame_claim_manual_control(h,1,device,gen_random_uuid()) is null,
        'a map hold and physical manual write cannot own the same robot');
    perform test.check(public.homehub_dreame_admit_manual(h,1,device,gen_random_uuid(),'start')->>'reason'='mapRestorePending',
        'native motion waits for verification of the hold');
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'claim',1,1,null,null,null,null,null,original_engine::text,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'begin',2,2,null,null,null,null,null,original_engine::text,null);
    attempt := (v->>'permit')::uuid;
    perform test.check(public.homehub_dreame_history_run_v2(h,1,device,hold,'confirm_hold',2,3,
        null,null,null,attempt,null,original_engine::text,null) is null,'confirmation requires a durable map baseline');
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'checkpoint',2,3,
        null,null,null,attempt,null,original_engine::text,envelope);

    reset role;
    update homehub_private.dreame_executor_readiness set observed_at=clock_timestamp()-interval '20 seconds'
      where home_id=h and device_id=device and node_id=original;
    update homehub_private.dreame_lan_runs set lease_until=clock_timestamp()-interval '1 second' where run_id=hold;
    set local role authenticated;
    perform test.actor(successor_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,
        'regular-plan-stop-v2',successor_engine::text,null);
    begin
        perform public.homehub_dreame_history_run_v2(h,1,device,hold,'claim',2,3,
            null,null,null,null,null,successor_engine::text,null);
        raise exception 'older executor claimed a map hold';
    exception when insufficient_privilege then null; end;
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,
        'regular-plan-map-hold-v1',successor_engine::text,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'claim',2,3,null,null,null,null,null,successor_engine::text,null);
    perform test.check(v->>'state'='review' and v->'permit'='null'::jsonb,'failover receives no write permit for apply');
    perform test.check(public.homehub_dreame_history_run_v2(h,1,device,hold,'confirm_hold',3,4,
        null,null,null,attempt,null,successor_engine::text,null) is null,'failover waits for the old apply window');

    reset role;
    update homehub_private.dreame_stage_recovery set safe_after=clock_timestamp()-interval '1 second' where run_id=hold;
    set local role authenticated;
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'confirm_hold',3,4,
        null,null,null,attempt,null,successor_engine::text,null);
    perform test.check(v->>'mapHeld'='true' and v->>'mapHold'='true' and v->>'state'='review',
        'the successor can record the readback while retaining the active slot');
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'read',null,null,null,null,null,null,
        'station-progress-v1',null,null);
    perform test.check(not (v ? 'mapHold'),'legacy readers retain their wire format');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,hold,gen_random_uuid(),'enqueue','resume')='"denied"'::jsonb,
        'a map hold cannot resume motion');
    perform test.check(public.homehub_dreame_admit_manual(h,1,device,gen_random_uuid(),'editMap')->>'reason'='mapHoldConflict',
        'general map changes remain locked');
    shortcut_request := gen_random_uuid();
    v := public.homehub_dreame_admit_manual(h,1,device,shortcut_request,'editFurniture');
    perform test.check(v->'hold'->>'run'=hold::text and v->'hold'->'recovery'=envelope,'furniture requires held map proof');
    perform test.check(public.homehub_dreame_admit_manual(h,1,device,gen_random_uuid(),'start')->>'reason'='admissionBusy',
        'motion cannot overlap furniture changes');
    perform test.check(public.homehub_dreame_finish_manual_control(h,1,device,shortcut_request),'release furniture permit');
    shortcut_request := gen_random_uuid();
    v := public.homehub_dreame_admit_manual(h,1,device,shortcut_request,'startNativeShortcut');
    perform test.check(v->>'request'=shortcut_request::text and v->'hold'->>'run'=hold::text and v->'hold'->'recovery'=envelope,
        'a cloud shortcut start receives short write authority and the encrypted proof, which the engine checks against the hold');
    perform test.check(public.homehub_dreame_admit_manual(h,1,device,gen_random_uuid(),'start')->>'reason'='admissionBusy',
        'a shortcut start is a motion command and owns the permit while it is delivered');
    perform test.check(public.homehub_dreame_finish_manual_control(h,1,device,shortcut_request),'the shortcut start releases its permit');
    reset role;
    update homehub_private.dreame_lan_runs set map_motion_until=clock_timestamp()-interval '1 second' where run_id=hold;
    set local role authenticated;
    perform test.check(public.homehub_dreame_admit_manual(h,1,device,gen_random_uuid(),'dispatch')->>'reason'='mapHoldConflict',
        'an unlisted command still cannot change the map under a hold');

    perform test.actor(original_user::text);
    v := public.homehub_dreame_admit_manual(h,1,device,native_request,'start');
    perform test.check(v->>'request'=native_request::text and v->'hold'->>'run'=hold::text and v->'hold'->'recovery'=envelope,
        'a compatible native start receives only short write authority and the encrypted proof');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,hold,gen_random_uuid(),'enqueue','stop')='"runChanged"'::jsonb,
        'a targeted cleaning stop cannot remove a hold');
    perform test.check(public.homehub_dreame_finish_manual_control(h,1,device,native_request),'start releases the short permit');
    perform test.actor(successor_user::text);
    native_request := gen_random_uuid();
    v := public.homehub_dreame_admit_manual(h,1,device,native_request,'stop');
    perform test.check(v->>'request'=native_request::text,'another computer can stop cleaning without removing the hold');
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'read',null,null,null,null,null,null,'native-hold-v1',null,null);
    perform test.check(v->>'mapHeld'='true' and v->>'state'='review' and v->>'nativeHoldControl'='true',
        'native controls leave the map hold and run identity unchanged');
    perform test.actor(original_user::text);
    perform test.check(public.homehub_dreame_control_intent(h,1,device,hold,stop_request,'enqueue','remove_hold')='"accepted"'::jsonb,
        'another computer can request removal without owning the hold');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,hold,stop_request,'enqueue','remove_hold')='"accepted"'::jsonb,
        'a retry uses the same removal request');
    perform test.check(public.homehub_dreame_admit_manual(h,1,device,gen_random_uuid(),'start')->>'reason'='mapRestorePending',
        'no new motion can be admitted after removal is requested');
    perform test.actor(successor_user::text);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'claim',3,6,null,null,null,null,null,successor_engine::text,null);
    perform test.check(v->>'state'='cancel_review','backup claims verified removal');
    perform test.check(public.homehub_dreame_stop_dispatch(h,1,device,hold,4,7,successor_engine,null,'reserve') is null,
        'removal cannot issue a physical Stop');
    perform test.check(public.homehub_dreame_history_run_v2(h,1,device,hold,'confirm_hold',4,7,
        null,null,null,attempt,null,successor_engine::text,null) is null,'an old apply cannot override removal');
    perform test.check(public.homehub_dreame_history_run_v2(h,1,device,hold,'cleanup',4,7,null,null,null,null,null,successor_engine::text,null)
        is null,'cleanup cannot race a live native permit');
    perform test.check(public.homehub_dreame_finish_manual_control(h,1,device,native_request),'stop releases the short permit');
    perform test.check(public.homehub_dreame_history_run_v2(h,1,device,hold,'cleanup',4,7,null,null,null,null,null,successor_engine::text,null)
        is null,'cleanup still waits for delayed movement telemetry');
    reset role;
    update homehub_private.dreame_lan_runs set map_motion_until=clock_timestamp()-interval '1 second' where run_id=hold;
    set local role authenticated;
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'cleanup',4,7,null,null,null,null,null,successor_engine::text,null);
    cleanup := (v->>'cleanupPermit')::uuid;
    perform test.check(cleanup is not null,'only a fenced executor can restore the saved baseline');
    perform test.check(public.homehub_dreame_admit_manual(h,1,device,gen_random_uuid(),'stop')->>'reason'='mapRestorePending',
        'a previously admitted cleanup is not interrupted by a late control');
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'cleanup_done',4,7,null,null,null,cleanup,null,successor_engine::text,null);
    perform test.check(v->>'state'='cancelled','verified map restoration releases the slot');
    -- A v2 hold retains its one-shot admission even if a manual permit is released
    -- before a delayed native start becomes visible on the robot.
    hold := gen_random_uuid();
    shortcut_request := gen_random_uuid();
    v := public.homehub_dreame_history_run_v2(h,1,device,null,'shortcut_capability',null,null,null,null,null,null,null,null,null);
    perform test.check(v->>'executor' is null, 'v1 map holders cannot advertise the combined action');
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,
        'shortcut-v2',successor_engine::text,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,null,'shortcut_capability',null,null,null,null,null,null,null,null,null);
    perform test.check(v->>'executor'=successor::text, 'negotiated executor for the combined action');
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'prepare_shortcut_hold',null,null,1,envelope,
        successor,shortcut_request,null,null,null);
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'claim',1,1,null,null,null,null,null,successor_engine::text,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'begin',2,2,null,null,null,null,null,successor_engine::text,null);
    attempt := (v->>'permit')::uuid;
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'checkpoint',2,3,
        null,null,null,attempt,null,successor_engine::text,envelope);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'confirm_hold',2,3,
        null,null,null,attempt,null,successor_engine::text,null);
    perform test.check(v->>'mapHeld'='true','new shortcut hold is confirmed');
    perform test.check(public.homehub_dreame_admit_manual(h,1,device,gen_random_uuid(),'editFurniture')->>'reason'='mapHoldConflict',
        'shortcut hold excludes furniture edits');
    perform test.actor(original_user::text);
    perform test.check(public.homehub_dreame_admit_manual(h,1,device,shortcut_request,'startNativeShortcut')->>'reason'='mapHoldConflict',
        'a different controller cannot inherit start consent');
    perform test.actor(successor_user::text);
    perform test.check(public.homehub_dreame_admit_manual(h,1,device,gen_random_uuid(),'startNativeShortcut')->>'reason'='mapHoldConflict',
        'another tab cannot substitute a start');
    v := public.homehub_dreame_admit_manual(h,1,device,shortcut_request,'startNativeShortcut');
    perform test.check(v->'hold'->>'run'=hold::text,'the intended request can dispatch once');
    perform test.check(public.homehub_dreame_finish_manual_control(h,1,device,shortcut_request),'manual permit ends');
    perform test.check(public.homehub_dreame_admit_manual(h,1,device,shortcut_request,'startNativeShortcut')->>'reason'='mapHoldConflict',
        'no replay even after a lost response');
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'read',null,null,null,null,null,null,'native-hold-v1',null,null);
    perform test.check(v->>'shortcutRequest'=shortcut_request::text and v->>'shortcutAdmitted' is not null,
        'a successor receives durable uncertainty');
    reset role;
    update homehub_private.dreame_lan_runs set shortcut_until=clock_timestamp()-interval '1 second' where run_id=hold;
    set local role authenticated;
    perform test.check(public.homehub_dreame_history_run_v2(h,1,device,hold,'expire_shortcut_hold',null,null,null,null,null,null,null,null,null) is null,
        'expiry cannot cancel an admitted start');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,hold,gen_random_uuid(),'enqueue','remove_hold')='"accepted"'::jsonb,
        'the legacy removal intent alone cannot write');
    perform test.actor(original_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'shortcut_not_dispatched',null,null,null,null,null,shortcut_request,null,null,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'read',null,null,null,null,null,null,'native-hold-v1',null,null);
    perform test.check(v->>'shortcutAdmitted' is not null, 'a different controller cannot attest to an unsent start');
    perform test.actor(successor_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'shortcut_not_dispatched',null,null,null,null,null,shortcut_request,null,null,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'read',null,null,null,null,null,null,'native-hold-v1',null,null);
    perform test.check(v->>'state'='cancel_review' and v->>'shortcutAdmitted' is null,
        'only the admitting controller can attest that transport never received the start');
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'claim',2,5,null,null,null,null,null,successor_engine::text,null);
    reset role;
    update homehub_private.dreame_lan_runs set map_motion_until=clock_timestamp()-interval '1 second' where run_id=hold;
    update homehub_private.dreame_stage_recovery set safe_after=clock_timestamp()-interval '1 second' where run_id=hold;
    set local role authenticated;
    perform test.check(public.homehub_dreame_history_run_v2(h,1,device,hold,'cleanup',3,6,null,null,null,null,null,successor_engine::text,null)
        is null,'legacy cleanup is refused after the motion window');
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'cleanup',3,6,null,null,null,null,'shortcut-cleanup-v2',successor_engine::text,null);
    cleanup := (v->>'cleanupPermit')::uuid;
    perform test.check(cleanup is not null,'a current guarded executor can request a short cleanup permit');
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'cleanup_done',3,6,null,null,null,cleanup,null,successor_engine::text,null);
    -- With both computers ready, the requesting executor gets the first hold.
    perform test.actor(original_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,'shortcut-v2',original_engine::text,null);
    perform test.actor(successor_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,'shortcut-v2',successor_engine::text,null);
    perform test.check(public.homehub_dreame_map_hold_executor(h,1,device)=successor,'the ready initiating computer wins over the fallback rank');
    perform test.check(public.homehub_dreame_ready_extended_executor(h,1,device)=successor,'ordinary coordinated cleaning also prefers the ready initiator');
    hold := gen_random_uuid();
    shortcut_request := gen_random_uuid();
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'prepare_shortcut_hold',null,null,1,envelope,successor,shortcut_request,null,null,null);
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'claim',1,1,null,null,null,null,null,successor_engine::text,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'begin',2,2,null,null,null,null,null,successor_engine::text,null);
    attempt := (v->>'permit')::uuid;
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'checkpoint',2,3,null,null,null,attempt,null,successor_engine::text,envelope);
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'confirm_hold',2,3,null,null,null,attempt,null,successor_engine::text,null);
    v := public.homehub_dreame_admit_manual(h,1,device,shortcut_request,'startNativeShortcut');
    perform test.check(v->'hold'->>'run'=hold::text,'native motion has been admitted');
    perform public.homehub_dreame_finish_manual_control(h,1,device,shortcut_request);
    perform test.actor(original_user::text);
    stop_request := gen_random_uuid();
    v := public.homehub_dreame_admit_manual(h,1,device,stop_request,'stop');
    perform test.check(v->'hold'->>'run'=hold::text,'another authorized computer can stop the guarded native shortcut');
    perform test.actor(successor_user::text);
    perform test.check(public.homehub_dreame_history_run_v2(h,1,device,null,'shortcut_stop_verified',null,null,null,null,null,stop_request,null,null,null) is null,
        'another node cannot attest to the original stop permit');
    perform test.actor(original_user::text);
    v := public.homehub_dreame_history_run_v2(h,1,device,null,'shortcut_stop_verified',null,null,null,null,null,stop_request,null,null,null);
    perform test.check(v->>'verified'='true','verified stop closes the actual native shortcut');
    perform public.homehub_dreame_finish_manual_control(h,1,device,stop_request);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'read',null,null,null,null,null,null,'native-hold-v2',null,null);
    perform test.check(v->>'state'='cancel_review' and v->>'shortcutStopped' is not null and v->>'shortcutAdmitted' is not null,
        'stop proof preserves start uncertainty and authorizes only map recovery');
    perform test.actor(successor_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'claim',2,5,null,null,null,null,null,successor_engine::text,null);
    reset role;
    update homehub_private.dreame_lan_runs set map_motion_until=clock_timestamp()-interval '1 second' where run_id=hold;
    update homehub_private.dreame_stage_recovery set safe_after=clock_timestamp()-interval '1 second' where run_id=hold;
    set local role authenticated;
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'cleanup',3,6,null,null,null,null,'shortcut-cleanup-v2',successor_engine::text,null);
    cleanup := (v->>'cleanupPermit')::uuid;
    perform test.check(cleanup is not null,'the original executor restores the map after a verified stop');
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'cleanup_done',3,6,null,null,null,cleanup,null,successor_engine::text,null);
    -- Closing the browser or losing the start before admission cannot leave a
    -- confirmed map hold permanently waiting for cleaning history.
    hold := gen_random_uuid();
    shortcut_request := gen_random_uuid();
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,
        'shortcut-v2',successor_engine::text,null);
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'prepare_shortcut_hold',null,null,1,envelope,
        successor,shortcut_request,null,null,null);
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'claim',1,1,null,null,null,null,null,successor_engine::text,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'begin',2,2,null,null,null,null,null,successor_engine::text,null);
    attempt := (v->>'permit')::uuid;
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'checkpoint',2,3,null,null,null,attempt,null,successor_engine::text,envelope);
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'confirm_hold',2,3,null,null,null,attempt,null,successor_engine::text,null);
    perform test.check(public.homehub_dreame_history_run_v2(h,1,device,hold,'expire_shortcut_hold',null,null,null,null,null,null,null,null,null) is null,
        'live consent cannot expire early');
    reset role;
    update homehub_private.dreame_lan_runs set shortcut_until=clock_timestamp()-interval '1 second' where run_id=hold;
    set local role authenticated;
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'expire_shortcut_hold',null,null,null,null,null,null,null,null,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'read',null,null,null,null,null,null,'native-hold-v1',null,null);
    perform test.check(v->>'state'='cancel_review' and v->>'shortcutAdmitted' is null,
        'expired unadmitted consent leaves only verified cleanup');
    perform test.check(public.homehub_dreame_admit_manual(h,1,device,shortcut_request,'startNativeShortcut')->>'reason' is not null,
        'there is no late start after expiry');
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'claim',2,5,null,null,null,null,null,successor_engine::text,null);
    reset role;
    update homehub_private.dreame_stage_recovery set safe_after=clock_timestamp()-interval '1 second' where run_id=hold;
    set local role authenticated;
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'cleanup',3,6,null,null,null,null,'shortcut-cleanup-v2',successor_engine::text,null);
    cleanup := (v->>'cleanupPermit')::uuid;
    perform test.check(cleanup is not null,'unadmitted hold can be restored by the fenced executor');
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'cleanup_done',3,6,null,null,null,cleanup,null,successor_engine::text,null);
    perform test.check(not has_function_privilege('authenticated',
      'homehub_private.dreame_history_transition(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text)',
      'execute'),'no bypass of the rules of a run');
    hold := gen_random_uuid();
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'prepare_regular_plan',null,null,2,envelope,
        successor,null,null,null,null);
    reset role;
    select * into regular_run from homehub_private.dreame_lan_runs where run_id=hold;
    perform test.check(regular_run.retain_executor,'new coordinated plans retain an available executor between stages');
    regular_run.stage:=1;
    regular_run.evidence:=array[repeat('a',64)];
    regular_run.owner_node:=successor;
    update homehub_private.dreame_executor_readiness set ready_since=clock_timestamp()-interval '30 seconds'
        where home_id=h and device_id=device and node_id=original;
    perform test.check(homehub_private.dreame_boundary_successor(regular_run,clock_timestamp()) is null,
        'a higher priority computer does not displace the healthy executor at a boundary');
    update homehub_private.dreame_executor_readiness set observed_at=clock_timestamp()-interval '30 seconds'
        where home_id=h and device_id=device and node_id=successor;
    set local role authenticated;
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'read',null,null,null,null,null,null,'native-hold-v2',null,null);
    perform test.check(v->>'candidate'=original::text,'the ready fallback receives the run when the initiator disappears');
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'cancel',1,1,null,null,null,null,null,null,null);
    perform test.actor(successor_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,'area-plan-v1',successor_engine::text,null);
    perform test.actor(original_user::text);
    v := public.homehub_dreame_history_run_v2(h,1,device,null,'area_capability',null,null,null,null,null,null,null,null,null);
    perform test.check(v->>'executor'=successor::text,'only a compatible executor can be selected for a regular area plan');
    hold := gen_random_uuid();
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'prepare_regular_area',null,null,2,envelope,
        successor,null,null,null,null);
    begin
        perform public.homehub_dreame_history_run_v2(h,1,device,hold,'claim',1,1,null,null,null,null,null,original_engine::text,null);
        raise exception 'An older executor claimed a regular area plan';
    exception when insufficient_privilege then null; end;
    perform test.actor(successor_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'claim',1,1,null,null,null,null,null,successor_engine::text,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'begin',2,2,null,null,null,null,null,successor_engine::text,null);
    attempt := (v->>'permit')::uuid;
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'checkpoint',2,3,null,null,null,attempt,null,successor_engine::text,envelope);
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'observe_completion',2,3,null,null,null,attempt,repeat('b',64),successor_engine::text,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'witness',2,3,null,null,null,attempt,repeat('b',64),successor_engine::text,jsonb_build_object('mapSignature',restored_signature));
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'confirm',2,(v->>'version')::bigint,null,null,null,null,repeat('b',64),successor_engine::text,null);
    perform test.actor(original_user::text);
    v := public.homehub_dreame_history_run_v2(h,1,device,hold,'read',null,null,null,null,null,null,'native-hold-v3',null,null);
    perform test.check(v->>'previousMapSignature'=restored_signature::text and v->>'stage'='1','a successor reads the verified restored map signature for the next stage');
    perform test.denied(format('select public.homehub_dreame_set_local_authority(%L,1,%L,%L,true)',
        h,device,local_request),'PT409');
    perform public.homehub_dreame_history_run_v2(h,1,device,hold,'cancel',(v->>'epoch')::bigint,(v->>'version')::bigint,null,null,null,null,null,null,null);
    perform test.check(public.homehub_dreame_set_local_authority(h,1,device,local_request,true),
        'an idle device can be reserved for local execution');
    perform test.check(public.homehub_dreame_set_local_authority(h,1,device,local_request,true),
        'a lost reservation reply is replayable with the same request');
    perform test.actor(successor_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,
        'area-plan-v1',successor_engine::text,null);
    perform test.check(public.homehub_dreame_map_hold_executor(h,1,device) is null,
        'cloud readiness does not return until the local reservation is released');
    perform test.denied(format('select public.homehub_dreame_set_local_authority(%L,1,%L,%L,false)',
        h,device,local_request),'PT409');
    perform test.denied(format('select public.homehub_dreame_claim_manual_control(%L,1,%L,%L)',
        h,device,gen_random_uuid()),'PT409');
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,''prepare'',null,null,1,%L,%L,null,null,null,null)',
        h,device,gen_random_uuid(),envelope,successor),'PT409');
    perform test.actor(original_user::text);
    perform test.check(not public.homehub_dreame_set_local_authority(h,1,device,local_request,false),
        'the original installation can return the device to shared execution');
    perform test.check(public.homehub_dreame_claim_manual_control(h,1,device,gen_random_uuid()) is not null,
        'a restored map allows ordinary controls again');
    perform test.check(not has_function_privilege('anon','public.homehub_dreame_map_hold_executor(uuid,integer,uuid)','execute'),
        'anonymous users cannot query executor readiness');
end;
$$;
rollback;
