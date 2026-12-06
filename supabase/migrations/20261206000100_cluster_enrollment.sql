-- Lab control plane. Only the explicitly granted RPCs are exposed through the Data API.
begin;

create schema homehub_private;
revoke all on schema homehub_private from public, anon, authenticated;
grant usage on schema homehub_private to authenticated;

create table homehub_private.homes (
    id uuid primary key default gen_random_uuid(),
    protocol integer not null default 1 check (protocol > 0)
);

create table homehub_private.principals (
    home_id uuid not null references homehub_private.homes (id),
    user_id uuid primary key references auth.users (id),
    role text not null check (role in ('owner', 'control', 'view', 'node')),
    revoked_at timestamptz,
    unique (home_id, user_id)
);

create table homehub_private.nodes (
    home_id uuid not null,
    node_id uuid not null,
    principal_id uuid not null,
    public_key bytea not null check (octet_length(public_key) = 32),
    pairing_hash bytea check (octet_length(pairing_hash) = 32),
    pairing_expires_at timestamptz,
    approved_at timestamptz,
    revoked_at timestamptz,
    last_seen timestamptz,
    primary key (home_id, node_id),
    unique (home_id, principal_id),
    unique (home_id, public_key),
    foreign key (home_id, principal_id) references homehub_private.principals (home_id, user_id),
    check ((pairing_hash is null) = (pairing_expires_at is null)),
    check (approved_at is null or pairing_hash is null)
);

alter table homehub_private.homes enable row level security;
alter table homehub_private.principals enable row level security;
alter table homehub_private.nodes enable row level security;
revoke all on all tables in schema homehub_private from public, anon, authenticated;

-- All home operations take the same row lock and check membership afterwards.
-- Approval, revocation and contact therefore serialize even with an already-issued JWT.
create function homehub_private.require_principal(p_home uuid, p_protocol integer, p_roles text[])
returns uuid language plpgsql set search_path = '' as $$
declare
    v_user uuid := auth.uid();
    v_protocol integer;
    v_role text;
begin
    if v_user is null or not exists (
        select from homehub_private.principals
        where home_id = p_home and user_id = v_user and revoked_at is null and role = any(p_roles)
    ) then
        raise sqlstate '42501' using message = 'HomeHub principal denied';
    end if;

    select protocol into strict v_protocol from homehub_private.homes where id = p_home for update;
    select role into v_role from homehub_private.principals
        where home_id = p_home and user_id = v_user and revoked_at is null and role = any(p_roles);

    if v_role is null or (v_role = 'owner' and auth.jwt()->>'aal' is distinct from 'aal2') then
        raise sqlstate '42501' using message = 'HomeHub principal denied';
    end if;
    if p_protocol is distinct from v_protocol then
        raise sqlstate '22023' using message = 'HomeHub protocol mismatch';
    end if;
    return v_user;
end;
$$;

