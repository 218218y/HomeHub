begin;

alter table homehub_private.dreame_lan_runs
    add column history_protocol smallint not null default 1 check (history_protocol in (1,2)),
    add column history_generation text;
alter table homehub_private.dreame_history_nodes
    add column recovery_protocol boolean not null default false;

create table homehub_private.dreame_executor_readiness (
    home_id uuid not null,
    device_id uuid not null,
    node_id uuid not null,
    generation text not null,
    observed_at timestamptz not null,
    primary key (home_id,device_id,node_id),
    foreign key (home_id,device_id,node_id) references homehub_private.dreame_history_nodes on delete cascade
);
create table homehub_private.dreame_stage_recovery (
    home_id uuid not null,
    device_id uuid not null,
    run_id uuid not null,
    stage integer not null check (stage between 0 and 7),
    permit uuid not null,
    snapshot jsonb not null,
    observed_end text check (observed_end ~ '^[0-9a-f]{64}$'),
    safe_after timestamptz not null,
    cleanup_permit uuid,
    cleanup_epoch bigint,
    cleanup_until timestamptz,
    primary key (home_id,device_id,run_id,stage),
    foreign key (home_id,device_id,run_id) references homehub_private.dreame_lan_runs on delete cascade
);
alter table homehub_private.dreame_executor_readiness enable row level security;
alter table homehub_private.dreame_stage_recovery enable row level security;
revoke all on table homehub_private.dreame_executor_readiness,homehub_private.dreame_stage_recovery
    from public,anon,authenticated,service_role;

alter function homehub_private.dreame_history_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text)
    rename to dreame_history_transition_018;
revoke all on function homehub_private.dreame_history_transition_018(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text)
    from public,anon,authenticated,service_role;

create function homehub_private.dreame_history_run(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text
) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_principal(p_home,p_protocol,array['node']);
    -- Existing 018 runs can drain. A mixed-version installation cannot
    -- submit a new run or bypass the recovery barrier on a 019 run.
    if (p_op='prepare' and exists (
        select from homehub_private.dreame_history_nodes
        where home_id=p_home and device_id=p_device and recovery_protocol
    ) and not exists (
        select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=p_run and history_protocol=1
    )) or (p_op<>'read' and exists (
        select from homehub_private.dreame_lan_runs
        where home_id=p_home and device_id=p_device and run_id=p_run and history_protocol=2
    )) then raise sqlstate '42501' using message='Dreame recovery protocol upgrade required'; end if;
    return homehub_private.dreame_history_transition_018(p_home,p_protocol,p_device,p_run,p_op,
        p_epoch,p_version,p_total,p_checkpoint,p_executor,p_permit,p_event);
