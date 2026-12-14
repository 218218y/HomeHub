begin;

alter table homehub_private.dreame_lan_runs add column extended_plan boolean not null default false;
alter table homehub_private.dreame_executor_readiness add column extended_plans boolean not null default false;

create or replace function homehub_private.dreame_ready_executor(
    p_home uuid,p_device uuid,p_preferred uuid,p_now timestamptz
) returns uuid language sql set search_path = '' as $$
    select n.node_id from homehub_private.dreame_executor_readiness r
    join homehub_private.dreame_history_nodes b using(home_id,device_id,node_id)
    join homehub_private.nodes n using(home_id,node_id)
    join homehub_private.principals p on p.home_id=n.home_id and p.user_id=n.principal_id
    left join homehub_private.dreame_executor_priority rank
      on rank.home_id=r.home_id and rank.device_id=r.device_id and rank.node_id=r.node_id
    where r.home_id=p_home and r.device_id=p_device and r.observed_at>p_now-interval '10 seconds'
      and b.can_execute and n.approved_at is not null and n.revoked_at is null
      and p.role='node' and p.revoked_at is null
      and (r.regular_rooms or not exists(select from homehub_private.dreame_lan_runs x
          where x.home_id=p_home and x.device_id=p_device and x.regular_rooms and x.state in ('ready','dispatching','review')))
      and (r.extended_plans or not exists(select from homehub_private.dreame_lan_runs x
          where x.home_id=p_home and x.device_id=p_device and x.extended_plan and x.state in ('ready','dispatching','review')))
    order by rank.position nulls last,(n.node_id=p_preferred) desc,n.node_id limit 1;
$$;

alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_025;
revoke all on function homehub_private.dreame_history_transition_025(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;

create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    result jsonb;
    extended boolean;
begin
    if p_op='prepare_regular_plan' then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        select extended_plan into extended from homehub_private.dreame_lan_runs
          where home_id=p_home and device_id=p_device and run_id=p_run;
        if p_total is null or p_total not between 1 and 6 or extended is false then
            raise sqlstate '22023' using message='Invalid coordinated Dreame stage plan';
        end if;
        result := homehub_private.dreame_history_transition_025(p_home,p_protocol,p_device,p_run,'prepare',p_epoch,p_version,
            p_total,p_checkpoint,p_executor,p_permit,p_event,p_generation,p_recovery);
        update homehub_private.dreame_lan_runs set regular_rooms=true,extended_plan=true
          where home_id=p_home and device_id=p_device and run_id=p_run;
        return result;
    end if;
    if p_op in ('claim','begin','renew','checkpoint','observe_completion','witness','confirm','cleanup','cleanup_done','release') then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        if exists(select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=p_run and extended_plan)
           and not exists(select from homehub_private.dreame_executor_readiness e join homehub_private.nodes n using(home_id,node_id)
                where e.home_id=p_home and e.device_id=p_device and n.principal_id=auth.uid() and e.extended_plans
                  and e.generation=p_generation and e.observed_at>clock_timestamp()-interval '10 seconds')
        then raise sqlstate '42501' using message='This executor does not support the coordinated plan'; end if;
    end if;
    result := homehub_private.dreame_history_transition_025(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,
        case when p_op='presence' and p_event='regular-plan-v1' then 'regular-rooms-v1' else p_event end,p_generation,p_recovery);
    if p_op='presence' then
        update homehub_private.dreame_executor_readiness e
          set extended_plans=coalesce(p_event='regular-plan-v1',false)
          from homehub_private.nodes n
          where e.home_id=p_home and e.device_id=p_device and e.node_id=n.node_id and e.home_id=n.home_id
            and n.principal_id=auth.uid() and n.approved_at is not null and n.revoked_at is null and e.generation=p_generation;
    end if;
    return result;
end;
$$;
revoke all on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    to authenticated;

create or replace function public.homehub_dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql set search_path = '' as $$
begin
    return homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,p_event,p_generation,p_recovery);
exception when serialization_failure then
    if p_op='cleanup' and sqlerrm in ('Dreame cleanup already has a live permit','Dreame cleanup is not yet authorized') then return null; end if;
    raise;
end;
$$;

-- The usual preferred executor is selected once at submission. A healthy
-- compatible alternative can still claim when the preferred PC is offline.
create function homehub_private.dreame_extended_executor(p_home uuid,p_protocol integer,p_device uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
    executor uuid;
begin
    perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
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
create function public.homehub_dreame_extended_executor(p_home uuid,p_protocol integer,p_device uuid)
returns uuid language sql set search_path = '' as $$
    select homehub_private.dreame_extended_executor(p_home,p_protocol,p_device);
$$;
revoke all on function public.homehub_dreame_extended_executor(uuid,integer,uuid),
    homehub_private.dreame_extended_executor(uuid,integer,uuid) from public,anon,authenticated,service_role;
grant execute on function public.homehub_dreame_extended_executor(uuid,integer,uuid),
    homehub_private.dreame_extended_executor(uuid,integer,uuid) to authenticated;

commit;
