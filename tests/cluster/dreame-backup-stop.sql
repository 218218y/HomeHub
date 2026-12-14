begin;
do $$
declare
    h uuid := gen_random_uuid();
    device uuid := '00000000-0000-5000-8000-000000000025';
    job uuid := gen_random_uuid();
    extended_job uuid := gen_random_uuid();
    owner_id uuid := gen_random_uuid();
    controller_id uuid := gen_random_uuid();
    original_id uuid := gen_random_uuid();
    backup_id uuid := gen_random_uuid();
    controller uuid := gen_random_uuid();
    original uuid := gen_random_uuid();
    backup uuid := gen_random_uuid();
    original_engine uuid := gen_random_uuid();
    backup_engine uuid := gen_random_uuid();
    envelope jsonb := jsonb_build_object('v',1,'keyId',repeat('A',43),'nonce',repeat('B',16),'tag',repeat('A',22),'ciphertext','abcd');
    step jsonb;
    stage_permit uuid;
    stop_permit uuid;
    prior_stop_permit uuid;
begin
    insert into auth.users(id) values(owner_id),(controller_id),(original_id),(backup_id);
    insert into homehub_private.homes(id) values(h);
    insert into homehub_private.principals(home_id,user_id,role) values
        (h,owner_id,'owner'),(h,controller_id,'node'),(h,original_id,'node'),(h,backup_id,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
        (h,controller,controller_id,decode(repeat('0a',32),'hex'),clock_timestamp()),
        (h,original,original_id,decode(repeat('0b',32),'hex'),clock_timestamp()),
        (h,backup,backup_id,decode(repeat('0c',32),'hex'),clock_timestamp());
    set local role authenticated;
    perform test.actor(owner_id::text,'aal2');
    perform public.homehub_dreame_history_bind(h,1,device,controller,'controller');
    perform public.homehub_dreame_history_bind(h,1,device,original,'executor');
    perform public.homehub_dreame_history_bind(h,1,device,backup,'executor');
    perform public.homehub_dreame_set_executor_priority(h,1,device,array[original,backup]);
    perform test.actor(controller_id::text);
    perform test.check(public.homehub_dreame_extended_executor(h,1,device)=original,'the dashboard uses the configured preference');
    perform test.check(public.homehub_dreame_ready_extended_executor(h,1,device) is null,'configured preference alone is not readiness');
    perform public.homehub_dreame_history_run_v2(h,1,device,extended_job,'prepare_regular_plan',null,null,6,envelope,original,null,null,null,null);
    perform test.actor(original_id::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,'regular-rooms-v1',original_engine::text,null);
    perform test.check(public.homehub_dreame_ready_extended_executor(h,1,device) is null,'legacy executor does not advertise extended readiness');
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,%L,1,1,null,null,null,null,null,%L,null)',
        h,device,extended_job,'claim',original_engine));
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,'regular-plan-v1',original_engine::text,null);
    perform test.check(public.homehub_dreame_ready_extended_executor(h,1,device)=original,'fresh compatible executor enables shared starts');
    step := public.homehub_dreame_history_run_v2(h,1,device,extended_job,'claim',1,1,null,null,null,null,null,original_engine::text,null);
    perform test.check(step->>'owner'=original::text and step->>'total'='6','only a compatible executor can elect a six-stage plan');
    perform test.actor(controller_id::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,extended_job,'cancel',2,2,null,null,null,null,null,null,null);
    perform test.check(public.homehub_dreame_regular_rooms_available(h,1,device)='true'::jsonb,'coordinator advertises regular plans to a bound node');
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'prepare_regular_rooms',null,null,2,envelope,original,null,null,null,null);
    perform test.actor(original_id::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,null,original_engine::text,null);
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,%L,1,1,null,null,null,null,null,%L,null)',
        h,device,job,'claim',original_engine));
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,'regular-rooms-v1',original_engine::text,null);
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'claim',1,1,null,null,null,null,null,original_engine::text,null);
    step := public.homehub_dreame_history_run_v2(h,1,device,job,'begin',2,2,null,null,null,null,null,original_engine::text,null);
    stage_permit := (step->>'permit')::uuid;
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'checkpoint',2,3,null,null,null,stage_permit,null,original_engine::text,envelope);
    perform test.actor(backup_id::text);
    step := public.homehub_dreame_backup_stop(h,1,device,job,2,3,backup_engine,null,'take');
    perform test.check(step is null,'a live cleaning stage never grants a backup stop without cancellation');
    perform test.actor(controller_id::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'cancel',2,3,null,null,null,null,null,null,null);
    perform test.denied(format('select public.homehub_dreame_backup_stop(%L,1,%L,%L,2,4,%L,null,%L)',
        h,device,job,backup_engine,'take'));
    perform test.actor(backup_id::text);
    step := public.homehub_dreame_backup_stop(h,1,device,job,2,4,backup_engine,null,'take');
    perform test.check(step is null,'backup waits through the old executor write window');
    reset role;
    update homehub_private.dreame_stage_recovery set safe_after=clock_timestamp()-interval '1 second' where run_id=job;
    update homehub_private.dreame_executor_readiness set observed_at=clock_timestamp()-interval '11 seconds' where node_id=original;
    set local role authenticated;
    perform test.actor(backup_id::text);
    perform test.check(public.homehub_dreame_ready_extended_executor(h,1,device) is null,'an expired heartbeat withdraws readiness');
    step := public.homehub_dreame_backup_stop(h,1,device,job,2,4,backup_engine,null,'take');
    stop_permit := (step->>'permit')::uuid;
    perform test.check(stop_permit is not null and step->>'stage'='0','an approved backup gets a permit for the cancelled stage');
    step := public.homehub_dreame_backup_stop(h,1,device,job,2,4,backup_engine,null,'take');
    perform test.check(step is null,'the same stop permit cannot be dispatched twice after a lost reply');
    step := public.homehub_dreame_backup_stop(h,1,device,job,2,4,gen_random_uuid(),stop_permit,'finish');
    perform test.check(step is null,'a different engine generation cannot finish the stop');
    step := public.homehub_dreame_backup_stop(h,1,device,job,2,4,backup_engine,stop_permit,'finish');
    perform test.check(step='true'::jsonb,'a verified stop is recorded under the expected fence');
    step := public.homehub_dreame_history_run_v2(h,1,device,job,'read',null,null,null,null,null,null,'control-state-v2',null,null);
    perform test.check(step->'backupStopVerified'='true'::jsonb and step->>'state'='cancel_review' and step->>'stage'='0',
        'verified stop does not advance the stage or discard pending cleanup');
    reset role;
    update homehub_private.dreame_stage_recovery set stop_verified_at=null,stop_until=clock_timestamp()-interval '1 second' where run_id=job;
    set local role authenticated;
    perform test.actor(backup_id::text);
    perform test.check(public.homehub_dreame_stop_dispatch(h,1,device,job,2,4,backup_engine,null,'reserve') is null,
        'expired legacy permits might have sent and cannot be replaced');
    reset role;
    update homehub_private.dreame_stage_recovery set stop_permit=null,stop_node=null,stop_until=null where run_id=job;
    set local role authenticated;
    perform test.actor(backup_id::text);
    step := public.homehub_dreame_stop_dispatch(h,1,device,job,2,4,backup_engine,null,'reserve');
    prior_stop_permit := (step->>'permit')::uuid;
    perform test.check(prior_stop_permit is not null,'Stop can be reserved without dispatch authority');
    perform test.check(public.homehub_dreame_stop_dispatch(h,1,device,job,2,4,backup_engine,prior_stop_permit,'finish') is null,
        'an unsent reservation cannot report a physical receipt');
    perform test.check(public.homehub_dreame_stop_dispatch(h,1,device,job,2,4,backup_engine,null,'reserve') is null,
        'a live Stop reservation cannot be replaced');
    reset role;
    update homehub_private.dreame_stage_recovery set stop_until=clock_timestamp()-interval '1 second' where run_id=job;
    set local role authenticated;
    perform test.actor(backup_id::text);
    step := public.homehub_dreame_stop_dispatch(h,1,device,job,2,4,backup_engine,null,'reserve');
    stop_permit := (step->>'permit')::uuid;
    perform test.check(stop_permit is not null and stop_permit<>prior_stop_permit,'a lost reservation can be replaced after expiry');
    perform test.check(public.homehub_dreame_stop_dispatch(h,1,device,job,2,4,backup_engine,prior_stop_permit,'commit') is null,
        'an expired reservation cannot be committed by the old worker');
    perform test.check(public.homehub_dreame_stop_dispatch(h,1,device,job,2,4,gen_random_uuid(),stop_permit,'commit') is null,
        'a restarted engine cannot commit its earlier reservation');
    step := public.homehub_dreame_stop_dispatch(h,1,device,job,2,4,backup_engine,stop_permit,'commit');
    perform test.check((step->>'permit')::uuid=stop_permit,'exact attempt is committed');
    perform test.check(public.homehub_dreame_stop_dispatch(h,1,device,job,2,4,backup_engine,stop_permit,'commit') is null,
        'a lost commit response cannot cause a second dispatch');
    perform test.check(public.homehub_dreame_stop_dispatch(h,1,device,job,2,4,backup_engine,null,'observe_idle') is null,
        'idle reconciliation waits for the committed write window to close');
    reset role;
    update homehub_private.dreame_stage_recovery set stop_until=clock_timestamp()-interval '1 second' where run_id=job;
    set local role authenticated;
    perform test.actor(original_id::text);
    perform test.check(public.homehub_dreame_stop_dispatch(h,1,device,job,2,4,original_engine,null,'reserve') is null,
        'even a returning original executor cannot replace a committed Stop');
    perform test.check(public.homehub_dreame_stop_dispatch(h,1,device,job,2,4,original_engine,null,'observe_idle')='true'::jsonb,
        'a different authorized executor can record fresh idle evidence');
    perform test.actor(backup_id::text);
    perform test.check(public.homehub_dreame_stop_dispatch(h,1,device,job,2,4,backup_engine,stop_permit,'finish')='true'::jsonb,
        'a matching late receipt remains idempotent');
    step := public.homehub_dreame_history_run_v2(h,1,device,job,'read',null,null,null,null,null,null,'control-state-v1',null,null);
    perform test.check(step->'backupStopVerified'='true'::jsonb and step->>'state'='cancel_review',
        'all computers can read the recorded idle proof while map recovery is pending');
    perform test.check(not has_function_privilege('anon','public.homehub_dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text)','execute'),
        'anonymous actors cannot access the new Stop protocol');
    perform test.check(not has_function_privilege('anon','public.homehub_dreame_backup_stop(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text)','execute'),
        'anonymous actors cannot access backup stop');
end;
$$;
rollback;
