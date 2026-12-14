begin;

alter table homehub_private.dreame_manual_control
    add column hold_run uuid,
    add column hold_action text;
alter table homehub_private.dreame_lan_runs add column map_motion_until timestamptz;

-- Ordinary, held-map and recovery writes share the same home lock and device
-- permit. The legacy RPC remains restricted to idle ledgers.
create function homehub_private.dreame_admit_manual(
    p_home uuid,p_protocol integer,p_device uuid,p_request uuid,p_action text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    r homehub_private.dreame_lan_runs%rowtype;
    s homehub_private.dreame_stage_recovery%rowtype;
    m homehub_private.dreame_manual_control%rowtype;
    now_at timestamptz;
    outcome jsonb;
begin
    select n.node_id into node from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and n.principal_id=actor
        and n.approved_at is not null and n.revoked_at is null;
    if node is null or p_request is null then raise sqlstate '42501' using message='Dreame manual control is not delegated'; end if;
    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and state in ('ready','dispatching','review') for update;
    if r.run_id is null then
        outcome := homehub_private.dreame_claim_manual_control(p_home,p_protocol,p_device,p_request);
        return coalesce(outcome,jsonb_build_object('reason','admissionBusy'));
    end if;
    if not r.map_hold then return jsonb_build_object('reason','activeRunConflict'); end if;
    if r.map_held_at is null or (r.cancel_requested and p_action is distinct from 'stop')
        then return jsonb_build_object('reason','mapRestorePending'); end if;
    if p_action is null or p_action not in ('start','rooms','zone','resume','pause','stop','dock','stopWash',
        'mode','suction','water','wetness','route')
        then return jsonb_build_object('reason','mapHoldConflict'); end if;
    select * into s from homehub_private.dreame_stage_recovery
      where home_id=p_home and device_id=p_device and run_id=r.run_id and stage=0;
    now_at := clock_timestamp();
    if s.snapshot is null or s.cleanup_until>now_at then return jsonb_build_object('reason','mapRestorePending'); end if;
    select * into m from homehub_private.dreame_manual_control where home_id=p_home and device_id=p_device for update;
    if m.expires_at>now_at then
        if m.node_id<>node or m.request<>p_request or m.hold_run is distinct from r.run_id or m.hold_action is distinct from p_action
            then return jsonb_build_object('reason','admissionBusy'); end if;
    elsif m.request=p_request then
        return jsonb_build_object('reason','requestExpired');
    else
        insert into homehub_private.dreame_manual_control(home_id,device_id,node_id,request,expires_at,hold_run,hold_action)
          values(p_home,p_device,node,p_request,now_at+interval '20 seconds',r.run_id,p_action)
          on conflict(home_id,device_id) do update set node_id=excluded.node_id,request=excluded.request,
            expires_at=excluded.expires_at,hold_run=excluded.hold_run,hold_action=excluded.hold_action
          returning * into m;
        if p_action in ('start','rooms','zone','resume','dock') then
            -- A vendor acknowledgment may precede fresh motion telemetry.
            -- Short controls remain available while cleanup waits for that window.
            update homehub_private.dreame_lan_runs set map_motion_until=m.expires_at+interval '10 seconds'
              where home_id=p_home and device_id=p_device and run_id=r.run_id;
        end if;
    end if;
    return jsonb_build_object('request',m.request,'expiresAt',m.expires_at,'serverNow',clock_timestamp(),
      'hold',jsonb_build_object('run',r.run_id,'checkpoint',r.checkpoint,'recovery',s.snapshot));
end;
$$;

create function public.homehub_dreame_admit_manual(p_home uuid,p_protocol integer,p_device uuid,p_request uuid,p_action text)
returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_admit_manual(p_home,p_protocol,p_device,p_request,p_action)
$$;
revoke all on function homehub_private.dreame_admit_manual(uuid,integer,uuid,uuid,text),
    public.homehub_dreame_admit_manual(uuid,integer,uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_admit_manual(uuid,integer,uuid,uuid,text),
    public.homehub_dreame_admit_manual(uuid,integer,uuid,uuid,text) to authenticated;

alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_037_base;
create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    manual_held boolean;
    result jsonb;
begin
    if p_op='cleanup' then
        manual_held := homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        if exists(select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
            and run_id=p_run and map_hold and (manual_held or map_motion_until>clock_timestamp()))
            then return null; end if;
    end if;
    result := homehub_private.dreame_history_transition_037_base(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
      p_total,p_checkpoint,p_executor,p_permit,
      case when p_op='read' and p_event='native-hold-v1' then 'map-hold-v1' else p_event end,p_generation,p_recovery);
    if result is not null and p_op='read' and p_event='native-hold-v1' then
        result := result || jsonb_build_object('nativeHoldControl',true);
    end if;
    return result;
end;
$$;
revoke all on function homehub_private.dreame_history_transition_037_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    to authenticated;

alter function homehub_private.dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text)
    rename to dreame_control_intent_037_base;
create function homehub_private.dreame_control_intent(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_request uuid,p_op text,p_value text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    hold boolean;
begin
    if p_op='enqueue' and p_value in ('stop','remove_hold') then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        select map_hold into hold from homehub_private.dreame_lan_runs
          where home_id=p_home and device_id=p_device and run_id=p_run;
        if (p_value='remove_hold') is distinct from coalesce(hold,false) then return '"runChanged"'::jsonb; end if;
        return homehub_private.dreame_control_intent_037_base(p_home,p_protocol,p_device,p_run,p_request,p_op,'stop');
    end if;
    return homehub_private.dreame_control_intent_037_base(p_home,p_protocol,p_device,p_run,p_request,p_op,p_value);
end;
$$;
revoke all on function homehub_private.dreame_control_intent_037_base(uuid,integer,uuid,uuid,uuid,text,text),
    homehub_private.dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text) to authenticated;

commit;
