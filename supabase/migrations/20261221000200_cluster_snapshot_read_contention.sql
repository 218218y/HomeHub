begin;

create or replace function homehub_private.shadow_snapshot(p_home uuid,p_protocol integer,p_node uuid,p_known jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := auth.uid();
    approved timestamptz;
    seen timestamptz;
    observed timestamptz := clock_timestamp();
    version integer;
    revisions jsonb;
begin
    -- Authentication, node approval and revision heads come from one MVCC
    -- snapshot. Polling unchanged heads needs no lock on the home row.
    select n.approved_at,n.last_seen,h.protocol,jsonb_build_object('catalog',h.catalog_head,
        'climate',coalesce((select revision from homehub_private.definition_streams where home_id=p_home and adapter='climate'),0),
        'lighting',coalesce((select revision from homehub_private.definition_streams where home_id=p_home and adapter='lighting'),0))
    into approved,seen,version,revisions
    from homehub_private.homes h
    join homehub_private.principals p on p.home_id=h.id
    join homehub_private.nodes n on n.home_id=h.id and n.principal_id=p.user_id
    where h.id=p_home and p.user_id=actor and p.role='node' and p.revoked_at is null
        and n.node_id=p_node and n.revoked_at is null;
    if not found then raise sqlstate '42501' using message='HomeHub node denied'; end if;
    if p_protocol is distinct from version then raise sqlstate '22023' using message='HomeHub protocol mismatch'; end if;
    if approved is null then return jsonb_build_object('state','pending'); end if;

    if p_known = revisions then
        if seen is null or seen < observed - interval '30 seconds' then
            -- Presence is advisory. The legacy write path locks the home
            -- before the node; this path never waits for either lock.
            with present as (
                select home_id,node_id from homehub_private.nodes
                where home_id=p_home and node_id=p_node and principal_id=actor
                    and approved_at is not null and revoked_at is null
                    and (last_seen is null or last_seen < observed - interval '30 seconds')
                for no key update skip locked
            )
            update homehub_private.nodes n set last_seen=observed
            from present p where n.home_id=p.home_id and n.node_id=p.node_id;
        end if;
        return jsonb_build_object('state','approved','revisions',revisions,'snapshot',null);
    end if;

    -- A full catalogue still uses the existing serialization boundary so
    -- definitions cannot be read against a different catalogue revision.
    perform homehub_private.require_principal(p_home,p_protocol,array['node']);
    select n.approved_at,n.last_seen into approved,seen from homehub_private.nodes n
    where n.home_id=p_home and n.node_id=p_node and n.principal_id=actor and n.revoked_at is null;
    if not found then raise sqlstate '42501' using message='HomeHub node denied'; end if;
    if approved is null then return jsonb_build_object('state','pending'); end if;
    if seen is null or seen < observed - interval '30 seconds' then
        update homehub_private.nodes set last_seen=observed where home_id=p_home and node_id=p_node;
    end if;

    select jsonb_build_object('catalog',catalog_head,
        'climate',coalesce((select revision from homehub_private.definition_streams where home_id=p_home and adapter='climate'),0),
        'lighting',coalesce((select revision from homehub_private.definition_streams where home_id=p_home and adapter='lighting'),0))
    into revisions from homehub_private.homes where id=p_home;
    return jsonb_build_object('state','approved','revisions',revisions,'snapshot',
        case when p_known = revisions then null else jsonb_build_object(
            'catalog',homehub_private.catalog_read(p_home,p_protocol,null),
            'climate',homehub_private.definitions_read(p_home,p_protocol,'climate',null),
            'lighting',homehub_private.definitions_read(p_home,p_protocol,'lighting',null)) end);
end;
$$;

commit;
