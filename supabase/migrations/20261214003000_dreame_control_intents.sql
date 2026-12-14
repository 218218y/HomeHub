begin;

alter table homehub_private.dreame_lan_runs add column control_revision bigint not null default 0;
alter table homehub_private.dreame_running_control
    add column intent_revision bigint,
    drop constraint dreame_running_control_state_check,
    add constraint dreame_running_control_state_check
        check (state in ('queued','claimed','verified','unknown','denied','requested','applying'));
create unique index dreame_control_intent_revision on homehub_private.dreame_running_control
    (home_id,device_id,run_id,intent_revision) where intent_revision is not null;

create function homehub_private.dreame_current_control(r homehub_private.dreame_lan_runs)
returns jsonb language sql set search_path = '' as $$
    select jsonb_build_object('revision',c.intent_revision,'action',c.kind,'status',
      case when r.cancel_requested then 'cancelled'
           when c.state='requested' then 'pending'
           when c.state='applying' and c.claimed_until>clock_timestamp() then 'applying'
           when c.state='applying' then 'unknown' else c.state end)
    from homehub_private.dreame_running_control c
    where (c.home_id,c.device_id,c.run_id,c.intent_revision)=(r.home_id,r.device_id,r.run_id,r.control_revision);
$$;
revoke all on function homehub_private.dreame_current_control(homehub_private.dreame_lan_runs)
    from public,anon,authenticated,service_role;

-- The same home lock serializes intent acceptance, lease changes, Stop and
-- physical permits. A revision supersedes the wish, never a write in flight.
create function homehub_private.dreame_control_intent(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_request uuid,p_op text,p_value text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    may_execute boolean;
    r homehub_private.dreame_lan_runs%rowtype;
    c homehub_private.dreame_running_control%rowtype;
    now_at timestamptz := clock_timestamp();
    deadline timestamptz;
begin
    select n.node_id,b.can_execute into node,may_execute from homehub_private.dreame_history_nodes b
      join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and n.principal_id=actor
        and n.approved_at is not null and n.revoked_at is null;
    if node is null then raise sqlstate '42501' using message='Dreame control is not delegated'; end if;
    if p_run is null or p_op is null or p_op not in ('enqueue','take','finish') then
        raise sqlstate '22023' using message='Invalid Dreame control intent'; end if;
    select * into r from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
        and run_id=p_run and history_protocol=2 for update;
    if not found then return '"denied"'::jsonb; end if;

    if p_op='enqueue' then
        if p_request is null or p_value is null or p_value not in ('pause','resume') then
            raise sqlstate '22023' using message='Invalid Dreame requested control'; end if;
        select * into c from homehub_private.dreame_running_control
          where home_id=p_home and device_id=p_device and request=p_request;
        if found then
            if c.actor<>actor or c.run_id<>p_run or c.kind<>p_value or c.intent_revision is null then
                raise sqlstate '42501' using message='Dreame control ID already used'; end if;
            if r.cancel_requested or c.intent_revision<>r.control_revision then return '"denied"'::jsonb; end if;
            return to_jsonb(case when c.state='verified' then 'verified' else 'accepted' end);
        end if;
        if r.cancel_requested or r.state not in ('ready','dispatching','review') then return '"denied"'::jsonb; end if;
        update homehub_private.dreame_lan_runs
          set control_revision=control_revision+1,control_paused=(r.state<>'ready' or p_value='pause')
          where home_id=p_home and device_id=p_device and run_id=p_run returning * into r;
        update homehub_private.dreame_running_control set state='denied'
          where home_id=p_home and device_id=p_device and run_id=p_run and state in ('queued','requested');
        insert into homehub_private.dreame_running_control
          (home_id,device_id,run_id,request,actor,stage,epoch,executor,kind,state,expires_at,intent_revision)
        values(p_home,p_device,p_run,p_request,actor,r.stage,r.epoch,r.owner_node,p_value,
          case when r.state='ready' then 'verified' else 'requested' end,'infinity',r.control_revision);
        return to_jsonb(case when r.state='ready' then 'verified' else 'accepted' end);
    end if;

    if not may_execute or r.cancel_requested or r.state<>'dispatching'
       or r.owner_node<>node or r.history_dispatcher is distinct from node or r.lease_until<=now_at
       or not exists(select from homehub_private.dreame_executor_readiness e where e.home_id=p_home
         and e.device_id=p_device and e.node_id=node and e.generation=r.history_generation
         and e.observed_at>now_at-interval '10 seconds') then return null; end if;
    select * into c from homehub_private.dreame_running_control where home_id=p_home and device_id=p_device
      and run_id=p_run and intent_revision=r.control_revision and stage=r.stage;
    if not found then return null; end if;
    if p_op='take' then
        if c.state<>'requested' or exists(select from homehub_private.dreame_running_control previous
          where previous.home_id=p_home and previous.device_id=p_device and previous.run_id=p_run
            and previous.state in ('claimed','applying') and previous.claimed_until>now_at)
        then return null; end if;
        deadline := least(r.lease_until,now_at+interval '20 seconds');
        if deadline<=now_at+interval '2 seconds' then return null; end if;
        update homehub_private.dreame_running_control
          set state='applying',executor=node,epoch=r.epoch,claimed_generation=r.history_generation,claimed_until=deadline
          where home_id=p_home and device_id=p_device and request=c.request;
        return jsonb_build_object('request',c.request,'action',c.kind,'run',p_run,'stage',r.stage,
          'epoch',r.epoch,'expiresAt',deadline,'serverNow',clock_timestamp());
    end if;
    if c.request is distinct from p_request or c.state<>'applying' or c.claimed_until<=now_at
       or c.executor<>node or c.epoch<>r.epoch or c.claimed_generation is distinct from r.history_generation
       or p_value is null or p_value not in ('verified','unknown') then return null; end if;
    update homehub_private.dreame_running_control set state=p_value
      where home_id=p_home and device_id=p_device and request=p_request;
    if p_value='verified' and c.kind='resume' then
        update homehub_private.dreame_lan_runs set control_paused=false
          where home_id=p_home and device_id=p_device and run_id=p_run;
    end if;
    return to_jsonb(p_value);
end;
$$;

create function public.homehub_dreame_control_intent(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_request uuid,p_op text,p_value text
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_control_intent(p_home,p_protocol,p_device,p_run,p_request,p_op,p_value);
$$;
revoke all on function public.homehub_dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text),
    homehub_private.dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function public.homehub_dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text),
    homehub_private.dreame_control_intent(uuid,integer,uuid,uuid,uuid,text,text) to authenticated;

