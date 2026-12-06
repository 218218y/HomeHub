-- Database-only simulation of a durable dispatch boundary. No Data API or adapter invokes it.
begin;

create table homehub_private.lab_executions (
    home_id uuid not null,
    id uuid not null default gen_random_uuid(),
    schedule_id uuid not null,
    occurrence_utc timestamptz not null,
    device_id uuid not null,
    edge text not null check (edge in ('start', 'end')),
    definition_revision uuid not null,
    mock_power boolean not null,
    state text not null default 'pending' check (state in ('pending','claimed','dispatching','verified','unknown','missed')),
    admitted_at timestamptz,
    node_id uuid,
    claim_token uuid,
    claim_expires_at timestamptz,
    primary key (home_id,id),
    unique (home_id,schedule_id,occurrence_utc,device_id,edge),
    foreign key (home_id,device_id) references homehub_private.catalog_devices(home_id,id),
    foreign key (home_id,node_id) references homehub_private.nodes(home_id,node_id),
    check ((state in ('pending','missed') and node_id is null and claim_token is null and claim_expires_at is null)
        or (state = 'claimed' and node_id is not null and claim_token is not null and claim_expires_at is not null and admitted_at is not null)
        or (state in ('dispatching','verified','unknown') and node_id is not null and claim_token is not null
            and claim_expires_at is null and admitted_at is not null))
);

-- A device stays blocked even when the sender has disappeared and its outcome is unknown.
create unique index lab_execution_in_flight on homehub_private.lab_executions (home_id,device_id)
    where state in ('claimed','dispatching','unknown');

alter table homehub_private.lab_executions enable row level security;
revoke all on homehub_private.lab_executions from public, anon, authenticated, service_role;

create function homehub_private.require_lab_dispatch_node(p_home uuid, p_protocol integer, p_node uuid)
returns void language plpgsql set search_path = '' as $$
declare
    v_user uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
begin
    if not exists (select from homehub_private.nodes where home_id = p_home and node_id = p_node and principal_id = v_user
                   and approved_at is not null and revoked_at is null) then
        raise sqlstate '42501' using message = 'Lab dispatch node denied';
    end if;
end;
$$;

create function homehub_private.lab_claim(p_home uuid, p_protocol integer, p_node uuid, p_id uuid, p_revision uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
    v_target homehub_private.lab_executions%rowtype;
    v_now timestamptz;
    v_deadline timestamptz;
    v_token uuid;
begin
    perform homehub_private.require_lab_dispatch_node(p_home,p_protocol,p_node);
    v_now := clock_timestamp();
    select * into v_target from homehub_private.lab_executions where home_id = p_home and id = p_id;
    if not found or v_target.definition_revision is distinct from p_revision or v_now < v_target.occurrence_utc
       or not exists (select from homehub_private.catalog_devices where home_id = p_home and id = v_target.device_id and not deleted) then
        return null;
    end if;

    -- A recovered claim can never have started dispatch, as both transitions hold the home row lock.
    update homehub_private.lab_executions e set state = 'pending', node_id = null, claim_token = null, claim_expires_at = null
    where e.home_id = p_home and e.device_id = v_target.device_id and e.state = 'claimed' and (
        e.claim_expires_at <= v_now or exists (
            select from homehub_private.nodes n where n.home_id = e.home_id and n.node_id = e.node_id and n.revoked_at is not null));

    -- A delayed packet or lost acknowledgment is still possible after commit of dispatching.
    update homehub_private.lab_executions set state = 'unknown'
    where home_id = p_home and device_id = v_target.device_id and state = 'dispatching'
      and occurrence_utc + interval '55 seconds' <= v_now;

    select * into strict v_target from homehub_private.lab_executions where home_id = p_home and id = p_id;
    if v_target.state <> 'pending' then return null; end if;
    v_deadline := v_target.occurrence_utc + interval '55 seconds';
    if v_now >= v_deadline or (v_target.admitted_at is null and v_target.mock_power and v_now > v_target.occurrence_utc + interval '12 seconds') then
        update homehub_private.lab_executions set state = 'missed' where home_id = p_home and id = p_id;
        return null;
    end if;
    if exists (select from homehub_private.lab_executions where home_id = p_home and device_id = v_target.device_id
               and state in ('claimed','dispatching','unknown')) then
        return null;
    end if;

    v_token := gen_random_uuid();
    update homehub_private.lab_executions set state = 'claimed', node_id = p_node, claim_token = v_token,
        admitted_at = coalesce(admitted_at,v_now), claim_expires_at = least(v_deadline,v_now + interval '3 seconds')
    where home_id = p_home and id = p_id;
    return v_token;
end;
$$;

create function homehub_private.lab_begin_dispatch(p_home uuid, p_protocol integer, p_node uuid,
    p_id uuid, p_revision uuid, p_token uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
    v_now timestamptz;
begin
    perform homehub_private.require_lab_dispatch_node(p_home,p_protocol,p_node);
    v_now := clock_timestamp();
    update homehub_private.lab_executions e set state = 'dispatching', claim_expires_at = null
    where e.home_id = p_home and e.id = p_id and e.definition_revision = p_revision
      and e.node_id = p_node and e.claim_token = p_token and e.state = 'claimed' and e.claim_expires_at > v_now
      and exists (select from homehub_private.catalog_devices d where d.home_id = e.home_id and d.id = e.device_id and not d.deleted);
    return found;
end;
$$;

create function homehub_private.lab_finish_dispatch(p_home uuid, p_protocol integer, p_node uuid,
    p_id uuid, p_token uuid, p_outcome text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_lab_dispatch_node(p_home,p_protocol,p_node);
    if p_outcome is null or p_outcome not in ('verified','unknown') then
        raise sqlstate '22023' using message = 'Invalid mock dispatch outcome';
    end if;
    update homehub_private.lab_executions set state = p_outcome
    where home_id = p_home and id = p_id and node_id = p_node and claim_token = p_token and state = 'dispatching';
    return found or exists (select from homehub_private.lab_executions where home_id = p_home and id = p_id
                            and node_id = p_node and claim_token = p_token and state = p_outcome);
end;
$$;

revoke all on function homehub_private.require_lab_dispatch_node(uuid,integer,uuid),
    homehub_private.lab_claim(uuid,integer,uuid,uuid,uuid),
    homehub_private.lab_begin_dispatch(uuid,integer,uuid,uuid,uuid,uuid),
    homehub_private.lab_finish_dispatch(uuid,integer,uuid,uuid,uuid,text)
from public, anon, authenticated, service_role;

commit;
