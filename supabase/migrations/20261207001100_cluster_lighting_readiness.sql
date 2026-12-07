begin;

create function homehub_private.lighting_power_readiness(p_home uuid,p_protocol integer,p_node uuid,p_version integer,
    p_device uuid,p_revision bigint)
returns text language plpgsql security definer set search_path='' as $$
begin
    perform homehub_private.require_lighting_executor(p_home,p_protocol,p_node,p_version);
    if not exists(select from homehub_private.lighting_power_bindings b
        join homehub_private.catalog_devices d on d.home_id=b.home_id and d.id=b.device_id and d.revision=b.catalog_revision
        where b.home_id=p_home and b.node_id=p_node and b.device_id=p_device and b.catalog_revision=p_revision
          and d.adapter='lighting' and not d.deleted) then return 'unapproved'; end if;
    if exists(select from homehub_private.lighting_power_executions e
        where e.home_id=p_home and e.device_id=p_device
          and (e.state='unknown' or (e.state='dispatching' and e.send_deadline<=clock_timestamp())))
    then return 'uncertain'; end if;
    return 'ready';
end;
$$;

create function public.homehub_lighting_power_readiness(p_home uuid,p_protocol integer,p_node uuid,p_version integer,
    p_device uuid,p_revision bigint)
returns text language sql set search_path='' as $$
    select homehub_private.lighting_power_readiness(p_home,p_protocol,p_node,p_version,p_device,p_revision);
$$;

create function homehub_private.lighting_power_pilot_claim(p_home uuid,p_protocol integer,p_node uuid,p_version integer,p_device uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
    claim jsonb := homehub_private.lighting_power_claim(p_home,p_protocol,p_node,p_version,p_device);
    occurrence jsonb;
begin
    if claim is null then return null; end if;
    select plan->'occurrenceUtc' into strict occurrence from homehub_private.lighting_power_executions
        where home_id=p_home and id=(claim->>'id')::uuid;
    return claim || jsonb_build_object('occurrenceUtc',occurrence);
end;
$$;

create function public.homehub_lighting_power_pilot_claim(p_home uuid,p_protocol integer,p_node uuid,p_version integer,p_device uuid)
returns jsonb language sql set search_path='' as $$
    select homehub_private.lighting_power_pilot_claim(p_home,p_protocol,p_node,p_version,p_device);
$$;

revoke all on function homehub_private.lighting_power_readiness(uuid,integer,uuid,integer,uuid,bigint),
    public.homehub_lighting_power_readiness(uuid,integer,uuid,integer,uuid,bigint),
    homehub_private.lighting_power_pilot_claim(uuid,integer,uuid,integer,uuid),
    public.homehub_lighting_power_pilot_claim(uuid,integer,uuid,integer,uuid) from public,anon,authenticated,service_role;
grant execute on function homehub_private.lighting_power_readiness(uuid,integer,uuid,integer,uuid,bigint),
    public.homehub_lighting_power_readiness(uuid,integer,uuid,integer,uuid,bigint),
    homehub_private.lighting_power_pilot_claim(uuid,integer,uuid,integer,uuid),
    public.homehub_lighting_power_pilot_claim(uuid,integer,uuid,integer,uuid) to authenticated;

commit;
