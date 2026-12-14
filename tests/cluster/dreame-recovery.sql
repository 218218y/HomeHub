begin;
do $$
declare
    h uuid := gen_random_uuid();
    o uuid := gen_random_uuid();
    a_user uuid := gen_random_uuid();
    b_user uuid := gen_random_uuid();
    c_user uuid := gen_random_uuid();
    a uuid := gen_random_uuid();
    b uuid := gen_random_uuid();
    c uuid := gen_random_uuid();
    b_engine text := gen_random_uuid()::text;
    c_engine text := gen_random_uuid()::text;
    device uuid := '00000000-0000-5000-8000-000000000019';
    job uuid := gen_random_uuid();
    cancelled_job uuid := gen_random_uuid();
    restore_job uuid := gen_random_uuid();
    unstarted_job uuid := gen_random_uuid();
    manual_request uuid := gen_random_uuid();
    stop_request uuid := gen_random_uuid();
    pause_request uuid := gen_random_uuid();
    boundary_pause uuid := gen_random_uuid();
    boundary_resume uuid := gen_random_uuid();
    envelope jsonb := jsonb_build_object('v',1,'keyId',repeat('A',43),'nonce',repeat('B',16),'tag',repeat('A',22),'ciphertext','abcd');
    snapshot jsonb := jsonb_set(envelope,'{ciphertext}','"efgh"');
    step jsonb;
    permit uuid;
    cleanup uuid;
    completion text := repeat('c',64);
