begin;

-- Both protocols use the same device lock and run ledger. A real executor
-- requires a separate owner-MFA delegation and cannot use the synthetic RPC.
create table homehub_private.dreame_history_nodes (
    home_id uuid not null,
    device_id uuid not null,
    node_id uuid not null,
    can_execute boolean not null,
    primary key (home_id,device_id,node_id),
    foreign key (home_id,node_id) references homehub_private.nodes on delete cascade
);
alter table homehub_private.dreame_history_nodes enable row level security;
revoke all on table homehub_private.dreame_history_nodes from public,anon,authenticated,service_role;
alter table homehub_private.dreame_lan_runs
    add column history_executor uuid,
    add column history_requested_by uuid,
    add column history_dispatcher uuid,
    add column history_dispatch_permit uuid,
    add column pending_history text
        check (pending_history is null or (history_executor is not null and pending_history ~ '^[0-9a-f]{64}$'));

alter function homehub_private.dreame_lan_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,text)
    rename to dreame_run_transition;
revoke all on function homehub_private.dreame_run_transition(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,text)
    from public,anon,authenticated,service_role;

create function homehub_private.dreame_lan_run(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_permit uuid,p_evidence text
) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_principal(p_home,p_protocol,array['node']);
    if exists (select from homehub_private.dreame_history_nodes where home_id=p_home and device_id=p_device)
        or exists (select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and history_executor is not null)
    then raise sqlstate '42501' using message = 'Dreame device requires the history ledger protocol'; end if;
    return homehub_private.dreame_run_transition(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,p_total,p_checkpoint,p_permit,p_evidence);
