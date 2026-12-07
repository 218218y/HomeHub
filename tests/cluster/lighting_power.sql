begin;
do $$
declare
    home uuid := gen_random_uuid();
    manager uuid := gen_random_uuid();
    other_user uuid := gen_random_uuid();
    peer_user uuid := gen_random_uuid();
    device uuid := gen_random_uuid();
    node uuid := gen_random_uuid();
    peer uuid := gen_random_uuid();
    schedule uuid := gen_random_uuid();
    contender uuid := gen_random_uuid();
    code uuid := gen_random_uuid();
    peer_code uuid := gen_random_uuid();
    stamp timestamptz;
    document jsonb;
    claim jsonb;
    recovered jsonb;
    result jsonb;
begin
    insert into auth.users(id) values (manager),(other_user),(peer_user);
    insert into homehub_private.homes(id) values (home);
    insert into homehub_private.principals(home_id,user_id,role)
        values (home,manager,'owner'),(home,other_user,'node'),(home,peer_user,'node');
    set local role anon;
    perform test.denied(format('select public.homehub_lighting_power_plan_claim(%L,1,%L,2,%L,%L,1,1,true)',home,node,device,stamp));
    set local role authenticated;
    perform test.actor(other_user::text);
    perform public.homehub_request_pairing(home,1,node,repeat('12',32),code);
    perform test.denied(format('select public.homehub_lighting_power_plan_claim(%L,1,%L,2,%L,%L,1,1,true)',home,node,device,stamp));
    perform test.actor(peer_user::text);
    perform public.homehub_request_pairing(home,1,peer,repeat('34',32),peer_code);
    perform test.actor(manager::text,'aal2');
    perform public.homehub_approve_node(home,1,node,repeat('12',32),code);
    perform public.homehub_approve_node(home,1,peer,repeat('34',32),peer_code);
    perform public.homehub_catalog_mutate(home,1,gen_random_uuid(),device,0,
        '{"adapter":"lighting","vendorRef":"0x23","name":"Fixture","room":""}');
    stamp := clock_timestamp();
    document := jsonb_build_object('name','Fixture','devices',jsonb_build_array(device),'cadence','once','days','[]'::jsonb,
        'time',null,'end',null,'at',to_char(stamp at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'profile',null,'action','{"main_power":true}'::jsonb,'enabled',true,'pausedUntil',null,'skipUtc',null);
    perform public.homehub_definitions_mutate(home,1,'lighting',gen_random_uuid(),0,jsonb_build_array(
        jsonb_build_object('id',schedule,'kind','schedule','value',document)));
    perform test.actor(manager::text);
    perform test.denied(format('select public.homehub_lighting_power_binding(%L,1,%L,%L,1)',home,node,device));
    perform test.denied(format('select public.homehub_lighting_executor_order(%L,1,null)',home));
    perform test.actor(other_user::text);
    perform test.denied(format('select public.homehub_lighting_power_binding(%L,1,%L,%L,1)',home,node,device));
    perform test.check(public.homehub_lighting_power_plan_claim(home,1,node,2,device,stamp,1,1,true) is null,'unbound node cannot claim');
    perform test.check(public.homehub_lighting_power_plan_readiness(home,1,node,2,device,1)='unapproved','unbound device is not ready');
    perform test.actor(manager::text,'aal2');
    perform public.homehub_lighting_power_binding(home,1,node,device,1);
    perform public.homehub_lighting_power_binding(home,1,peer,device,1);
    perform test.check(public.homehub_lighting_executor_order(home,1,null)='[]'::jsonb,'equal eligibility by default');
    perform test.check(public.homehub_lighting_executor_order(home,1,array[node,peer])=to_jsonb(array[node,peer]),
        'MFA owner stores a complete preferred order');
    perform test.actor(peer_user::text);
    perform test.denied(format('select public.homehub_lighting_power_report_ready(%L,1,%L,2,%L,1)',home,node,device));
    perform test.actor(other_user::text);
    perform test.check(public.homehub_lighting_power_report_ready(home,1,node,2,device,1)='ready',
        'an approved executor can publish readiness for its own binding');
    perform test.actor(peer_user::text);
    perform test.check(public.homehub_lighting_power_plan_claim(home,1,peer,2,device,stamp,1,1,true) is null,
        'a fresh preferred peer receives the first opportunity to claim');
    perform test.actor(other_user::text);
    perform test.check(public.homehub_lighting_power_plan_readiness(home,1,node,2,device,1)='ready'
        and public.homehub_lighting_power_plan_readiness(home,1,node,2,device,2)='unapproved',
        'readiness applies only to the approved device revision');
    perform test.denied(format('select public.homehub_lighting_power_claim(%L,1,%L,1,%L)',home,node,device));
    perform test.denied(format('select public.homehub_lighting_power_pilot_claim(%L,1,%L,1,%L)',home,node,device));
    perform test.denied(format('select public.homehub_lighting_power_plan_claim(%L,1,%L,1,%L,%L,1,1,true)',home,node,device,stamp));
    perform test.check(public.homehub_lighting_power_plan_claim(home,1,node,2,device,stamp,2,1,true) is null
        and public.homehub_lighting_power_plan_claim(home,1,node,2,device,stamp,1,2,true) is null
        and public.homehub_lighting_power_plan_claim(home,1,node,2,device,stamp+interval '1 microsecond',1,1,true) is null
        and public.homehub_lighting_power_plan_claim(home,1,node,2,device,stamp,1,1,false) is null,
        'stale catalog or definition revisions, distinct occurrences and changed actions cannot claim');
    claim := public.homehub_lighting_power_plan_claim(home,1,node,2,device,stamp,1,1,true);
    perform test.check(claim->'power'='true' and claim->>'vendorRef'='0x23','database selects the due action without a client action');
    perform test.check((claim->>'occurrenceUtc')::timestamptz=stamp,'the executor records the database-selected occurrence timestamp');
    perform test.actor(peer_user::text);
    perform test.check(public.homehub_lighting_power_plan_claim(home,1,peer,2,device,stamp,1,1,true) is null,'a simultaneous peer cannot claim');
    perform test.actor(manager::text,'aal2');
    perform public.homehub_lighting_executor_order(home,1,array[]::uuid[]);
    perform public.homehub_definitions_mutate(home,1,'lighting',gen_random_uuid(),1,jsonb_build_array(
        jsonb_build_object('id',contender,'kind','schedule','value',jsonb_set(document,'{action}','{"main_power":false}'))));
    perform test.actor(other_user::text);
    perform test.check(public.homehub_lighting_power_begin(home,1,node,1,(claim->>'id')::uuid,(claim->>'token')::uuid) is null,
        'a conflicting edit before begin cancels stale authority');

    reset role;
    update homehub_private.lighting_power_executions set claim_deadline=clock_timestamp()-interval '1 second'
        where home_id=home and id=(claim->>'id')::uuid;
    set local role authenticated;
    perform test.actor(peer_user::text);
    perform test.check(public.homehub_lighting_power_plan_claim(home,1,peer,2,device,stamp,1,2,true) is null,'conflicts remain blocked after a lease expires');
    perform test.actor(manager::text,'aal2');
    perform public.homehub_definitions_mutate(home,1,'lighting',gen_random_uuid(),2,jsonb_build_array(
        jsonb_build_object('id',contender,'kind','schedule','value',document)));
    perform test.actor(peer_user::text);
    recovered := public.homehub_lighting_power_plan_claim(home,1,peer,2,device,stamp,1,3,true);
    perform test.check(recovered->>'id'=claim->>'id' and recovered->>'token'<>claim->>'token','compatible rows share one operation with a new token');
    perform test.actor(other_user::text);
    perform test.check(public.homehub_lighting_power_begin(home,1,node,1,(claim->>'id')::uuid,(claim->>'token')::uuid) is null,
        'the replaced worker cannot begin');
    perform test.actor(peer_user::text);
    result := public.homehub_lighting_power_begin(home,1,peer,1,(recovered->>'id')::uuid,(recovered->>'token')::uuid);
    perform test.check((result->>'budgetMs')::int between 1 and 1000,'the current claim has one short send budget');
    perform test.check(public.homehub_lighting_power_begin(home,1,peer,1,(recovered->>'id')::uuid,(recovered->>'token')::uuid) is null,
        'the same token cannot obtain another permit');
    perform test.check(public.homehub_lighting_power_finish(home,1,peer,1,(recovered->>'id')::uuid,(recovered->>'token')::uuid,null)='unknown',
        'ambiguous readback remains reserved');
    perform test.check(public.homehub_lighting_power_finish(home,1,peer,1,(recovered->>'id')::uuid,(recovered->>'token')::uuid,true)='unknown',
        'an ordinary finish retry cannot replace the first receipt');
    perform test.check(public.homehub_lighting_power_plan_claim(home,1,peer,2,device,stamp,1,3,true) is null,'an ambiguous write cannot be replayed');
    perform test.check(public.homehub_lighting_power_plan_readiness(home,1,peer,2,device,1)='uncertain','readiness marks an ambiguous result');
    perform test.denied(format('select public.homehub_lighting_power_review_queue(%L,1)',home));
    perform test.denied(format('select public.homehub_lighting_power_review(%L,1,%L,true)',home,recovered->>'id'));
    perform test.actor(manager::text);
    perform test.denied(format('select public.homehub_lighting_power_review_queue(%L,1)',home));
    perform test.actor(manager::text,'aal2');
    perform test.check(public.homehub_lighting_power_review_queue(home,1)='[]'::jsonb,'a late receipt may still arrive');
    perform test.check(public.homehub_lighting_power_review(home,1,(recovered->>'id')::uuid,false) is null,
        'the owner cannot clear a live receipt window');

    reset role;
    update homehub_private.lighting_power_executions set send_deadline=clock_timestamp()-interval '11 seconds'
        where home_id=home and id=(recovered->>'id')::uuid;
    set local role authenticated;
    perform test.actor(manager::text,'aal2');
    result := public.homehub_lighting_power_review_queue(home,1)->0;
    perform test.check(result->>'id'=recovered->>'id' and result->'expectedPower'='true'
        and result->'receiptPower'='null','the queue shows the intended state and original receipt');
    result := public.homehub_lighting_power_review(home,1,(recovered->>'id')::uuid,false);
    perform test.check(result->>'state'='reviewed' and result->'observedPower'='false',
        'owner review records the observation without declaring the command successful');
    perform test.check(public.homehub_lighting_power_review(home,1,(recovered->>'id')::uuid,false)=result
        and public.homehub_lighting_power_review(home,1,(recovered->>'id')::uuid,true) is null,
        'review retry is idempotent and cannot change the observation');
    perform test.check(public.homehub_lighting_power_review_queue(home,1)='[]'::jsonb,'review leaves the queue');
    perform test.actor(peer_user::text);
    perform test.check(public.homehub_lighting_power_plan_readiness(home,1,peer,2,device,1)='ready','owner review restores readiness');
    perform test.check(public.homehub_lighting_power_finish(home,1,peer,1,(recovered->>'id')::uuid,(recovered->>'token')::uuid,true) is null
        and public.homehub_lighting_power_plan_claim(home,1,peer,2,device,stamp,1,3,true) is null,'neither late finish nor repeat claim reopens the reviewed occurrence');
    perform test.actor(manager::text,'aal2');
    perform public.homehub_catalog_mutate(home,1,gen_random_uuid(),device,1,
        '{"adapter":"lighting","vendorRef":"0x23","name":"Renamed fixture","room":"Living room"}');
    perform test.actor(peer_user::text);
    perform test.check(public.homehub_lighting_power_plan_readiness(home,1,peer,2,device,1)='unapproved'
        and public.homehub_lighting_power_plan_readiness(home,1,peer,2,device,2)='ready',
        'renaming an immutable device carries approval to its new revision');
    perform test.actor(manager::text,'aal2');
    perform public.homehub_definitions_mutate(home,1,'lighting',gen_random_uuid(),3,jsonb_build_array(
        jsonb_build_object('id',schedule,'kind','schedule','value',null),
        jsonb_build_object('id',contender,'kind','schedule','value',null)));
    perform public.homehub_catalog_mutate(home,1,gen_random_uuid(),device,2,null);
    perform test.actor(peer_user::text);
    perform test.check(public.homehub_lighting_power_plan_readiness(home,1,peer,2,device,3)='unapproved',
        'deleting the device never carries binding approval forward');
    perform test.actor(manager::text,'aal2');
    perform public.homehub_revoke_node(home,1,peer);
    perform test.actor(peer_user::text);
    perform test.denied(format('select public.homehub_lighting_power_plan_claim(%L,1,%L,2,%L,%L,1,3,true)',home,peer,device,stamp));
end;
$$;
rollback;
