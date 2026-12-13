begin;

create table homehub_private.dreame_manual_control (
    home_id uuid not null,
    device_id uuid not null,
    node_id uuid not null,
    request uuid not null,
    expires_at timestamptz not null,
    primary key(home_id,device_id),
    foreign key(home_id) references homehub_private.homes on delete cascade
);
alter table homehub_private.dreame_manual_control enable row level security;
revoke all on table homehub_private.dreame_manual_control from public,anon,authenticated,service_role;

create function homehub_private.dreame_claim_manual_control(p_home uuid,p_protocol integer,p_device uuid,p_request uuid)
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
    if current_permit.expires_at>now_at and current_permit.node_id<>node then
        return null;
    elsif current_permit.expires_at>now_at and current_permit.request=p_request then
        null;
    elsif current_permit.request=p_request then
        return null;
    else
        insert into homehub_private.dreame_manual_control(home_id,device_id,node_id,request,expires_at)
            values(p_home,p_device,node,p_request,now_at+interval '20 seconds')
            on conflict(home_id,device_id) do update set node_id=excluded.node_id, request=excluded.request, expires_at=excluded.expires_at
            returning * into current_permit;
    end if;
    return jsonb_build_object('request',current_permit.request,'expiresAt',current_permit.expires_at,'serverNow',clock_timestamp());
end;
$$;

create function public.homehub_dreame_claim_manual_control(p_home uuid,p_protocol integer,p_device uuid,p_request uuid)
returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_claim_manual_control(p_home,p_protocol,p_device,p_request);
$$;
revoke all on function public.homehub_dreame_claim_manual_control(uuid,integer,uuid,uuid),
    homehub_private.dreame_claim_manual_control(uuid,integer,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.homehub_dreame_claim_manual_control(uuid,integer,uuid,uuid),
    homehub_private.dreame_claim_manual_control(uuid,integer,uuid,uuid) to authenticated;

create or replace function public.homehub_dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,
    p_generation text,p_recovery jsonb
) returns jsonb language plpgsql set search_path = '' as $$
begin
    if p_op='prepare' then
        if homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device) then
            raise sqlstate 'PT409' using message='A manual Dreame command is still authorized';
        end if;
    end if;
    return homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,p_event,p_generation,p_recovery);
exception when serialization_failure then
    if p_op='cleanup' and sqlerrm in ('Dreame cleanup already has a live permit','Dreame cleanup is not yet authorized') then return null; end if;
    raise;
end;
$$;

