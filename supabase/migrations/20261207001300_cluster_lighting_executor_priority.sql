begin;

alter table homehub_private.homes add column lighting_executor_order uuid[] not null default '{}'
    check (cardinality(lighting_executor_order)<=3);
alter table homehub_private.lighting_power_bindings
    add column ready_revision bigint,
    add column ready_until timestamptz;

create function homehub_private.advance_lighting_binding_revision()
returns trigger language plpgsql set search_path='' as $$
begin
    -- Catalog identities are immutable through the mutation API. Carry an
    -- approved binding across label/room changes, and expire its readiness.
    update homehub_private.lighting_power_bindings set catalog_revision=new.revision,
        ready_revision=null,ready_until=null
    where home_id=old.home_id and device_id=old.id and catalog_revision=old.revision;
    return null;
end;
$$;
revoke all on function homehub_private.advance_lighting_binding_revision() from public,anon,authenticated,service_role;
create trigger advance_lighting_binding_revision after update of revision on homehub_private.catalog_devices
for each row when (old.adapter='lighting' and new.adapter=old.adapter and new.vendor_ref=old.vendor_ref
    and new.home_id=old.home_id and new.id=old.id and not old.deleted and not new.deleted and new.revision>old.revision)
execute function homehub_private.advance_lighting_binding_revision();

create function homehub_private.lighting_executor_order(p_home uuid,p_protocol integer,p_nodes uuid[])
returns jsonb language plpgsql security definer set search_path='' as $$
begin
    perform homehub_private.require_principal(p_home,p_protocol,array['owner']);
    if p_nodes is not null then
        if cardinality(p_nodes)>3 or coalesce(array_ndims(p_nodes),1)<>1
           or (select count(distinct node_id) from unnest(p_nodes) node_id)<>cardinality(p_nodes)
           or exists(select from unnest(p_nodes) as requested(node_id) where not exists(
               select from homehub_private.nodes n
               join homehub_private.principals p on p.home_id=n.home_id and p.user_id=n.principal_id
                   and p.role='node' and p.revoked_at is null
               where n.home_id=p_home and n.node_id=requested.node_id and n.approved_at is not null
                   and n.revoked_at is null)) then
            raise sqlstate '22023' using message='Select up to three distinct approved Lighting executors';
        end if;
        update homehub_private.homes set lighting_executor_order=p_nodes where id=p_home;
    end if;
    return (select to_jsonb(lighting_executor_order) from homehub_private.homes where id=p_home);
end;
$$;

create function public.homehub_lighting_executor_order(p_home uuid,p_protocol integer,p_nodes uuid[])
returns jsonb language sql set search_path='' as $$
    select homehub_private.lighting_executor_order(p_home,p_protocol,p_nodes);
$$;

create function homehub_private.lighting_power_report_ready(p_home uuid,p_protocol integer,p_node uuid,p_version integer,
    p_device uuid,p_revision bigint)
returns text language plpgsql security definer set search_path='' as $$
declare ready text;
begin
    ready := homehub_private.lighting_power_plan_readiness(p_home,p_protocol,p_node,p_version,p_device,p_revision);
    if ready='ready' then
        update homehub_private.lighting_power_bindings set ready_revision=p_revision,
            ready_until=clock_timestamp()+interval '18 seconds'
        where home_id=p_home and node_id=p_node and device_id=p_device and catalog_revision=p_revision;
    end if;
    return ready;
end;
$$;

create function public.homehub_lighting_power_report_ready(p_home uuid,p_protocol integer,p_node uuid,p_version integer,
    p_device uuid,p_revision bigint)
returns text language sql set search_path='' as $$
    select homehub_private.lighting_power_report_ready(p_home,p_protocol,p_node,p_version,p_device,p_revision);
$$;

revoke all on function
    homehub_private.lighting_executor_order(uuid,integer,uuid[]),
    public.homehub_lighting_executor_order(uuid,integer,uuid[]),
    homehub_private.lighting_power_report_ready(uuid,integer,uuid,integer,uuid,bigint),
    public.homehub_lighting_power_report_ready(uuid,integer,uuid,integer,uuid,bigint)
from public,anon,authenticated,service_role;
grant execute on function
    homehub_private.lighting_executor_order(uuid,integer,uuid[]),
    public.homehub_lighting_executor_order(uuid,integer,uuid[]),
    homehub_private.lighting_power_report_ready(uuid,integer,uuid,integer,uuid,bigint),
    public.homehub_lighting_power_report_ready(uuid,integer,uuid,integer,uuid,bigint)
to authenticated;

