begin;

create table homehub_private.dreame_executor_priority (
    home_id uuid not null,
    device_id uuid not null,
    node_id uuid not null,
    position integer not null check (position between 1 and 8),
    primary key (home_id,device_id,node_id),
    unique (home_id,device_id,position),
    foreign key (home_id,node_id) references homehub_private.nodes on delete cascade
);
alter table homehub_private.dreame_executor_priority enable row level security;
revoke all on homehub_private.dreame_executor_priority from public,anon,authenticated,service_role;

create function homehub_private.dreame_set_executor_priority(
    p_home uuid,p_protocol integer,p_device uuid,p_nodes uuid[]
) returns void language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_principal(p_home,p_protocol,array['owner']);
    if auth.jwt()->>'aal' is distinct from 'aal2' then
        raise sqlstate '42501' using message='MFA is required for Dreame executor priority';
    end if;
    if p_device is null or substring(p_device::text from 15 for 1)<>'5' or p_nodes is null
        or cardinality(p_nodes)>8 or cardinality(p_nodes)<>(select count(distinct id) from unnest(p_nodes) as a(id))
        or exists(select from unnest(p_nodes) as a(id) where not exists (
            select from homehub_private.nodes n where n.home_id=p_home and n.node_id=a.id
                and n.approved_at is not null and n.revoked_at is null
        )) then raise sqlstate '22023' using message='Invalid Dreame executor order'; end if;
    delete from homehub_private.dreame_executor_priority where home_id=p_home and device_id=p_device;
    insert into homehub_private.dreame_executor_priority(home_id,device_id,node_id,position)
        select p_home,p_device,id,ord from unnest(p_nodes) with ordinality as a(id,ord);
end;
$$;

create function public.homehub_dreame_set_executor_priority(p_home uuid,p_protocol integer,p_device uuid,p_nodes uuid[])
returns void language sql set search_path = '' as $$
    select homehub_private.dreame_set_executor_priority(p_home,p_protocol,p_device,p_nodes);
$$;
revoke all on function public.homehub_dreame_set_executor_priority(uuid,integer,uuid,uuid[]),
    homehub_private.dreame_set_executor_priority(uuid,integer,uuid,uuid[]) from public,anon,authenticated,service_role;
grant execute on function public.homehub_dreame_set_executor_priority(uuid,integer,uuid,uuid[]),
    homehub_private.dreame_set_executor_priority(uuid,integer,uuid,uuid[]) to authenticated;

create or replace function homehub_private.dreame_ready_executor(
    p_home uuid,p_device uuid,p_preferred uuid,p_now timestamptz
) returns uuid language sql set search_path = '' as $$
    select n.node_id from homehub_private.dreame_executor_readiness r
    join homehub_private.dreame_history_nodes b using(home_id,device_id,node_id)
    join homehub_private.nodes n using(home_id,node_id)
    join homehub_private.principals p on p.home_id=n.home_id and p.user_id=n.principal_id
    left join homehub_private.dreame_executor_priority rank
      on rank.home_id=r.home_id and rank.device_id=r.device_id and rank.node_id=r.node_id
    where r.home_id=p_home and r.device_id=p_device and r.observed_at>p_now-interval '10 seconds'
      and b.can_execute and n.approved_at is not null and n.revoked_at is null
      and p.role='node' and p.revoked_at is null
    order by rank.position nulls last,(n.node_id=p_preferred) desc,n.node_id limit 1;
$$;

create function homehub_private.dreame_observe_late_completion(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,p_permit uuid,p_event text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    r homehub_private.dreame_lan_runs%rowtype;
begin
    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and run_id=p_run and history_protocol=2 for update;
    if r.run_id is null or r.state<>'review' or r.cancel_requested or r.history_dispatch_permit is distinct from p_permit
       or r.epoch is distinct from p_epoch or r.version is distinct from p_version
       or p_event is null or p_event !~ '^[0-9a-f]{64}$' or p_event=any(r.evidence)
       or not exists(select from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
          where b.home_id=p_home and b.device_id=p_device and b.node_id=r.history_dispatcher and b.can_execute
            and n.principal_id=actor and n.approved_at is not null and n.revoked_at is null)
    then raise sqlstate '42501' using message='Dreame observation has no original dispatcher'; end if;
    update homehub_private.dreame_stage_recovery set observed_end=p_event
      where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage and permit=p_permit
        and (observed_end is null or observed_end=p_event);
    if not found then raise sqlstate '22023' using message='Dreame completion does not match the checkpoint'; end if;
    return homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,p_run,'read',null,null,null,null,null,null,null,null,null);
end;
$$;

create function public.homehub_dreame_observe_late_completion(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,p_permit uuid,p_event text
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_observe_late_completion(p_home,p_protocol,p_device,p_run,p_epoch,p_version,p_permit,p_event);
$$;
revoke all on function public.homehub_dreame_observe_late_completion(uuid,integer,uuid,uuid,bigint,bigint,uuid,text),
    homehub_private.dreame_observe_late_completion(uuid,integer,uuid,uuid,bigint,bigint,uuid,text)
    from public,anon,authenticated,service_role;
grant execute on function public.homehub_dreame_observe_late_completion(uuid,integer,uuid,uuid,bigint,bigint,uuid,text),
    homehub_private.dreame_observe_late_completion(uuid,integer,uuid,uuid,bigint,bigint,uuid,text) to authenticated;

commit;
