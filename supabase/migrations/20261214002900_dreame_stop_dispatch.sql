begin;

alter table homehub_private.dreame_stage_recovery
    add column stop_dispatch_protocol smallint,
    add column stop_committed_at timestamptz;
alter table homehub_private.dreame_executor_readiness
    add column stop_dispatch_v2 boolean not null default false;

-- A reservation is replaceable after expiry only when the protocol required
-- a separate commit and no commit took place. Legacy permits may have sent.
create function homehub_private.dreame_stop_dispatch(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_generation uuid,p_permit uuid,p_op text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    r homehub_private.dreame_lan_runs%rowtype;
    s homehub_private.dreame_stage_recovery%rowtype;
    now_at timestamptz;
    original_engine boolean;
begin
    select b.node_id into node from homehub_private.dreame_history_nodes b
      join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and b.can_execute
        and n.principal_id=actor and n.approved_at is not null and n.revoked_at is null;
    if node is null then raise sqlstate '42501' using message='Dreame stop is not delegated'; end if;
    if p_generation is null or p_op is null or p_op not in ('reserve','commit','finish','observe_idle','release_unsent') then
        raise sqlstate '22023' using message='Invalid Dreame stop dispatch request';
    end if;
    select * into r from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
      and run_id=p_run and history_protocol=2 for update;
    if not found or not r.cancel_requested or r.state<>'review' or r.history_dispatcher is null
       or r.epoch is distinct from p_epoch or r.version is distinct from p_version then return null; end if;
    select * into s from homehub_private.dreame_stage_recovery
      where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage for update;
    if not found then return null; end if;
    now_at := clock_timestamp();
    original_engine := r.history_dispatcher=node and r.history_generation is not distinct from p_generation::text
      and r.owner_node=node;

    if p_op in ('finish','release_unsent') then
        if p_permit is null or s.stop_dispatch_protocol is distinct from 2 or s.stop_committed_at is null
           or s.stop_permit is distinct from p_permit or s.stop_node is distinct from node
           or s.stop_generation is distinct from p_generation::text then return null; end if;
        if p_op='release_unsent' then
            if s.stop_verified_at is not null then return null; end if;
            update homehub_private.dreame_stage_recovery
              set stop_permit=null,stop_node=null,stop_generation=null,stop_until=null,stop_committed_at=null
              where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
            return 'true'::jsonb;
        end if;
        -- The engine observed idle within its permit. A late receipt cannot
        -- authorize a write, and the run/version/stage still have to match.
    elsif p_op='observe_idle' then
        if s.stop_verified_at is not null then return 'true'::jsonb; end if;
        if s.safe_after>now_at or s.stop_until>now_at or s.cleanup_until>now_at then return null; end if;
    else
        if s.stop_verified_at is not null or s.cleanup_until>now_at then return null; end if;
        if not original_engine and (s.safe_after>now_at or exists(
            select from homehub_private.dreame_executor_readiness e
             where e.home_id=p_home and e.device_id=p_device and e.node_id=r.history_dispatcher
               and e.generation=r.history_generation and not e.stop_dispatch_v2
               and e.observed_at>now_at-interval '10 seconds'
        )) then return null; end if;
        if p_op='reserve' then
            if s.stop_permit is not null and (s.stop_dispatch_protocol is distinct from 2
                or s.stop_committed_at is not null or s.stop_until>now_at) then return null; end if;
            update homehub_private.dreame_stage_recovery
              set stop_permit=gen_random_uuid(),stop_node=node,stop_generation=p_generation::text,
                  stop_until=now_at+interval '25 seconds',stop_dispatch_protocol=2
              where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage
              returning * into s;
        else
            if p_permit is null or s.stop_dispatch_protocol is distinct from 2 or s.stop_committed_at is not null
               or s.stop_permit is distinct from p_permit or s.stop_node is distinct from node
               or s.stop_generation is distinct from p_generation::text
               or s.stop_until<=now_at+interval '3 seconds' then return null; end if;
            update homehub_private.dreame_stage_recovery set stop_committed_at=now_at
              where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
        end if;
        return jsonb_build_object('permit',s.stop_permit,'stage',s.stage,'expiresAt',s.stop_until,'serverNow',clock_timestamp());
    end if;
    update homehub_private.dreame_stage_recovery set stop_verified_at=coalesce(stop_verified_at,now_at)
      where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
    return 'true'::jsonb;
end;
$$;

create function public.homehub_dreame_stop_dispatch(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_generation uuid,p_permit uuid,p_op text
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_stop_dispatch(p_home,p_protocol,p_device,p_run,p_epoch,p_version,p_generation,p_permit,p_op);
$$;
revoke all on function public.homehub_dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text),
    homehub_private.dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text)
    from public,anon,authenticated,service_role;
grant execute on function public.homehub_dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text),
    homehub_private.dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text) to authenticated;

-- Serialize cleanup with Stop so map restoration cannot race a live permit.
-- Recreate the public wrapper to bind it to the new private transition.
alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_029_base;
revoke all on function homehub_private.dreame_history_transition_029_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;

create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    result jsonb;
begin
    if p_op in ('claim','cleanup') then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        if exists(select from homehub_private.dreame_stage_recovery s
          join homehub_private.dreame_lan_runs r using(home_id,device_id,run_id,stage)
          where s.home_id=p_home and s.device_id=p_device and s.run_id=p_run
            and s.stop_until>clock_timestamp() and s.stop_verified_at is null) then return null; end if;
    end if;
    result := homehub_private.dreame_history_transition_029_base(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,
        case when p_op='read' and p_event='control-state-v1' then 'control-state-v2'
             when p_op='presence' and p_event='regular-plan-stop-v2' then 'regular-plan-v1'
             else p_event end,p_generation,p_recovery);
    if p_op='presence' then
        update homehub_private.dreame_executor_readiness e
          set stop_dispatch_v2=coalesce(p_event='regular-plan-stop-v2',false)
          from homehub_private.nodes n
          where e.home_id=p_home and e.device_id=p_device and n.home_id=e.home_id and n.node_id=e.node_id
            and n.principal_id=auth.uid() and e.generation=p_generation;
    end if;
    return result;
end;
$$;
revoke all on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    to authenticated;

commit;
