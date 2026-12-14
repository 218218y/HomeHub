begin;
do $$
declare
    h uuid := gen_random_uuid();
    device uuid := gen_random_uuid();
    job uuid := gen_random_uuid();
    controller uuid := gen_random_uuid();
    executor uuid := gen_random_uuid();
    controller_user uuid := gen_random_uuid();
    executor_user uuid := gen_random_uuid();
    engine uuid := gen_random_uuid();
    pause uuid := gen_random_uuid();
    resume uuid := gen_random_uuid();
    pause_later uuid := gen_random_uuid();
    stop_request uuid := gen_random_uuid();
    envelope jsonb := jsonb_build_object('v',1,'keyId',repeat('A',43),'nonce',repeat('B',16),'tag',repeat('A',22),'ciphertext','abcd');
    v jsonb;
    stage_permit uuid;
begin
    insert into auth.users(id) values (controller_user),(executor_user);
    insert into homehub_private.homes(id) values (h);
    insert into homehub_private.principals(home_id,user_id,role) values (h,controller_user,'node'),(h,executor_user,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
      (h,controller,controller_user,decode(repeat('0a',32),'hex'),clock_timestamp()),
      (h,executor,executor_user,decode(repeat('0b',32),'hex'),clock_timestamp());
    insert into homehub_private.dreame_history_nodes(home_id,device_id,node_id,can_execute,recovery_protocol) values
      (h,device,controller,false,true),(h,device,executor,true,true);
    insert into homehub_private.dreame_lan_nodes(home_id,device_id,node_id) values (h,device,controller),(h,device,executor);

    set local role authenticated;
    perform test.actor(controller_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'prepare',null,null,2,envelope,executor,null,null,null,null);
    perform test.actor(executor_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,null,engine::text,null);
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'claim',1,1,null,null,null,null,null,engine::text,null);
    v := public.homehub_dreame_history_run_v2(h,1,device,job,'begin',2,2,null,null,null,null,null,engine::text,null);
    stage_permit := (v->>'permit')::uuid;
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'checkpoint',2,3,null,null,null,stage_permit,null,engine::text,envelope);
    v := public.homehub_dreame_record_stage_intent(h,1,device,job,2,3,stage_permit,engine::text,repeat('a',64),envelope);
    perform test.check(v->>'digest'=repeat('a',64) and v->>'recordedAt' is not null,
        'the current executor durably records its baseline before motion');
    perform test.check(public.homehub_dreame_record_stage_intent(h,1,device,job,2,3,stage_permit,engine::text,repeat('a',64),envelope)->>'recordedAt'=v->>'recordedAt',
        'retry of the same baseline never regresses its journal timestamp');
    perform test.check(public.homehub_dreame_record_stage_intent(h,1,device,job,2,4,stage_permit,engine::text,repeat('a',64),envelope) is null,
        'a changed stage version cannot authorize motion');
    perform test.actor(controller_user::text);
    perform test.check(public.homehub_dreame_control_intent(h,1,device,gen_random_uuid(),pause,'enqueue','pause')='"denied"'::jsonb,
        'a request cannot attach to a different run');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,pause,'enqueue','pause')='"accepted"'::jsonb,
        'the ledger accepts a pause before it is physical');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,pause,'enqueue','pause')='"accepted"'::jsonb,
        'repeating the same request is idempotent');
    perform test.denied(format('select public.homehub_dreame_control_intent(%L,1,%L,%L,%L,%L,%L)',h,device,job,pause,'enqueue','resume'));
    v := public.homehub_dreame_history_run_v2(h,1,device,job,'read',null,null,null,null,null,null,'control-intent-v1',null,null);
    perform test.check(v->'controlPaused'='true'::jsonb and v->'controlIntent'->>'status'='pending'
        and v->'controlIntent'->>'revision'='1','pending pause immediately holds the boundary');
    perform test.check(v->'stageIntent'=envelope and v->>'stageIntentDigest'=repeat('a',64),
        'approved participants can recover the encrypted baseline');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,null,'take',null) is null,'a controller cannot dispatch');
    perform test.actor(executor_user::text);
    v := public.homehub_dreame_control_intent(h,1,device,job,null,'take',null);
    perform test.check(v->>'request'=pause::text and v->>'action'='pause','the physical dispatcher gets exactly one permit');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,null,'take',null) is null,'lost claim replies do not replay');
    perform test.actor(controller_user::text);
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,resume,'enqueue','resume')='"accepted"'::jsonb,
        'a newer desired state persists while the older physical permit expires');
    perform test.check(public.homehub_dreame_running_control(h,1,device,gen_random_uuid(),'enqueue','pause')='"denied"'::jsonb,
        'an old client cannot override the new intent or its hold');
    perform test.actor(executor_user::text);
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,pause,'finish','verified') is null,'late reports cannot settle a newer revision');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,null,'take',null) is null,'opposite controls cannot overlap physically');
    reset role;
    update homehub_private.dreame_running_control set claimed_until=clock_timestamp()-interval '1 second' where request=pause;
    set local role authenticated;
    perform test.actor(executor_user::text);
    v := public.homehub_dreame_control_intent(h,1,device,job,null,'take',null);
    perform test.check(v->>'request'=resume::text,'only the latest control is granted after the prior permit expires');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,null,'readback',null) is null,
        'readback waits for the physical permit to expire');
    reset role;
    update homehub_private.dreame_running_control set claimed_until=clock_timestamp()-interval '1 second' where request=resume;
    set local role authenticated;
    perform test.actor(controller_user::text);
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,resume,'confirm_readback','resume') is null,
        'a controller cannot confirm physical readback');
    perform test.actor(executor_user::text);
    v := public.homehub_dreame_control_intent(h,1,device,job,null,'readback',null);
    perform test.check(v->>'request'=resume::text,'the expired attempt remains available for read-only verification');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,null,'take',null) is null,'expired physical requests are not dispatched again');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,pause,'confirm_readback','pause') is null,
        'a late observation cannot supersede the newer revision');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,resume,'confirm_readback','resume')='"verified"'::jsonb,
        'matching readback settles the newest revision without another command');
    reset role;
    update homehub_private.dreame_lan_runs set state='review',permit=null,lease_until=clock_timestamp()-interval '1 second' where run_id=job;
    set local role authenticated;
    perform test.actor(controller_user::text);
    v := public.homehub_dreame_history_run_v2(h,1,device,job,'read',null,null,null,null,null,null,'control-intent-v1',null,null);
    perform test.check(v->'controlIntent'->>'action'='resume' and v->'controlIntent'->>'status'='verified',
        'failover retains the reconciled control state');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,pause_later,'enqueue','pause')='"accepted"'::jsonb,
        'a fresh pause can be recorded during review');
    reset role;
    -- Model the existing verified completion transition at the next boundary.
    update homehub_private.dreame_lan_runs set state='ready' where run_id=job;
    set local role authenticated;
    perform test.actor(controller_user::text);
    v := public.homehub_dreame_history_run_v2(h,1,device,job,'read',null,null,null,null,null,null,'control-intent-v1',null,null);
    perform test.check(v->'controlPaused'='true'::jsonb and v->'controlIntent'->>'status'='verified'
        and v->'controlIntent'->>'revision'='3','the verified boundary honors the latest pause');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,gen_random_uuid(),'enqueue','resume')='"verified"'::jsonb,
        'resume at the boundary releases the hold without physical replay');
    perform test.check(public.homehub_dreame_running_control(h,1,device,gen_random_uuid(),'enqueue','stop')='"denied"'::jsonb,
        'legacy Stop cannot target an active run implicitly');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,stop_request,'enqueue','stop')='"accepted"'::jsonb,
        'targeted Stop is acknowledged after the exact run was cancelled');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,stop_request,'enqueue','stop')='"accepted"'::jsonb,
        'retrying the exact Stop returns its original acknowledgement');
    perform test.check(public.homehub_dreame_control_intent(h,1,device,job,gen_random_uuid(),'enqueue','resume')='"denied"'::jsonb,
        'Stop remains sticky against later resume');
    perform test.check(not has_function_privilege('anon','public.homehub_dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text)','execute'),
        'anonymous users cannot access control intents');
end;
$$;
rollback;