create or replace function homehub_private.lighting_power_plan_claim(p_home uuid,p_protocol integer,p_node uuid,p_version integer,
    p_device uuid,p_occurrence timestamptz,p_device_revision bigint,p_definition_revision bigint,p_power boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
    now_db timestamptz;
    minute_due timestamptz;
    candidate jsonb;
    preferred_peers integer;
    catalog homehub_private.catalog_devices%rowtype;
    execution homehub_private.lighting_power_executions%rowtype;
begin
    -- This acquires the home lock used by the catalog, definitions, binding and begin.
    perform homehub_private.require_lighting_executor(p_home,p_protocol,p_node,1);
    if p_version is distinct from 2 then raise sqlstate '42501' using message='Lighting executor version denied'; end if;
    if p_occurrence is null or not isfinite(p_occurrence) or p_power is null then return null; end if;
    now_db := clock_timestamp();
    if now_db<p_occurrence or now_db>=p_occurrence+interval '12 seconds' then return null; end if;

    select d.* into catalog from homehub_private.catalog_devices d
        join homehub_private.lighting_power_bindings b on b.home_id=d.home_id and b.device_id=d.id
          and b.node_id=p_node and b.catalog_revision=d.revision
        where d.home_id=p_home and d.id=p_device and d.adapter='lighting' and not d.deleted and d.revision=p_device_revision;
    if not found or not exists(select from homehub_private.definition_streams s
        where s.home_id=p_home and s.adapter='lighting' and s.revision=p_definition_revision) then return null; end if;

    minute_due := date_bin(interval '1 minute',p_occurrence,'2000-01-01T00:00:00Z'::timestamptz);
    candidate := homehub_private.lighting_power_plan(p_home,p_device,minute_due);
    if (candidate->>'occurrenceUtc')::timestamptz is distinct from p_occurrence
       or (candidate->>'power')::boolean is distinct from p_power then return null; end if;

    now_db := clock_timestamp();
    if now_db<p_occurrence or now_db>=p_occurrence+interval '12 seconds' then return null; end if;
    -- Prefer freshly observed, approved peers only near the start of an occurrence.
    -- The remaining dispatch window is open to every eligible node.
    if now_db<p_occurrence+interval '4.5 seconds' then
        select count(*) into preferred_peers
        from homehub_private.homes h
        cross join lateral unnest(h.lighting_executor_order) with ordinality as chosen(node_id, preference)
        join homehub_private.nodes n on n.home_id=h.id and n.node_id=chosen.node_id
            and n.approved_at is not null and n.revoked_at is null
        join homehub_private.principals p on p.home_id=n.home_id and p.user_id=n.principal_id
            and p.role='node' and p.revoked_at is null
        join homehub_private.lighting_power_bindings b on b.home_id=n.home_id and b.node_id=n.node_id
            and b.device_id=p_device and b.catalog_revision=catalog.revision and b.ready_revision=catalog.revision
            and b.ready_until>now_db
        where h.id=p_home and chosen.preference<coalesce(array_position(h.lighting_executor_order,p_node),4);
        if preferred_peers>0 and now_db<p_occurrence+interval '3 seconds'
            +(least(preferred_peers,2)-1)*interval '1.5 seconds' then return null; end if;
    end if;
    update homehub_private.lighting_power_executions set state='expired'
        where home_id=p_home and device_id=p_device and state='claimed' and claim_deadline<=now_db;
    update homehub_private.lighting_power_executions set state='unknown'
        where home_id=p_home and device_id=p_device and state='dispatching' and send_deadline<=now_db;
    if exists(select from homehub_private.lighting_power_executions
        where home_id=p_home and device_id=p_device and state in ('claimed','dispatching','unknown')) then return null; end if;

    insert into homehub_private.lighting_power_executions as e
        (home_id,device_id,minute_utc,node_id,token,plan,state,claim_deadline,send_deadline,catalog_revision)
    values (p_home,p_device,minute_due,p_node,gen_random_uuid(),candidate,'claimed',
        least(now_db+interval '3 seconds',p_occurrence+interval '12 seconds'),p_occurrence+interval '12 seconds',catalog.revision)
    on conflict (home_id,device_id,minute_utc) do update
        set node_id=excluded.node_id,token=excluded.token,plan=excluded.plan,state=excluded.state,
            claim_deadline=excluded.claim_deadline,send_deadline=excluded.send_deadline,catalog_revision=excluded.catalog_revision
        where e.state='expired'
    returning * into execution;
    if not found then return null; end if;
    return jsonb_build_object('id',execution.id,'token',execution.token,'vendorRef',catalog.vendor_ref,
        'power',candidate->'power','occurrenceUtc',candidate->'occurrenceUtc');
end;
$$;

commit;
