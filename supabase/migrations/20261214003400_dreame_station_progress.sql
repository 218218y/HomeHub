begin;

alter table homehub_private.dreame_stage_recovery
    add column station_cleaning_end text check (station_cleaning_end ~ '^[0-9a-f]{64}$'),
    add column station_verified_at timestamptz,
    add constraint dreame_station_requires_verification check (
        station_cleaning_end is null or observed_end is null or
        (station_verified_at is not null and observed_end=station_cleaning_end)
    );

create function homehub_private.dreame_station_progress(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_permit uuid,p_generation text,p_digest text,p_event text,p_verified boolean
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    r homehub_private.dreame_lan_runs%rowtype;
    s homehub_private.dreame_stage_recovery%rowtype;
    now_at timestamptz;
begin
    if p_permit is null or p_generation is null or p_verified is null
        or p_digest is null or p_digest !~ '^[0-9a-f]{64}$'
        or p_event is null or p_event !~ '^[0-9a-f]{64}$' then
        raise sqlstate '22023' using message='Invalid Dreame station observation';
    end if;
    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and run_id=p_run and history_protocol=2 for update;
    now_at := clock_timestamp();
    if not found or r.cancel_requested or r.lease_until<=now_at or r.state not in ('dispatching','review')
        or r.epoch is distinct from p_epoch or r.version is distinct from p_version
        or r.history_generation is distinct from p_generation or r.history_dispatch_permit is distinct from p_permit
        or p_event=any(r.evidence)
        or not exists(
            select from homehub_private.dreame_executor_readiness e
            join homehub_private.nodes n using(home_id,node_id)
            join homehub_private.dreame_history_nodes b using(home_id,device_id,node_id)
            where e.home_id=p_home and e.device_id=p_device and e.node_id=r.owner_node and n.principal_id=actor
                and b.can_execute and n.approved_at is not null and n.revoked_at is null
                and e.generation=p_generation and e.observed_at>now_at-interval '10 seconds'
        ) then return false; end if;
    select * into s from homehub_private.dreame_stage_recovery
      where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage and permit=p_permit for update;
    if not found or s.stage_intent_digest is distinct from p_digest or s.stage_witness is null
        or s.stage_station_required is distinct from true
        or (s.station_cleaning_end is not null and s.station_cleaning_end<>p_event)
        or (s.observed_end is not null and s.observed_end<>p_event)
        or (r.state='review' and s.safe_after>now_at)
        or (r.state='dispatching' and (r.owner_node is distinct from r.history_dispatcher or r.permit is distinct from p_permit))
        then return false; end if;
    if not p_verified and s.observed_end is not null and s.station_verified_at is null then return false; end if;

    -- The cleaning hash alone never authorizes cleanup or advancing the stage.
    update homehub_private.dreame_stage_recovery
      set station_cleaning_end=p_event,
          station_verified_at=case when p_verified then coalesce(station_verified_at,now_at) else station_verified_at end,
          observed_end=case when p_verified then p_event else observed_end end
      where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
    return true;
end;
$$;

create function public.homehub_dreame_station_progress(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_permit uuid,p_generation text,p_digest text,p_event text,p_verified boolean
) returns boolean language sql set search_path = '' as $$
  select homehub_private.dreame_station_progress(p_home,p_protocol,p_device,p_run,p_epoch,p_version,
    p_permit,p_generation,p_digest,p_event,p_verified);
$$;
revoke all on function public.homehub_dreame_station_progress(uuid,integer,uuid,uuid,bigint,bigint,uuid,text,text,text,boolean),
    homehub_private.dreame_station_progress(uuid,integer,uuid,uuid,bigint,bigint,uuid,text,text,text,boolean)
    from public,anon,authenticated,service_role;
grant execute on function public.homehub_dreame_station_progress(uuid,integer,uuid,uuid,bigint,bigint,uuid,text,text,text,boolean),
    homehub_private.dreame_station_progress(uuid,integer,uuid,uuid,bigint,bigint,uuid,text,text,text,boolean) to authenticated;

alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_034_base;
revoke all on function homehub_private.dreame_history_transition_034_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    result jsonb;
    s homehub_private.dreame_stage_recovery%rowtype;
begin
    result := homehub_private.dreame_history_transition_034_base(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,
        case when p_op='read' and p_event='station-progress-v1' then 'control-intent-v1' else p_event end,
        p_generation,p_recovery);
    if result is not null and p_op='read' and p_event='station-progress-v1' then
        select * into s from homehub_private.dreame_stage_recovery
          where home_id=p_home and device_id=p_device and run_id=(result->>'runId')::uuid and stage=(result->>'stage')::integer;
        result := result || jsonb_build_object('stationProgressProtocol',1,
          'stationCleaningEnd',s.station_cleaning_end,'stationVerified',s.station_verified_at is not null);
    end if;
    return result;
end;
$$;
revoke all on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    to authenticated;

commit;
