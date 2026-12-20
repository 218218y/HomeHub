begin;
do $$
declare
    home uuid := gen_random_uuid();
    other_home uuid := gen_random_uuid();
    a uuid := gen_random_uuid();
    b uuid := gen_random_uuid();
    node_b uuid := gen_random_uuid();
    robot uuid := gen_random_uuid();
    another_robot uuid := gen_random_uuid();
    first_edit uuid := gen_random_uuid();
    original jsonb := '{"mode":"sweepThenMop","passes":1,"sweepPasses":1,"mopPasses":2,"separate":true}';
    changed jsonb := original || '{"mopPasses":3}';
    result jsonb;
begin
    insert into homehub_private.homes(id) values(home),(other_home);
    insert into auth.users(id) values(a),(b);
    insert into homehub_private.principals(home_id,user_id,role) values(home,a,'node'),(home,b,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
        (home,gen_random_uuid(),a,decode(repeat('03',32),'hex'),clock_timestamp()),
        (home,node_b,b,decode(repeat('04',32),'hex'),clock_timestamp());
    set local role authenticated;
    perform test.actor(a::text);
    result := public.homehub_dreame_cleaning_defaults_mutate(home,1,robot,original,0,first_edit,null);
    perform test.check(result->'row'->>'revision' = '1', 'first defaults save');
    perform test.check(public.homehub_dreame_cleaning_defaults_mutate(home,1,robot,original,0,first_edit,null) = result, 'lost reply is idempotent');
    perform test.actor(b::text);
    perform test.check(public.homehub_dreame_cleaning_defaults_read(home,1)->robot::text->'value' = original, 'approved computer reads defaults');
    perform test.check(public.homehub_dreame_cleaning_defaults_mutate(home,1,robot,changed,0,gen_random_uuid(),first_edit)->>'conflict' = 'true', 'stale edit cannot overwrite');
    perform test.check(public.homehub_dreame_cleaning_defaults_mutate(home,1,robot,changed,1,gen_random_uuid(),null)->'row'->'value' = changed, 'approved computer changes defaults');
    perform public.homehub_dreame_cleaning_defaults_mutate(home,1,another_robot,original || '{"mode":null}',0,gen_random_uuid(),null);
    perform test.check(public.homehub_dreame_cleaning_defaults_read(home,1)->robot::text->'value' = changed, 'other robot is independent');
    begin
        perform public.homehub_dreame_cleaning_defaults_mutate(home,1,robot,changed || '{"passes":4,"angle":90}',2,gen_random_uuid(),null);
        raise exception 'unknown preference accepted';
    exception when invalid_parameter_value then null;
    end;
    begin
        perform public.homehub_dreame_cleaning_defaults_read(other_home,1);
        raise exception 'cross-home read accepted';
    exception when insufficient_privilege then null;
    end;
    reset role;
    update homehub_private.nodes set revoked_at = clock_timestamp() where node_id = node_b;
    set local role authenticated;
    begin
        perform public.homehub_dreame_cleaning_defaults_read(home,1);
        raise exception 'revoked node can read';
    exception when insufficient_privilege then null;
    end;
    perform test.check(not has_function_privilege('anon','public.homehub_dreame_cleaning_defaults_read(uuid,integer)','execute'), 'anonymous cannot read');
    perform test.check(not has_table_privilege('authenticated','homehub_private.dreame_cleaning_defaults','select'), 'no direct access');
end;
$$;
rollback;
