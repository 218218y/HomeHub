begin;

alter table homehub_private.dreame_lan_runs add column control_paused boolean not null default false;
alter table homehub_private.dreame_running_control
    add column claimed_generation text,
    add column claimed_until timestamptz;
alter table homehub_private.dreame_executor_readiness add column ready_since timestamptz not null default clock_timestamp();

create function homehub_private.dreame_track_continuous_readiness()
returns trigger language plpgsql set search_path = '' as $$
begin
    new.ready_since := case when new.generation<>old.generation
        or new.observed_at<old.observed_at or new.observed_at-old.observed_at>=interval '10 seconds'
        then new.observed_at else old.ready_since end;
    return new;
end;
$$;
revoke all on function homehub_private.dreame_track_continuous_readiness() from public,anon,authenticated,service_role;
create trigger dreame_continuous_readiness before update of observed_at,generation
    on homehub_private.dreame_executor_readiness for each row execute function homehub_private.dreame_track_continuous_readiness();

create function homehub_private.dreame_boundary_successor(r homehub_private.dreame_lan_runs,p_now timestamptz)
returns uuid language sql set search_path = '' as $$
    select e.node_id
    from homehub_private.dreame_executor_readiness e
    where r.state='ready' and r.stage>0 and r.evidence[r.stage] is not null and not r.cancel_requested
      and not r.control_paused and e.home_id=r.home_id and e.device_id=r.device_id and e.node_id<>r.owner_node
      and e.ready_since<=p_now-interval '20 seconds'
      and e.node_id=homehub_private.dreame_ready_executor(r.home_id,r.device_id,r.history_executor,p_now);
$$;
revoke all on function homehub_private.dreame_boundary_successor(homehub_private.dreame_lan_runs,timestamptz)
    from public,anon,authenticated,service_role;

create or replace function homehub_private.dreame_claim_manual_control(p_home uuid,p_protocol integer,p_device uuid,p_request uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    current_permit homehub_private.dreame_manual_control%rowtype;
    now_at timestamptz;
begin
    select n.node_id into node from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and n.principal_id=actor
        and n.approved_at is not null and n.revoked_at is null;
    if node is null or p_request is null then raise sqlstate '42501' using message='Dreame manual control is not delegated'; end if;
    if exists(select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
        and state in ('ready','dispatching','review')) then return null; end if;
    update homehub_private.dreame_history_nodes set recovery_protocol=true
      where home_id=p_home and device_id=p_device and not recovery_protocol;
    now_at := clock_timestamp();
    select * into current_permit from homehub_private.dreame_manual_control where home_id=p_home and device_id=p_device for update;
    if current_permit.expires_at>now_at then
        if current_permit.node_id<>node or current_permit.request<>p_request then return null; end if;
    elsif current_permit.request=p_request then
        return null;
    else
        insert into homehub_private.dreame_manual_control(home_id,device_id,node_id,request,expires_at)
            values(p_home,p_device,node,p_request,now_at+interval '20 seconds')
            on conflict(home_id,device_id) do update set node_id=excluded.node_id, request=excluded.request, expires_at=excluded.expires_at
            where dreame_manual_control.expires_at<=now_at
            returning * into current_permit;
        if not found then return null; end if;
    end if;
    return jsonb_build_object('request',current_permit.request,'expiresAt',current_permit.expires_at,'serverNow',clock_timestamp());
end;
$$;

-- Keep the existing run transitions behind the same admission boundary.
alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_023;
revoke all on function homehub_private.dreame_history_transition_023(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;

create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    result jsonb;
    r homehub_private.dreame_lan_runs%rowtype;
    manual_held boolean;
begin
    if p_op in ('prepare','begin','release') then
        -- require_principal takes the same home lock used by manual claims
        -- and running controls, including when no device row exists yet.
        manual_held := homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        if p_op='prepare' and manual_held then
            raise sqlstate 'PT409' using message='A manual Dreame command is still authorized';
        end if;
        if p_op='begin' and exists(select from homehub_private.dreame_lan_runs
            where home_id=p_home and device_id=p_device and run_id=p_run and control_paused)
        then raise sqlstate 'PT409' using message='The Dreame run is paused between stages'; end if;
        if p_op='release' then
            select * into r from homehub_private.dreame_lan_runs
              where home_id=p_home and device_id=p_device and run_id=p_run and history_protocol=2 for update;
            if r.history_generation is distinct from p_generation
                or homehub_private.dreame_boundary_successor(r,clock_timestamp()) is null
            then raise sqlstate '40001' using message='No stable Dreame successor at a verified stage boundary'; end if;
        end if;
    end if;
    result := homehub_private.dreame_history_transition_023(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,p_event,p_generation,p_recovery);
    if result is not null and p_op='read' and p_event='control-state-v1' then
        select * into r from homehub_private.dreame_lan_runs
          where home_id=p_home and device_id=p_device and run_id=(result->>'runId')::uuid;
        result := result || jsonb_build_object('controlPaused',r.control_paused,
            'boundarySuccessor',homehub_private.dreame_boundary_successor(r,clock_timestamp()));
    end if;
    return result;
end;
$$;
revoke all on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    to authenticated;

-- Rebind the public entry point to the fenced transition.
create or replace function public.homehub_dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,
    p_generation text,p_recovery jsonb
) returns jsonb language plpgsql set search_path = '' as $$
begin
    return homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,p_event,p_generation,p_recovery);
