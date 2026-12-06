begin;

create function homehub_private.shadow_snapshot(p_home uuid,p_protocol integer,p_node uuid,p_known jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    member homehub_private.nodes%rowtype;
    observed timestamptz := clock_timestamp();
    revisions jsonb;
begin
    select * into member from homehub_private.nodes where home_id=p_home and node_id=p_node
        and principal_id=actor and revoked_at is null;
    if not found then raise sqlstate '42501' using message='HomeHub node denied'; end if;
    if member.approved_at is null then
        return jsonb_build_object('state','pending');
    end if;
    if member.last_seen is null or member.last_seen < observed - interval '30 seconds' then
        update homehub_private.nodes set last_seen=observed where home_id=p_home and node_id=p_node;
    end if;

    select jsonb_build_object('catalog',catalog_head,
        'climate',coalesce((select revision from homehub_private.definition_streams where home_id=p_home and adapter='climate'),0),
        'lighting',coalesce((select revision from homehub_private.definition_streams where home_id=p_home and adapter='lighting'),0))
    into revisions from homehub_private.homes where id=p_home;

    -- require_principal holds the home row lock. All three reads observe the same references.
    return jsonb_build_object('state','approved','revisions',revisions,'snapshot',
        case when p_known = revisions then null else jsonb_build_object(
            'catalog',homehub_private.catalog_read(p_home,p_protocol,null),
            'climate',homehub_private.definitions_read(p_home,p_protocol,'climate',null),
            'lighting',homehub_private.definitions_read(p_home,p_protocol,'lighting',null)) end);
end;
$$;

create function public.homehub_shadow_snapshot(p_home uuid,p_protocol integer,p_node uuid,p_known jsonb)
returns jsonb language sql set search_path = '' as $$
    select homehub_private.shadow_snapshot(p_home,p_protocol,p_node,p_known);
$$;

revoke all on function homehub_private.shadow_snapshot(uuid,integer,uuid,jsonb), public.homehub_shadow_snapshot(uuid,integer,uuid,jsonb)
from public, anon, authenticated, service_role;
grant execute on function homehub_private.shadow_snapshot(uuid,integer,uuid,jsonb), public.homehub_shadow_snapshot(uuid,integer,uuid,jsonb)
to authenticated;

commit;
