begin;

alter function homehub_private.dreame_stop_dispatch(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text)
    rename to dreame_stop_dispatch_035_base;
revoke all on function homehub_private.dreame_stop_dispatch_035_base(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text)
    from public,anon,authenticated,service_role;

create function homehub_private.dreame_stop_dispatch(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_generation uuid,p_permit uuid,p_op text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid;
    r homehub_private.dreame_lan_runs%rowtype;
    s homehub_private.dreame_stage_recovery%rowtype;
    now_at timestamptz;
begin
    if p_op is distinct from 'commit_status' then
        return homehub_private.dreame_stop_dispatch_035_base(p_home,p_protocol,p_device,p_run,p_epoch,p_version,
            p_generation,p_permit,p_op);
    end if;
    actor := homehub_private.require_principal(p_home,p_protocol,array['node']);
    perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and run_id=p_run and history_protocol=2 for update;
    now_at := clock_timestamp();
    if not found or not r.cancel_requested or r.state<>'review' or r.history_dispatcher is null
        or r.epoch is distinct from p_epoch or r.version is distinct from p_version
        or exists(select from homehub_private.dreame_running_control c
            where c.home_id=p_home and c.device_id=p_device and c.run_id=p_run and c.kind='resume'
                and c.state in ('claimed','applying') and c.claimed_until>now_at)
        then return null; end if;

    select * into s from homehub_private.dreame_stage_recovery
      where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
    if not found or p_permit is null or p_generation is null
        or s.stop_dispatch_protocol is distinct from 2 or s.stop_permit is distinct from p_permit
        or s.stop_generation is distinct from p_generation::text or s.stop_committed_at is null
        or s.stop_until is null or s.stop_until<=now_at+interval '3 seconds' or s.stop_verified_at is not null or s.cleanup_until>now_at
        or not exists(select from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
            where b.home_id=p_home and b.device_id=p_device and b.node_id=s.stop_node and b.can_execute
                and n.principal_id=actor and n.approved_at is not null and n.revoked_at is null)
        or (not (r.history_dispatcher=s.stop_node and r.owner_node=s.stop_node and
                 r.history_generation is not distinct from p_generation::text)
            and (s.safe_after>now_at or exists(
                select from homehub_private.dreame_executor_readiness e where e.home_id=p_home and e.device_id=p_device
                    and e.node_id=r.history_dispatcher and e.generation=r.history_generation and not e.stop_dispatch_v2
                    and e.observed_at>now_at-interval '10 seconds')))
        then return null; end if;
    -- A lost commit response may reuse only its still-live permit. The caller
    -- must not have entered the physical dispatch path before requesting it.
    return jsonb_build_object('permit',s.stop_permit,'stage',s.stage,'expiresAt',s.stop_until,'serverNow',clock_timestamp());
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

commit;
