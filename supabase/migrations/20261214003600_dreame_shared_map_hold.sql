begin;

alter table homehub_private.dreame_lan_runs
    add column map_hold boolean not null default false,
    add column map_held_at timestamptz,
    add constraint dreame_map_hold_stage check (not map_hold or (history_protocol=2 and total=1 and stage=0));
alter table homehub_private.dreame_executor_readiness
    add column map_hold_v1 boolean not null default false;

create function homehub_private.dreame_ready_map_holder(p_home uuid,p_device uuid,p_preferred uuid,p_now timestamptz)
returns uuid language sql set search_path = '' as $$
    select n.node_id from homehub_private.dreame_executor_readiness e
    join homehub_private.dreame_history_nodes b using(home_id,device_id,node_id)
    join homehub_private.nodes n using(home_id,node_id)
    join homehub_private.principals p on p.home_id=n.home_id and p.user_id=n.principal_id
    left join homehub_private.dreame_executor_priority rank
      on rank.home_id=e.home_id and rank.device_id=e.device_id and rank.node_id=e.node_id
    where e.home_id=p_home and e.device_id=p_device and e.map_hold_v1 and
        e.observed_at>p_now-interval '10 seconds' and b.can_execute and
        n.approved_at is not null and n.revoked_at is null and p.role='node' and p.revoked_at is null
    order by rank.position nulls last,(n.node_id=p_preferred) desc,n.node_id limit 1;
$$;
revoke all on function homehub_private.dreame_ready_map_holder(uuid,uuid,uuid,timestamptz)
    from public,anon,authenticated,service_role;

alter function homehub_private.dreame_ready_executor(uuid,uuid,uuid,timestamptz) rename to dreame_ready_cleaning_executor;
create function homehub_private.dreame_ready_executor(p_home uuid,p_device uuid,p_preferred uuid,p_now timestamptz)
returns uuid language sql set search_path = '' as $$
    select case when exists(select from homehub_private.dreame_lan_runs
        where home_id=p_home and device_id=p_device and map_hold and state in ('ready','dispatching','review'))
    then homehub_private.dreame_ready_map_holder(p_home,p_device,p_preferred,p_now)
    else homehub_private.dreame_ready_cleaning_executor(p_home,p_device,p_preferred,p_now) end;
$$;
revoke all on function homehub_private.dreame_ready_executor(uuid,uuid,uuid,timestamptz),
    homehub_private.dreame_ready_cleaning_executor(uuid,uuid,uuid,timestamptz)
    from public,anon,authenticated,service_role;

