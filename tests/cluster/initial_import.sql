begin;
do $$
declare
    home uuid := gen_random_uuid();
    used_home uuid := gen_random_uuid();
    manager uuid := gen_random_uuid();
    other_manager uuid := gen_random_uuid();
    node_user uuid := gen_random_uuid();
    import_id uuid := gen_random_uuid();
    device uuid := gen_random_uuid();
    light uuid := gen_random_uuid();
    profile uuid := gen_random_uuid();
    devices jsonb;
    climate jsonb;
    lighting jsonb;
    schedule jsonb;
    result jsonb;
    sql text;
begin
    insert into auth.users(id) values (manager),(other_manager),(node_user);
    insert into homehub_private.homes(id) values (home),(used_home);
    insert into homehub_private.principals(home_id,user_id,role)
    values (home,manager,'owner'),(home,node_user,'node'),(used_home,other_manager,'owner');
    devices := jsonb_build_array(
        jsonb_build_object('id',device,'value','{"adapter":"climate","vendorRef":"112233445566","name":"AC","room":""}'::jsonb),
        jsonb_build_object('id',light,'value','{"adapter":"lighting","vendorRef":"0x23","name":"Lamp","room":"Hall"}'::jsonb));
    select jsonb_agg(jsonb_build_object('id',gen_random_uuid(),'kind','group',
        'value',jsonb_build_object('name','AC '||i,'actions',jsonb_build_object(device,'{"power":0}'::jsonb))))
    into climate from generate_series(1,65) i;
    schedule := jsonb_build_object('id',gen_random_uuid(),'kind','schedule','value',jsonb_build_object(
        'name','Lamp schedule','devices',jsonb_build_array(light),'cadence','weekly','days','[0]'::jsonb,'time','21:00',
        'end',null,'at',null,'profile',profile,'action',null,'enabled',true,'pausedUntil',null,'skipUtc',null));
    lighting := jsonb_build_array(schedule,jsonb_build_object('id',profile,'kind','profile','value',
        '{"name":"Evening","action":{"main_power":true},"icon":"moon","favorite":false}'::jsonb));
    sql := format('select public.homehub_initial_import(%L,1,%L,%L,%L,%L)',home,import_id,devices,climate,lighting);

    set local role anon;
    perform test.denied(sql);
    set local role authenticated;
    perform test.actor(node_user::text);
    perform test.denied(sql);
    perform test.actor(manager::text);
    perform test.denied(sql);
    perform test.actor(manager::text,'aal2');
    perform test.denied(format('select public.homehub_initial_import(%L,1,%L,%L,%L,%L)',home,import_id,devices,climate,
        jsonb_build_array(schedule)), '23503');
    perform test.check(public.homehub_catalog_read(home,1,null)->>'cursor'='0', 'failed import leaves catalog empty');
    perform test.check(public.homehub_definitions_read(home,1,'climate',null)->>'cursor'='0', 'failed import rolls back all definition batches');

    result := public.homehub_initial_import(home,1,import_id,devices,climate,lighting);
    perform test.check(result='{"catalog":2,"climate":2,"lighting":1}', 'initial import commits all three revisions');
    perform test.check(public.homehub_initial_import(home,1,import_id,devices,climate,lighting)=result, 'identical retry returns original receipt');
    perform test.check(jsonb_array_length(public.homehub_definitions_read(home,1,'climate',null)->'items')=65, 'all definition batches are present');
    perform test.denied(format('select public.homehub_initial_import(%L,1,%L,%L,%L,%L)',home,import_id,devices,climate,'[]'), '23505');
    perform test.denied(format('select public.homehub_initial_import(%L,1,%L,%L,%L,%L)',home,gen_random_uuid(),devices,climate,lighting), '23505');

    perform test.denied(format('select public.homehub_initial_import(%L,1,%L,%L,%L,%L)',used_home,import_id,devices,climate,lighting));
    perform test.actor(other_manager::text,'aal2');
    perform public.homehub_catalog_mutate(used_home,1,gen_random_uuid(),device,0,devices->0->'value');
    perform test.denied(format('select public.homehub_initial_import(%L,1,%L,%L,%L,%L)',used_home,import_id,devices,climate,lighting), '23505');
end;
$$;
rollback;
