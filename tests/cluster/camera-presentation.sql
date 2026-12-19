begin;

do $$
declare
    h uuid := gen_random_uuid();
    other_home uuid := gen_random_uuid();
    first_user uuid := gen_random_uuid();
    second_user uuid := gen_random_uuid();
    first_node uuid := gen_random_uuid();
    second_node uuid := gen_random_uuid();
    camera text := 'device-' || repeat('a', 24);
    edit uuid := gen_random_uuid();
    result jsonb;
begin
    insert into homehub_private.homes(id) values (h),(other_home);
    insert into auth.users(id) values (first_user),(second_user);
    insert into homehub_private.principals(home_id,user_id,role) values(h,first_user,'node'),(h,second_user,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
      (h,first_node,first_user,decode(repeat('01',32),'hex'),clock_timestamp()),
      (h,second_node,second_user,decode(repeat('02',32),'hex'),clock_timestamp());

    set local role authenticated;
    perform test.actor(first_user::text);
    result := public.homehub_camera_presentation_mutate(h,1,camera,'Entrance','Ground floor',0,edit,null);
    perform test.check(result->'row'->>'revision' = '1' and result->>'conflict' = 'false','an approved node can publish');
    perform test.check(public.homehub_camera_presentation_mutate(h,1,camera,'Entrance','Ground floor',0,edit,null) = result,
        'retry after a lost response does not create a revision');
    perform test.actor(second_user::text);
    perform test.check(public.homehub_camera_presentation_read(h,1)->camera = result->'row','another approved node reads the names');
    result := public.homehub_camera_presentation_mutate(h,1,camera,'Old','Old room',0,gen_random_uuid(),edit);
    perform test.check(result->>'conflict' = 'true' and result->'row'->>'alias' = 'Entrance','stale edit and foreign edit ID cannot overwrite');
    result := public.homehub_camera_presentation_mutate(h,1,camera,'','',1,gen_random_uuid(),null);
    perform test.check(result->'row'->>'revision' = '2' and result->'row'->>'room' = '', 'clearing labels leaves a revision');
    begin
        perform public.homehub_camera_presentation_read(other_home,1);
        raise exception 'cross-home read was accepted';
    exception when insufficient_privilege then null;
    end;
    reset role;
    update homehub_private.nodes set revoked_at = clock_timestamp() where node_id = second_node;
    set local role authenticated;
    begin
        perform public.homehub_camera_presentation_mutate(h,1,camera,'Revoked','',2,gen_random_uuid(),null);
        raise exception 'revoked node wrote a label';
    exception when insufficient_privilege then null;
    end;
    perform test.check(not has_function_privilege('anon', 'public.homehub_camera_presentation_read(uuid,integer)', 'execute'),
        'anonymous reads are denied');
    perform test.check(not has_table_privilege('authenticated', 'homehub_private.camera_presentation', 'select'),
        'nodes cannot access the table directly');
end;
$$;

rollback;
