begin;
do $$
declare
    h uuid := gen_random_uuid();
    other_home uuid := gen_random_uuid();
    owner_id uuid := gen_random_uuid();
    node_user uuid := gen_random_uuid();
    pending_user uuid := gen_random_uuid();
    n_id uuid := gen_random_uuid();
    light uuid := gen_random_uuid();
    other_light uuid := gen_random_uuid();
    climate uuid := gen_random_uuid();
    profile uuid := gen_random_uuid();
    sched uuid := gen_random_uuid();
    group_id uuid := gen_random_uuid();
    mut uuid := gen_random_uuid();
    profile_doc jsonb := '{"name":"Evening","action":{"main_power":true,"main_brightness":23},"icon":"moon","favorite":false}';
    s jsonb := jsonb_build_object('name','Night','devices',jsonb_build_array(light),'cadence','range','days','[0,5]'::jsonb,
        'time','21:30','end','01:00','at',null,'action',null,'profile',profile,'enabled',true,'pausedUntil','2026-12-14T16:00:00','skipUtc',1796578200.125);
    seed jsonb;
    receipt jsonb;
    page jsonb;
    group_doc jsonb;
begin
    insert into auth.users(id) values (owner_id),(node_user),(pending_user);
    insert into homehub_private.homes(id) values (h),(other_home);
    insert into homehub_private.principals(home_id,user_id,role) values (h,owner_id,'owner'),(h,node_user,'node'),(h,pending_user,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at)
        values (h,n_id,node_user,decode(repeat('0e',32),'hex'),clock_timestamp());
    insert into homehub_private.catalog_devices(home_id,id,revision,adapter,vendor_ref,label,room) values
        (h,light,1,'lighting','0x73','Fixture',''),(other_home,other_light,1,'lighting','0x73','Fixture',''),
        (h,climate,2,'climate','112233445599','Fixture','');
    update homehub_private.homes set catalog_head=2 where id=h;

    seed := jsonb_build_array(jsonb_build_object('id',sched,'kind','schedule','value',s),
        jsonb_build_object('id',profile,'kind','profile','value',profile_doc));
    set local role anon;
    perform test.denied(format('select public.homehub_definitions_read(%L,1,%L,null)',h,'lighting'));
    set local role authenticated;
    perform test.actor(pending_user::text);
    perform test.denied(format('select public.homehub_definitions_read(%L,1,%L,null)',h,'lighting'));
    perform test.actor(owner_id::text,'aal1');
    perform test.denied(format('select public.homehub_definitions_mutate(%L,1,%L,%L,0,%L)',h,'lighting',mut,seed));
    perform test.actor(owner_id::text,'aal2');
    perform test.denied('select * from homehub_private.definition_records');
    perform test.denied(format('select public.homehub_definitions_mutate(%L,1,%L,%L,0,%L)',h,'lighting',mut,
        jsonb_build_array(seed->0)), '23503');
    receipt := public.homehub_definitions_mutate(h,1,'lighting',mut,0,seed);
    perform test.check(receipt = '{"status":"applied","cursor":1}', 'batch validates all relationships after staging both rows');
    perform test.check(public.homehub_definitions_mutate(h,1,'lighting',mut,0,seed) = receipt, 'lost response repeats existing receipt');
    perform test.denied(format('select public.homehub_definitions_mutate(%L,1,%L,%L,0,%L)',h,'lighting',mut,
        jsonb_build_array(seed->1)), '22023');
    perform test.check(public.homehub_definitions_mutate(h,1,'lighting',gen_random_uuid(),0,seed) = '{"status":"conflict","cursor":1}', 'stale edits conflict');
    perform test.denied(format('select public.homehub_definitions_mutate(%L,1,%L,%L,1,%L)',h,'lighting',gen_random_uuid(),
        jsonb_build_array(jsonb_build_object('id',sched,'kind','schedule','value',s || jsonb_build_object('devices',jsonb_build_array(other_light))))), '23503');
    perform test.denied(format('select public.homehub_catalog_mutate(%L,1,%L,%L,1,null)',h,gen_random_uuid(),light), '23503');

    perform test.actor(node_user::text);
    page := public.homehub_definitions_read(h,1,'lighting',null);
    perform test.check(page->>'kind' = 'snapshot' and page->>'cursor' = '1' and jsonb_array_length(page->'items') = 2,
        'approved node reads both rows from one committed revision');
    perform test.denied(format('select public.homehub_definitions_read(%L,1,%L,null)',other_home,'lighting'));
    perform test.denied(format('select public.homehub_definitions_mutate(%L,1,%L,%L,1,%L)',h,'lighting',gen_random_uuid(),seed));

    perform test.actor(owner_id::text,'aal2');
    group_doc := jsonb_build_object('name','All AC','actions',
        jsonb_build_object(climate,jsonb_build_object('power',1,'mode',2,'quiet',2,'temperature',22)));
    receipt := public.homehub_definitions_mutate(h,1,'climate',gen_random_uuid(),0,
        jsonb_build_array(jsonb_build_object('id',group_id,'kind','group','value',group_doc)));
    perform test.check(receipt->>'status' = 'applied','climate group uses adapter-owned device UUIDs and valid actions');
    perform test.denied(format('select public.homehub_definitions_mutate(%L,1,%L,%L,0,%L)',h,'climate',gen_random_uuid(),
        jsonb_build_array(jsonb_build_object('id',group_id,'kind','group','value',group_doc || '{"token":"fixture"}'))), '22023');
    perform test.denied(format('select public.homehub_definitions_mutate(%L,1,%L,%L,1,%L)',h,'lighting',gen_random_uuid(),
       jsonb_build_array(jsonb_build_object('id',profile,'kind','profile','value',profile_doc || '{"action":{"ambient_hue":45}}'))), '22023');
    perform test.denied(format('select public.homehub_definitions_mutate(%L,1,%L,%L,1,%L)',h,'lighting',gen_random_uuid(),
       jsonb_build_array(jsonb_build_object('id',sched,'kind','schedule','value',s || '{"pausedUntil":"2026-03-27T02:30:00"}'))), '22023');
    perform test.denied(format('select public.homehub_definitions_mutate(%L,1,%L,%L,1,%L)',h,'lighting',gen_random_uuid(),
       jsonb_build_array(jsonb_build_object('id',profile,'kind','profile','value',null))), '23503');
    perform test.check(public.homehub_definitions_read(h,1,'lighting',1)->'items' = '[]', 'failed batches do not consume a revision');
    perform public.homehub_definitions_mutate(h,1,'lighting',gen_random_uuid(),1,jsonb_build_array(
        jsonb_build_object('id',profile,'kind','profile','value',null), jsonb_build_object('id',sched,'kind','schedule','value',null)));
    page := public.homehub_definitions_read(h,1,'lighting',1);
    perform test.check(page->>'cursor' = '2' and jsonb_array_length(page->'items') = 2 and page->'items'->0->'value' = 'null',
        'atomic removal of dependents returns tombstones');
    perform test.check(public.homehub_definitions_read(h,1,'lighting',null)->'items' = '[]', 'snapshot excludes deleted rows');
    perform test.denied(format('select public.homehub_definitions_mutate(%L,1,%L,%L,2,%L)',h,'lighting',gen_random_uuid(),seed), '22023');
    perform test.check(public.homehub_catalog_mutate(h,1,gen_random_uuid(),light,1,null)->'current'->'value' = 'null',
        'catalog device can be deleted after its shared references are removed');
    perform public.homehub_revoke_node(h,1,n_id);
    perform test.actor(node_user::text);
    perform test.denied(format('select public.homehub_definitions_read(%L,1,%L,2)',h,'lighting'));
end;
$$;
rollback;
