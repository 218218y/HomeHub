create or replace function homehub_private.dreame_admit_manual(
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
    if node is null then raise sqlstate '42501' using message='Dreame history device not delegated'; end if;
    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and state in ('ready','dispatching','review') for update;
    -- A hold for one shortcut admits exactly that request, once and in time.
    if r.shortcut_request is not null and (p_action in ('start','rooms','zone') or (p_action='startNativeShortcut'
        and (r.shortcut_actor is distinct from actor or r.shortcut_request is distinct from p_request
            or r.shortcut_admitted is not null or clock_timestamp()>=r.shortcut_until)))
        then return jsonb_build_object('reason','mapHoldConflict'); end if;
    if p_request is null then raise sqlstate '42501' using message='Dreame manual control is not delegated'; end if;
    if r.run_id is null then
        outcome := homehub_private.dreame_claim_manual_control(p_home,p_protocol,p_device,p_request);
        return coalesce(outcome,jsonb_build_object('reason','admissionBusy'));
    end if;
    if not r.map_hold then return jsonb_build_object('reason','activeRunConflict'); end if;
    if r.map_held_at is null or (r.cancel_requested and p_action is distinct from 'stop')
        then return jsonb_build_object('reason','mapRestorePending'); end if;
    -- Furniture writes carry the same encrypted restriction proof as native commands.
    -- A shortcut-owned hold or a recent motion command is never an editing window.
    if p_action='editFurniture' and (r.shortcut_request is not null or r.state<>'review'
        or r.map_motion_until>clock_timestamp())
        then return jsonb_build_object('reason','mapHoldConflict'); end if;
    if p_action is null or p_action not in ('start','rooms','zone','resume','pause','stop','dock','stopWash',
        'mode','suction','water','wetness','route','startNativeShortcut','editFurniture')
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
        if p_action in ('start','rooms','zone','resume','dock','startNativeShortcut') then
            -- A vendor acknowledgment may precede fresh motion telemetry.
            -- Short controls remain available while cleanup waits for that window.
            update homehub_private.dreame_lan_runs set map_motion_until=m.expires_at+interval '10 seconds'
              where home_id=p_home and device_id=p_device and run_id=r.run_id;
        end if;
    end if;
    if p_action='startNativeShortcut' and r.shortcut_request is not null then
        update homehub_private.dreame_lan_runs set shortcut_admitted=clock_timestamp()
          where home_id=p_home and device_id=p_device and run_id=r.run_id;
    end if;
    return jsonb_build_object('request',m.request,'expiresAt',m.expires_at,'serverNow',clock_timestamp(),
      'hold',jsonb_build_object('run',r.run_id,'checkpoint',r.checkpoint,'recovery',s.snapshot));
end;
$$;