exception when serialization_failure then
    if p_op='cleanup' and sqlerrm in ('Dreame cleanup already has a live permit','Dreame cleanup is not yet authorized') then return null; end if;
    raise;
end;
$$;

create or replace function homehub_private.dreame_running_control(
    p_home uuid,p_protocol integer,p_device uuid,p_request uuid,p_op text,p_value text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor_id uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    may_execute boolean;
    r homehub_private.dreame_lan_runs%rowtype;
    request homehub_private.dreame_running_control%rowtype;
    now_at timestamptz;
    dispatch_until timestamptz;
    stage_generation text;
begin
    select n.node_id,b.can_execute into node,may_execute from homehub_private.dreame_history_nodes b
      join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and n.principal_id=actor_id
        and n.approved_at is not null and n.revoked_at is null;
    if node is null then raise sqlstate '42501' using message='Dreame control is not delegated'; end if;
    now_at := clock_timestamp();
    delete from homehub_private.dreame_running_control
      where home_id=p_home and device_id=p_device and expires_at<now_at-interval '10 minutes';
    if p_op='take' then
        if not may_execute then return null; end if;
        select c.request,least(c.expires_at,x.lease_until),x.history_generation
          into request.request,dispatch_until,stage_generation
          from homehub_private.dreame_running_control c join homehub_private.dreame_lan_runs x using(home_id,device_id,run_id)
          join homehub_private.dreame_executor_readiness e on e.home_id=x.home_id and e.device_id=x.device_id and e.node_id=x.owner_node
          where c.home_id=p_home and c.device_id=p_device and c.executor=node and c.state='queued'
            and x.state='dispatching' and not x.cancel_requested and x.owner_node=node and x.stage=c.stage and x.epoch=c.epoch
            and x.history_generation=e.generation and e.observed_at>now_at-interval '10 seconds'
            and x.lease_until>now_at and c.expires_at>now_at
          order by c.expires_at,c.request limit 1 for update of x;
        if request.request is null or dispatch_until<=clock_timestamp() then return null; end if;
        update homehub_private.dreame_running_control c
          set state='claimed',claimed_generation=stage_generation,claimed_until=dispatch_until
          where c.home_id=p_home and c.device_id=p_device and c.request=request.request and c.state='queued'
          returning c.* into request;
        if not found then return null; end if;
        return jsonb_build_object('request',request.request,'action',request.kind,'run',request.run_id,'stage',request.stage,
            'epoch',request.epoch,'expiresAt',dispatch_until,'serverNow',clock_timestamp());
    end if;

    select * into request from homehub_private.dreame_running_control c where c.home_id=p_home and c.device_id=p_device and c.request=p_request;
    if p_op='finish' then
        if not may_execute or request.executor is distinct from node or request.kind='stop'
           or p_value is null or p_value not in ('verified','unknown','denied') then
            raise sqlstate '42501' using message='Dreame control receipt is not owned';
        end if;
        if request.state=p_value then return null; end if;
        select * into r from homehub_private.dreame_lan_runs
          where home_id=p_home and device_id=p_device and run_id=request.run_id for update;
        now_at := clock_timestamp();
        if request.state<>'claimed' or request.claimed_until is null or request.claimed_until<=now_at or r.lease_until<=now_at or r.cancel_requested
            or r.state<>'dispatching' or r.owner_node<>node or r.stage<>request.stage or r.epoch<>request.epoch
            or r.history_generation is distinct from request.claimed_generation
            or not exists(select from homehub_private.dreame_executor_readiness
              where home_id=p_home and device_id=p_device and node_id=node and generation=r.history_generation
                and observed_at>now_at-interval '10 seconds')
        then raise sqlstate '40001' using message='Dreame control receipt fence expired'; end if;
        update homehub_private.dreame_running_control c set state=p_value
          where c.home_id=p_home and c.device_id=p_device and c.request=p_request and c.state='claimed';
        if p_value='verified' and request.kind='resume' then
            update homehub_private.dreame_lan_runs set control_paused=false
              where home_id=p_home and device_id=p_device and run_id=r.run_id;
        end if;
        return null;
    end if;
    if p_op is distinct from 'enqueue' or p_request is null or p_value is null or p_value not in ('pause','resume','stop') then
        raise sqlstate '22023' using message='Invalid Dreame running control request';
    end if;
    if request.request is not null then
        if request.actor<>actor_id or request.kind<>p_value then raise sqlstate '42501' using message='Dreame control ID already used'; end if;
        if request.kind='stop' then
            select * into r from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=request.run_id;
            if r.state='cancelled' then return '"verified"'::jsonb; end if;
        end if;
        return to_jsonb(case when request.expires_at<=now_at and request.state in ('claimed','queued') then 'unknown' else request.state end);
    end if;
    select * into r from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and history_protocol=2
        and state in ('ready','dispatching','review') for update;
    now_at := clock_timestamp();
    if r.run_id is null then return '"idle"'::jsonb; end if;
    if p_value='stop' then
        if not r.cancel_requested then
            perform homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,r.run_id,'cancel',r.epoch,r.version,null,null,null,null,null,null,null);
        end if;
        update homehub_private.dreame_running_control c set state='denied'
          where c.home_id=p_home and c.device_id=p_device and c.run_id=r.run_id and c.kind in ('pause','resume')
            and c.state in ('queued','claimed');
    elsif r.state='ready' and not r.cancel_requested then
        update homehub_private.dreame_lan_runs set control_paused=(p_value='pause')
          where home_id=p_home and device_id=p_device and run_id=r.run_id;
        insert into homehub_private.dreame_running_control(home_id,device_id,request,actor,run_id,stage,epoch,executor,kind,state,expires_at)
          values(p_home,p_device,p_request,actor_id,r.run_id,r.stage,r.epoch,r.owner_node,p_value,'verified',now_at+interval '24 seconds');
        return '"verified"'::jsonb;
    elsif r.state<>'dispatching' or r.cancel_requested or r.lease_until<=now_at
        or exists(select from homehub_private.dreame_running_control c where c.run_id=r.run_id and c.home_id=p_home
          and c.device_id=p_device and c.stage=r.stage and c.epoch=r.epoch and c.state in ('queued','claimed') and c.expires_at>now_at)
    then return '"denied"'::jsonb; end if;

    if p_value='pause' then
        update homehub_private.dreame_lan_runs set control_paused=true
          where home_id=p_home and device_id=p_device and run_id=r.run_id;
    end if;
    insert into homehub_private.dreame_running_control(home_id,device_id,request,actor,run_id,stage,epoch,executor,kind,state,expires_at)
      values(p_home,p_device,p_request,actor_id,r.run_id,r.stage,r.epoch,r.owner_node,p_value,
        case when p_value='stop' then 'claimed' else 'queued' end,now_at+interval '24 seconds');
    return '"queued"'::jsonb;
end;
$$;

commit;
