begin;
do $$
declare
    h uuid := gen_random_uuid();
    device uuid := gen_random_uuid();
    job uuid := gen_random_uuid();
    original uuid := gen_random_uuid();
    successor uuid := gen_random_uuid();
    original_user uuid := gen_random_uuid();
    successor_user uuid := gen_random_uuid();
    original_engine uuid := gen_random_uuid();
    successor_engine uuid := gen_random_uuid();
    envelope jsonb := jsonb_build_object('v',1,'keyId',repeat('A',43),'nonce',repeat('B',16),'tag',repeat('A',22),'ciphertext','abcd');
    digest text := repeat('a',64);
    event text := repeat('b',64);
    v jsonb;
    attempt uuid;
begin
    insert into auth.users(id) values(original_user),(successor_user);
    insert into homehub_private.homes(id) values(h);
    insert into homehub_private.principals(home_id,user_id,role) values(h,original_user,'node'),(h,successor_user,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
      (h,original,original_user,decode(repeat('0a',32),'hex'),clock_timestamp()),
      (h,successor,successor_user,decode(repeat('0b',32),'hex'),clock_timestamp());
    insert into homehub_private.dreame_history_nodes(home_id,device_id,node_id,can_execute,recovery_protocol) values
      (h,device,original,true,true),(h,device,successor,true,true);
    insert into homehub_private.dreame_lan_nodes(home_id,device_id,node_id) values(h,device,original),(h,device,successor);
    set local role authenticated;
    perform test.actor(original_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'prepare',null,null,2,envelope,original,null,null,null,null);
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,null,original_engine::text,null);
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'claim',1,1,null,null,null,null,null,original_engine::text,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,job,'begin',2,2,null,null,null,null,null,original_engine::text,null);
    attempt := (v->>'permit')::uuid;
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'checkpoint',2,3,null,null,null,attempt,null,original_engine::text,envelope);
    perform test.check(public.homehub_dreame_stage_observation(h,1,device,job,2,3,attempt,original_engine::text,digest,envelope,false,null) is null,
        'do not accept observations before the corresponding encrypted baseline');
    perform public.homehub_dreame_record_stage_intent(h,1,device,job,2,3,attempt,original_engine::text,digest,envelope);
    perform test.actor(successor_user::text);
    perform test.check(public.homehub_dreame_stage_observation(h,1,device,job,2,3,attempt,original_engine::text,digest,envelope,false,null) is null,
        'an approved backup cannot manufacture the original dispatch observation');
    perform test.actor(original_user::text);
    perform test.check(public.homehub_dreame_stage_observation(h,1,device,job,2,3,attempt,original_engine::text,digest,envelope,false,null)='true'::jsonb,
        'the still-authorized dispatcher records its matched active target');
    reset role;
    update homehub_private.dreame_stage_recovery set stage_station_required=true where run_id=job;
    set local role authenticated;
    perform test.check(public.homehub_dreame_station_progress(h,1,device,job,2,3,attempt,original_engine::text,digest,event,false),
        'the original dispatcher can commit cleaning evidence before emptying the bin');
    reset role;
    update homehub_private.dreame_lan_runs set lease_until=clock_timestamp()-interval '1 second' where run_id=job;
    set local role authenticated;
    perform test.actor(successor_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,null,successor_engine::text,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,job,'claim',2,3,null,null,null,null,null,successor_engine::text,null);
    perform test.check(v->>'state'='review' and v->'permit'='null'::jsonb,'claim for review confers no Start permit');
    perform test.check(public.homehub_dreame_stage_observation(h,1,device,job,3,4,attempt,successor_engine::text,digest,null,null,event) is null,
        'the original write window must expire before accepting completion');
    perform test.check(not public.homehub_dreame_station_progress(h,1,device,job,3,4,attempt,successor_engine::text,digest,event,true),
        'station verification waits for the same original write window');
    reset role;
    update homehub_private.dreame_stage_recovery set safe_after=clock_timestamp()-interval '1 second',stage_station_required=true where run_id=job;
    set local role authenticated;
    perform test.actor(successor_user::text);
    perform test.check(public.homehub_dreame_stage_observation(h,1,device,job,3,4,attempt,successor_engine::text,digest,null,null,event) is null,
        'cleaning evidence does not waive required station service');
    v := public.homehub_dreame_history_run_v2(h,1,device,job,'read',null,null,null,null,null,null,'station-progress-v1',null,null);
    perform test.check(v->>'stationCleaningEnd'=event and v->>'stationVerified'='false' and v->'observedEnd'='null'::jsonb,
        'the successor can see the durable cleaning proof but cannot advance');
    v := public.homehub_dreame_history_run_v2(h,1,device,job,'read',null,null,null,null,null,null,'control-intent-v1',null,null);
    perform test.check(not (v ? 'stationProgressProtocol'), 'legacy readers keep the original contract');
    perform test.check(not public.homehub_dreame_station_progress(h,1,device,job,3,4,attempt,successor_engine::text,digest,repeat('c',64),true),
        'a different event cannot satisfy the station obligation');
    perform test.check(not public.homehub_dreame_station_progress(h,1,device,job,3,4,attempt,original_engine::text,digest,event,true),
        'an obsolete generation cannot verify the station');
    perform test.actor(original_user::text);
    perform test.check(not public.homehub_dreame_station_progress(h,1,device,job,3,4,attempt,successor_engine::text,digest,event,true),
        'the former dispatcher cannot act on behalf of the current executor');
    begin
        perform public.homehub_dreame_observe_late_completion(h,1,device,job,3,4,attempt,event);
        raise exception 'legacy completion bypassed station verification';
    exception when check_violation then null; end;
    perform test.actor(successor_user::text);
    perform test.check(public.homehub_dreame_station_progress(h,1,device,job,3,4,attempt,successor_engine::text,digest,event,true),
        'the successor submits independently verified station evidence');
    v := public.homehub_dreame_history_run_v2(h,1,device,job,'read',null,null,null,null,null,null,'station-progress-v1',null,null);
    perform test.check(v->>'stationVerified'='true' and v->>'observedEnd'=event and v->>'state'='review' and v->>'stage'='0',
        'station verification unlocks cleanup while leaving the stage unchanged');
    reset role;
    update homehub_private.dreame_stage_recovery set stage_station_required=false where run_id=job;
    set local role authenticated;
    perform test.actor(successor_user::text);
    perform test.check(public.homehub_dreame_stage_observation(h,1,device,job,3,4,gen_random_uuid(),successor_engine::text,digest,null,null,event) is null,
        'a different attempt cannot inherit the stage witness');
    perform test.check(public.homehub_dreame_stage_observation(h,1,device,job,3,4,attempt,successor_engine::text,digest,null,null,event)='true'::jsonb,
        'the successor records completion for the exact witnessed attempt');
    v := public.homehub_dreame_history_run_v2(h,1,device,job,'read',null,null,null,null,null,null,'control-intent-v1',null,null);
    perform test.check(v->>'observedEnd'=event and v->>'state'='review' and v->>'stage'='0' and v->'stageWitness'=envelope,
        'completion only unlocks the existing cleanup path');
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'cancel',3,4,null,null,null,null,null,null,null);
    perform test.check(public.homehub_dreame_stage_observation(h,1,device,job,3,5,attempt,successor_engine::text,digest,null,null,event) is null,
        'Stop always prevents advancement');
    perform test.check(not public.homehub_dreame_station_progress(h,1,device,job,3,5,attempt,successor_engine::text,digest,event,true),
        'a station observation cannot override Stop');
    perform test.check(not has_function_privilege('anon','public.homehub_dreame_stage_observation(uuid,integer,uuid,uuid,bigint,bigint,uuid,text,text,jsonb,boolean,text)','execute'),
        'anonymous actors cannot submit witnesses');
    perform test.check(not has_function_privilege('anon','public.homehub_dreame_station_progress(uuid,integer,uuid,uuid,bigint,bigint,uuid,text,text,text,boolean)','execute'),
        'anonymous actors cannot submit station evidence');
end;
$$;
rollback;
