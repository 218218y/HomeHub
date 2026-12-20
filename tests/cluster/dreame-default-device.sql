begin;

do $$
declare
    h uuid := gen_random_uuid();
    other_home uuid := gen_random_uuid();
    first_user uuid := gen_random_uuid();
    second_user uuid := gen_random_uuid();
    first_node uuid := gen_random_uuid();
    second_node uuid := gen_random_uuid();
    robot uuid := gen_random_uuid();
    other_robot uuid := gen_random_uuid();
    edit uuid := gen_random_uuid();
    next_edit uuid := gen_random_uuid();
    result jsonb;
begin
    insert into homehub_private.homes(id) values (h),(other_home);
    insert into auth.users(id) values (first_user),(second_user);
    insert into homehub_private.principals(home_id,user_id,role) values(h,first_user,'node'),(h,second_user,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
      (h,first_node,first_user,decode(repeat('03',32),'hex'),clock_timestamp()),
      (h,second_node,second_user,decode(repeat('04',32),'hex'),clock_timestamp());

    set local role authenticated;
    perform test.actor(first_user::text);
    perform test.check(public.homehub_dreame_default_device_read(h,1) is null, 'a home starts without a default robot');
    result := public.homehub_dreame_default_device_mutate(h,1,robot,0,edit,null);
    perform test.check(result->>'conflict' = 'false' and result->'row'->>'revision' = '1'
        and result->'row'->>'device' = robot::text, 'an approved node sets the default robot');
    perform test.check(public.homehub_dreame_default_device_mutate(h,1,robot,0,edit,null) = result,
        'retry after a lost response does not create a revision');
    perform test.check(public.homehub_dreame_default_device_mutate(h,1,other_robot,0,edit,null)->>'conflict' = 'true',
        'a reused edit ID with another robot is a conflict, not a change');
    -- A newer edit from the same computer replaces its own edit whose receipt it has not seen.
    result := public.homehub_dreame_default_device_mutate(h,1,other_robot,0,next_edit,edit);
    perform test.check(result->>'conflict' = 'false' and result->'row'->>'revision' = '2'
        and result->'row'->>'device' = other_robot::text, 'a computer replaces its own unacknowledged edit');

    perform test.actor(second_user::text);
    perform test.check(public.homehub_dreame_default_device_read(h,1) = result->'row', 'another approved node reads the default');
    result := public.homehub_dreame_default_device_mutate(h,1,robot,1,gen_random_uuid(),next_edit);
    perform test.check(result->>'conflict' = 'true' and result->'row'->>'device' = other_robot::text,
        'a stale edit and another computer''s edit ID cannot overwrite');
    result := public.homehub_dreame_default_device_mutate(h,1,null,2,gen_random_uuid(),null);
    perform test.check(result->>'conflict' = 'false' and result->'row'->>'revision' = '3'
        and result->'row'->'device' = 'null'::jsonb, 'clearing the default leaves a revision');
    perform test.check(public.homehub_dreame_default_device_read(h,1) = result->'row', 'a cleared default reads as no robot');
    begin
        perform public.homehub_dreame_default_device_mutate(h,1,robot,null,gen_random_uuid(),null);
        raise exception 'a change without a base revision was accepted';
    exception when invalid_parameter_value then null;
    end;
    begin
        perform public.homehub_dreame_default_device_read(other_home,1);
        raise exception 'cross-home read was accepted';
    exception when insufficient_privilege then null;
    end;
    reset role;
    update homehub_private.nodes set revoked_at = clock_timestamp() where node_id = second_node;
    set local role authenticated;
    begin
        perform public.homehub_dreame_default_device_mutate(h,1,robot,3,gen_random_uuid(),null);
        raise exception 'a revoked node changed the default robot';
    exception when insufficient_privilege then null;
    end;
    perform test.check(not has_function_privilege('anon', 'public.homehub_dreame_default_device_read(uuid,integer)', 'execute'),
        'anonymous reads are denied');
    perform test.check(not has_function_privilege('anon',
        'public.homehub_dreame_default_device_mutate(uuid,integer,uuid,integer,uuid,uuid)', 'execute'), 'anonymous changes are denied');
    perform test.check(not has_table_privilege('authenticated', 'homehub_private.dreame_default_device', 'select'),
        'nodes cannot access the table directly');
end;
$$;

rollback;