create function homehub_private.request_pairing(p_home uuid, p_protocol integer, p_node uuid, p_key text, p_code uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid := homehub_private.require_principal(p_home, p_protocol, array['node']);
    v_key bytea;
    v_hash bytea;
    v_pending homehub_private.nodes%rowtype;
begin
    if p_node is null or p_code is null or p_key is null or p_key !~ '^[a-f0-9]{64}$' then
        raise sqlstate '22023' using message = 'Invalid HomeHub pairing request';
    end if;
    v_key := decode(p_key, 'hex');
    v_hash := sha256(uuid_send(p_code));
    select * into v_pending from homehub_private.nodes where home_id = p_home and principal_id = v_user;

    if not found then
        insert into homehub_private.nodes (home_id, node_id, principal_id, public_key, pairing_hash, pairing_expires_at)
        values (p_home, p_node, v_user, v_key, v_hash, clock_timestamp() + interval '10 minutes');
    elsif v_pending.revoked_at is not null or v_pending.node_id <> p_node or v_pending.public_key <> v_key then
        raise sqlstate '42501' using message = 'HomeHub node binding denied';
    elsif v_pending.approved_at is null then
        update homehub_private.nodes set pairing_hash = v_hash, pairing_expires_at = clock_timestamp() + interval '10 minutes'
        where home_id = p_home and node_id = p_node
          and (pairing_hash <> v_hash or pairing_expires_at <= clock_timestamp());
    end if;
exception when unique_violation then
    raise sqlstate '42501' using message = 'HomeHub node binding denied';
end;
$$;

create function homehub_private.approve_node(p_home uuid, p_protocol integer, p_node uuid, p_key text, p_code uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_principal(p_home, p_protocol, array['owner']);
    update homehub_private.nodes n
    set approved_at = clock_timestamp(), pairing_hash = null, pairing_expires_at = null
    from homehub_private.principals p
    where n.home_id = p_home and n.node_id = p_node and encode(n.public_key, 'hex') = p_key
      and n.pairing_hash = sha256(uuid_send(p_code)) and n.pairing_expires_at > clock_timestamp()
      and n.approved_at is null and n.revoked_at is null
      and p.home_id = n.home_id and p.user_id = n.principal_id and p.role = 'node' and p.revoked_at is null;

    if not found then raise sqlstate '42501' using message = 'HomeHub pairing denied'; end if;
end;
$$;

create function homehub_private.revoke_node(p_home uuid, p_protocol integer, p_node uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid;
    v_now timestamptz;
begin
    perform homehub_private.require_principal(p_home, p_protocol, array['owner']);
    v_now := clock_timestamp();
    update homehub_private.nodes set revoked_at = coalesce(revoked_at, v_now), pairing_hash = null, pairing_expires_at = null
    where home_id = p_home and node_id = p_node returning principal_id into v_user;
    if not found then raise sqlstate '42501' using message = 'HomeHub revocation denied'; end if;
    update homehub_private.principals set revoked_at = coalesce(revoked_at, v_now) where home_id = p_home and user_id = v_user;
end;
$$;

create function homehub_private.contact(p_home uuid, p_protocol integer, p_node uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid := homehub_private.require_principal(p_home, p_protocol, array['node']);
    v_seen timestamptz;
begin
    update homehub_private.nodes set last_seen = clock_timestamp()
    where home_id = p_home and node_id = p_node and principal_id = v_user
      and approved_at is not null and revoked_at is null
    returning last_seen into v_seen;

    if not found then raise sqlstate '42501' using message = 'HomeHub node denied'; end if;
    return jsonb_build_object('nodeId', p_node, 'lastSeen', v_seen, 'protocol', p_protocol);
end;
$$;

create function homehub_private.list_nodes(p_home uuid, p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_principal(p_home, p_protocol, array['owner']);
    return coalesce((select jsonb_agg(jsonb_build_object(
        'nodeId', node_id, 'publicKey', encode(public_key, 'hex'), 'lastSeen', last_seen,
        'state', case when revoked_at is not null then 'revoked' when approved_at is not null then 'approved'
                      when pairing_expires_at > clock_timestamp() then 'pending' else 'expired' end
    ) order by node_id) from homehub_private.nodes where home_id = p_home), '[]'::jsonb);
end;
$$;

create function public.homehub_request_pairing(p_home uuid, p_protocol integer, p_node uuid, p_key text, p_code uuid)
returns void language sql set search_path = '' as $$
    select homehub_private.request_pairing(p_home, p_protocol, p_node, p_key, p_code);
$$;
create function public.homehub_approve_node(p_home uuid, p_protocol integer, p_node uuid, p_key text, p_code uuid)
returns void language sql set search_path = '' as $$
    select homehub_private.approve_node(p_home, p_protocol, p_node, p_key, p_code);
$$;
create function public.homehub_revoke_node(p_home uuid, p_protocol integer, p_node uuid)
returns void language sql set search_path = '' as $$
    select homehub_private.revoke_node(p_home, p_protocol, p_node);
$$;
create function public.homehub_contact(p_home uuid, p_protocol integer, p_node uuid)
returns jsonb language sql set search_path = '' as $$
    select homehub_private.contact(p_home, p_protocol, p_node);
$$;
create function public.homehub_list_nodes(p_home uuid, p_protocol integer)
returns jsonb language sql set search_path = '' as $$
    select homehub_private.list_nodes(p_home, p_protocol);
$$;

revoke all on all functions in schema homehub_private from public, anon, authenticated, service_role;
grant execute on function
    homehub_private.request_pairing(uuid, integer, uuid, text, uuid),
    homehub_private.approve_node(uuid, integer, uuid, text, uuid),
    homehub_private.revoke_node(uuid, integer, uuid),
    homehub_private.contact(uuid, integer, uuid),
    homehub_private.list_nodes(uuid, integer)
to authenticated;

revoke all on function public.homehub_request_pairing(uuid, integer, uuid, text, uuid),
    public.homehub_approve_node(uuid, integer, uuid, text, uuid), public.homehub_revoke_node(uuid, integer, uuid),
    public.homehub_contact(uuid, integer, uuid), public.homehub_list_nodes(uuid, integer)
from public, anon, authenticated, service_role;
grant execute on function public.homehub_request_pairing(uuid, integer, uuid, text, uuid),
    public.homehub_approve_node(uuid, integer, uuid, text, uuid), public.homehub_revoke_node(uuid, integer, uuid),
    public.homehub_contact(uuid, integer, uuid), public.homehub_list_nodes(uuid, integer)
to authenticated;

commit;