create function homehub_private.dreame_map_hold_executor(p_home uuid,p_protocol integer,p_device uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
    return homehub_private.dreame_ready_map_holder(p_home,p_device,null,clock_timestamp());
end;
$$;
create function public.homehub_dreame_map_hold_executor(p_home uuid,p_protocol integer,p_device uuid)
returns uuid language sql set search_path = '' as $$
    select homehub_private.dreame_map_hold_executor(p_home,p_protocol,p_device)
$$;
revoke all on function homehub_private.dreame_map_hold_executor(uuid,integer,uuid),
    public.homehub_dreame_map_hold_executor(uuid,integer,uuid) from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_map_hold_executor(uuid,integer,uuid),
    public.homehub_dreame_map_hold_executor(uuid,integer,uuid) to authenticated;

alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_036_base;
revoke all on function homehub_private.dreame_history_transition_036_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid;
    r homehub_private.dreame_lan_runs%rowtype;
    s homehub_private.dreame_stage_recovery%rowtype;
    result jsonb;
    now_at timestamptz;
begin
    if p_op in ('prepare_hold','confirm_hold','prepare','claim','begin','renew','cleanup','cleanup_done',
                'observe_completion','witness','late_witness','confirm') then
        actor := homehub_private.require_principal(p_home,p_protocol,array['node']);
        select * into r from homehub_private.dreame_lan_runs
          where home_id=p_home and device_id=p_device and run_id=p_run and history_protocol=2 for update;
        now_at := clock_timestamp();
        if p_op='prepare_hold' then
            if p_total is distinct from 1 or p_executor is null or (r.run_id is not null and not r.map_hold) then
                raise sqlstate '22023' using message='Invalid shared Dreame map hold';
            end if;
            if r.run_id is null and homehub_private.dreame_ready_map_holder(p_home,p_device,null,now_at) is distinct from p_executor then
                raise sqlstate 'PT409' using message='No compatible Dreame map executor';
            end if;
            result := homehub_private.dreame_history_transition_036_base(p_home,p_protocol,p_device,p_run,'prepare',
                p_epoch,p_version,1,p_checkpoint,p_executor,p_permit,null,p_generation,p_recovery);
            if result is not null then
                update homehub_private.dreame_lan_runs set map_hold=true
                  where home_id=p_home and device_id=p_device and run_id=p_run;
            end if;
            return result;
        end if;
        if p_op='confirm_hold' and not coalesce(r.map_hold,false) then return null; end if;
        if r.map_hold then
            if p_op in ('prepare','observe_completion','witness','late_witness','confirm') then
                raise sqlstate '22023' using message='A Dreame map hold has no cleaning stage';
            end if;
            if p_op in ('claim','begin','renew','confirm_hold','cleanup','cleanup_done') and not exists(
                select from homehub_private.dreame_executor_readiness e join homehub_private.nodes n using(home_id,node_id)
                join homehub_private.dreame_history_nodes b using(home_id,device_id,node_id)
                where e.home_id=p_home and e.device_id=p_device and e.map_hold_v1 and e.generation=p_generation
                    and e.observed_at>now_at-interval '10 seconds' and n.principal_id=actor
                    and n.approved_at is not null and n.revoked_at is null and b.can_execute
                    and e.node_id=case when p_op='claim'
                        then homehub_private.dreame_ready_map_holder(p_home,p_device,r.history_executor,now_at)
                        else r.owner_node end
            ) then raise sqlstate '42501' using message='Dreame map executor is unavailable'; end if;
            if p_op='confirm_hold' then
                select * into s from homehub_private.dreame_stage_recovery
                  where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage for update;
                if not found or r.cancel_requested or r.map_held_at is not null or r.state not in ('dispatching','review')
                    or r.epoch is distinct from p_epoch or r.version is distinct from p_version or r.lease_until<=now_at
                    or r.history_generation is distinct from p_generation or p_permit is null
                    or s.permit is distinct from p_permit or r.history_dispatch_permit is distinct from p_permit
                    or (r.state='review' and s.safe_after>now_at)
                    or (r.state='dispatching' and (r.permit is distinct from p_permit or r.owner_node<>r.history_dispatcher))
                    then return null; end if;
                -- Keep the slot until explicit removal, without a writing owner.
                update homehub_private.dreame_lan_runs set map_held_at=now_at,state='review',permit=null,
                    lease_until=now_at,version=version+1
                  where home_id=p_home and device_id=p_device and run_id=p_run;
                -- Readback confirms the last apply write. Keep a short fence
                -- beyond the previous owner's local permit before removal.
                update homehub_private.dreame_stage_recovery set safe_after=least(safe_after,r.lease_until)
                  where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
                return homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,p_run,'read',
                    null,null,null,null,null,null,'map-hold-v1',null,null);
            end if;
            if p_op in ('cleanup','cleanup_done') and not r.cancel_requested then return null; end if;
        end if;
    end if;

    result := homehub_private.dreame_history_transition_036_base(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
      p_total,p_checkpoint,p_executor,p_permit,case
        when p_op='read' and p_event='map-hold-v1' then 'station-progress-v1'
        when p_op='presence' and p_event='regular-plan-map-hold-v1' then 'regular-plan-stop-v2' else p_event end,
      p_generation,p_recovery);

    if p_op='presence' then
        update homehub_private.dreame_executor_readiness e set map_hold_v1=(p_event is not distinct from 'regular-plan-map-hold-v1')
          from homehub_private.nodes n where n.home_id=e.home_id and n.node_id=e.node_id and n.principal_id=auth.uid()
            and e.home_id=p_home and e.device_id=p_device and e.generation=p_generation;
    elsif result is not null and p_op='read' and p_event='map-hold-v1' then
        select * into r from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
            and run_id=(result->>'runId')::uuid;
        result := result || jsonb_build_object('mapHoldProtocol',1,'mapHold',r.map_hold,'mapHeld',r.map_held_at is not null);
    end if;
    return result;
end;
$$;
revoke all on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb) to authenticated;

-- A map hold has no robot job to stop, including when an older client polls it.
alter function homehub_private.dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text)
    rename to dreame_stop_dispatch_036_base;
create function homehub_private.dreame_stop_dispatch(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_generation uuid,p_permit uuid,p_op text
) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
    if exists(select from homehub_private.dreame_lan_runs
        where home_id=p_home and device_id=p_device and run_id=p_run and map_hold) then return null; end if;
    return homehub_private.dreame_stop_dispatch_036_base(
        p_home,p_protocol,p_device,p_run,p_epoch,p_version,p_generation,p_permit,p_op);
end;
$$;
revoke all on function homehub_private.dreame_stop_dispatch_036_base(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text),
    homehub_private.dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text) to authenticated;

alter function homehub_private.dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text)
    rename to dreame_control_intent_036_base;
create function homehub_private.dreame_control_intent(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_request uuid,p_op text,p_value text
) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    if p_op='enqueue' and p_value in ('pause','resume') then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        if exists(select from homehub_private.dreame_lan_runs
            where home_id=p_home and device_id=p_device and run_id=p_run and map_hold) then return '"denied"'::jsonb; end if;
    end if;
    return homehub_private.dreame_control_intent_036_base(p_home,p_protocol,p_device,p_run,p_request,p_op,p_value);
end;
$$;
revoke all on function homehub_private.dreame_control_intent_036_base(uuid,integer,uuid,uuid,uuid,text,text),
    homehub_private.dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text) to authenticated;

commit;
