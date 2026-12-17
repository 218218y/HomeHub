begin;

-- Reserve one start for the original authenticated controller. The encrypted
-- checkpoint holds the shortcut fingerprint, map revision and engine generation.
-- An admission is a possible dispatch even if the caller never gets the reply.
alter table homehub_private.dreame_lan_runs
    add column shortcut_request uuid,
    add column shortcut_actor uuid,
    add column shortcut_until timestamptz,
    add column shortcut_admitted timestamptz;
alter table homehub_private.dreame_executor_readiness
    add column shortcut_v2 boolean not null default false;

alter function homehub_private.dreame_admit_manual(uuid,integer,uuid,uuid,text) rename to dreame_admit_manual_040_base;
create function homehub_private.dreame_admit_manual(
    p_home uuid,p_protocol integer,p_device uuid,p_request uuid,p_action text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    r homehub_private.dreame_lan_runs%rowtype;
    result jsonb;
begin
    perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and state in ('ready','dispatching','review') for update;
    if r.shortcut_request is not null then
        if p_action='startNativeShortcut' then
            if r.shortcut_actor is distinct from actor or r.shortcut_request is distinct from p_request
                or r.shortcut_admitted is not null or clock_timestamp() >= r.shortcut_until
                then return jsonb_build_object('reason','mapHoldConflict'); end if;
        elsif p_action in ('start','rooms','zone') then
            return jsonb_build_object('reason','mapHoldConflict');
        end if;
    end if;
    result := homehub_private.dreame_admit_manual_040_base(p_home,p_protocol,p_device,p_request,p_action);
    if p_action='startNativeShortcut' and r.shortcut_request is not null and result->'hold'->>'run'=r.run_id::text then
        update homehub_private.dreame_lan_runs set shortcut_admitted=clock_timestamp()
          where home_id=p_home and device_id=p_device and run_id=r.run_id;
    end if;
    return result;
end;
$$;
revoke all on function homehub_private.dreame_admit_manual_040_base(uuid,integer,uuid,uuid,text),
    homehub_private.dreame_admit_manual(uuid,integer,uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_admit_manual(uuid,integer,uuid,uuid,text) to authenticated;

alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_040_base;
create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid;
    r homehub_private.dreame_lan_runs%rowtype;
    result jsonb;
    candidate uuid;
    preparing boolean := p_op='prepare_shortcut_hold';
begin
    if p_op='shortcut_capability' or preparing then
        candidate := homehub_private.dreame_map_hold_executor(p_home,p_protocol,p_device);
        if not exists(select from homehub_private.dreame_executor_readiness where home_id=p_home
            and device_id=p_device and node_id=candidate and shortcut_v2) then candidate := null; end if;
        if not preparing then return jsonb_build_object('protocol',2,'executor',candidate); end if;
        if p_executor is null or p_executor is distinct from candidate or p_permit is null or p_permit=p_run
            then raise sqlstate 'PT409' using message='No compatible shortcut executor'; end if;
    end if;
    if preparing or p_op in ('claim','begin','renew','confirm_hold','cleanup','cleanup_done') then
        actor := homehub_private.require_principal(p_home,p_protocol,array['node']);
        select * into r from homehub_private.dreame_lan_runs
            where home_id=p_home and device_id=p_device and run_id=p_run for update;
        if preparing and r.run_id is not null and (r.shortcut_request is distinct from p_permit or r.shortcut_actor is distinct from actor)
            then raise sqlstate 'PT409' using message='Different shortcut request'; end if;
        if not preparing and r.shortcut_request is not null then
            if not exists(select from homehub_private.dreame_executor_readiness e join homehub_private.nodes n using(home_id,node_id)
                where e.home_id=p_home and e.device_id=p_device and e.shortcut_v2
                    and n.principal_id=actor and e.generation=p_generation)
                then return null; end if;
            if p_op='cleanup' and p_event is distinct from 'shortcut-cleanup-v2' then return null; end if;
        end if;
    end if;
    result := homehub_private.dreame_history_transition_040_base(p_home,p_protocol,p_device,p_run,
        case when preparing then 'prepare_hold' else p_op end,p_epoch,p_version,p_total,p_checkpoint,p_executor,
        case when preparing then null else p_permit end,
        case when p_op='presence' and p_event='shortcut-v2' then 'regular-plan-map-hold-v1'
             when p_op='cleanup' and p_event='shortcut-cleanup-v2' then null else p_event end,p_generation,p_recovery);
    if preparing and result is not null then
        update homehub_private.dreame_lan_runs set shortcut_request=p_permit,shortcut_actor=actor,
            shortcut_until=clock_timestamp()+interval '150 seconds'
          where home_id=p_home and device_id=p_device and run_id=p_run and shortcut_request is null;
    elsif p_op='presence' then
        update homehub_private.dreame_executor_readiness e set shortcut_v2=(p_event is not distinct from 'shortcut-v2')
          from homehub_private.nodes n where n.home_id=e.home_id and n.node_id=e.node_id and n.principal_id=auth.uid()
            and e.home_id=p_home and e.device_id=p_device and e.generation=p_generation;
    elsif p_op='read' and p_event='native-hold-v1' and result is not null then
        select * into r from homehub_private.dreame_lan_runs
          where home_id=p_home and device_id=p_device and run_id=(result->>'runId')::uuid;
        if r.shortcut_request is not null then
            result := result || jsonb_build_object('shortcutRequest',r.shortcut_request,
              'shortcutAdmitted',r.shortcut_admitted,'shortcutHeld',r.map_held_at);
        end if;
    end if;
    return result;
end;
$$;
revoke all on function homehub_private.dreame_history_transition_040_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    to authenticated;
commit;