alter function homehub_private.dreame_running_control(uuid,integer,uuid,uuid,text,text)
    rename to dreame_running_control_024;
revoke all on function homehub_private.dreame_running_control_024(uuid,integer,uuid,uuid,text,text)
    from public,anon,authenticated,service_role;
create function homehub_private.dreame_running_control(p_home uuid,p_protocol integer,p_device uuid,p_request uuid,p_op text,p_value text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
    if (p_op in ('take','finish') or (p_op='enqueue' and p_value in ('pause','resume')))
       and exists(select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
         and state in ('ready','dispatching','review') and control_revision>0)
    then return case when p_op='enqueue' then '"denied"'::jsonb else null end; end if;
    return homehub_private.dreame_running_control_024(p_home,p_protocol,p_device,p_request,p_op,p_value);
end;
$$;
create or replace function public.homehub_dreame_running_control(p_home uuid,p_protocol integer,p_device uuid,p_request uuid,p_op text,p_value text)
returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_running_control(p_home,p_protocol,p_device,p_request,p_op,p_value);
$$;
revoke all on function homehub_private.dreame_running_control(uuid,integer,uuid,uuid,text,text)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_running_control(uuid,integer,uuid,uuid,text,text) to authenticated;

alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_030_base;
revoke all on function homehub_private.dreame_history_transition_030_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    result jsonb;
    r homehub_private.dreame_lan_runs%rowtype;
begin
    if p_op in ('begin','cleanup','confirm') then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        if exists(select from homehub_private.dreame_running_control c
          join homehub_private.dreame_lan_runs active_run using(home_id,device_id,run_id)
          where c.home_id=p_home and c.device_id=p_device and c.run_id=p_run and active_run.control_revision>0
            and c.state in ('claimed','applying') and c.claimed_until>clock_timestamp()) then return null; end if;
    end if;
    result := homehub_private.dreame_history_transition_030_base(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,
        case when p_op='read' and p_event='control-intent-v1' then 'control-state-v1' else p_event end,p_generation,p_recovery);
    if result is null then return null; end if;
    if p_op='read' and p_event='control-intent-v1' then
        select * into r from homehub_private.dreame_lan_runs
          where home_id=p_home and device_id=p_device and run_id=(result->>'runId')::uuid;
        result := result || jsonb_build_object('controlIntentProtocol',1,'controlIntent',homehub_private.dreame_current_control(r));
    end if;
    return result;
end;
$$;
revoke all on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    to authenticated;

-- All verified boundaries use this transition, including the dedicated
-- unstarted-requeue RPC. A pending resume can never clear a cancelled run.
create function homehub_private.dreame_control_at_boundary()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
    desired text;
begin
    if new.state='ready' and old.state<>'ready' and not new.cancel_requested and new.control_revision>0 then
        update homehub_private.dreame_running_control set state='verified'
          where home_id=new.home_id and device_id=new.device_id and run_id=new.run_id and intent_revision=new.control_revision
          returning kind into desired;
        if found then new.control_paused := desired='pause'; end if;
    end if;
    return new;
end;
$$;
revoke all on function homehub_private.dreame_control_at_boundary() from public,anon,authenticated,service_role;
create trigger dreame_control_at_boundary before update of state on homehub_private.dreame_lan_runs
    for each row execute function homehub_private.dreame_control_at_boundary();

alter function homehub_private.dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text)
    rename to dreame_stop_dispatch_029;
revoke all on function homehub_private.dreame_stop_dispatch_029(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text)
    from public,anon,authenticated,service_role;
create function homehub_private.dreame_stop_dispatch(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_generation uuid,p_permit uuid,p_op text
) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    if p_op in ('reserve','commit') then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        if exists(select from homehub_private.dreame_running_control c where c.home_id=p_home
          and c.device_id=p_device and c.run_id=p_run and c.kind='resume' and c.state='applying'
          and c.claimed_until>clock_timestamp()) then return null; end if;
    end if;
    return homehub_private.dreame_stop_dispatch_029(p_home,p_protocol,p_device,p_run,p_epoch,p_version,p_generation,p_permit,p_op);
end;
$$;
revoke all on function homehub_private.dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text) to authenticated;
create or replace function public.homehub_dreame_stop_dispatch(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_generation uuid,p_permit uuid,p_op text
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_stop_dispatch(p_home,p_protocol,p_device,p_run,p_epoch,p_version,p_generation,p_permit,p_op);
$$;

commit;
