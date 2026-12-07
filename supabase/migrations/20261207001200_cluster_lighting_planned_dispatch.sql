begin;

create function homehub_private.lighting_power_plan_claim(p_home uuid,p_protocol integer,p_node uuid,p_version integer,
    p_device uuid,p_occurrence timestamptz,p_device_revision bigint,p_definition_revision bigint,p_power boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
    now_db timestamptz;
    minute_due timestamptz;
    candidate jsonb;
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

create function public.homehub_lighting_power_plan_claim(p_home uuid,p_protocol integer,p_node uuid,p_version integer,
    p_device uuid,p_occurrence timestamptz,p_device_revision bigint,p_definition_revision bigint,p_power boolean)
returns jsonb language sql set search_path='' as $$
    select homehub_private.lighting_power_plan_claim(p_home,p_protocol,p_node,p_version,p_device,
        p_occurrence,p_device_revision,p_definition_revision,p_power);
$$;

create function homehub_private.lighting_power_plan_readiness(p_home uuid,p_protocol integer,p_node uuid,p_version integer,
    p_device uuid,p_revision bigint)
returns text language plpgsql security definer set search_path='' as $$
begin
    if p_version is distinct from 2 then raise sqlstate '42501' using message='Lighting executor version denied'; end if;
    return homehub_private.lighting_power_readiness(p_home,p_protocol,p_node,1,p_device,p_revision);
end;
$$;

create function public.homehub_lighting_power_plan_readiness(p_home uuid,p_protocol integer,p_node uuid,p_version integer,
    p_device uuid,p_revision bigint)
returns text language sql set search_path='' as $$
    select homehub_private.lighting_power_plan_readiness(p_home,p_protocol,p_node,p_version,p_device,p_revision);
$$;

revoke all on function homehub_private.lighting_power_claim(uuid,integer,uuid,integer,uuid),
    public.homehub_lighting_power_claim(uuid,integer,uuid,integer,uuid),
    homehub_private.lighting_power_pilot_claim(uuid,integer,uuid,integer,uuid),
    public.homehub_lighting_power_pilot_claim(uuid,integer,uuid,integer,uuid),
    homehub_private.lighting_power_readiness(uuid,integer,uuid,integer,uuid,bigint),
    public.homehub_lighting_power_readiness(uuid,integer,uuid,integer,uuid,bigint),
    homehub_private.lighting_power_plan_readiness(uuid,integer,uuid,integer,uuid,bigint),
    public.homehub_lighting_power_plan_readiness(uuid,integer,uuid,integer,uuid,bigint),
    homehub_private.lighting_power_plan_claim(uuid,integer,uuid,integer,uuid,timestamptz,bigint,bigint,boolean),
    public.homehub_lighting_power_plan_claim(uuid,integer,uuid,integer,uuid,timestamptz,bigint,bigint,boolean)
from public,anon,authenticated,service_role;
grant execute on function
    homehub_private.lighting_power_plan_readiness(uuid,integer,uuid,integer,uuid,bigint),
    public.homehub_lighting_power_plan_readiness(uuid,integer,uuid,integer,uuid,bigint),
    homehub_private.lighting_power_plan_claim(uuid,integer,uuid,integer,uuid,timestamptz,bigint,bigint,boolean),
    public.homehub_lighting_power_plan_claim(uuid,integer,uuid,integer,uuid,timestamptz,bigint,bigint,boolean)
to authenticated;

commit;
