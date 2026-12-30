begin;
do $$
declare
    home uuid := gen_random_uuid();
    other_home uuid := gen_random_uuid();
    a uuid := gen_random_uuid();
    b uuid := gen_random_uuid();
    node_a uuid := gen_random_uuid();
    node_b uuid := gen_random_uuid();
    first_edit uuid := gen_random_uuid();
    unit text := 'timer:0123456789ab';
    evening jsonb := '{"offAt":1798650000,"canceled":false}';
    before jsonb;
    result jsonb;
    bad record;
begin
    insert into homehub_private.homes(id) values(home),(other_home);
    insert into auth.users(id) values(a),(b);
    insert into homehub_private.principals(home_id,user_id,role) values(home,a,'node'),(home,b,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
        (home,node_a,a,decode(repeat('03',32),'hex'),clock_timestamp()),
        (home,node_b,b,decode(repeat('04',32),'hex'),clock_timestamp());
    set local role authenticated;
    perform test.actor(a::text);
    before := public.homehub_sync_heads(home,1,node_a);
    perform test.check(before->>'rank' = '0', 'without an order nobody waits');
    result := public.homehub_climate_timers_mutate(home,1,unit,evening,0,first_edit,null);
    perform test.check(result = jsonb_build_object('conflict',false,'row',jsonb_build_object('value',evening,'revision',1)), 'a timer is shared');
    perform test.check(public.homehub_climate_timers_mutate(home,1,unit,evening,0,first_edit,null) = result, 'a lost reply is idempotent');
    perform test.check((public.homehub_sync_heads(home,1,node_a)->'heads') - 'climate-timers' = (before->'heads') - 'climate-timers'
        and public.homehub_sync_heads(home,1,node_a)->'heads'->>'climate-timers' <> before->'heads'->>'climate-timers', 'only its own head moves');
    perform test.actor(b::text);
    perform test.check(public.homehub_climate_timers_read(home,1)->unit->'value' = evening, 'the other computer reads it');
    perform test.check(public.homehub_climate_timers_mutate(home,1,unit,null,0,gen_random_uuid(),first_edit)->>'conflict' = 'true', 'a stale clear cannot remove a newer timer');
    result := public.homehub_climate_timers_mutate(home,1,unit,'null',1,gen_random_uuid(),null);
    perform test.check(result->'row' = '{"value":null,"revision":2}', 'a cleared timer stays as a row without a value');
    perform public.homehub_climate_timers_mutate(home,1,'auto-off:0123456789ab','{"minutes":1440}',0,gen_random_uuid(),null);
    perform public.homehub_climate_timers_mutate(home,1,'shortcuts','{"minutes":[30,45]}',0,gen_random_uuid(),null);
    perform public.homehub_climate_timers_mutate(home,1,'shortcuts','{"minutes":[]}',1,gen_random_uuid(),null);
    for bad in select * from (values
        (unit,'{"offAt":1.5,"canceled":false}'),(unit,'{"offAt":null}'),(unit,'{"offAt":null,"canceled":true,"x":1}'),(unit,'[]'),
        ('auto-off:0123456789ab','{"minutes":0}'),('auto-off:0123456789ab','{"minutes":1441}'),('auto-off:0123456789ab','{"minutes":"5"}'),
        ('shortcuts','{"minutes":[1,2,3,4,5,6,7,8,9]}'),('shortcuts','{"minutes":[0]}'),('shortcuts','{}'),
        ('timer:XYZ','{"offAt":null,"canceled":true}'),('other','{}')) v(key,value) loop
        perform test.denied(format('select public.homehub_climate_timers_mutate(%L,1,%L,%L,9,gen_random_uuid(),null)',home,bad.key,bad.value), '22023');
    end loop;
    perform test.denied(format('select public.homehub_climate_timers_read(%L,1)',other_home));
    reset role;
    insert into homehub_private.dreame_executor_priority(home_id,device_id,node_id,position) values(home,gen_random_uuid(),node_b,1);
    set local role authenticated;
    perform test.check(public.homehub_sync_heads(home,1,node_b)->>'rank' = '0', 'the chosen computer goes first');
    perform test.actor(a::text);
    perform test.check(public.homehub_sync_heads(home,1,node_a)->>'rank' = '1', 'a computer outside the order goes last');
    reset role;
    update homehub_private.nodes set revoked_at = clock_timestamp() where node_id = node_a;
    set local role authenticated;
    perform test.denied(format('select public.homehub_climate_timers_read(%L,1)',home));
    perform test.check(not has_function_privilege('anon','public.homehub_climate_timers_read(uuid,integer)','execute'), 'anonymous cannot read');
    perform test.check(not has_table_privilege('authenticated','homehub_private.climate_timers','select'), 'no direct access');
end;
$$;
rollback;
