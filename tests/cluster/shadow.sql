begin;
do $$
declare
    home uuid := gen_random_uuid();
    manager uuid := gen_random_uuid();
    node_user uuid := gen_random_uuid();
    node uuid := gen_random_uuid();
    device uuid := gen_random_uuid();
    code uuid := gen_random_uuid();
    public_key text := repeat('27',32);
    frame jsonb;
begin
    insert into auth.users(id) values (manager),(node_user);
    insert into homehub_private.homes(id) values (home);
    insert into homehub_private.principals(home_id,user_id,role) values (home,manager,'owner'),(home,node_user,'node');
    set local role anon;
    perform test.denied(format('select public.homehub_shadow_snapshot(%L,1,%L,null)',home,node));
    set local role authenticated;
    perform test.actor(node_user::text);
    perform public.homehub_request_pairing(home,1,node,public_key,code);
    perform test.check(public.homehub_shadow_snapshot(home,1,node,null) = '{"state":"pending"}', 'pending node gets no shared content');
    perform test.denied(format('select public.homehub_shadow_snapshot(%L,1,%L,null)',home,gen_random_uuid()));
    perform test.actor(manager::text,'aal2');
    perform public.homehub_approve_node(home,1,node,public_key,code);
    perform public.homehub_catalog_mutate(home,1,gen_random_uuid(),device,0,'{"adapter":"climate","vendorRef":"112233445566","name":"AC","room":""}');
    perform public.homehub_definitions_mutate(home,1,'climate',gen_random_uuid(),0,jsonb_build_array(jsonb_build_object(
        'id',gen_random_uuid(),'kind','group','value',jsonb_build_object('name','AC','actions',jsonb_build_object(device,'{"power":0}'::jsonb)))));
    perform test.actor(node_user::text);
    frame := public.homehub_shadow_snapshot(home,1,node,null);
    perform test.check(frame->'revisions' = '{"catalog":1,"climate":1,"lighting":0}' and
        frame->'snapshot'->'catalog'->'items'->0->>'id'=device::text and
        frame->'snapshot'->'climate'->'items'->0->'value'->'actions'->device::text = '{"power":0}', 'one locked snapshot includes both device and group');
    perform test.check(public.homehub_shadow_snapshot(home,1,node,frame->'revisions')->'snapshot' = 'null', 'polling unchanged revisions sends no documents');
    perform test.actor(manager::text,'aal2');
    perform test.check(public.homehub_list_nodes(home,1)->0->>'lastSeen' is not null, 'approved node poll records presence');
    perform public.homehub_revoke_node(home,1,node);
    perform test.actor(node_user::text);
    perform test.denied(format('select public.homehub_shadow_snapshot(%L,1,%L,null)',home,node));
end;
$$;
rollback;
