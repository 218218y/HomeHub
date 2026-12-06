begin;
do $$
declare
    h uuid := gen_random_uuid();
    manager uuid := gen_random_uuid();
    a uuid := gen_random_uuid();
    b uuid := gen_random_uuid();
    node_a uuid := gen_random_uuid();
    node_b uuid := gen_random_uuid();
    light uuid := gen_random_uuid();
    schedule_id uuid := gen_random_uuid();
    profile_id uuid := gen_random_uuid();
    due timestamptz := clock_timestamp() - interval '1 second';
    rule jsonb;
    profile jsonb := '{"name":"Evening","action":{"main_power":true,"main_brightness":20},"icon":"moon","favorite":false}';
    old_claim jsonb;
    new_claim jsonb;
begin
    insert into auth.users(id) values (manager),(a),(b);
    insert into homehub_private.homes(id) values (h);
    insert into homehub_private.principals(home_id,user_id,role) values (h,manager,'owner'),(h,a,'node'),(h,b,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at)
        values (h,node_a,a,decode(repeat('29',32),'hex'),clock_timestamp()),(h,node_b,b,decode(repeat('34',32),'hex'),clock_timestamp());
    perform test.actor(manager::text,'aal2');
    perform public.homehub_catalog_mutate(h,1,gen_random_uuid(),light,0,'{"adapter":"lighting","vendorRef":"0x23","name":"Light","room":""}');
    rule := jsonb_build_object('name','Evening','devices',jsonb_build_array(light),'cadence','once','days','[]'::jsonb,
        'time',null,'end',null,'at',to_char(due at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'action',null,'profile',profile_id,'enabled',true,'pausedUntil',null,'skipUtc',null);
    perform public.homehub_definitions_mutate(h,1,'lighting',gen_random_uuid(),0,
        jsonb_build_array(jsonb_build_object('id',schedule_id,'kind','schedule','value',rule),
                          jsonb_build_object('id',profile_id,'kind','profile','value',profile)));
    perform test.actor(a::text);
    perform test.check(homehub_private.lab_claim_planned(h,1,node_a,'lighting',schedule_id,light,due,'end',1) is null,
        'client cannot claim the wrong occurrence edge');
    old_claim := homehub_private.lab_claim_planned(h,1,node_a,'lighting',schedule_id,light,due,'start',1);
    perform test.check(old_claim->'candidate'->'action'->'main_brightness' = '20','canonical action frozen at claim');
    perform test.actor(b::text);
    perform test.check(homehub_private.lab_claim_planned(h,1,node_b,'lighting',schedule_id,light,due,'start',1) is null,
        'same occurrence cannot be held by two nodes');

    perform test.actor(manager::text,'aal2');
    perform public.homehub_definitions_mutate(h,1,'lighting',gen_random_uuid(),1,
        jsonb_build_array(jsonb_build_object('id',profile_id,'kind','profile','value',profile || '{"action":{"main_power":true,"main_brightness":40}}')));
    perform test.actor(a::text);
    perform test.check(not homehub_private.lab_begin_dispatch(h,1,node_a,(old_claim->>'id')::uuid,
        (old_claim->>'claimRevision')::uuid,(old_claim->>'token')::uuid),'edit invalidates begin before takeover');
    perform test.actor(b::text);
    new_claim := homehub_private.lab_claim_planned(h,1,node_b,'lighting',schedule_id,light,due,'start',1);
    perform test.check(new_claim->>'id' = old_claim->>'id' and new_claim->>'claimRevision' <> old_claim->>'claimRevision'
        and new_claim->'candidate'->'profileRevision' = '2' and new_claim->'candidate'->'action'->'main_brightness' = '40',
        'pre-dispatch takeover keeps one occurrence and uses the new profile');
    perform test.check(homehub_private.lab_begin_dispatch(h,1,node_b,(new_claim->>'id')::uuid,
        (new_claim->>'claimRevision')::uuid,(new_claim->>'token')::uuid),'current claim can start mock dispatch');
    perform test.actor(manager::text,'aal2');
    perform public.homehub_definitions_mutate(h,1,'lighting',gen_random_uuid(),2,
        jsonb_build_array(jsonb_build_object('id',schedule_id,'kind','schedule','value',rule || '{"name":"Changed after begin"}')));
    perform test.actor(a::text);
    perform test.check(homehub_private.lab_claim_planned(h,1,node_a,'lighting',schedule_id,light,due,'start',3) is null,
        'schedule edit after start does not cause replay');
    perform test.check((select planned_candidate from homehub_private.lab_executions where home_id=h and id=(new_claim->>'id')::uuid)
        = new_claim->'candidate','the dispatched action snapshot remains immutable');
end;
$$;
set local role authenticated;
select test.denied($s$select homehub_private.lab_claim_planned(null,1,null,'lighting',null,null,clock_timestamp(),'start',1)$s$);
rollback;
