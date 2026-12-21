begin;

-- Polling publishes observations only. Admission and run transitions still take
-- the home/device locks and validate authorization and readiness again.
create function homehub_private.require_dreame_observer(p_home uuid,p_protocol integer,p_device uuid)
returns void language plpgsql stable security definer set search_path = '' as $$
declare
    home_protocol integer;
    delegated boolean;
begin
    select h.protocol,exists(
        select from homehub_private.dreame_history_nodes b
        join homehub_private.nodes n using(home_id,node_id)
        where b.home_id=h.id and b.device_id=p_device and n.principal_id=p.user_id
            and n.approved_at is not null and n.revoked_at is null
    ) into home_protocol,delegated
    from homehub_private.homes h join homehub_private.principals p on p.home_id=h.id
    where h.id=p_home and p.user_id=auth.uid() and p.role='node' and p.revoked_at is null;
    if not found then raise sqlstate '42501' using message='HomeHub principal denied'; end if;
    if p_protocol is distinct from home_protocol then raise sqlstate '22023' using message='HomeHub protocol mismatch'; end if;
    if not delegated then raise sqlstate '42501' using message='Dreame history device not delegated'; end if;
end;
$$;

create function homehub_private.dreame_idle_observation(p_home uuid,p_protocol integer,p_device uuid)
returns boolean language plpgsql stable security definer set search_path = '' as $$
begin
    perform homehub_private.require_dreame_observer(p_home,p_protocol,p_device);
    return not exists(select from homehub_private.dreame_lan_runs
        where home_id=p_home and device_id=p_device and state in ('ready','dispatching','review'));
end;
$$;

-- The guarded shortcut's prepare operation keeps the original locking helper.
-- For polling, reuse its ranking and check the selected executor's protocol.
create function homehub_private.dreame_observed_map_holder(
    p_home uuid,p_protocol integer,p_device uuid,p_shortcut boolean
) returns uuid language plpgsql stable security definer set search_path = '' as $$
declare executor uuid;
begin
    perform homehub_private.require_dreame_observer(p_home,p_protocol,p_device);
    executor := homehub_private.dreame_ready_map_holder(p_home,p_device,null,clock_timestamp());
    if p_shortcut and not exists(select from homehub_private.dreame_executor_readiness
        where home_id=p_home and device_id=p_device and node_id=executor and shortcut_v2) then return null; end if;
    return executor;
end;
$$;

revoke all on function homehub_private.require_dreame_observer(uuid,integer,uuid),
    homehub_private.dreame_idle_observation(uuid,integer,uuid),
    homehub_private.dreame_observed_map_holder(uuid,integer,uuid,boolean)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_idle_observation(uuid,integer,uuid),
    homehub_private.dreame_observed_map_holder(uuid,integer,uuid,boolean) to authenticated;

create or replace function public.homehub_dreame_map_hold_executor(p_home uuid,p_protocol integer,p_device uuid)
returns uuid language sql set search_path = '' as $$
    select homehub_private.dreame_observed_map_holder(p_home,p_protocol,p_device,false);
$$;

create or replace function homehub_private.dreame_extended_executor(p_home uuid,p_protocol integer,p_device uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
    executor uuid;
begin
    perform homehub_private.require_dreame_observer(p_home,p_protocol,p_device);
    select b.node_id into executor
      from homehub_private.dreame_history_nodes b
      join homehub_private.nodes n using(home_id,node_id)
      join homehub_private.principals p on p.home_id=n.home_id and p.user_id=n.principal_id
      left join homehub_private.dreame_executor_priority rank on rank.home_id=b.home_id and rank.device_id=b.device_id and rank.node_id=b.node_id
      where b.home_id=p_home and b.device_id=p_device and b.can_execute and n.revoked_at is null and n.approved_at is not null
        and p.role='node' and p.revoked_at is null
      order by rank.position nulls last,b.node_id limit 1;
    return executor;
end;
$$;

create or replace function homehub_private.dreame_ready_extended_executor(p_home uuid,p_protocol integer,p_device uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare executor uuid;
begin
    perform homehub_private.require_dreame_observer(p_home,p_protocol,p_device);
    select e.node_id into executor from homehub_private.dreame_executor_readiness e
    join homehub_private.dreame_history_nodes b using(home_id,device_id,node_id)
    join homehub_private.nodes n using(home_id,node_id)
    join homehub_private.principals p on p.home_id=n.home_id and p.user_id=n.principal_id
    left join homehub_private.dreame_executor_priority rank
      on rank.home_id=e.home_id and rank.device_id=e.device_id and rank.node_id=e.node_id
    where e.home_id=p_home and e.device_id=p_device and e.extended_plans and e.regular_rooms
        and e.observed_at>clock_timestamp()-interval '10 seconds'
        and b.can_execute and n.revoked_at is null and n.approved_at is not null
        and p.role='node' and p.revoked_at is null
    order by (n.principal_id=auth.uid()) desc,rank.position nulls last,e.node_id limit 1;
    return executor;
end;
$$;

create or replace function homehub_private.dreame_ready_area_executor(p_home uuid,p_protocol integer,p_device uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare executor uuid;
begin
    perform homehub_private.require_dreame_observer(p_home,p_protocol,p_device);
    select e.node_id into executor from homehub_private.dreame_executor_readiness e
    join homehub_private.dreame_history_nodes b using(home_id,device_id,node_id)
    join homehub_private.nodes n using(home_id,node_id)
    join homehub_private.principals p on p.home_id=n.home_id and p.user_id=n.principal_id
    left join homehub_private.dreame_executor_priority rank
      on rank.home_id=e.home_id and rank.device_id=e.device_id and rank.node_id=e.node_id
    where e.home_id=p_home and e.device_id=p_device and e.extended_plans and e.regular_rooms and e.regular_area_v1
        and e.observed_at>clock_timestamp()-interval '10 seconds'
        and b.can_execute and n.revoked_at is null and n.approved_at is not null
        and p.role='node' and p.revoked_at is null
    order by (n.principal_id=auth.uid()) desc,rank.position nulls last,e.node_id limit 1;
    return executor;
end;
$$;

create or replace function public.homehub_dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql set search_path = '' as $$
begin
    if p_op='read' and p_run is null then
        if homehub_private.dreame_idle_observation(p_home,p_protocol,p_device) then return null; end if;
    elsif p_op='shortcut_capability' then
        return jsonb_build_object('protocol',2,'executor',
            homehub_private.dreame_observed_map_holder(p_home,p_protocol,p_device,true));
    end if;
    return homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,p_event,p_generation,p_recovery);
exception when serialization_failure then
    if p_op='cleanup' and sqlerrm in ('Dreame cleanup already has a live permit','Dreame cleanup is not yet authorized') then return null; end if;
    raise;
end;
$$;

commit;
