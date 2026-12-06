begin;
insert into auth.users (id)
select ('00000000-0000-4000-8000-' || lpad(id::text, 12, '0'))::uuid from generate_series(1, 5) id;
insert into homehub_private.homes (id) values ('10000000-0000-4000-8000-000000000001'), ('10000000-0000-4000-8000-000000000002');
insert into homehub_private.principals (home_id, user_id, role)
select ('10000000-0000-4000-8000-00000000000' || home)::uuid,
       ('00000000-0000-4000-8000-' || lpad(id::text, 12, '0'))::uuid, role
from (values (1, 1, 'owner'), (1, 2, 'node'), (1, 3, 'node'), (1, 4, 'view'), (2, 5, 'owner')) as principal(home, id, role);
insert into homehub_private.nodes (home_id,node_id,principal_id,public_key,approved_at)
values ('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000002',decode(repeat('01',32),'hex'),clock_timestamp());

set local role anon;
select test.denied($s$select public.homehub_catalog_read('10000000-0000-4000-8000-000000000001',1,null)$s$);
set local role authenticated;
do $$
declare
    home uuid := '10000000-0000-4000-8000-000000000001';
    other_home uuid := '10000000-0000-4000-8000-000000000002';
    owner_actor text := '00000000-0000-4000-8000-000000000001';
    id uuid := gen_random_uuid();
    mutation uuid := gen_random_uuid();
    label jsonb := '{"adapter":"climate","vendorRef":"010203040506","name":"מעבדה","room":"חדר"}';
    edited jsonb := label || '{"name":"מזגן"}';
    first jsonb;
    page jsonb;
begin
    perform test.actor(owner_actor,'aal2');
    perform test.denied('select * from homehub_private.catalog_changes');
    perform test.denied(format('select public.homehub_catalog_mutate(%L,1,%L,%L,0,%L)',home,mutation,id,
        label || '{"ip":"192.168.0.23"}'), '22023');
    first := public.homehub_catalog_mutate(home,1,mutation,id,0,label);
    perform test.check(first->>'status' = 'applied' and first->'current'->>'revision' = '1', 'canonical device committed');
    perform test.check(public.homehub_catalog_mutate(home,1,mutation,id,0,label) = first, 'lost response is replayed');
    perform test.denied(format('select public.homehub_catalog_mutate(%L,1,%L,%L,0,%L)',home,mutation,id,edited), '22023');
    perform test.check(public.homehub_catalog_mutate(home,1,gen_random_uuid(),gen_random_uuid(),0,label)->'current'->>'id' = id::text,
        'stable vendor identity prevents duplicate seed');

    perform test.actor('00000000-0000-4000-8000-000000000002');
    page := public.homehub_catalog_read(home,1,null);
    perform test.check(page->>'kind' = 'snapshot' and page->>'cursor' = '1' and page->'items'->0 = first->'current', 'approved replica reads a consistent snapshot');
    perform test.denied(format('select public.homehub_catalog_mutate(%L,1,%L,%L,1,%L)',home,gen_random_uuid(),id,edited));
    perform test.actor('00000000-0000-4000-8000-000000000003');
    perform test.denied(format('select public.homehub_catalog_read(%L,1,null)',home));
    perform test.actor('00000000-0000-4000-8000-000000000004');
    perform test.denied(format('select public.homehub_catalog_read(%L,1,null)',home));
    perform test.actor('00000000-0000-4000-8000-000000000005','aal2');
    perform test.check(jsonb_array_length(public.homehub_catalog_read(other_home,1,null)->'items') = 0, 'catalog isolated across homes');
    perform test.denied(format('select public.homehub_catalog_read(%L,1,null)',home));

    perform test.actor(owner_actor,'aal2');
    perform test.denied(format('select public.homehub_catalog_mutate(%L,1,%L,%L,1,%L)',home,gen_random_uuid(),id,
        label || '{"vendorRef":"010203040508"}'), '22023');
    perform test.check(public.homehub_catalog_mutate(home,1,gen_random_uuid(),id,1,edited)->>'status' = 'applied', 'owner edits current revision');
    perform test.check(public.homehub_catalog_mutate(home,1,gen_random_uuid(),id,1,label)->>'status' = 'conflict', 'stale edit reports conflict');
    page := public.homehub_catalog_read(home,1,1);
    perform test.check(page->>'kind' = 'delta' and page->>'cursor' = '2' and page->'items'->0->'value' = edited, 'delta catches up');
    for revision in 2..256 loop
        perform test.check(public.homehub_catalog_mutate(home,1,gen_random_uuid(),id,revision,edited)->>'status' = 'applied',
            'retention fixture mutation');
    end loop;
    perform public.homehub_catalog_mutate(home,1,gen_random_uuid(),id,257,null);
    page := public.homehub_catalog_read(home,1,2);
    perform test.check(page->>'kind' = 'delta' and jsonb_array_length(page->'items') = 256 and
        page->'items'->255->'value' = 'null'::jsonb, 'full delta includes ordered tombstone');
    page := public.homehub_catalog_read(home,1,1);
    perform test.check(page->>'kind' = 'snapshot' and page->>'cursor' = '258' and page->'items' = '[]'::jsonb, 'old replica resnapshots');
    perform test.check(public.homehub_catalog_mutate(home,1,gen_random_uuid(),id,258,label)->>'status' = 'conflict', 'stale data cannot resurrect');
    perform test.check(public.homehub_catalog_mutate(home,1,gen_random_uuid(),gen_random_uuid(),0,label)->>'status' = 'conflict',
        'reimport cannot bypass the tombstone');
    perform test.denied(format('select public.homehub_catalog_read(%L,1,259)',home), '22023');
    perform public.homehub_revoke_node(home,1,'20000000-0000-4000-8000-000000000002');
    perform test.actor('00000000-0000-4000-8000-000000000002');
    perform test.denied(format('select public.homehub_catalog_read(%L,1,258)',home));
end;
$$;
rollback;
