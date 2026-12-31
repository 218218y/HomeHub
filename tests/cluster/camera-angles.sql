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
    camera text := 'device-'||repeat('a',24);
    gate jsonb := '[{"id":"0123456789abcdef01234567","name":"שער","angle":38,"elevation":47.5}]';
    before jsonb;
    result jsonb;
    bad text;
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
    result := public.homehub_camera_angles_mutate(home,1,camera,gate,0,first_edit,null);
    perform test.check(result = jsonb_build_object('conflict',false,'row',jsonb_build_object('angles',gate,'revision',1)), 'angles are shared');
    perform test.check(public.homehub_camera_angles_mutate(home,1,camera,gate,0,first_edit,null) = result, 'a lost reply is idempotent');
    perform test.check((public.homehub_sync_heads(home,1,node_a)->'heads') - 'camera' = (before->'heads') - 'camera'
        and public.homehub_sync_heads(home,1,node_a)->'heads'->>'camera' <> before->'heads'->>'camera', 'only the head of the cameras moves');
    perform test.actor(b::text);
    perform test.check(public.homehub_camera_angles_read(home,1)->camera = result->'row', 'the other computer reads them');
    perform test.check(public.homehub_camera_angles_mutate(home,1,camera,'[]',0,gen_random_uuid(),first_edit)->>'conflict' = 'true', 'a stale edit cannot remove newer angles');
    result := public.homehub_camera_angles_mutate(home,1,camera,'[]',1,gen_random_uuid(),null);
    perform test.check(result->'row' = '{"angles":[],"revision":2}', 'a camera without angles stays as a row');
    foreach bad in array array['null','{}','[1]','[{}]','[{"id":"x","name":"a","angle":1,"elevation":1}]',
        '[{"id":"0123456789abcdef01234567","name":"","angle":1,"elevation":1}]',
        '[{"id":"0123456789abcdef01234567","name":"a","angle":101,"elevation":1}]',
        '[{"id":"0123456789abcdef01234567","name":"a","angle":"1","elevation":1}]',
        '[{"id":"0123456789abcdef01234567","name":"a","angle":1}]',
        '[{"id":"0123456789abcdef01234567","name":"a","angle":1,"elevation":1,"x":1}]'] loop
        perform test.denied(format('select public.homehub_camera_angles_mutate(%L,1,%L,%L,2,gen_random_uuid(),null)',home,camera,bad), '22023');
    end loop;
    perform test.denied(format('select public.homehub_camera_angles_mutate(%L,1,%L,%L,0,gen_random_uuid(),null)',home,'gate','[]'), '22023');
    perform test.denied(format('select public.homehub_camera_angles_read(%L,1)',other_home));
    reset role;
    update homehub_private.nodes set revoked_at = clock_timestamp() where node_id = node_b;
    set local role authenticated;
    perform test.denied(format('select public.homehub_camera_angles_read(%L,1)',home));
    perform test.check(not has_function_privilege('anon','public.homehub_camera_angles_read(uuid,integer)','execute'), 'anonymous cannot read');
    perform test.check(not has_table_privilege('authenticated','homehub_private.camera_angles','select'), 'no direct access');
end;
$$;

rollback;