end;
$$;
create or replace function public.homehub_dreame_history_run(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_history_run(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,p_event);
$$;

create function homehub_private.dreame_ready_executor(
    p_home uuid,p_device uuid,p_preferred uuid,p_now timestamptz
) returns uuid language sql set search_path = '' as $$
    select n.node_id from homehub_private.dreame_executor_readiness r
    join homehub_private.dreame_history_nodes b using(home_id,device_id,node_id)
    join homehub_private.nodes n using(home_id,node_id)
    join homehub_private.principals p on p.home_id=n.home_id and p.user_id=n.principal_id
    where r.home_id=p_home and r.device_id=p_device and r.observed_at>p_now-interval '10 seconds'
      and b.can_execute and n.approved_at is not null and n.revoked_at is null
      and p.role='node' and p.revoked_at is null
    order by (n.node_id=p_preferred) desc,n.node_id limit 1;
$$;
revoke all on function homehub_private.dreame_ready_executor(uuid,uuid,uuid,timestamptz)
    from public,anon,authenticated,service_role;

create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,
    p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    may_execute boolean;
    r homehub_private.dreame_lan_runs%rowtype;
    recovery homehub_private.dreame_stage_recovery%rowtype;
    result jsonb;
    now_at timestamptz;
    fresh boolean;
    chosen uuid;
    cleanup uuid;
begin
    select n.node_id,b.can_execute into node,may_execute
      from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and n.principal_id=actor
        and n.approved_at is not null and n.revoked_at is null;
    if node is null then raise sqlstate '42501' using message='Dreame history device not delegated'; end if;
    if p_op is null or p_op not in ('read','prepare','presence','unavailable','claim','renew','begin','checkpoint',
            'observe_completion','witness','late_witness','confirm','abandon','release','cancel','stopped','cleanup','cleanup_done')
        or (p_run is null and p_op not in ('read','presence','unavailable'))
    then raise sqlstate '22023' using message='Invalid Dreame recovery operation'; end if;
    if not may_execute and p_op not in ('read','prepare','cancel')
    then raise sqlstate '42501' using message='Dreame node has controller permission only'; end if;
    if p_op in ('presence','unavailable') then
        if p_generation is null or p_generation !~ '^([a-f0-9]{32}|[a-f0-9-]{36})$'
        then raise sqlstate '22023' using message='Invalid Dreame engine generation'; end if;
        if p_op='presence' then
            update homehub_private.dreame_history_nodes set recovery_protocol=true
                where home_id=p_home and device_id=p_device and not recovery_protocol;
            insert into homehub_private.dreame_executor_readiness(home_id,device_id,node_id,generation,observed_at)
                values(p_home,p_device,node,p_generation,clock_timestamp())
                on conflict(home_id,device_id,node_id) do update set generation=excluded.generation,observed_at=excluded.observed_at;
        else
            delete from homehub_private.dreame_executor_readiness
              where home_id=p_home and device_id=p_device and node_id=node and generation=p_generation;
        end if;
        return null;
    end if;

    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and history_protocol=2
        and (run_id=p_run or (p_run is null and state in ('ready','dispatching','review')))
      for update;
    now_at := clock_timestamp();
    if p_op='prepare' then
        if r.run_id is null then
            if exists (select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=p_run)
            then raise sqlstate '22023' using message='Dreame run ID already in use'; end if;
            result := homehub_private.dreame_history_transition_018(p_home,p_protocol,p_device,p_run,p_op,
                p_epoch,p_version,p_total,p_checkpoint,p_executor,p_permit,p_event);
            update homehub_private.dreame_history_nodes set recovery_protocol=true
                where home_id=p_home and device_id=p_device and not recovery_protocol;
            update homehub_private.dreame_lan_runs set history_protocol=2
              where home_id=p_home and device_id=p_device and run_id=p_run returning * into r;
        elsif r.history_requested_by<>node or r.history_executor is distinct from p_executor
            or r.total is distinct from p_total or r.checkpoint is distinct from p_checkpoint
        then raise sqlstate '22023' using message='Dreame run ID already in use'; end if;
    elsif r.run_id is null then
        return null;
    elsif p_op<>'read' then
        fresh := exists(select from homehub_private.dreame_executor_readiness
            where home_id=p_home and device_id=p_device and node_id=node and generation=p_generation
              and observed_at>now_at-interval '10 seconds');
        if p_op in ('claim','begin','renew','checkpoint','observe_completion','witness','confirm','cleanup','cleanup_done')
            and not fresh then raise sqlstate '42501' using message='Dreame executor readiness expired'; end if;
        if p_op='claim' then
            if r.state='ready' then
                chosen := homehub_private.dreame_ready_executor(p_home,p_device,r.history_executor,now_at);
                if chosen is distinct from node or (r.stage=0 and node<>r.history_executor
                    and now_at<r.created_at+interval '4 seconds')
                then raise sqlstate '40001' using message='Waiting for a ranked Dreame executor'; end if;
            end if;
            result := homehub_private.dreame_run_transition(p_home,p_protocol,p_device,p_run,'claim',
                p_epoch,p_version,null,null,null,null);
            update homehub_private.dreame_lan_runs set history_generation=p_generation
                where home_id=p_home and device_id=p_device and run_id=p_run;
        else
            if p_op in ('begin','renew','checkpoint','observe_completion','witness','confirm','abandon','cleanup','cleanup_done')
                and r.history_generation is distinct from p_generation
            then raise sqlstate '40001' using message='Dreame executor generation changed'; end if;
            select * into recovery from homehub_private.dreame_stage_recovery
                where home_id=p_home and device_id=p_device and run_id=r.run_id and stage=r.stage;
            if p_op in ('checkpoint','observe_completion') then
                if r.state<>'dispatching' or r.cancel_requested or r.owner_node<>node or r.lease_until<=now_at
                    or r.version is distinct from p_version or r.epoch is distinct from p_epoch
                    or r.permit is distinct from p_permit
                then raise sqlstate '40001' using message='Dreame stage is no longer owned'; end if;
                if p_op='checkpoint' then
                    perform homehub_private.require_dreame_envelope(p_recovery);
                    if recovery.permit is null then
                        insert into homehub_private.dreame_stage_recovery(home_id,device_id,run_id,stage,permit,snapshot,safe_after)
                        values(p_home,p_device,r.run_id,r.stage,p_permit,p_recovery,r.lease_until+interval '10 seconds');
                    elsif recovery.permit<>p_permit or recovery.snapshot is distinct from p_recovery
                    then raise sqlstate '22023' using message='Dreame recovery snapshot is immutable'; end if;
                else
                    if recovery.permit is distinct from p_permit or p_event is null or p_event !~ '^[0-9a-f]{64}$'
                        or p_event=any(r.evidence) or (recovery.observed_end is not null and recovery.observed_end<>p_event)
                    then raise sqlstate '22023' using message='Invalid Dreame completion observation'; end if;
                    update homehub_private.dreame_stage_recovery set observed_end=p_event
                        where home_id=p_home and device_id=p_device and run_id=r.run_id and stage=r.stage;
                end if;
            elsif p_op in ('cleanup','cleanup_done') then
                if r.state<>'review' or recovery.permit is null or r.owner_node<>node or r.lease_until<=now_at
                    or r.epoch is distinct from p_epoch or r.version is distinct from p_version or now_at<recovery.safe_after
                    or (not r.cancel_requested and (p_event is null or p_event is distinct from recovery.observed_end))
                then raise sqlstate '40001' using message='Dreame cleanup is not yet authorized'; end if;
                if p_op='cleanup' then
                    cleanup := gen_random_uuid();
                    update homehub_private.dreame_stage_recovery
                        set cleanup_permit=cleanup,cleanup_epoch=r.epoch,cleanup_until=least(r.lease_until,now_at+interval '9 seconds')
                        where home_id=p_home and device_id=p_device and run_id=r.run_id and stage=r.stage
                          and (cleanup_epoch is distinct from r.epoch or cleanup_until<=now_at)
                        returning * into recovery;
                    if not found then raise sqlstate '40001' using message='Dreame cleanup already has a live permit'; end if;
                else
                    if p_permit is null or recovery.cleanup_permit is distinct from p_permit
                        or recovery.cleanup_epoch is distinct from r.epoch or recovery.cleanup_until<=now_at
                    then raise sqlstate '40001' using message='Dreame cleanup permit expired'; end if;
                    if r.cancel_requested then
                        update homehub_private.dreame_lan_runs set state='cancelled',pending_history=null,version=version+1
                            where home_id=p_home and device_id=p_device and run_id=r.run_id;
                    else
                        result := homehub_private.dreame_run_transition(p_home,p_protocol,p_device,p_run,'recover',
                            p_epoch,p_version,null,null,null,p_event);
                        update homehub_private.dreame_lan_runs set pending_history=null
                            where home_id=p_home and device_id=p_device and run_id=r.run_id;
                    end if;
                    update homehub_private.dreame_stage_recovery set cleanup_permit=null,cleanup_epoch=null,cleanup_until=null
                        where home_id=p_home and device_id=p_device and run_id=r.run_id and stage=r.stage;
                end if;
            else
                if p_op in ('witness','late_witness','confirm')
                    and (recovery.permit is null or (p_op<>'late_witness' and recovery.observed_end is distinct from p_event)
                        or (recovery.observed_end is not null and recovery.observed_end is distinct from p_event))
                then raise sqlstate '40001' using message='Dreame recovery snapshot or completion observation differs'; end if;
                result := homehub_private.dreame_history_transition_018(p_home,p_protocol,p_device,p_run,p_op,
                    p_epoch,p_version,p_total,p_checkpoint,p_executor,p_permit,p_event);
                if p_op in ('renew','cancel') and r.state='dispatching' and recovery.permit is not null then
                    update homehub_private.dreame_stage_recovery
                      set safe_after=greatest(safe_after,r.lease_until+interval '10 seconds',
                          case when p_op='renew' then (result->>'leaseUntil')::timestamptz+interval '10 seconds' else now_at end)
                      where home_id=p_home and device_id=p_device and run_id=r.run_id and stage=r.stage;
                end if;
                if p_op='late_witness' and recovery.observed_end is null then
                    update homehub_private.dreame_stage_recovery set observed_end=p_event
                        where home_id=p_home and device_id=p_device and run_id=r.run_id and stage=r.stage;
                end if;
            end if;
        end if;
        select * into r from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=p_run;
    end if;
    select * into recovery from homehub_private.dreame_stage_recovery
        where home_id=p_home and device_id=p_device and run_id=r.run_id and stage=r.stage;
    return jsonb_build_object('runId',r.run_id,'owner',r.owner_node,'epoch',r.epoch,'version',r.version,
        'leaseUntil',r.lease_until,'state',case when r.state='review' and r.cancel_requested then 'cancel_review' else r.state end,
        'stage',r.stage,'total',r.total,'checkpoint',r.checkpoint,'permit',result->'permit',
        'preferred',r.history_executor,'dispatcher',r.history_dispatcher,'pendingHistory',r.pending_history,
        'lastHistory',r.evidence[r.stage],'serverNow',clock_timestamp(),
        'candidate',homehub_private.dreame_ready_executor(p_home,p_device,r.history_executor,clock_timestamp()),
        'generation',r.history_generation,'recovery',recovery.snapshot,'observedEnd',recovery.observed_end,
        'cleanupPermit',cleanup,'cleanupUntil',case when cleanup is not null then recovery.cleanup_until end);
end;
$$;

create function public.homehub_dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,
    p_generation text,p_recovery jsonb
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,p_event,p_generation,p_recovery);
$$;
revoke all on function homehub_private.dreame_history_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text),
    homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    public.homehub_dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text),
    homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    public.homehub_dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    to authenticated;

commit;
