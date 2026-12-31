begin;
do $$
declare
    h uuid := gen_random_uuid();
    other_home uuid := gen_random_uuid();
    actor_a uuid := gen_random_uuid();
    actor_b uuid := gen_random_uuid();
    node_a uuid := gen_random_uuid();
    node_b uuid := gen_random_uuid();
    schedule uuid := gen_random_uuid();
    mutation uuid := gen_random_uuid();
    next_minute integer := (extract(hour from clock_timestamp() at time zone 'Asia/Jerusalem')::integer*60
        + extract(minute from clock_timestamp() at time zone 'Asia/Jerusalem')::integer+60)%1440;
    v jsonb := jsonb_build_object('device','12345678','model','zhimi.airp.mb5','name','Morning',
        'minute',next_minute,'days',127,'power',true,'enabled',true);
    result jsonb;
    occurrence timestamptz := (timestamp '2026-12-20 00:00:00' + make_interval(mins=>next_minute,secs=>1)) at time zone 'Asia/Jerusalem';
    permit uuid;
    extended_id uuid := gen_random_uuid();
    rich jsonb := v || '{"settings":{"mode":2,"field":"favoriteLevel","value":7}}'::jsonb;
begin
    insert into homehub_private.homes(id) values(h),(other_home);
    insert into auth.users(id) values(actor_a),(actor_b);
    insert into homehub_private.principals(home_id,user_id,role) values(h,actor_a,'node'),(h,actor_b,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
      (h,node_a,actor_a,decode(repeat('03',32),'hex'),clock_timestamp()),
      (h,node_b,actor_b,decode(repeat('04',32),'hex'),clock_timestamp());
    set local role authenticated;
    perform test.actor(actor_a::text);
    result := public.homehub_aircare_schedule_mutate_v3(h,1,extended_id,
        v||'{"device":"88888888","date":"2031-01-05","days":1,"minute":480}',0,mutation,null);
    perform test.check(result->>'conflict'='false','dated definition');
    perform test.check(not (public.homehub_aircare_schedule_read_v2(h,1)->'items' ? extended_id::text),'legacy clients cannot treat a date as weekly');
    perform test.check(public.homehub_aircare_schedule_read_v3(h,1)->'items' ? extended_id::text,'dated read');
    perform test.check((public.homehub_aircare_schedule_mutate_v2(h,1,extended_id,null,1,gen_random_uuid(),null)->>'conflict')::boolean,'legacy edit rejected');
    reset role;
    perform test.check(homehub_private.aircare_claim_at_v2(h,actor_a,extended_id,1,'88888888','zhimi.airp.mb5','2031-01-12 06:00:01+00') is null,'not repeated next week');
    update homehub_private.aircare_schedule set updated_at='2031-01-01' where id=extended_id;
    perform test.check(homehub_private.aircare_claim_at_v2(h,actor_a,extended_id,1,'88888888','zhimi.airp.mb5','2031-01-05 06:00:01+00') is not null,'dated occurrence');
    delete from homehub_private.aircare_occurrence where home_id=h and aircare_occurrence.schedule=extended_id;
    delete from homehub_private.aircare_schedule where home_id=h and id=extended_id;
    extended_id:=gen_random_uuid();
    set local role authenticated;
    perform test.actor(actor_a::text);
    result := public.homehub_aircare_schedule_mutate_v2(h,1,schedule,v,0,mutation,null);
    perform test.check(result->>'conflict'='false','first definition');
    perform test.check(public.homehub_aircare_schedule_mutate_v2(h,1,schedule,v,0,mutation,null)=result,'replay returns same revision');
    perform test.check(public.homehub_aircare_schedule_claim_v2(h,1,schedule,1,'12345678','zhimi.airp.mb5') is null,'future occurrence not admitted');
    reset role;
    update homehub_private.aircare_schedule set updated_at=occurrence-interval '1 day' where home_id=h and id=schedule;
    result := homehub_private.aircare_claim_at_v2(h,actor_a,schedule,1,'12345678','zhimi.airp.mb5',occurrence);
    permit := (result->>'permit')::uuid;
    perform test.check(permit is not null and result->>'power'='true', 'current occurrence admitted');
    perform test.check(homehub_private.aircare_claim_at_v2(h,actor_b,schedule,1,'12345678','zhimi.airp.mb5',occurrence) is null,
        'second computer cannot take the same occurrence');
    perform test.check(homehub_private.aircare_claim_at_v2(h,actor_b,schedule,1,'12345678','zhimi.airp.mb5',occurrence+interval '1 day 15 seconds') is null,
        'late occurrence is not admitted');
    set local role authenticated;
    perform test.actor(actor_a::text);
    perform public.homehub_aircare_schedule_finish(h,1,permit,'verified');
    perform test.actor(actor_b::text);
    perform test.check(public.homehub_aircare_schedule_read_v2(h,1)->'items'->schedule::text->'value'=v,'second node reads schedule');
    perform test.check(public.homehub_aircare_schedule_read_v2(h,1)->'items'->schedule::text->'last'->>'outcome'='verified','verified outcome is shared');
    perform test.check(public.homehub_aircare_schedule_mutate_v2(h,1,gen_random_uuid(),v,0,gen_random_uuid(),null)->>'conflict'='true','overlapping device time is rejected');
    perform test.check(public.homehub_aircare_schedule_mutate_v2(h,1,schedule,null,0,gen_random_uuid(),mutation)->>'conflict'='true','stale deletion denied');
    perform test.check(public.homehub_aircare_schedule_mutate_v2(h,1,schedule,null,1,gen_random_uuid(),null)->'row'->'value'='null'::jsonb,'deletion leaves tombstone');
    result := public.homehub_aircare_schedule_mutate_v2(h,1,extended_id,rich,0,gen_random_uuid(),null);
    perform test.check(result->>'conflict'='false','extended definition accepted');
    perform test.check(public.homehub_aircare_schedule_read_v2(h,1)->'items'->extended_id::text->'value'=rich,'other node sees exact mode and intensity');
    reset role;
    perform test.check(not homehub_private.valid_aircare_schedule(rich || '{"power":false}'::jsonb),'off cannot set a mode');
    perform test.check(not homehub_private.valid_aircare_schedule(rich || '{"settings":{"mode":1,"field":"favoriteLevel","value":7}}'::jsonb),'sleep cannot set favorite intensity');
    update homehub_private.aircare_schedule set updated_at=occurrence where home_id=h and id=extended_id;
    result := homehub_private.aircare_claim_at_v2(h,actor_b,extended_id,1,'12345678','zhimi.airp.mb5',occurrence+interval '1 day');
    perform test.check(result->'settings'=rich->'settings','extended permit binds the exact configuration');
    permit := (result->>'permit')::uuid;
    perform test.check(permit is not null and homehub_private.aircare_claim_at_v2(h,actor_a,extended_id,1,'12345678','zhimi.airp.mb5',occurrence+interval '1 day') is null,'extended occurrence is not replayed');
    set local role authenticated;
    perform test.actor(actor_b::text);
    perform public.homehub_aircare_schedule_finish(h,1,permit,'partial');
    perform test.check(public.homehub_aircare_schedule_read_v2(h,1)->'items'->extended_id::text->'last'->>'outcome'='partial','partial operation is visible to other nodes');
    begin
        perform public.homehub_aircare_schedule_read_v2(other_home,1);
        raise exception 'cross-home access accepted';
    exception when insufficient_privilege then null;
    end;
    reset role;
    update homehub_private.nodes set revoked_at=clock_timestamp() where node_id=node_b;
    set local role authenticated;
    begin
        perform public.homehub_aircare_schedule_claim_v2(h,1,schedule,2,'12345678','zhimi.airp.mb5');
        raise exception 'revoked node accepted';
    exception when insufficient_privilege then null;
    end;
    perform test.check(not exists(select from pg_catalog.pg_proc where proname in ('homehub_aircare_schedule_read','homehub_aircare_schedule_mutate',
        'homehub_aircare_schedule_claim','aircare_claim_at')),'the functions of older computers are gone');
    perform test.check(not has_table_privilege('authenticated','homehub_private.aircare_occurrence','insert'),'direct claims denied');
    perform test.check(not has_function_privilege('anon','public.homehub_aircare_schedule_read_v2(uuid,integer)','execute'),'anonymous reads denied');
    perform test.check(not has_function_privilege('authenticated','homehub_private.aircare_claim_at_v2(uuid,uuid,uuid,integer,text,text,timestamptz)','execute'),'nodes cannot supply their own occurrence clock');
    perform test.check(not has_function_privilege('anon','public.homehub_aircare_schedule_claim_v2(uuid,integer,uuid,integer,text,text)','execute'),'anonymous extended claims denied');
end;
$$;
rollback;
