begin;
do $$
declare
    home uuid := gen_random_uuid();
    actor_a uuid := gen_random_uuid();
    actor_b uuid := gen_random_uuid();
    node_a uuid := gen_random_uuid();
    node_b uuid := gen_random_uuid();
    device uuid := gen_random_uuid();
    schedule_id uuid := gen_random_uuid();
    revision uuid := gen_random_uuid();
    old_claim uuid;
    new_claim uuid;
    job uuid;
    next_job uuid;
    late_start uuid;
    late_stop uuid;
    due timestamptz := clock_timestamp();
begin
    insert into auth.users(id) values (actor_a), (actor_b);
    insert into homehub_private.homes(id) values (home);
    insert into homehub_private.principals(home_id,user_id,role) values (home,actor_a,'node'),(home,actor_b,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at)
        values (home,node_a,actor_a,decode(repeat('0a',32),'hex'),due),(home,node_b,actor_b,decode(repeat('0b',32),'hex'),due);
    insert into homehub_private.catalog_devices(home_id,id,revision,adapter,vendor_ref,label,room)
        values (home,device,1,'lighting','0x123','Mock lamp','');
    insert into homehub_private.lab_executions(home_id,schedule_id,occurrence_utc,device_id,edge,definition_revision,mock_power)
        values (home,schedule_id,due,device,'start',revision,true) returning id into job;
    perform test.denied(format('insert into homehub_private.lab_executions(home_id,schedule_id,occurrence_utc,device_id,edge,definition_revision,mock_power)
        values (%L,%L,%L,%L,%L,%L,true)',home,schedule_id,due,device,'start',gen_random_uuid()),'23505');

    perform test.actor(actor_a::text);
    perform test.check(homehub_private.lab_claim(home,1,node_a,job,gen_random_uuid()) is null,'wrong definition revision');
    old_claim := homehub_private.lab_claim(home,1,node_a,job,revision);
    perform test.check(old_claim is not null,'claim before dispatch');
    perform test.actor(actor_b::text);
    perform test.check(homehub_private.lab_claim(home,1,node_b,job,revision) is null,'overlapping claim is blocked');
    perform test.denied(format('select homehub_private.lab_begin_dispatch(%L,1,%L,%L,%L,%L)',home,node_a,job,revision,old_claim));
    update homehub_private.lab_executions set claim_expires_at=clock_timestamp() - interval '1 second' where home_id=home and id=job;
    new_claim := homehub_private.lab_claim(home,1,node_b,job,revision);
    perform test.check(new_claim is not null and new_claim <> old_claim,'pre-dispatch expiry permits a fresh token');
    perform test.actor(actor_a::text);
    perform test.check(not homehub_private.lab_begin_dispatch(home,1,node_a,job,revision,old_claim),'stale claim is rejected');
    perform test.actor(actor_b::text);
    perform test.check(homehub_private.lab_begin_dispatch(home,1,node_b,job,revision,new_claim),'durable dispatch starts');
    perform test.check(not homehub_private.lab_begin_dispatch(home,1,node_b,job,revision,new_claim),'lost dispatch response does not give permission again');
    perform test.actor(actor_a::text);
    perform test.check(homehub_private.lab_claim(home,1,node_a,job,revision) is null,'dispatch has no automatic takeover');
    perform test.actor(actor_b::text);
    perform test.check(homehub_private.lab_finish_dispatch(home,1,node_b,job,new_claim,'verified'),'mock readback recorded');
    perform test.check(homehub_private.lab_finish_dispatch(home,1,node_b,job,new_claim,'verified'),'readback acknowledgment is idempotent');
    perform test.check(not homehub_private.lab_finish_dispatch(home,1,node_b,job,new_claim,'unknown'),'committed readback cannot change');

    insert into homehub_private.lab_executions(home_id,schedule_id,occurrence_utc,device_id,edge,definition_revision,mock_power)
        values (home,schedule_id,due - interval '14 seconds',device,'start',revision,true) returning id into late_start;
    perform test.check(homehub_private.lab_claim(home,1,node_b,late_start,revision) is null,'unadmitted start is too late');
    perform test.check((select state from homehub_private.lab_executions where home_id=home and id=late_start) = 'missed','late claim has explicit result');
    insert into homehub_private.lab_executions(home_id,schedule_id,occurrence_utc,device_id,edge,definition_revision,mock_power)
        values (home,schedule_id,due - interval '40 seconds',device,'end',revision,false) returning id into late_stop;
    new_claim := homehub_private.lab_claim(home,1,node_b,late_stop,revision);
    perform test.check(new_claim is not null,'mock shutdown has longer admission window');
    perform test.check(homehub_private.lab_begin_dispatch(home,1,node_b,late_stop,revision,new_claim),'mock shutdown dispatch begins');

    -- Move only the synthetic occurrence time to simulate loss of the last reply and the deadline passing.
    update homehub_private.lab_executions set occurrence_utc=due - interval '56 seconds' where home_id=home and id=late_stop;
    insert into homehub_private.lab_executions(home_id,schedule_id,occurrence_utc,device_id,edge,definition_revision,mock_power)
        values (home,gen_random_uuid(),due,device,'start',revision,true) returning id into next_job;
    update homehub_private.nodes set revoked_at=clock_timestamp() where home_id=home and node_id=node_b;
    perform test.denied(format('select homehub_private.lab_finish_dispatch(%L,1,%L,%L,%L,%L)',home,node_b,late_stop,new_claim,'verified'));
    perform test.actor(actor_a::text);
    perform test.check(homehub_private.lab_claim(home,1,node_a,next_job,revision) is null,'uncertain dispatch blocks a different occurrence on the same device');
    perform test.check((select state from homehub_private.lab_executions where home_id=home and id=late_stop) = 'unknown','lost reply does not look verified');
end;
$$;

set local role authenticated;
select test.denied($s$select * from homehub_private.lab_executions$s$);
select test.denied($s$select homehub_private.lab_claim(null,1,null,null,null)$s$);
select test.denied($s$select homehub_private.lab_begin_dispatch(null,1,null,null,null,null)$s$);
select test.denied($s$select homehub_private.lab_finish_dispatch(null,1,null,null,null,'verified')$s$);
rollback;
