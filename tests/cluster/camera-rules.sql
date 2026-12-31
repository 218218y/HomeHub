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
    camera text := repeat('a',24);
    gate jsonb := '[{"id":"0123456789abcdef01234567","name":"שער","angle":38,"elevation":47.5}]';
    before jsonb;
    result jsonb;
    ticket uuid;
begin
    insert into homehub_private.homes(id) values(home),(other_home);
    insert into auth.users(id) values(a),(b);
    insert into homehub_private.principals(home_id,user_id,role) values(home,a,'node'),(home,b,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
        (home,node_a,a,decode(repeat('05',32),'hex'),clock_timestamp()),
        (home,node_b,b,decode(repeat('06',32),'hex'),clock_timestamp());
    set local role authenticated;
    perform test.actor(a::text);
    before := public.homehub_sync_heads(home,1,node_a);
    gate:=jsonb_build_array(jsonb_build_object('time',to_char(clock_timestamp() at time zone 'Asia/Jerusalem','HH24:MI'),'days',127,'setting','humanTracking','on',false));
    result:=public.homehub_camera_rules_mutate(home,1,camera,gate,0,first_edit,null);
    perform test.check(result->'row'->>'revision'='1','saved');
    perform test.check(public.homehub_camera_rules_mutate(home,1,camera,gate,0,first_edit,null)=result,'same edit');
    perform test.check(public.homehub_camera_rules_read(home,1)->camera->'rules'=gate,'roundtrip');
    perform test.check(public.homehub_sync_heads(home,1,node_a)->'heads'->'camera'<>before->'heads'->'camera','changed');
    perform test.check(public.homehub_camera_rule_claim(home,1,camera,2,gate->0) is null,'wrong revision');
    ticket:=public.homehub_camera_rule_claim(home,1,camera,1,gate->0);
    if extract(second from clock_timestamp()) < 44 then
        perform test.check(ticket is not null,'claimed');
    end if;
    perform test.actor(b::text);
    perform test.check((public.homehub_camera_rules_mutate(home,1,camera,'[]',0,gen_random_uuid(),null)->>'conflict')::boolean,'stale update');
    perform test.check(public.homehub_camera_rule_claim(home,1,camera,1,gate->0) is null,'no replay');
    perform test.check(not public.homehub_camera_rule_finish(home,1,ticket,'verified'),'wrong actor');
    perform test.denied(format('select public.homehub_camera_rules_read(%L,1)',other_home));
    perform test.denied(format('select public.homehub_camera_rules_mutate(%L,1,%L,%L,1,gen_random_uuid(),null)',home,camera,replace(gate::text,'humanTracking','format')), '22023');
    if ticket is not null then
        perform test.actor(a::text);
        perform test.check(public.homehub_camera_rule_finish(home,1,ticket,'verified'),'receipt');
        perform test.check(not public.homehub_camera_rule_finish(home,1,ticket,'unchanged'),'cannot overwrite');
    end if;
end;
$$;
rollback;
