begin;

alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_041_base;

create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    r homehub_private.dreame_lan_runs%rowtype;
    result jsonb;
begin
    if p_op='shortcut_not_dispatched' then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        select * into r from homehub_private.dreame_lan_runs
          where home_id=p_home and device_id=p_device and shortcut_request=p_permit
            and state in ('ready','dispatching','review') for update;
        -- Only the original controller can attest that its exact admitted
        -- request was never given to the transport. Cancellation closes that
        -- request permanently before recording that no start was dispatched.
        if not found or r.shortcut_actor is distinct from auth.uid() or r.shortcut_admitted is null
            or (p_run is not null and p_run is distinct from r.run_id) then return null; end if;
        if not r.cancel_requested then
            result := homehub_private.dreame_history_transition_041_base(p_home,p_protocol,p_device,r.run_id,'cancel',
                r.epoch,r.version,null,null,null,null,null,null,null);
        end if;
        update homehub_private.dreame_lan_runs set shortcut_admitted=null,shortcut_until=clock_timestamp()
          where home_id=p_home and device_id=p_device and run_id=r.run_id and cancel_requested;
        return result;
    end if;
    if p_op='expire_shortcut_hold' then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        select * into r from homehub_private.dreame_lan_runs
          where home_id=p_home and device_id=p_device and run_id=p_run for update;
        -- The same row is locked by shortcut admission. Once it is admitted,
        -- expiry can never authorize cancellation or removal based on no start.
        if not found or not r.map_hold or r.shortcut_request is null
            or r.shortcut_admitted is not null or r.shortcut_until is null
            or r.shortcut_until>clock_timestamp() or r.cancel_requested
            or r.state not in ('ready','dispatching','review') then return null; end if;
        return homehub_private.dreame_history_transition_041_base(p_home,p_protocol,p_device,p_run,'cancel',
            r.epoch,r.version,null,null,null,null,null,null,null);
    end if;
    return homehub_private.dreame_history_transition_041_base(p_home,p_protocol,p_device,p_run,p_op,
        p_epoch,p_version,p_total,p_checkpoint,p_executor,p_permit,p_event,p_generation,p_recovery);
end;
$$;
revoke all on function homehub_private.dreame_history_transition_041_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb) to authenticated;
commit;
