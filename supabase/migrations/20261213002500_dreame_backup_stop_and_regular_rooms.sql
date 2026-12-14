begin;

alter table homehub_private.dreame_lan_runs add column regular_rooms boolean not null default false;
alter table homehub_private.dreame_executor_readiness add column regular_rooms boolean not null default false;
alter table homehub_private.dreame_stage_recovery
    add column stop_permit uuid,
    add column stop_node uuid,
    add column stop_generation text,
    add column stop_until timestamptz,
    add column stop_verified_at timestamptz;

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
    order by rank.position nulls last,(n.node_id=p_preferred) desc,n.node_id limit 1;
$$;

alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_024;
revoke all on function homehub_private.dreame_history_transition_024(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;

create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    result jsonb;
    node uuid;
    regular boolean;
begin
    if p_op='prepare_regular_rooms' then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        select regular_rooms into regular from homehub_private.dreame_lan_runs
          where home_id=p_home and device_id=p_device and run_id=p_run;
        if regular is false or p_total is distinct from 2 then
            raise sqlstate '22023' using message='Invalid coordinated room plan';
        end if;
        result := homehub_private.dreame_history_transition_024(p_home,p_protocol,p_device,p_run,'prepare',p_epoch,p_version,
            p_total,p_checkpoint,p_executor,p_permit,p_event,p_generation,p_recovery);
        update homehub_private.dreame_lan_runs set regular_rooms=true
          where home_id=p_home and device_id=p_device and run_id=p_run;
        return result;
    end if;
    if p_op in ('claim','begin','renew','checkpoint','observe_completion','witness','confirm','cleanup','cleanup_done') then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        if exists(select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=p_run and regular_rooms)
           and not exists(select from homehub_private.dreame_executor_readiness e join homehub_private.nodes n using(home_id,node_id)
             where e.home_id=p_home and e.device_id=p_device and n.principal_id=auth.uid() and e.regular_rooms
               and e.generation=p_generation and e.observed_at>clock_timestamp()-interval '10 seconds')
        then raise sqlstate '42501' using message='This executor does not support coordinated room plans'; end if;
    end if;
    result := homehub_private.dreame_history_transition_024(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,
        case when p_op='read' and p_event='control-state-v2' then 'control-state-v1' else p_event end,p_generation,p_recovery);
    if p_op='presence' then
        select n.node_id into node from homehub_private.nodes n
          where n.home_id=p_home and n.principal_id=auth.uid() and n.approved_at is not null and n.revoked_at is null;
        update homehub_private.dreame_executor_readiness set regular_rooms=coalesce(p_event='regular-rooms-v1',false)
          where home_id=p_home and device_id=p_device and node_id=node and generation=p_generation;
    elsif p_op='read' and p_event='control-state-v2' and result is not null then
        result := result || jsonb_build_object('backupStopVerified',exists(
            select from homehub_private.dreame_stage_recovery s where s.home_id=p_home and s.device_id=p_device
              and s.run_id=(result->>'runId')::uuid and s.stage=(result->>'stage')::integer and s.stop_verified_at is not null));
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

create function homehub_private.dreame_backup_stop(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_generation uuid,p_permit uuid,p_op text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    r homehub_private.dreame_lan_runs%rowtype;
    s homehub_private.dreame_stage_recovery%rowtype;
    now_at timestamptz;
begin
    select b.node_id into node from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and b.can_execute
        and n.principal_id=actor and n.approved_at is not null and n.revoked_at is null;
    if node is null then raise sqlstate '42501' using message='Dreame backup stop is not delegated'; end if;
    if p_generation is null or p_op is null or p_op not in ('take','finish') then
        raise sqlstate '22023' using message='Invalid Dreame backup stop request';
    end if;
    select * into r from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
      and run_id=p_run and history_protocol=2 for update;
    if not found or not r.cancel_requested or r.state<>'review' or r.history_dispatcher is null
       or r.history_dispatcher=node or r.epoch is distinct from p_epoch or r.version is distinct from p_version then return null; end if;
    select * into s from homehub_private.dreame_stage_recovery
      where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage for update;
    now_at := clock_timestamp();
    if not found or s.safe_after>now_at then return null; end if;
    if p_op='take' then
        if s.stop_permit is not null or s.cleanup_until>now_at
           or exists(select from homehub_private.dreame_executor_readiness e
                where e.home_id=p_home and e.device_id=p_device and e.node_id=r.history_dispatcher
                  and e.observed_at>now_at-interval '10 seconds') then return null; end if;
        update homehub_private.dreame_stage_recovery
          set stop_permit=gen_random_uuid(),stop_node=node,stop_generation=p_generation::text,stop_until=now_at+interval '25 seconds'
          where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage and stop_permit is null
          returning * into s;
        if not found then return null; end if;
        return jsonb_build_object('permit',s.stop_permit,'stage',s.stage,'expiresAt',s.stop_until,'serverNow',clock_timestamp());
    end if;
    if s.stop_permit is distinct from p_permit or s.stop_node is distinct from node
        or s.stop_generation is distinct from p_generation::text or s.stop_until<=now_at then return null; end if;
    update homehub_private.dreame_stage_recovery set stop_verified_at=coalesce(stop_verified_at,now_at)
      where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
    return 'true'::jsonb;
end;
$$;

create function public.homehub_dreame_regular_rooms_available(p_home uuid,p_protocol integer,p_device uuid)
returns jsonb language plpgsql set search_path = '' as $$
begin
    perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
    return 'true'::jsonb;
end;
$$;
revoke all on function public.homehub_dreame_regular_rooms_available(uuid,integer,uuid) from public,anon,authenticated,service_role;
grant execute on function public.homehub_dreame_regular_rooms_available(uuid,integer,uuid) to authenticated;

create function public.homehub_dreame_backup_stop(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_generation uuid,p_permit uuid,p_op text
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_backup_stop(p_home,p_protocol,p_device,p_run,p_epoch,p_version,p_generation,p_permit,p_op);
$$;
revoke all on function public.homehub_dreame_backup_stop(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text),
    homehub_private.dreame_backup_stop(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text)
    from public,anon,authenticated,service_role;
grant execute on function public.homehub_dreame_backup_stop(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text),
    homehub_private.dreame_backup_stop(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text) to authenticated;

commit;
