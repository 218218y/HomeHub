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
begin
    insert into homehub_private.homes(id) values(h),(other_home);
    insert into auth.users(id) values(actor_a),(actor_b);
    insert into homehub_private.principals(home_id,user_id,role) values(h,actor_a,'node'),(h,actor_b,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
      (h,node_a,actor_a,decode(repeat('03',32),'hex'),clock_timestamp()),
      (h,node_b,actor_b,decode(repeat('04',32),'hex'),clock_timestamp());
    set local role authenticated;
    perform test.actor(actor_a::text);
    result := public.homehub_aircare_schedule_mutate(h,1,schedule,v,0,mutation,null);
    perform test.check(result->>'conflict'='false','first definition');
    perform test.check(public.homehub_aircare_schedule_mutate(h,1,schedule,v,0,mutation,null)=result,'replay returns same revision');
    perform test.check(public.homehub_aircare_schedule_claim(h,1,schedule,1,'12345678','zhimi.airp.mb5') is null,'future occurrence not admitted');
    reset role;
    update homehub_private.aircare_schedule set updated_at=occurrence-interval '1 day' where home_id=h and id=schedule;
    result := homehub_private.aircare_claim_at(h,actor_a,schedule,1,'12345678','zhimi.airp.mb5',occurrence);
    permit := (result->>'permit')::uuid;
    perform test.check(permit is not null and result->>'power'='true', 'current occurrence admitted');
    perform test.check(homehub_private.aircare_claim_at(h,actor_b,schedule,1,'12345678','zhimi.airp.mb5',occurrence) is null,
        'second computer cannot take the same occurrence');
    perform test.check(homehub_private.aircare_claim_at(h,actor_b,schedule,1,'12345678','zhimi.airp.mb5',occurrence+interval '1 day 15 seconds') is null,
        'late occurrence is not admitted');
    set local role authenticated;
    perform test.actor(actor_a::text);
    perform public.homehub_aircare_schedule_finish(h,1,permit,'verified');
    perform test.actor(actor_b::text);
    perform test.check(public.homehub_aircare_schedule_read(h,1)->'items'->schedule::text->'value'=v,'second node reads schedule');
    perform test.check(public.homehub_aircare_schedule_read(h,1)->'items'->schedule::text->'last'->>'outcome'='verified','verified outcome is shared');
    perform test.check(public.homehub_aircare_schedule_mutate(h,1,gen_random_uuid(),v,0,gen_random_uuid(),null)->>'conflict'='true','overlapping device time is rejected');
    perform test.check(public.homehub_aircare_schedule_mutate(h,1,schedule,null,0,gen_random_uuid(),mutation)->>'conflict'='true','stale deletion denied');
    perform test.check(public.homehub_aircare_schedule_mutate(h,1,schedule,null,1,gen_random_uuid(),null)->'row'->'value'='null'::jsonb,'deletion leaves tombstone');
    begin
        perform public.homehub_aircare_schedule_read(other_home,1);
        raise exception 'cross-home access accepted';
    exception when insufficient_privilege then null;
    end;
    reset role;
    update homehub_private.nodes set revoked_at=clock_timestamp() where node_id=node_b;
    set local role authenticated;
    begin
        perform public.homehub_aircare_schedule_claim(h,1,schedule,2,'12345678','zhimi.airp.mb5');
        raise exception 'revoked node accepted';
    exception when insufficient_privilege then null;
    end;
    perform test.check(not has_table_privilege('authenticated','homehub_private.aircare_occurrence','insert'),'direct claims denied');
    perform test.check(not has_function_privilege('anon','public.homehub_aircare_schedule_read(uuid,integer)','execute'),'anonymous reads denied');
    perform test.check(not has_function_privilege('authenticated','homehub_private.aircare_claim_at(uuid,uuid,uuid,integer,text,text,timestamptz)','execute'),'nodes cannot supply their own occurrence clock');
end;
$$;
rollback;
