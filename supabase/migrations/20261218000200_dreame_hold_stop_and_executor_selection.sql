begin;

alter table homehub_private.dreame_lan_runs add column shortcut_stopped_at timestamptz;
alter table homehub_private.dreame_lan_runs add column retain_executor boolean not null default false;

create or replace function homehub_private.dreame_ready_extended_executor(p_home uuid,p_protocol integer,p_device uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare executor uuid;
begin
    perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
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

create or replace function homehub_private.dreame_ready_cleaning_executor(p_home uuid,p_device uuid,p_preferred uuid,p_now timestamptz)
returns uuid language sql set search_path = '' as $$
    select n.node_id from homehub_private.dreame_executor_readiness e
    join homehub_private.dreame_history_nodes b using(home_id,device_id,node_id)
    join homehub_private.nodes n using(home_id,node_id)
    join homehub_private.principals p on p.home_id=n.home_id and p.user_id=n.principal_id
    left join homehub_private.dreame_executor_priority rank
      on rank.home_id=e.home_id and rank.device_id=e.device_id and rank.node_id=e.node_id
    left join homehub_private.dreame_lan_runs x on x.home_id=e.home_id and x.device_id=e.device_id and x.state in ('ready','dispatching','review')
    where e.home_id=p_home and e.device_id=p_device and e.observed_at>p_now-interval '10 seconds'
        and b.can_execute and n.approved_at is not null and n.revoked_at is null and p.role='node' and p.revoked_at is null
        and (e.regular_rooms or not coalesce(x.regular_rooms,false))
        and (e.extended_plans or not coalesce(x.extended_plan,false))
    order by coalesce(x.retain_executor and x.stage=0 and x.history_dispatcher is null and n.node_id=p_preferred,false) desc,
        rank.position nulls last,(n.node_id=p_preferred) desc,n.node_id limit 1;
$$;

create or replace function homehub_private.dreame_boundary_successor(r homehub_private.dreame_lan_runs,p_now timestamptz)
returns uuid language sql set search_path = '' as $$
    select e.node_id from homehub_private.dreame_executor_readiness e
    where not r.retain_executor and r.state='ready' and r.stage>0 and r.evidence[r.stage] is not null and not r.cancel_requested
        and not r.control_paused and e.home_id=r.home_id and e.device_id=r.device_id and e.node_id<>r.owner_node
        and e.ready_since<=p_now-interval '20 seconds'
        and e.node_id=homehub_private.dreame_ready_executor(r.home_id,r.device_id,r.history_executor,p_now);
$$;

-- Prefer the initiating computer for a hold when it has proved readiness.
-- Preserving that preference for its cleanup avoids switching computers
-- merely because another computer with a higher fallback rank is online.
create or replace function homehub_private.dreame_ready_map_holder(p_home uuid,p_device uuid,p_preferred uuid,p_now timestamptz)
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
    order by (case when p_preferred is null then n.principal_id=auth.uid() else n.node_id=p_preferred end) desc,
        rank.position nulls last,n.node_id limit 1;
$$;

alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_042_base;
create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid;
    r homehub_private.dreame_lan_runs%rowtype;
    result jsonb;
begin
    if p_op='shortcut_stop_verified' then
        actor := homehub_private.require_principal(p_home,p_protocol,array['node']);
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        select * into r from homehub_private.dreame_lan_runs
          where home_id=p_home and device_id=p_device and map_hold and shortcut_admitted is not null
            and state in ('ready','dispatching','review') for update;
        if not found or not exists(select from homehub_private.dreame_manual_control m
            join homehub_private.nodes n using(home_id,node_id)
            where m.home_id=p_home and m.device_id=p_device and m.request=p_permit and m.hold_run=r.run_id
                and m.hold_action='stop' and n.principal_id=actor and n.approved_at is not null and n.revoked_at is null)
            then return null; end if;
        -- The exact stop was verified by its authorized engine. The remaining
        -- work is restoration, still fenced by outstanding motion permits.
        if not r.cancel_requested then
            perform homehub_private.dreame_history_transition_042_base(p_home,p_protocol,p_device,r.run_id,'cancel',
                r.epoch,r.version,null,null,null,null,null,null,null);
        end if;
        update homehub_private.dreame_lan_runs set shortcut_stopped_at=coalesce(shortcut_stopped_at,clock_timestamp())
          where home_id=p_home and device_id=p_device and run_id=r.run_id and cancel_requested;
        return jsonb_build_object('verified',true);
    end if;
    result := homehub_private.dreame_history_transition_042_base(p_home,p_protocol,p_device,p_run,p_op,
        p_epoch,p_version,p_total,p_checkpoint,p_executor,p_permit,
        case when p_op='read' and p_event='native-hold-v2' then 'native-hold-v1' else p_event end,p_generation,p_recovery);
    if p_op='prepare_regular_plan' and result is not null then
        update homehub_private.dreame_lan_runs x set retain_executor=true
          where x.home_id=p_home and x.device_id=p_device and x.run_id=p_run and x.state='ready' and x.stage=0;
    end if;
    if p_op='read' and p_event='native-hold-v2' and result is not null then
        select * into r from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=(result->>'runId')::uuid;
        if r.shortcut_request is not null and r.shortcut_stopped_at is not null then
            result := result || jsonb_build_object('shortcutStopped',r.shortcut_stopped_at);
        end if;
    end if;
    return result;
end;
$$;
revoke all on function homehub_private.dreame_history_transition_042_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb) to authenticated;
commit;
