begin;

-- Bind Stop to the user's run before touching the active slot. The existing
-- control table keeps the original acknowledgement for idempotent retries.
alter function homehub_private.dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text)
    rename to dreame_control_intent_030;
revoke all on function homehub_private.dreame_control_intent_030(uuid,integer,uuid,uuid,uuid,text,text)
    from public,anon,authenticated,service_role;

create function homehub_private.dreame_control_intent(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_request uuid,p_op text,p_value text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid;
    r homehub_private.dreame_lan_runs%rowtype;
    c homehub_private.dreame_running_control%rowtype;
    now_at timestamptz;
    deadline timestamptz;
begin
    if p_op in ('readback','confirm_readback') then
        actor := homehub_private.require_principal(p_home,p_protocol,array['node']);
        select * into r from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
          and run_id=p_run and history_protocol=2 for update;
        now_at := clock_timestamp();
        if not found or r.cancel_requested or r.state<>'dispatching' or r.lease_until<=now_at
           or r.history_dispatcher is distinct from r.owner_node or not exists(
              select from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
              join homehub_private.dreame_executor_readiness e using(home_id,device_id,node_id)
              where b.home_id=p_home and b.device_id=p_device and b.node_id=r.owner_node and b.can_execute
                and n.principal_id=actor and n.approved_at is not null and n.revoked_at is null
                and e.generation=r.history_generation and e.observed_at>now_at-interval '10 seconds') then return null; end if;
        select * into c from homehub_private.dreame_running_control where home_id=p_home and device_id=p_device
          and run_id=p_run and intent_revision=r.control_revision and stage=r.stage and epoch=r.epoch
          and executor=r.owner_node and claimed_generation=r.history_generation
          and state in ('applying','unknown') and claimed_until<=now_at;
        if not found then return null; end if;
        if p_op='readback' then
            deadline := least(r.lease_until,now_at+interval '10 seconds');
            return jsonb_build_object('request',c.request,'action',c.kind,'run',p_run,'stage',r.stage,
                'epoch',r.epoch,'expiresAt',deadline,'serverNow',clock_timestamp());
        end if;
        if c.request is distinct from p_request or c.kind is distinct from p_value then return null; end if;
        update homehub_private.dreame_running_control set state='verified'
          where home_id=p_home and device_id=p_device and request=c.request;
        if c.kind='resume' then
            update homehub_private.dreame_lan_runs set control_paused=false
              where home_id=p_home and device_id=p_device and run_id=p_run;
        end if;
        return '"verified"'::jsonb;
    end if;
    if p_op is distinct from 'enqueue' or p_value is distinct from 'stop' then
        return homehub_private.dreame_control_intent_030(p_home,p_protocol,p_device,p_run,p_request,p_op,p_value);
    end if;
    actor := homehub_private.require_principal(p_home,p_protocol,array['node']);
    perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
    if p_run is null or p_request is null then
        raise sqlstate '22023' using message='Stop requires the selected Dreame run and a request ID';
    end if;
    select * into r from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
      and run_id=p_run and history_protocol=2 for update;
    select * into c from homehub_private.dreame_running_control
      where home_id=p_home and device_id=p_device and request=p_request;
    if found then
        if c.actor<>actor or c.run_id<>p_run or c.kind<>'stop' then
            raise sqlstate '42501' using message='Dreame control ID already used';
        end if;
        return '"accepted"'::jsonb;
    end if;
    if r.run_id is null or r.state in ('complete','cancelled') then return '"runChanged"'::jsonb; end if;
    if not r.cancel_requested then
        perform homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,p_run,'cancel',r.epoch,r.version,
            null,null,null,null,null,null,null);
    end if;
    update homehub_private.dreame_running_control set state='denied'
      where home_id=p_home and device_id=p_device and run_id=p_run and kind in ('pause','resume') and state in ('queued','requested');
    -- In-flight claims keep their original expiry, which still fences a
    -- competing Resume and physical Stop under 030.
    insert into homehub_private.dreame_running_control
      (home_id,device_id,run_id,request,actor,stage,epoch,executor,kind,state,expires_at)
    values(p_home,p_device,p_run,p_request,actor,r.stage,r.epoch,r.owner_node,'stop','claimed','infinity');
    return '"accepted"'::jsonb;
