begin;
do $$
declare
    h uuid := gen_random_uuid();
    other_home uuid := gen_random_uuid();
    owner_id uuid := gen_random_uuid();
    node_user uuid := gen_random_uuid();
    pending_user uuid := gen_random_uuid();
    node_id uuid := gen_random_uuid();
    device uuid := gen_random_uuid();
    shortcut uuid := gen_random_uuid();
    other_shortcut uuid := gen_random_uuid();
    mutation uuid := gen_random_uuid();
    value jsonb := jsonb_build_object('v',1,'keyId',repeat('A',43),'nonce',repeat('B',16),'tag',repeat('A',22),'ciphertext','abcd');
    page jsonb;
begin
    insert into auth.users(id) values (owner_id),(node_user),(pending_user);
    insert into homehub_private.homes(id) values (h),(other_home);
    insert into homehub_private.principals(home_id,user_id,role) values
        (h,owner_id,'owner'), (h,node_user,'node'), (h,pending_user,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at)
        values (h,node_id,node_user,decode(repeat('0e',32),'hex'),clock_timestamp());

    set local role anon;
    perform test.denied(format('select public.homehub_dreame_shortcuts_read(%L,1,%L,7,null)',h,device));
    set local role authenticated;
    perform test.actor(pending_user::text);
    perform test.denied(format('select public.homehub_dreame_shortcuts_read(%L,1,%L,7,null)',h,device));
    perform test.actor(owner_id::text);
    perform test.denied(format('select public.homehub_dreame_shortcut_mutate(%L,1,%L,7,%L,%L,0,%L)',h,device,shortcut,mutation,value));
    perform test.actor(owner_id::text,'aal2');
    perform test.denied('select * from homehub_private.dreame_shortcuts');
    perform test.denied(format('select public.homehub_dreame_shortcut_mutate(%L,1,%L,7,%L,%L,0,%L)',
        h,device,shortcut,mutation,value || '{"roomIds":[1,6]}'), '22023');

    perform test.check(public.homehub_dreame_shortcut_mutate(h,1,device,7,shortcut,mutation,0,value) =
        '{"status":"applied","revision":1}', 'owner publishes encrypted shortcut');
    perform test.check(public.homehub_dreame_shortcut_mutate(h,1,device,7,other_shortcut,gen_random_uuid(),0,value) =
        '{"status":"applied","revision":2}', 'independent shortcuts have separate expected revisions');
    perform test.check(public.homehub_dreame_shortcut_mutate(h,1,device,7,shortcut,mutation,0,value) =
        '{"status":"applied","revision":1}', 'exact retry returns original receipt');
    perform test.denied(format('select public.homehub_dreame_shortcut_mutate(%L,1,%L,8,%L,%L,0,%L)',
        h,device,shortcut,mutation,value), '22023');
    perform test.check(public.homehub_dreame_shortcut_mutate(h,1,device,7,shortcut,gen_random_uuid(),0,value) =
        '{"status":"conflict","revision":1}', 'a stale edit conflicts');
    perform test.denied(format('select public.homehub_dreame_shortcut_mutate(%L,1,%L,7,%L,%L,1,%L)',
        h,device,shortcut,gen_random_uuid(),value || jsonb_build_object('keyId',repeat('B',42)||'A')), '22023');
    perform test.check(public.homehub_dreame_shortcut_mutate(h,1,device,7,shortcut,gen_random_uuid(),1,value) =
        '{"status":"applied","revision":3}', 'owner can edit from its last known revision');

    perform test.actor(node_user::text);
    page := public.homehub_dreame_shortcuts_read(h,1,device,7,null);
    perform test.check(page->>'cursor' = '3' and page->>'head' = '3' and
        jsonb_array_length(page->'items') = 2 and page->'items'->1->'value' = value, 'approved node reads current ciphertext');
    perform test.check(public.homehub_dreame_shortcuts_read(h,1,device,8,null) =
        '{"cursor":0,"head":0,"items":[]}', 'floor isolation');
    perform test.denied(format('select public.homehub_dreame_shortcuts_read(%L,1,%L,7,null)',other_home,device));
    perform test.denied(format('select public.homehub_dreame_shortcut_mutate(%L,1,%L,7,%L,%L,3,null)',
        h,device,shortcut,gen_random_uuid()));

    perform test.actor(owner_id::text,'aal2');
    perform public.homehub_dreame_shortcut_mutate(h,1,device,7,shortcut,gen_random_uuid(),3,'null');
    page := public.homehub_dreame_shortcuts_read(h,1,device,7,3);
    perform test.check(page->>'cursor' = '4' and page->'items'->0->'value' = 'null', 'return deletion to offline reader');
    page := public.homehub_dreame_shortcuts_read(h,1,device,7,null);
    perform test.check(page->>'cursor' = '4' and jsonb_array_length(page->'items') = 1, 'snapshot omits deleted shortcut');
    perform test.denied(format('select public.homehub_dreame_shortcut_mutate(%L,1,%L,7,%L,%L,4,%L)',
        h,device,shortcut,gen_random_uuid(),value), '22023');

    for n in 1..25 loop
        shortcut := gen_random_uuid();
        page := public.homehub_dreame_shortcut_mutate(h,1,device,7,shortcut,gen_random_uuid(),0,value);
        perform public.homehub_dreame_shortcut_mutate(h,1,device,7,shortcut,gen_random_uuid(),(page->>'revision')::bigint,null);
    end loop;
    page := public.homehub_dreame_shortcuts_read(h,1,device,7,4);
    perform test.check(page->>'cursor' = '52' and page->>'head' = '54' and jsonb_array_length(page->'items') = 24, 'delta is paginated');
    page := public.homehub_dreame_shortcuts_read(h,1,device,7,52);
    perform test.check(page->>'cursor' = '54' and jsonb_array_length(page->'items') = 1, 'delta returns the final page');
    perform public.homehub_revoke_node(h,1,node_id);
    perform test.actor(node_user::text);
    perform test.denied(format('select public.homehub_dreame_shortcuts_read(%L,1,%L,7,1)',h,device));
end;
$$;
rollback;
