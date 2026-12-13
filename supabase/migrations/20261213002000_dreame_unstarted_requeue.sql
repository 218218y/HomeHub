begin;

create function homehub_private.dreame_requeue_unstarted(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,p_generation text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    r homehub_private.dreame_lan_runs%rowtype;
    now_at timestamptz;
begin
    select n.node_id into node from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and n.principal_id=actor and b.can_execute
        and n.approved_at is not null and n.revoked_at is null;
    if node is null then raise sqlstate '42501' using message='Dreame executor is not approved'; end if;

    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and run_id=p_run and history_protocol=2 for update;
    now_at := clock_timestamp();
    -- A v2 engine cannot perform any device write before the immutable recovery
    -- row exists. Check its absence under the same lock used by checkpoint.
    if r.run_id is null or r.state<>'review' or r.owner_node<>node or r.lease_until<=now_at
        or r.epoch is distinct from p_epoch or r.version is distinct from p_version
        or r.history_generation is distinct from p_generation or r.history_dispatch_permit is null
        or r.pending_history is not null or exists (
            select from homehub_private.dreame_stage_recovery s where s.home_id=p_home and s.device_id=p_device
                and s.run_id=p_run and s.stage=r.stage
        ) or not exists (
            select from homehub_private.dreame_executor_readiness e where e.home_id=p_home and e.device_id=p_device
                and e.node_id=node and e.generation=p_generation and e.observed_at>now_at-interval '10 seconds'
        ) then raise sqlstate '40001' using message='Dreame stage cannot be safely requeued'; end if;

    update homehub_private.dreame_lan_runs set state=case when cancel_requested then 'cancelled' else 'ready' end,
        permit=null,history_dispatcher=null,history_dispatch_permit=null,version=version+1
      where home_id=p_home and device_id=p_device and run_id=p_run;
    return homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,p_run,'read',
        null,null,null,null,null,null,null,null,null);
end;
$$;

create function public.homehub_dreame_requeue_unstarted(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,p_generation text
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_requeue_unstarted(p_home,p_protocol,p_device,p_run,p_epoch,p_version,p_generation);
$$;
revoke all on function homehub_private.dreame_requeue_unstarted(uuid,integer,uuid,uuid,bigint,bigint,text),
    public.homehub_dreame_requeue_unstarted(uuid,integer,uuid,uuid,bigint,bigint,text)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_requeue_unstarted(uuid,integer,uuid,uuid,bigint,bigint,text),
    public.homehub_dreame_requeue_unstarted(uuid,integer,uuid,uuid,bigint,bigint,text) to authenticated;

commit;