end;
$$;
-- Rebind the legacy SQL wrapper to the authorization check above.
create or replace function public.homehub_dreame_lan_run(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_permit uuid,p_evidence text
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_lan_run(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,p_total,p_checkpoint,p_permit,p_evidence);
$$;

create function homehub_private.dreame_history_bind(
    p_home uuid,p_protocol integer,p_device uuid,p_node uuid,p_capability text
) returns void language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_principal(p_home,p_protocol,array['owner']);
    if p_device is null or substring(p_device::text from 15 for 1) <> '5' or p_node is null
        or p_capability is null or p_capability not in ('controller','executor','revoke')
    then raise sqlstate '22023' using message = 'Invalid Dreame history binding'; end if;
    if p_capability = 'revoke' then
        delete from homehub_private.dreame_history_nodes where home_id=p_home and device_id=p_device and node_id=p_node;
        return;
    end if;
    if exists (select from homehub_private.dreame_lan_runs
        where home_id=p_home and device_id=p_device and history_executor is null and state in ('ready','dispatching','review'))
    then raise sqlstate '40001' using message = 'An existing Dreame run requires reconciliation'; end if;
    perform homehub_private.dreame_lan_bind(p_home,p_protocol,p_device,p_node,true);
    insert into homehub_private.dreame_history_nodes(home_id,device_id,node_id,can_execute)
    values(p_home,p_device,p_node,p_capability='executor')
    on conflict(home_id,device_id,node_id) do update set can_execute=excluded.can_execute;
end;
$$;

create function homehub_private.dreame_history_run(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    may_execute boolean;
    r homehub_private.dreame_lan_runs%rowtype;
    result jsonb;
begin
    select n.node_id,b.can_execute into node,may_execute
      from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and n.principal_id=actor
        and n.approved_at is not null and n.revoked_at is null;
    if node is null then raise sqlstate '42501' using message = 'Dreame history device not delegated'; end if;
    if p_op is null or p_op not in ('read','prepare','claim','renew','begin','witness','late_witness','confirm','abandon','release','cancel','stopped')
        or (p_run is null and p_op<>'read')
    then raise sqlstate '22023' using message = 'Invalid Dreame history operation'; end if;
    if not may_execute and p_op not in ('read','prepare','cancel')
    then raise sqlstate '42501' using message = 'Dreame node has controller permission only'; end if;

    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and history_executor is not null
        and (run_id=p_run or (p_run is null and state in ('ready','dispatching','review')))
      for update;
    if p_op='prepare' then
        if p_executor is null or not exists (
            select from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
            where b.home_id=p_home and b.device_id=p_device and b.node_id=p_executor and b.can_execute
                and n.approved_at is not null and n.revoked_at is null
        ) then raise sqlstate '42501' using message = 'Dreame executor is not approved'; end if;
        if r.run_id is not null then
            if r.history_requested_by <> node or r.history_executor <> p_executor
                or r.total is distinct from p_total or r.checkpoint is distinct from p_checkpoint
            then raise sqlstate '22023' using message = 'Dreame run ID already in use'; end if;
        else
            if exists (select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=p_run)
            then raise sqlstate '22023' using message = 'Dreame run ID already in use'; end if;
            perform homehub_private.dreame_run_transition(p_home,p_protocol,p_device,p_run,'prepare',
                null,null,p_total,p_checkpoint,null,null);
            update homehub_private.dreame_lan_runs set history_executor=p_executor,
                history_requested_by=node,lease_until=clock_timestamp()
                where home_id=p_home and device_id=p_device and run_id=p_run returning * into r;
        end if;
    elsif r.run_id is null then
        return null;
    elsif p_op in ('witness','late_witness') then
        if r.cancel_requested or r.epoch is distinct from p_epoch or r.version is distinct from p_version
            or p_permit is null or r.history_dispatch_permit is distinct from p_permit
            or (p_op='witness' and (r.state<>'dispatching' or r.owner_node<>node or r.lease_until<=clock_timestamp()
                or r.permit is distinct from p_permit))
            or (p_op='late_witness' and (r.state<>'review' or r.history_dispatcher is distinct from node))
        then raise sqlstate '40001' using message = 'Dreame history witness has no current dispatch'; end if;
        if p_event is null or p_event !~ '^[0-9a-f]{64}$' or p_event=any(r.evidence)
            or (r.pending_history is not null and r.pending_history<>p_event)
        then raise sqlstate '22023' using message = 'Invalid or conflicting Dreame history witness'; end if;
        update homehub_private.dreame_lan_runs set pending_history=p_event,version=version+1
          where home_id=p_home and device_id=p_device and run_id=p_run returning * into r;
    elsif p_op='confirm' then
        -- Only the hash recorded by the originator while it still held the
        -- dispatch permit can resolve this step. A successor cannot supply a
        -- newly guessed record based on idle state or a nearby timestamp.
        if p_event is null or p_event is distinct from r.pending_history
            or r.state not in ('dispatching','review')
        then raise sqlstate '40001' using message = 'Dreame history witness does not match'; end if;
        result := homehub_private.dreame_run_transition(p_home,p_protocol,p_device,p_run,
            case when r.state='dispatching' then 'settle' else 'recover' end,
            p_epoch,p_version,null,null,r.permit,p_event);
        update homehub_private.dreame_lan_runs set pending_history=null
          where home_id=p_home and device_id=p_device and run_id=p_run returning * into r;
    elsif p_op='stopped' then
        if not r.cancel_requested or r.state <> 'review' or r.history_dispatcher is distinct from node
            or r.epoch is distinct from p_epoch or r.version is distinct from p_version
        then raise sqlstate '40001' using message = 'Dreame cancellation has no matching executor'; end if;
        update homehub_private.dreame_lan_runs set state='cancelled',pending_history=null,version=version+1
          where home_id=p_home and device_id=p_device and run_id=p_run returning * into r;
    elsif p_op<>'read' and not (p_op='cancel' and r.cancel_requested) then
        if p_op='claim' and r.state='ready' and r.stage=0 and node<>r.history_executor
        then raise sqlstate '42501' using message = 'Waiting for the designated Dreame executor'; end if;
        result := homehub_private.dreame_run_transition(p_home,p_protocol,p_device,p_run,
            case when p_op='abandon' then 'settle' else p_op end,
            p_epoch,p_version,null,null,p_permit,null);
        if p_op='begin' then
            update homehub_private.dreame_lan_runs set history_dispatcher=node,history_dispatch_permit=(result->>'permit')::uuid
              where home_id=p_home and device_id=p_device and run_id=p_run;
        end if;
        select * into r from homehub_private.dreame_lan_runs
          where home_id=p_home and device_id=p_device and run_id=p_run;
    end if;
    return jsonb_build_object('runId',r.run_id,'owner',r.owner_node,'epoch',r.epoch,'version',r.version,
        'leaseUntil',r.lease_until,'state',case when r.state='review' and r.cancel_requested then 'cancel_review' else r.state end,
        'stage',r.stage,'total',r.total,'checkpoint',r.checkpoint,'permit',result->'permit',
        'preferred',r.history_executor,'dispatcher',r.history_dispatcher,'pendingHistory',r.pending_history,
        'lastHistory',r.evidence[r.stage]);
end;
$$;

create function public.homehub_dreame_history_bind(
    p_home uuid,p_protocol integer,p_device uuid,p_node uuid,p_capability text
) returns void language sql set search_path = '' as $$
    select homehub_private.dreame_history_bind(p_home,p_protocol,p_device,p_node,p_capability);
$$;
create function public.homehub_dreame_history_run(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_history_run(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,p_total,p_checkpoint,p_executor,p_permit,p_event);
$$;
revoke all on function homehub_private.dreame_lan_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,text),
    homehub_private.dreame_history_bind(uuid,integer,uuid,uuid,text),public.homehub_dreame_history_bind(uuid,integer,uuid,uuid,text),
    homehub_private.dreame_history_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text),
    public.homehub_dreame_history_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_lan_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,text),
    homehub_private.dreame_history_bind(uuid,integer,uuid,uuid,text),public.homehub_dreame_history_bind(uuid,integer,uuid,uuid,text),
    homehub_private.dreame_history_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text),
    public.homehub_dreame_history_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text)
    to authenticated;

commit;