end;
$$;
create or replace function public.homehub_dreame_control_intent(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_request uuid,p_op text,p_value text
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_control_intent(p_home,p_protocol,p_device,p_run,p_request,p_op,p_value);
$$;
revoke all on function homehub_private.dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text),
    public.homehub_dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text),
    public.homehub_dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text) to authenticated;

alter function homehub_private.dreame_running_control(uuid,integer,uuid,uuid,text,text) rename to dreame_running_control_030;
revoke all on function homehub_private.dreame_running_control_030(uuid,integer,uuid,uuid,text,text)
    from public,anon,authenticated,service_role;
create function homehub_private.dreame_running_control(p_home uuid,p_protocol integer,p_device uuid,p_request uuid,p_op text,p_value text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    if p_op='enqueue' and p_value='stop' then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        if exists(select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
          and history_protocol=2 and state in ('ready','dispatching','review'))
        then return '"denied"'::jsonb; end if;
    end if;
    return homehub_private.dreame_running_control_030(p_home,p_protocol,p_device,p_request,p_op,p_value);
end;
$$;
create or replace function public.homehub_dreame_running_control(p_home uuid,p_protocol integer,p_device uuid,p_request uuid,p_op text,p_value text)
returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_running_control(p_home,p_protocol,p_device,p_request,p_op,p_value);
$$;
revoke all on function homehub_private.dreame_running_control(uuid,integer,uuid,uuid,text,text)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_running_control(uuid,integer,uuid,uuid,text,text) to authenticated;

-- Old and new clients can have a Resume already in flight at cancellation
-- time. Keep the original claim fence even when the client used the old RPC.
alter function homehub_private.dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text)
    rename to dreame_stop_dispatch_030;
revoke all on function homehub_private.dreame_stop_dispatch_030(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text)
    from public,anon,authenticated,service_role;
create function homehub_private.dreame_stop_dispatch(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_generation uuid,p_permit uuid,p_op text
) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    if p_op in ('reserve','commit') then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        if exists(select from homehub_private.dreame_running_control c where c.home_id=p_home
          and c.device_id=p_device and c.run_id=p_run and c.kind='resume' and c.state in ('claimed','applying')
          and c.claimed_until>clock_timestamp()) then return null; end if;
    end if;
    return homehub_private.dreame_stop_dispatch_030(p_home,p_protocol,p_device,p_run,p_epoch,p_version,p_generation,p_permit,p_op);
end;
$$;
create or replace function public.homehub_dreame_stop_dispatch(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_generation uuid,p_permit uuid,p_op text
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_stop_dispatch(p_home,p_protocol,p_device,p_run,p_epoch,p_version,p_generation,p_permit,p_op);
$$;
revoke all on function homehub_private.dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text) to authenticated;

alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_033_base;
revoke all on function homehub_private.dreame_history_transition_033_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    result jsonb;
begin
    result := homehub_private.dreame_history_transition_033_base(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,p_event,p_generation,p_recovery);
    if result->>'state'='cancel_review' and p_op='read' and p_event='control-intent-v1' then
        result := result || jsonb_build_object('stopUnconfirmed',exists(
            select from homehub_private.dreame_stage_recovery s where s.home_id=p_home and s.device_id=p_device
              and s.run_id=(result->>'runId')::uuid and s.stage=(result->>'stage')::integer
              and s.stop_permit is not null and s.stop_until<=clock_timestamp() and s.stop_verified_at is null
              and (s.stop_committed_at is not null or s.stop_dispatch_protocol is distinct from 2)));
    end if;
    return result;
end;
$$;
revoke all on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    to authenticated;

commit;