begin
    insert into auth.users(id) values(o),(a_user),(b_user),(c_user);
    insert into homehub_private.homes(id) values(h);
    insert into homehub_private.principals(home_id,user_id,role) values
        (h,o,'owner'),(h,a_user,'node'),(h,b_user,'node'),(h,c_user,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
        (h,a,a_user,decode(repeat('0a',32),'hex'),clock_timestamp()),
        (h,b,b_user,decode(repeat('0b',32),'hex'),clock_timestamp()),
        (h,c,c_user,decode(repeat('0c',32),'hex'),clock_timestamp());
    set local role authenticated;
    perform test.actor(o::text,'aal2');
    perform public.homehub_dreame_history_bind(h,1,device,a,'controller');
    perform public.homehub_dreame_history_bind(h,1,device,b,'executor');
    perform public.homehub_dreame_history_bind(h,1,device,c,'executor');
    perform test.actor(a_user::text);
    step := public.homehub_dreame_claim_manual_control(h,1,device,manual_request);
    perform test.check(step->>'request'=manual_request::text,'a controller may directly control an idle device');
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,%L,null,null,1,%L,%L,null,null,null,null)',
        h,device,job,'prepare',envelope,b),'PT409');
    perform test.actor(c_user::text);
    step := public.homehub_dreame_claim_manual_control(h,1,device,gen_random_uuid());
    perform test.check(step is null,'another computer cannot acquire manual control during the lease');
    perform test.check(not public.homehub_dreame_finish_manual_control(h,1,device,manual_request),
        'a different computer cannot release a live command');
    perform test.actor(a_user::text);
    perform test.check(public.homehub_dreame_finish_manual_control(h,1,device,manual_request),
        'the acknowledged pause can close its own write window');
    step := public.homehub_dreame_claim_manual_control(h,1,device,stop_request);
    perform test.check(step->>'request'=stop_request::text,'a stop from the same PC gets its own permit immediately');
    perform test.check(not public.homehub_dreame_finish_manual_control(h,1,device,manual_request),
        'a late pause receipt cannot expire the stop permit');
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,%L,null,null,1,%L,%L,null,null,null,null)',
        h,device,job,'prepare',envelope,b),'PT409');
    perform test.check(public.homehub_dreame_finish_manual_control(h,1,device,stop_request),
        'the verified stop releases before the next plan');
    perform test.check(public.homehub_dreame_claim_manual_control(h,1,device,stop_request) is null,
        'the finished request cannot reopen its authorization');
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'prepare',null,null,1,envelope,b,null,null,null,null);
    step := public.homehub_dreame_claim_manual_control(h,1,device,gen_random_uuid());
    perform test.check(step is null,'manual commands cannot bypass a queued coordinated run');
    step := public.homehub_dreame_history_run_v2(h,1,device,job,'prepare',null,null,1,envelope,b,null,null,null,null);
    perform test.check(step->>'runId'=job::text and step->>'version'='1','enqueue retry preserves the exact run');
    perform test.denied(format('select public.homehub_dreame_history_run(%L,1,%L,%L,%L,null,null,1,%L,%L,null,null)',
        h,device,gen_random_uuid(),'prepare',envelope,b));
    perform test.actor(c_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,null,c_engine,null);
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,%L,1,1,null,null,null,null,null,%L,null)',
        h,device,job,'claim',c_engine),'40001');
    reset role;
    update homehub_private.dreame_lan_runs set created_at=clock_timestamp()-interval '5 seconds' where run_id=job;
    set local role authenticated;
    perform test.actor(c_user::text);
    step := public.homehub_dreame_history_run_v2(h,1,device,job,'claim',1,1,null,null,null,null,null,c_engine,null);
    perform test.check(step->>'owner'=c::text and step->>'stage'='0','available backup can acquire stage zero');
    perform test.actor(b_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,null,'presence',null,null,null,null,null,null,null,b_engine,null);
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,%L,2,2,null,null,null,null,null,%L,null)',
        h,device,job,'claim',b_engine),'40001');
    perform test.actor(c_user::text);
    perform test.denied(format('select public.homehub_dreame_history_run(%L,1,%L,%L,%L,2,2,null,null,null,null,null)',h,device,job,'begin'));
    step := public.homehub_dreame_history_run_v2(h,1,device,job,'begin',2,2,null,null,null,null,null,c_engine,null);
    permit := (step->>'permit')::uuid;
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,%L,2,3,null,null,null,%L,%L,%L,null)',
        h,device,job,'witness',permit,completion,c_engine),'40001');
    step := public.homehub_dreame_history_run_v2(h,1,device,job,'checkpoint',2,3,null,null,null,permit,null,c_engine,snapshot);
    perform test.check(step->'recovery'=snapshot and step->>'stage'='0','pre-write recovery envelope is durable');
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,%L,2,3,null,null,null,%L,null,%L,%L)',
        h,device,job,'checkpoint',permit,c_engine,envelope),'22023');
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'observe_completion',2,3,null,null,null,permit,completion,c_engine,null);
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,%L,2,3,null,null,null,null,%L,%L,null)',
        h,device,job,'confirm',completion,c_engine),'40001');
    reset role;
    update homehub_private.dreame_lan_runs set lease_until=clock_timestamp()-interval '1 second' where run_id=job;
    set local role authenticated;
    perform test.actor(b_user::text);
    step := public.homehub_dreame_history_run_v2(h,1,device,job,'claim',2,3,null,null,null,null,null,b_engine,null);
    perform test.check(step->>'state'='review' and step->'recovery'=snapshot
        and step->>'observedEnd'=completion and step->>'pendingHistory' is null,
        'successor has map recovery and observation but cannot advance before cleanup witness');
    perform test.actor(c_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,job,'late_witness',3,4,null,null,null,permit,completion,c_engine,null);
    perform test.actor(b_user::text);
    step := public.homehub_dreame_history_run_v2(h,1,device,job,'confirm',3,5,null,null,null,null,completion,b_engine,null);
    perform test.check(step->>'state'='complete' and step->>'stage'='1','exact read-backed stage witness permits completion');
    perform test.actor(a_user::text);
    step := public.homehub_dreame_history_run_v2(h,1,device,job,'prepare',null,null,1,envelope,b,null,null,null,null);
    perform test.check(step->>'state'='complete' and step->>'runId'=job::text,'enqueue retry after completion cannot create another run');

    perform public.homehub_dreame_history_run_v2(h,1,device,cancelled_job,'prepare',null,null,1,envelope,c,null,null,null,null);
    perform test.actor(c_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,cancelled_job,'claim',1,1,null,null,null,null,null,c_engine,null);
    step := public.homehub_dreame_history_run_v2(h,1,device,cancelled_job,'begin',2,2,null,null,null,null,null,c_engine,null);
    permit := (step->>'permit')::uuid;
    perform public.homehub_dreame_history_run_v2(h,1,device,cancelled_job,'checkpoint',2,3,null,null,null,permit,null,c_engine,snapshot);
    perform test.actor(a_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,cancelled_job,'cancel',2,3,null,null,null,null,null,null,null);
    perform test.actor(b_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,cancelled_job,'claim',2,4,null,null,null,null,null,b_engine,null);
    step := public.homehub_dreame_history_run_v2(h,1,device,cancelled_job,'cleanup',3,5,null,null,null,null,null,b_engine,null);
    perform test.check(step is null,'quiet window reports no cleanup permit');
    reset role;
    update homehub_private.dreame_stage_recovery set safe_after=clock_timestamp()-interval '1 second' where run_id=cancelled_job;
    set local role authenticated;
    perform test.actor(b_user::text);
    step := public.homehub_dreame_history_run_v2(h,1,device,cancelled_job,'cleanup',3,5,null,null,null,null,null,b_engine,null);
    cleanup := (step->>'cleanupPermit')::uuid;
    perform test.check(cleanup is not null and cleanup<>permit and step->>'state'='cancel_review',
        'backup receives a separate cleanup permit without a motion permit');
    step := public.homehub_dreame_history_run_v2(h,1,device,cancelled_job,'cleanup',3,5,null,null,null,null,null,b_engine,null);
    perform test.check(step is null,'a live cleanup permit prevents a duplicate write authorization');
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,%L,3,5,null,null,null,%L,null,%L,null)',
        h,device,cancelled_job,'cleanup_done',permit,b_engine),'40001');
    step := public.homehub_dreame_history_run_v2(h,1,device,cancelled_job,'cleanup_done',3,5,null,null,null,cleanup,null,b_engine,null);
    perform test.check(step->>'state'='cancelled' and step->>'stage'='0','cleanup from the successor completes cancellation without replay');

    perform test.actor(a_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,restore_job,'prepare',null,null,2,envelope,c,null,null,null,null);
    perform test.actor(c_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,restore_job,'claim',1,1,null,null,null,null,null,c_engine,null);
    step := public.homehub_dreame_history_run_v2(h,1,device,restore_job,'begin',2,2,null,null,null,null,null,c_engine,null);
    permit := (step->>'permit')::uuid;
    perform public.homehub_dreame_history_run_v2(h,1,device,restore_job,'checkpoint',2,3,null,null,null,permit,null,c_engine,snapshot);
    perform test.actor(a_user::text);
    step := public.homehub_dreame_running_control(h,1,device,pause_request,'enqueue','pause');
    perform test.check(step='"queued"'::jsonb,'controller queues pause during the shared stage');
    perform test.actor(b_user::text);
    step := public.homehub_dreame_running_control(h,1,device,null,'take',null);
    perform test.check(step is null,'the standby cannot send the current stage control');
    perform test.actor(c_user::text);
    step := public.homehub_dreame_running_control(h,1,device,null,'take',null);
    perform test.check(step->>'request'=pause_request::text and step->>'action'='pause' and step->>'epoch'='2',
        'the live owner receives the pause for exactly this stage');
    step := public.homehub_dreame_running_control(h,1,device,null,'take',null);
    perform test.check(step is null,'a command with a lost response cannot be delivered again');
    perform public.homehub_dreame_running_control(h,1,device,pause_request,'finish','verified');
    perform test.actor(a_user::text);
    step := public.homehub_dreame_running_control(h,1,device,pause_request,'enqueue','pause');
    perform test.check(step='"verified"'::jsonb,'the controller sees the executor receipt');
    perform test.actor(c_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,restore_job,'observe_completion',2,3,null,null,null,permit,completion,c_engine,null);
    reset role;
    update homehub_private.dreame_lan_runs set lease_until=clock_timestamp()-interval '1 second' where run_id=restore_job;
    update homehub_private.dreame_stage_recovery set safe_after=clock_timestamp()-interval '1 second' where run_id=restore_job;
    set local role authenticated;
    perform test.actor(b_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,restore_job,'claim',2,3,null,null,null,null,null,b_engine,null);
    step := public.homehub_dreame_history_run_v2(h,1,device,restore_job,'cleanup',3,4,null,null,null,null,repeat('d',64),b_engine,null);
    perform test.check(step is null,'unmatched completion gets no cleanup permit');
    step := public.homehub_dreame_history_run_v2(h,1,device,restore_job,'cleanup',3,4,null,null,null,null,completion,b_engine,null);
    cleanup := (step->>'cleanupPermit')::uuid;
    step := public.homehub_dreame_history_run_v2(h,1,device,restore_job,'cleanup_done',3,4,null,null,null,cleanup,completion,b_engine,null);
    perform test.check(step->>'state'='ready' and step->>'stage'='1' and step->>'lastHistory'=completion,
        'successor settles the verified completion after cleanup and can start the next stage');
    step := public.homehub_dreame_history_run_v2(h,1,device,restore_job,'read',null,null,null,null,null,null,'control-state-v1',null,null);
    perform test.check(step->'controlPaused'='true'::jsonb,'an accepted pause survives the change of owner and stage');
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,%L,3,5,null,null,null,null,null,%L,null)',
        h,device,restore_job,'begin',b_engine),'PT409');
    perform test.actor(a_user::text);
    step := public.homehub_dreame_running_control(h,1,device,boundary_pause,'enqueue','pause');
    perform test.check(step='"verified"'::jsonb,'a controller can pause at a stage boundary with no physical command');
    perform test.actor(c_user::text);
    step := public.homehub_dreame_running_control(h,1,device,boundary_resume,'enqueue','resume');
    perform test.check(step='"verified"'::jsonb,'a different computer can resume the same held run');
    step := public.homehub_dreame_history_run_v2(h,1,device,restore_job,'read',null,null,null,null,null,null,'control-state-v1',null,null);
    perform test.check(step->'controlPaused'='false'::jsonb,'the hold is cleared for all readers');
    step := public.homehub_dreame_history_run_v2(h,1,device,restore_job,'read',null,null,null,null,null,null,null,null,null);
    perform test.check(not (step ? 'controlPaused'),'old readers keep the same response shape');
    perform test.actor(b_user::text);
    perform test.denied(format('select public.homehub_dreame_requeue_unstarted(%L,1,%L,%L,3,4,%L)',
        h,device,restore_job,b_engine),'40001');
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,%L,3,5,null,null,null,null,null,%L,null)',
        h,device,restore_job,'release',b_engine),'40001');
    reset role;
    update homehub_private.dreame_executor_readiness set ready_since=clock_timestamp()-interval '21 seconds' where node_id=c;
    set local role authenticated;
    perform test.actor(b_user::text);
    step := public.homehub_dreame_history_run_v2(h,1,device,restore_job,'release',3,5,null,null,null,null,null,b_engine,null);
    perform test.check(step->>'state'='ready' and step->>'stage'='1' and step->>'version'='6',
        'a stable preferred computer can take over at the verified boundary without advancing the stage');
    perform test.denied(format('select public.homehub_dreame_history_run_v2(%L,1,%L,%L,%L,3,5,null,null,null,null,null,%L,null)',
        h,device,restore_job,'begin',b_engine),'40001');
    perform test.actor(c_user::text);
    step := public.homehub_dreame_history_run_v2(h,1,device,restore_job,'claim',3,6,null,null,null,null,null,c_engine,null);
    perform test.check(step->>'owner'=c::text and step->>'stage'='1' and step->>'epoch'='4',
        'the preferred computer takes a new fence for the same next stage');
    perform test.actor(a_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,restore_job,'cancel',4,7,null,null,null,null,null,null,null);
    perform public.homehub_dreame_history_run_v2(h,1,device,unstarted_job,'prepare',null,null,2,envelope,c,null,null,null,null);
    perform test.actor(c_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,unstarted_job,'claim',1,1,null,null,null,null,null,c_engine,null);
    step := public.homehub_dreame_history_run_v2(h,1,device,unstarted_job,'begin',2,2,null,null,null,null,null,c_engine,null);
    permit := (step->>'permit')::uuid;
    reset role;
    update homehub_private.dreame_lan_runs set lease_until=clock_timestamp()-interval '1 second' where run_id=unstarted_job;
    set local role authenticated;
    perform test.actor(b_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,unstarted_job,'claim',2,3,null,null,null,null,null,b_engine,null);
    step := public.homehub_dreame_requeue_unstarted(h,1,device,unstarted_job,3,4,b_engine);
    perform test.check(step->>'state'='ready' and step->>'stage'='0' and step->>'dispatcher' is null,
        'an attempt without a durable checkpoint can requeue without advancing');
    step := public.homehub_dreame_history_run_v2(h,1,device,unstarted_job,'begin',3,5,null,null,null,null,null,b_engine,null);
    perform test.check(step->>'permit' <> permit::text,'the replacement receives a different permit');
    permit := (step->>'permit')::uuid;
    perform public.homehub_dreame_history_run_v2(h,1,device,unstarted_job,'checkpoint',3,6,null,null,null,
        (step->>'permit')::uuid,null,b_engine,snapshot);
    reset role;
    update homehub_private.dreame_lan_runs set lease_until=clock_timestamp()-interval '1 second' where run_id=unstarted_job;
    set local role authenticated;
    perform test.actor(c_user::text);
    perform public.homehub_dreame_history_run_v2(h,1,device,unstarted_job,'claim',3,6,null,null,null,null,null,c_engine,null);
    perform test.denied(format('select public.homehub_dreame_requeue_unstarted(%L,1,%L,%L,4,7,%L)',
        h,device,unstarted_job,c_engine),'40001');
    perform test.denied(format('select public.homehub_dreame_observe_late_completion(%L,1,%L,%L,4,7,%L,%L)',
        h,device,unstarted_job,permit,completion));
    perform test.actor(b_user::text);
    step := public.homehub_dreame_observe_late_completion(h,1,device,unstarted_job,4,7,permit,completion);
    perform test.check(step->>'state'='review' and step->>'stage'='0' and step->>'observedEnd'=completion,
        'the original dispatcher can supply durable completion after an outage without advancing');

    perform test.actor(o::text);
    perform test.denied(format('select public.homehub_dreame_set_executor_priority(%L,1,%L,array[%L,%L]::uuid[])',h,device,b,c));
    perform test.actor(o::text,'aal2');
    perform public.homehub_dreame_set_executor_priority(h,1,device,array[b,c]);
    reset role;
    perform test.check(homehub_private.dreame_ready_executor(h,device,c,clock_timestamp())=b,
        'the always-on executor has priority when both machines are ready');
    update homehub_private.dreame_executor_readiness set observed_at=clock_timestamp()-interval '1 minute' where node_id=b;
    perform test.check(homehub_private.dreame_ready_executor(h,device,b,clock_timestamp())=c,
        'the standby takes over when the preferred machine is offline');
    update homehub_private.dreame_executor_readiness set observed_at=clock_timestamp()-interval '1 minute' where node_id=c;
    perform test.check(homehub_private.dreame_ready_executor(h,device,b,clock_timestamp()) is null,
        'all machines offline provides no dispatch candidate');
    update homehub_private.dreame_executor_readiness set observed_at=clock_timestamp() where node_id=c;
    perform test.check(homehub_private.dreame_ready_executor(h,device,b,clock_timestamp())=c,
        'the first eligible machine returning from an outage can claim');
end;
$$;
rollback;