create function homehub_private.dreame_has_manual_control(p_home uuid,p_protocol integer,p_device uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_principal(p_home,p_protocol,array['node']);
    if not exists(select from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
        where b.home_id=p_home and b.device_id=p_device and n.principal_id=auth.uid()
          and n.approved_at is not null and n.revoked_at is null)
    then raise sqlstate '42501' using message='Dreame history device not delegated'; end if;
    return exists(select from homehub_private.dreame_manual_control where home_id=p_home and device_id=p_device
        and expires_at>clock_timestamp());
end;
$$;
revoke all on function homehub_private.dreame_has_manual_control(uuid,integer,uuid) from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_has_manual_control(uuid,integer,uuid) to authenticated;

create table homehub_private.dreame_running_control (
    home_id uuid not null, device_id uuid not null, request uuid not null, actor uuid not null,
    run_id uuid not null, stage integer not null, epoch bigint not null, executor uuid not null,
    kind text not null check (kind in ('pause','resume','stop')),
    state text not null check (state in ('queued','claimed','verified','unknown','denied')),
    expires_at timestamptz not null,
    primary key(home_id,device_id,request),
    foreign key(home_id,device_id,run_id) references homehub_private.dreame_lan_runs on delete cascade
);
alter table homehub_private.dreame_running_control enable row level security;
revoke all on table homehub_private.dreame_running_control from public,anon,authenticated,service_role;

create function homehub_private.dreame_running_control(
    p_home uuid,p_protocol integer,p_device uuid,p_request uuid,p_op text,p_value text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor_id uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    may_execute boolean;
    r homehub_private.dreame_lan_runs%rowtype;
    request homehub_private.dreame_running_control%rowtype;
    now_at timestamptz := clock_timestamp();
begin
    select n.node_id,b.can_execute into node,may_execute from homehub_private.dreame_history_nodes b
      join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and n.principal_id=actor_id
        and n.approved_at is not null and n.revoked_at is null;
    if node is null then raise sqlstate '42501' using message='Dreame control is not delegated'; end if;
    delete from homehub_private.dreame_running_control
      where home_id=p_home and device_id=p_device and expires_at<now_at-interval '10 minutes';
    if p_op='take' then
        if not may_execute then return null; end if;
        select c.* into request from homehub_private.dreame_running_control c join homehub_private.dreame_lan_runs x using(home_id,device_id,run_id)
          join homehub_private.dreame_executor_readiness e on e.home_id=x.home_id and e.device_id=x.device_id and e.node_id=x.owner_node
          where c.home_id=p_home and c.device_id=p_device and c.executor=node and c.state='queued'
            and x.state='dispatching' and not x.cancel_requested and x.owner_node=node and x.stage=c.stage and x.epoch=c.epoch
            and x.history_generation=e.generation and e.observed_at>now_at-interval '10 seconds'
            and x.lease_until>now_at and c.expires_at>now_at order by c.expires_at limit 1;
        if request.request is null then return null; end if;
        update homehub_private.dreame_running_control c set state='claimed' where c.home_id=p_home and c.device_id=p_device and c.request=request.request;
        return jsonb_build_object('request',request.request,'action',request.kind,'run',request.run_id,'stage',request.stage,
            'epoch',request.epoch,'expiresAt',request.expires_at,'serverNow',clock_timestamp());
    end if;

    select * into request from homehub_private.dreame_running_control c where c.home_id=p_home and c.device_id=p_device and c.request=p_request;
    if p_op='finish' then
        if not may_execute or request.executor is distinct from node or request.state<>'claimed'
           or p_value is null or p_value not in ('verified','unknown','denied') then
            raise sqlstate '42501' using message='Dreame control receipt is not owned';
        end if;
        update homehub_private.dreame_running_control c set state=p_value where c.home_id=p_home and c.device_id=p_device and c.request=p_request;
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
    if r.run_id is null then return '"idle"'::jsonb; end if;
    if p_value='stop' then
        if not r.cancel_requested then
            perform homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,r.run_id,'cancel',r.epoch,r.version,null,null,null,null,null,null,null);
        end if;
    elsif r.state<>'dispatching' or r.cancel_requested or r.lease_until<=now_at
        or exists(select from homehub_private.dreame_running_control c where c.run_id=r.run_id and c.home_id=p_home
          and c.device_id=p_device and c.stage=r.stage and c.epoch=r.epoch and c.state in ('queued','claimed') and c.expires_at>now_at)
    then return '"denied"'::jsonb; end if;

    insert into homehub_private.dreame_running_control(home_id,device_id,request,actor,run_id,stage,epoch,executor,kind,state,expires_at)
      values(p_home,p_device,p_request,actor_id,r.run_id,r.stage,r.epoch,r.owner_node,p_value,
        case when p_value='stop' then 'claimed' else 'queued' end,now_at+interval '24 seconds');
    return '"queued"'::jsonb;
end;
$$;

create function public.homehub_dreame_running_control(p_home uuid,p_protocol integer,p_device uuid,p_request uuid,p_op text,p_value text)
returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_running_control(p_home,p_protocol,p_device,p_request,p_op,p_value);
$$;
revoke all on function public.homehub_dreame_running_control(uuid,integer,uuid,uuid,text,text),
    homehub_private.dreame_running_control(uuid,integer,uuid,uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function public.homehub_dreame_running_control(uuid,integer,uuid,uuid,text,text),
    homehub_private.dreame_running_control(uuid,integer,uuid,uuid,text,text) to authenticated;

commit;
