begin;
do $$
declare
    h uuid := gen_random_uuid();
    other_home uuid := gen_random_uuid();
    a uuid := gen_random_uuid();
    b uuid := gen_random_uuid();
    node_a uuid := gen_random_uuid();
    node_b uuid := gen_random_uuid();
    robot uuid := gen_random_uuid();
    edit uuid := gen_random_uuid();
    label jsonb := '{"id":32,"name":"TRY","alias":"Table","marks":[{"mode":"mop","passes":2}]}'::jsonb;
    result jsonb;
begin
    insert into homehub_private.homes(id) values(h),(other_home);
    insert into auth.users(id) values(a),(b);
    insert into homehub_private.principals(home_id,user_id,role) values(h,a,'node'),(h,b,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
        (h,node_a,a,decode(repeat('03',32),'hex'),clock_timestamp()),
        (h,node_b,b,decode(repeat('04',32),'hex'),clock_timestamp());
    set local role authenticated;
    perform test.actor(a::text);
    result := public.homehub_dreame_alias_mutate(h,1,robot,32,label,0,edit,null);
    perform test.check(result->>'conflict' = 'false' and result->'row'->>'revision' = '1', 'first alias is persisted');
    perform test.check(public.homehub_dreame_alias_mutate(h,1,robot,32,label,0,edit,null) = result, 'lost response is idempotent');
    perform test.actor(b::text);
    perform test.check(public.homehub_dreame_alias_read(h,1)->robot::text->'32'->'value' = label, 'another node reads the alias');
    perform test.check(public.homehub_dreame_alias_mutate(h,1,robot,32,null,0,gen_random_uuid(),edit)->>'conflict' = 'true', 'stale node cannot clear another edit');
    result := public.homehub_dreame_alias_mutate(h,1,robot,32,null,1,gen_random_uuid(),null);
    perform test.check(result->'row'->'value' = 'null'::jsonb and result->'row'->>'revision' = '2','deletion leaves a tombstone');
    begin
        perform public.homehub_dreame_alias_mutate(h,1,robot,33,label,0,gen_random_uuid(),null);
        raise exception 'wrong shortcut ID accepted';
    exception when invalid_parameter_value then null;
    end;
    begin
        perform public.homehub_dreame_alias_read(other_home,1);
        raise exception 'cross-home read accepted';
    exception when insufficient_privilege then null;
    end;
    reset role;
    update homehub_private.nodes set revoked_at = clock_timestamp() where node_id = node_b;
    set local role authenticated;
    begin
        perform public.homehub_dreame_alias_mutate(h,1,robot,32,label,2,gen_random_uuid(),null);
        raise exception 'revoked node accepted';
    exception when insufficient_privilege then null;
    end;
    perform test.check(not has_function_privilege('anon','public.homehub_dreame_alias_read(uuid,integer)','execute'), 'anonymous cannot read');
    perform test.check(not has_table_privilege('authenticated','homehub_private.dreame_shortcut_alias','select'), 'no direct access');
end;
$$;
rollback;
