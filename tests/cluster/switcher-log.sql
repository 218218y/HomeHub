begin;

create function test.switcher_event(id uuid, device text, at bigint, changes jsonb default '{}') returns jsonb
language sql as $$
    select jsonb_build_object('id', id, 'device', device, 'name', 'דוד', 'action', 'on', 'result', 'observed',
        'at', at, 'cause', 'person', 'seconds', null) || changes;
$$;

do $$
declare
    home uuid := gen_random_uuid();
    other_home uuid := gen_random_uuid();
    a uuid := gen_random_uuid();
    b uuid := gen_random_uuid();
    node_a uuid := gen_random_uuid();
    node_b uuid := gen_random_uuid();
    first_id uuid := gen_random_uuid();
    plug text := repeat('a',24);
    now_ms bigint := extract(epoch from clock_timestamp()) * 1000;
    line jsonb := test.switcher_event(first_id, plug, now_ms);
    before jsonb;
    result jsonb;
    bad jsonb;
begin
    insert into homehub_private.homes(id) values(home),(other_home);
    insert into auth.users(id) values(a),(b);
    insert into homehub_private.principals(home_id,user_id,role) values(home,a,'node'),(home,b,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
        (home,node_a,a,decode(repeat('07',32),'hex'),clock_timestamp()),
        (home,node_b,b,decode(repeat('08',32),'hex'),clock_timestamp());
    insert into homehub_private.dreame_executor_priority(home_id,device_id,node_id,position)
        values(home,gen_random_uuid(),node_a,1);
    set local role authenticated;
    perform test.actor(a::text);
    before := public.homehub_sync_heads(home,1,node_a);
    perform test.check(public.homehub_switcher_log_sync(home,1,0,'[]') = '{"cursor":0,"rows":[]}', 'an empty log');
    result := public.homehub_switcher_log_sync(home,1,0,jsonb_build_array(line));
    perform test.check(result->'rows' = jsonb_build_array(line || jsonb_build_object('computer',a,'place','this')), 'the line comes back at once');
    perform test.check((public.homehub_sync_heads(home,1,node_a)->'heads') - 'switcher-log' = (before->'heads') - 'switcher-log'
        and public.homehub_sync_heads(home,1,node_a)->'heads'->>'switcher-log' = result->>'cursor', 'only the head of the log moves');
    perform test.check(public.homehub_switcher_log_sync(home,1,(result->>'cursor')::bigint,jsonb_build_array(line))
        = jsonb_build_object('cursor',result->'cursor','rows','[]'::jsonb), 'a repeated line is added once');

    perform test.actor(b::text);
    perform test.check(public.homehub_switcher_log_sync(home,1,0,'[]')->'rows'->0->>'place' = 'home', 'the home computer is known to the others');
    perform test.check(jsonb_array_length(public.homehub_switcher_log_sync(home,1,(result->>'cursor')::bigint,
        jsonb_build_array(test.switcher_event(gen_random_uuid(),plug,now_ms - 5000,'{"action":"off","result":"verified","cause":null}')))->'rows') = 1,
        'only the lines after the cursor are answered');
    perform test.check(jsonb_array_length(public.homehub_switcher_log_sync(home,1,0,
        jsonb_build_array(test.switcher_event(gen_random_uuid(),plug,now_ms + 3600000)))->'rows') = 2, 'a line from the future waits for its time');
    foreach bad in array array['{}', '1', line - 'device', line || '{"x":1}', line || '{"device":"plug"}', line || '{"name":""}',
        line || '{"name":null}', line || '{"action":"On!"}', line || '{"result":"pending"}', line || '{"at":"1800000000000"}',
        line || '{"at":1.5}', line || '{"cause":"a b"}', line || '{"seconds":-1}', line || '{"id":"1"}']::jsonb[] loop
        perform test.denied(format('select public.homehub_switcher_log_sync(%L,1,0,%L)',home,jsonb_build_array(bad)), '22023');
    end loop;
    perform test.denied(format('select public.homehub_switcher_log_sync(%L,1,0,%L)',home,'{}'), '22023');
    perform test.denied(format('select public.homehub_switcher_log_sync(%L,1,0,null)',home), '22023');
    perform test.denied(format('select public.homehub_switcher_log_sync(%L,1,-1,%L)',home,'[]'), '22023');
    perform test.denied(format('select public.homehub_switcher_log_sync(%L,1,0,%L)',other_home,'[]'));

    reset role;
    insert into homehub_private.switcher_log(home_id,id,actor,device,name,action,result,at)
        select home,gen_random_uuid(),a,plug,'דוד','on','observed',now_ms - 60000 - n from generate_series(1,1100) n;
    set local role authenticated;
    result := public.homehub_switcher_log_sync(home,1,0,jsonb_build_array(test.switcher_event(gen_random_uuid(),plug,now_ms)));
    perform test.check(jsonb_array_length(result->'rows') = 1000 and result->'rows' @> jsonb_build_array(jsonb_build_object('id',first_id)),
        'only the newest thousand lines stay');
    reset role;
    update homehub_private.nodes set revoked_at = clock_timestamp() where node_id = node_b;
    set local role authenticated;
    perform test.denied(format('select public.homehub_switcher_log_sync(%L,1,0,%L)',home,'[]'));
    perform test.check(not has_function_privilege('anon','public.homehub_switcher_log_sync(uuid,integer,bigint,jsonb)','execute'), 'anonymous cannot read');
    perform test.check(not has_table_privilege('authenticated','homehub_private.switcher_log','select'), 'no direct access');
end;
$$;

rollback;
