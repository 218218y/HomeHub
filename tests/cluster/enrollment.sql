begin;
insert into auth.users (id)
select ('00000000-0000-4000-8000-' || lpad(id::text, 12, '0'))::uuid from generate_series(1, 8) id;
insert into homehub_private.homes (id) values ('10000000-0000-4000-8000-000000000001'), ('10000000-0000-4000-8000-000000000002');
insert into homehub_private.principals (home_id, user_id, role)
select ('10000000-0000-4000-8000-00000000000' || home)::uuid,
       ('00000000-0000-4000-8000-' || lpad(id::text, 12, '0'))::uuid, role
from (values (1, 1, 'owner'), (1, 2, 'node'), (1, 3, 'node'), (1, 4, 'node'), (1, 5, 'view'),
             (1, 6, 'control'), (2, 7, 'owner'), (2, 8, 'node')) as principal(home, id, role);

set local role anon;
select test.denied($s$select public.homehub_list_nodes('10000000-0000-4000-8000-000000000001',1)$s$);
select test.denied($s$select * from homehub_private.nodes$s$);
set local role authenticated;
select test.actor('00000000-0000-4000-8000-000000000002');
select test.denied($s$select * from homehub_private.nodes$s$);
select test.denied($s$update homehub_private.nodes set approved_at=clock_timestamp()$s$);
select test.denied($s$select homehub_private.require_principal('10000000-0000-4000-8000-000000000001',1,array['node'])$s$);
select test.denied($s$select public.homehub_request_pairing('10000000-0000-4000-8000-000000000002',1,
    '20000000-0000-4000-8000-000000000002',repeat('01',32),'30000000-0000-4000-8000-000000000001')$s$);
select test.denied($s$select public.homehub_request_pairing('10000000-0000-4000-8000-000000000001',null,
    '20000000-0000-4000-8000-000000000002',repeat('01',32),'30000000-0000-4000-8000-000000000001')$s$, '22023');
select public.homehub_request_pairing('10000000-0000-4000-8000-000000000001',1,
    '20000000-0000-4000-8000-000000000002',repeat('01',32),'30000000-0000-4000-8000-000000000001');
select test.denied($s$select public.homehub_contact('10000000-0000-4000-8000-000000000001',1,'20000000-0000-4000-8000-000000000002')$s$);
select test.denied($s$select public.homehub_approve_node('10000000-0000-4000-8000-000000000001',1,
    '20000000-0000-4000-8000-000000000002',repeat('01',32),'30000000-0000-4000-8000-000000000001')$s$);

select test.actor('00000000-0000-4000-8000-000000000005');
select test.denied($s$select public.homehub_list_nodes('10000000-0000-4000-8000-000000000001',1)$s$);
select test.actor('00000000-0000-4000-8000-000000000006');
select test.denied($s$select public.homehub_revoke_node('10000000-0000-4000-8000-000000000001',1,'20000000-0000-4000-8000-000000000002')$s$);
select test.actor('00000000-0000-4000-8000-000000000007','aal2');
select test.denied($s$select public.homehub_list_nodes('10000000-0000-4000-8000-000000000001',1)$s$);
select test.check(public.homehub_list_nodes('10000000-0000-4000-8000-000000000002',1) = '[]', 'other home has no nodes');

select test.actor('00000000-0000-4000-8000-000000000001');
select test.denied($s$select public.homehub_approve_node('10000000-0000-4000-8000-000000000001',1,
    '20000000-0000-4000-8000-000000000002',repeat('01',32),'30000000-0000-4000-8000-000000000001')$s$);
select test.actor('00000000-0000-4000-8000-000000000001','aal2');
select test.denied($s$select public.homehub_approve_node('10000000-0000-4000-8000-000000000001',1,
    '20000000-0000-4000-8000-000000000002',repeat('02',32),'30000000-0000-4000-8000-000000000001')$s$);
reset role;
update homehub_private.nodes set pairing_expires_at = clock_timestamp() - interval '1 second';
set local role authenticated;
select test.denied($s$select public.homehub_approve_node('10000000-0000-4000-8000-000000000001',1,
    '20000000-0000-4000-8000-000000000002',repeat('01',32),'30000000-0000-4000-8000-000000000001')$s$);

-- Three independent principals pair into one lab home; a fourth principal is isolated in another home.
do $$
declare
    home uuid := '10000000-0000-4000-8000-000000000001';
    node uuid;
    node_actor text;
    owner_actor text := '00000000-0000-4000-8000-000000000001';
    key text;
    code uuid;
begin
    for i in 2..4 loop
        node_actor := '00000000-0000-4000-8000-00000000000' || i;
        node := ('20000000-0000-4000-8000-00000000000' || i)::uuid;
        key := repeat('0' || (i-1),32);
        code := ('30000000-0000-4000-8000-00000000000' || i)::uuid;
        perform test.actor(node_actor);
        perform public.homehub_request_pairing(home,1,node,key,code);
        perform test.actor(owner_actor,'aal2');
        if i = 2 then
            perform test.denied(format('select public.homehub_approve_node(%L,1,%L,%L,%L)',home,node,key,
                '30000000-0000-4000-8000-000000000001'));
        end if;
        perform public.homehub_approve_node(home,1,node,key,code);
        perform test.denied(format('select public.homehub_approve_node(%L,1,%L,%L,%L)',home,node,key,code));
        perform test.actor(node_actor);
        perform test.check(public.homehub_contact(home,1,node)->>'nodeId' = node::text, 'paired node contact');
    end loop;
    perform test.denied(format('select public.homehub_contact(%L,1,%L)',home,'20000000-0000-4000-8000-000000000002'));
    perform test.actor(owner_actor,'aal2');
    perform test.check(jsonb_array_length(public.homehub_list_nodes(home,1)) = 3, 'three enrolled nodes');
    perform public.homehub_revoke_node(home,1,node);
    perform public.homehub_revoke_node(home,1,node);
    perform test.actor(node_actor);
    perform test.denied(format('select public.homehub_contact(%L,1,%L)',home,node));
    perform test.denied(format('select public.homehub_request_pairing(%L,1,%L,%L,%L)',home,node,key,code));
end;
$$;
rollback;
