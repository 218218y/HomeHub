begin;

alter table homehub_private.dreame_stage_recovery
    add column stage_witness jsonb,
    add column stage_station_required boolean;

create function homehub_private.dreame_stage_observation(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_permit uuid,p_generation text,p_intent_digest text,p_witness jsonb,p_station_required boolean,p_end_event text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    r homehub_private.dreame_lan_runs%rowtype;
    s homehub_private.dreame_stage_recovery%rowtype;
    now_at timestamptz;
    recording boolean := p_witness is not null;
begin
    if p_permit is null or p_generation is null or p_intent_digest is null or p_intent_digest !~ '^[0-9a-f]{64}$'
      or (recording and (p_end_event is not null or p_station_required is null))
      or (not recording and (p_station_required is not null or p_end_event is null or p_end_event !~ '^[0-9a-f]{64}$')) then
        raise sqlstate '22023' using message='Invalid Dreame stage observation'; end if;
    select * into r from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
      and run_id=p_run and history_protocol=2 for update;
    now_at := clock_timestamp();
    if not found or r.cancel_requested or r.lease_until<=now_at
       or r.epoch is distinct from p_epoch or r.version is distinct from p_version
       or r.history_generation is distinct from p_generation
       or not exists(select from homehub_private.dreame_executor_readiness e
         join homehub_private.nodes n using(home_id,node_id)
         join homehub_private.dreame_history_nodes b using(home_id,device_id,node_id)
         where e.home_id=p_home and e.device_id=p_device and e.node_id=r.owner_node and n.principal_id=actor
           and b.can_execute and n.approved_at is not null and n.revoked_at is null
           and e.generation=p_generation and e.observed_at>now_at-interval '10 seconds') then return null; end if;
    select * into s from homehub_private.dreame_stage_recovery
      where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage and permit=p_permit for update;
    if not found or s.stage_intent_digest is distinct from p_intent_digest then return null; end if;
    if recording then
        if r.state<>'dispatching' or r.owner_node is distinct from r.history_dispatcher or r.permit is distinct from p_permit
            or s.stage_intent_at<now_at-interval '90 seconds' then return null; end if;
        perform homehub_private.require_dreame_envelope(p_witness);
        if s.stage_witness is null then
            update homehub_private.dreame_stage_recovery set stage_witness=p_witness,stage_station_required=p_station_required
              where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
        elsif s.stage_station_required is distinct from p_station_required then
            raise sqlstate '22023' using message='Dreame station requirement is immutable';
        end if;
    else
        if r.state<>'review' or r.history_dispatch_permit is distinct from p_permit or s.safe_after>now_at
            or s.stage_witness is null or s.stage_station_required is distinct from false
            or p_end_event=any(r.evidence) or (s.observed_end is not null and s.observed_end<>p_end_event)
        then return null; end if;
        -- This records evidence only. Cleanup and stage advancement continue
        -- through the existing separately fenced, independently verified path.
        update homehub_private.dreame_stage_recovery set observed_end=p_end_event
          where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
    end if;
    return 'true'::jsonb;
end;
$$;
create function public.homehub_dreame_stage_observation(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_permit uuid,p_generation text,p_intent_digest text,p_witness jsonb,p_station_required boolean,p_end_event text
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_stage_observation(p_home,p_protocol,p_device,p_run,p_epoch,p_version,
        p_permit,p_generation,p_intent_digest,p_witness,p_station_required,p_end_event);
$$;
revoke all on function public.homehub_dreame_stage_observation(uuid,integer,uuid,uuid,bigint,bigint,uuid,text,text,jsonb,boolean,text),
    homehub_private.dreame_stage_observation(uuid,integer,uuid,uuid,bigint,bigint,uuid,text,text,jsonb,boolean,text)
    from public,anon,authenticated,service_role;
grant execute on function public.homehub_dreame_stage_observation(uuid,integer,uuid,uuid,bigint,bigint,uuid,text,text,jsonb,boolean,text),
    homehub_private.dreame_stage_observation(uuid,integer,uuid,uuid,bigint,bigint,uuid,text,text,jsonb,boolean,text) to authenticated;

alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_032_base;
revoke all on function homehub_private.dreame_history_transition_032_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    result jsonb;
    witness jsonb;
begin
    result := homehub_private.dreame_history_transition_032_base(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,p_event,p_generation,p_recovery);
    if result is not null and p_op='read' and p_event='control-intent-v1' then
        select s.stage_witness into witness from homehub_private.dreame_stage_recovery s
          where s.home_id=p_home and s.device_id=p_device and s.run_id=(result->>'runId')::uuid and s.stage=(result->>'stage')::integer;
        result := result || jsonb_build_object('stageObservationProtocol',1,'stageWitness',witness);
    end if;
    return result;
end;
$$;
revoke all on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    to authenticated;

commit;
