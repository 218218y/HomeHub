begin;
do $$
declare
    h uuid:=gen_random_uuid();
    a uuid:=gen_random_uuid();
    b uuid:=gen_random_uuid();
    id uuid:=gen_random_uuid();
    mutation uuid:=gen_random_uuid();
    stamp timestamptz:=clock_timestamp()-interval '1 second';
    rule jsonb;
    accepted jsonb;
    revision bigint;
begin
    insert into homehub_private.homes(id) values(h);
    insert into auth.users(id) values(a),(b);
    insert into homehub_private.principals(home_id,user_id,role) values(h,a,'node'),(h,b,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
        (h,gen_random_uuid(),a,decode(repeat('03',32),'hex'),clock_timestamp()),
        (h,gen_random_uuid(),b,decode(repeat('04',32),'hex'),clock_timestamp());
    set local role authenticated;
    perform test.actor(a::text);
    rule:=jsonb_build_object('name','Fixture','devices',jsonb_build_array('0x1234'),'cadence','once',
        'days','[]'::jsonb,'time',null,'end',null,'at',to_char(stamp at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'action','{"main_power":true}'::jsonb,'profile',null,'enabled',true,'pausedUntil',null,'skipUtc',null);
    accepted:=public.homehub_household_schedule_mutate(h,1,'lighting',id,rule,0,mutation,null);
    perform test.check(accepted->>'conflict'='false' and accepted->'row'->'value'=rule,'new schedule published');
    perform test.check(public.homehub_household_schedule_mutate(h,1,'lighting',id,rule,0,mutation,null)=accepted,'idempotent edit');
    revision:=(public.homehub_household_schedule_read(h,1,'lighting')->>'revision')::bigint;
    perform test.actor(b::text);
    perform test.check(public.homehub_household_schedule_read(h,1,'lighting')->'items'->id::text->'value'=rule,'second computer reads schedule');
    perform test.check(public.homehub_household_schedule_mutate(h,1,'lighting',id,rule||'{"enabled":false}',0,gen_random_uuid(),null)->>'conflict'='true','stale edit rejected');
    perform test.check(public.homehub_household_schedule_claim(h,1,'lighting','0x1234',revision,extract(epoch from stamp)::double precision,'{"main_power":false}') is null,'wrong action rejected');
    accepted:=public.homehub_household_schedule_claim(h,1,'lighting','0x1234',revision,extract(epoch from stamp)::double precision,'{"main_power":true}');
    perform test.check(accepted->>'permit' is not null,'one computer admitted');
    perform test.actor(a::text);
    perform test.check(public.homehub_household_schedule_claim(h,1,'lighting','0x1234',revision,extract(epoch from stamp)::double precision,'{"main_power":true}') is null,'no duplicate admission');
    perform test.actor(b::text);
    perform public.homehub_household_schedule_finish(h,1,(accepted->>'permit')::uuid,'verified');
    rule:=rule||'{"devices":["aabbccddeeff"],"action":{"power":0},"enabled":false}';
    accepted:=public.homehub_household_schedule_mutate(h,1,'climate',gen_random_uuid(),rule,0,gen_random_uuid(),null);
    perform test.check(accepted->'row'->'value'=rule,'climate schedule published independently');
    id:=gen_random_uuid();
    rule:=rule||'{"action":{"power":1,"mode":4,"temperature":26,"fan":3,"vertical":9,"horizontal":4,"quiet":2,"sleep":1},"enabled":true}';
    accepted:=public.homehub_household_schedule_mutate(h,1,'climate',id,rule,0,gen_random_uuid(),null);
    perform test.check(accepted->'row'->'value'=rule,'complete climate settings published');
    revision:=(public.homehub_household_schedule_read(h,1,'climate')->>'revision')::bigint;
    perform test.actor(a::text);
    perform test.check(public.homehub_household_schedule_read(h,1,'climate')->'items'->id::text->'value'=rule,'another computer sees identical climate settings');
    perform test.check(public.homehub_household_schedule_claim(h,1,'climate','aabbccddeeff',revision,extract(epoch from stamp)::double precision,'{"power":1}') is null,'power-only substitute is rejected');
    accepted:=public.homehub_household_schedule_claim(h,1,'climate','aabbccddeeff',revision,extract(epoch from stamp)::double precision,rule->'action');
    perform test.check(accepted->>'permit' is not null,'complete climate action admitted once');
    perform test.actor(b::text);
    perform test.check(public.homehub_household_schedule_claim(h,1,'climate','aabbccddeeff',revision,extract(epoch from stamp)::double precision,rule->'action') is null,'duplicate climate execution rejected');
    perform test.actor(a::text);
    perform public.homehub_household_schedule_finish(h,1,(accepted->>'permit')::uuid,'unreachable');
    perform public.homehub_household_schedule_finish(h,1,(accepted->>'permit')::uuid,'verified');
    perform test.actor(b::text);
    accepted:=public.homehub_household_schedule_results(h,1,extract(epoch from stamp)::double precision-3600);
    perform test.check((select jsonb_object_agg(run->>'adapter',jsonb_build_array(run->'device',run->'outcome')) from jsonb_array_elements(accepted) run)
        ='{"climate":["aabbccddeeff","unreachable"],"lighting":["0x1234","verified"]}','every computer reads what the others did');
    perform test.check((accepted->0->>'at')::bigint=floor(extract(epoch from date_trunc('minute',stamp))*1000),'the minute of the schedule');
    perform test.check(public.homehub_household_schedule_results(h,1,extract(epoch from stamp)::double precision+3600)='[]','only what was asked for');
    perform test.check(not has_function_privilege('anon','public.homehub_household_schedule_read(uuid,integer,text)','execute')
        and not has_function_privilege('anon','public.homehub_household_schedule_results(uuid,integer,double precision)','execute'),'anon denied');
end;
$$;
rollback;
