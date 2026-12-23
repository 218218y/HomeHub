-- One definition for each action of a Dreame run.
--
-- Until now each new rule wrapped the function before it, so 'dreame_history_run_v2' went through
-- sixteen functions. The rules, their order, their errors and their answers are the same here:
--   dreame_run_transition      the lease and the state of a run
--   dreame_history_transition  the vendor history that proves a stage (also used by protocol 1)
--   dreame_run_document        what a reader of a run receives
--   dreame_run_prepare         the kinds of a new run
--   dreame_engine_presence     what an engine says it supports
--   dreame_shortcut_hold_end   the end of a hold that was made for one shortcut
--   dreame_history_run_v2      the only entry: permission, the rules of each action, and the action
-- require_principal locks the home, so all changes of a run are serialized in every function here.
--
-- The functions that are no longer called stay until 20261224000200. Until then
-- supabase/rollback/20261224000100_dreame_single_definitions.sql returns to them.
begin;

create function homehub_private.dreame_history_transition(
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

create or replace function homehub_private.dreame_history_run(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text
) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_principal(p_home,p_protocol,array['node']);
    -- Existing runs of protocol 1 can drain. A mixed-version installation cannot
    -- submit a new run or bypass the recovery barrier of a protocol 2 run.
    if (p_op='prepare' and exists (
        select from homehub_private.dreame_history_nodes
        where home_id=p_home and device_id=p_device and recovery_protocol
    ) and not exists (
        select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=p_run and history_protocol=1
    )) or (p_op<>'read' and exists (
        select from homehub_private.dreame_lan_runs
        where home_id=p_home and device_id=p_device and run_id=p_run and history_protocol=2
    )) then raise sqlstate '42501' using message='Dreame recovery protocol upgrade required'; end if;
    return homehub_private.dreame_history_transition(p_home,p_protocol,p_device,p_run,p_op,
        p_epoch,p_version,p_total,p_checkpoint,p_executor,p_permit,p_event);
end;
$$;

-- Readers of installed versions ask for a run by the name of the newest document that they know.
-- Each document contains the one before it.
create function homehub_private.dreame_reader_level(p_event text) returns integer
language sql immutable set search_path = '' as $$
    select case p_event
        when 'control-state-v1' then 1 when 'control-state-v2' then 1
        when 'control-intent-v1' then 2
        when 'station-progress-v1' then 3
        when 'map-hold-v1' then 4
        when 'native-hold-v1' then 5
        when 'native-hold-v2' then 6
        when 'native-hold-v3' then 7
        else 0 end;
$$;

create function homehub_private.dreame_run_document(
    r homehub_private.dreame_lan_runs,p_reader integer,p_permit uuid,p_cleanup uuid
) returns jsonb language plpgsql set search_path = '' as $$
declare
    s homehub_private.dreame_stage_recovery%rowtype;
    result jsonb;
    signature uuid;
begin
    select * into s from homehub_private.dreame_stage_recovery
      where home_id=r.home_id and device_id=r.device_id and run_id=r.run_id and stage=r.stage;
    result := jsonb_build_object('runId',r.run_id,'owner',r.owner_node,'epoch',r.epoch,'version',r.version,
        'leaseUntil',r.lease_until,'state',case when r.state='review' and r.cancel_requested then 'cancel_review' else r.state end,
        'stage',r.stage,'total',r.total,'checkpoint',r.checkpoint,'permit',p_permit,
        'preferred',r.history_executor,'dispatcher',r.history_dispatcher,'pendingHistory',r.pending_history,
        'lastHistory',r.evidence[r.stage],'serverNow',clock_timestamp(),
        'candidate',homehub_private.dreame_ready_executor(r.home_id,r.device_id,r.history_executor,clock_timestamp()),
        'generation',r.history_generation,'recovery',s.snapshot,'observedEnd',s.observed_end,
        'cleanupPermit',p_cleanup,'cleanupUntil',case when p_cleanup is not null then s.cleanup_until end);
    if p_reader>=1 then
        result := result || jsonb_build_object('controlPaused',r.control_paused,
            'boundarySuccessor',homehub_private.dreame_boundary_successor(r,clock_timestamp()),
            'backupStopVerified',s.stop_verified_at is not null);
    end if;
    if p_reader>=2 then
        result := result || jsonb_build_object(
            'controlIntentProtocol',1,'controlIntent',homehub_private.dreame_current_control(r),
            'stageIntentProtocol',1,'stageIntentDigest',s.stage_intent_digest,
            'stageIntent',s.stage_intent,'stageIntentAt',s.stage_intent_at,
            'stageObservationProtocol',1,'stageWitness',s.stage_witness);
        if r.state='review' and r.cancel_requested then
            -- A permit that ended without a receipt may have reached the robot.
            result := result || jsonb_build_object('stopUnconfirmed',coalesce(
                s.stop_permit is not null and s.stop_until<=clock_timestamp() and s.stop_verified_at is null
                and (s.stop_committed_at is not null or s.stop_dispatch_protocol is distinct from 2),false));
        end if;
    end if;
    if p_reader>=3 then
        result := result || jsonb_build_object('stationProgressProtocol',1,
            'stationCleaningEnd',s.station_cleaning_end,'stationVerified',s.station_verified_at is not null);
    end if;
    if p_reader>=4 then
        result := result || jsonb_build_object('mapHoldProtocol',1,'mapHold',r.map_hold,'mapHeld',r.map_held_at is not null);
    end if;
    if p_reader>=5 then
        result := result || jsonb_build_object('nativeHoldControl',true);
        if r.shortcut_request is not null then
            result := result || jsonb_build_object('shortcutRequest',r.shortcut_request,
                'shortcutAdmitted',r.shortcut_admitted,'shortcutHeld',r.map_held_at);
        end if;
    end if;
    if p_reader>=6 and r.shortcut_request is not null and r.shortcut_stopped_at is not null then
        result := result || jsonb_build_object('shortcutStopped',r.shortcut_stopped_at);
    end if;
    if p_reader>=7 and r.regular_area and r.stage>0 then
        select next_map_signature into signature from homehub_private.dreame_stage_recovery
          where home_id=r.home_id and device_id=r.device_id and run_id=r.run_id and stage=r.stage-1
            and observed_end=r.evidence[r.stage];
        if signature is not null then
            result := result || jsonb_build_object('previousMapSignature',signature);
        end if;
    end if;
    return result;
end;
$$;

-- The heartbeat of an engine. Each name includes the abilities of the names before it.
create function homehub_private.dreame_engine_presence(
    p_home uuid,p_device uuid,p_node uuid,p_generation text,p_event text
) returns void language plpgsql set search_path = '' as $$
declare
    ability integer := case p_event
        when 'regular-rooms-v1' then 1 when 'regular-plan-v1' then 2 when 'regular-plan-stop-v2' then 3
        when 'regular-plan-map-hold-v1' then 4 when 'shortcut-v2' then 5 when 'area-plan-v1' then 6 else 0 end;
begin
    update homehub_private.dreame_history_nodes set recovery_protocol=true
      where home_id=p_home and device_id=p_device and not recovery_protocol;
    insert into homehub_private.dreame_executor_readiness(home_id,device_id,node_id,generation,observed_at,
        regular_rooms,extended_plans,stop_dispatch_v2,map_hold_v1,shortcut_v2,regular_area_v1)
      values(p_home,p_device,p_node,p_generation,clock_timestamp(),
        ability>=1,ability>=2,ability>=3,ability>=4,ability>=5,ability>=6)
      on conflict(home_id,device_id,node_id) do update set generation=excluded.generation,observed_at=excluded.observed_at,
        regular_rooms=excluded.regular_rooms,extended_plans=excluded.extended_plans,
        stop_dispatch_v2=excluded.stop_dispatch_v2,map_hold_v1=excluded.map_hold_v1,
        shortcut_v2=excluded.shortcut_v2,regular_area_v1=excluded.regular_area_v1;
end;
$$;

create function homehub_private.dreame_run_prepare(
    p_home uuid,p_protocol integer,p_device uuid,p_node uuid,p_run uuid,p_op text,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_request uuid
) returns jsonb language plpgsql set search_path = '' as $$
declare
    r homehub_private.dreame_lan_runs%rowtype;
    known boolean;
    candidate uuid;
    result jsonb;
    area boolean := p_op='prepare_regular_area';
    plan boolean := p_op in ('prepare_regular_plan','prepare_regular_area');
    hold boolean := p_op in ('prepare_hold','prepare_shortcut_hold');
begin
    -- A repeated request finds its own run. It must be of the same kind.
    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and run_id=p_run for update;
    known := r.run_id is not null;
    if area and ((known and not r.regular_area) or (not known and (p_executor is null
        or p_executor is distinct from homehub_private.dreame_ready_area_executor(p_home,p_protocol,p_device))))
    then raise sqlstate 'PT409' using message='No compatible Dreame area-plan executor'; end if;
    if hold then
        candidate := homehub_private.dreame_ready_map_holder(p_home,p_device,null,clock_timestamp());
        if p_op='prepare_shortcut_hold' then
            if p_executor is null or p_executor is distinct from candidate or p_request is null or p_request=p_run
                or not exists(select from homehub_private.dreame_executor_readiness
                    where home_id=p_home and device_id=p_device and node_id=candidate and shortcut_v2)
            then raise sqlstate 'PT409' using message='No compatible shortcut executor'; end if;
            if known and (r.shortcut_request is distinct from p_request or r.shortcut_actor is distinct from auth.uid())
            then raise sqlstate 'PT409' using message='Different shortcut request'; end if;
        end if;
        if p_total is distinct from 1 or p_executor is null or (known and not r.map_hold)
        then raise sqlstate '22023' using message='Invalid shared Dreame map hold'; end if;
        if not known and candidate is distinct from p_executor
        then raise sqlstate 'PT409' using message='No compatible Dreame map executor'; end if;
    elsif plan then
        if p_total is null or p_total not between 1 and 6 or (known and not r.extended_plan)
        then raise sqlstate '22023' using message='Invalid coordinated Dreame stage plan'; end if;
    elsif p_op='prepare_regular_rooms' then
        if p_total is distinct from 2 or (known and not r.regular_rooms)
        then raise sqlstate '22023' using message='Invalid coordinated room plan'; end if;
    elsif r.map_hold then
        raise sqlstate '22023' using message='A Dreame map hold has no cleaning stage';
    end if;
    if homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device)
    then raise sqlstate 'PT409' using message='A manual Dreame command is still authorized'; end if;
    if p_run is null then raise sqlstate '22023' using message='Invalid Dreame recovery operation'; end if;

    if not known then
        perform homehub_private.dreame_history_transition(p_home,p_protocol,p_device,p_run,'prepare',
            null,null,p_total,p_checkpoint,p_executor,null,null);
        update homehub_private.dreame_history_nodes set recovery_protocol=true
          where home_id=p_home and device_id=p_device and not recovery_protocol;
        update homehub_private.dreame_lan_runs set history_protocol=2
          where home_id=p_home and device_id=p_device and run_id=p_run returning * into r;
    elsif r.history_protocol<>2 or r.history_requested_by<>p_node or r.history_executor is distinct from p_executor
        or r.total is distinct from p_total or r.checkpoint is distinct from p_checkpoint
    then raise sqlstate '22023' using message='Dreame run ID already in use'; end if;

    -- The answer names the candidate before the kind of the run is stored, as installed versions expect.
    result := homehub_private.dreame_run_document(r,0,null,null);
    if p_op<>'prepare' then
        update homehub_private.dreame_lan_runs set
            map_hold=map_hold or hold,
            regular_rooms=regular_rooms or not hold,
            extended_plan=extended_plan or plan,
            regular_area=regular_area or area,
            retain_executor=retain_executor or (plan and state='ready' and stage=0)
          where home_id=p_home and device_id=p_device and run_id=p_run;
    end if;
    if p_op='prepare_shortcut_hold' then
        update homehub_private.dreame_lan_runs set shortcut_request=p_request,shortcut_actor=auth.uid(),
            shortcut_until=clock_timestamp()+interval '150 seconds'
          where home_id=p_home and device_id=p_device and run_id=p_run and shortcut_request is null;
    end if;
    return result;
end;
$$;

-- A hold that was made for one shortcut ends when the start was never sent, when the exact stop was
-- verified, or when the start was not admitted in time. All three cancel the run; restoring the map
-- is then the usual cleanup.
create function homehub_private.dreame_shortcut_hold_end(
    p_home uuid,p_protocol integer,p_device uuid,p_node uuid,p_run uuid,p_op text,p_request uuid
) returns jsonb language plpgsql set search_path = '' as $$
declare
    r homehub_private.dreame_lan_runs%rowtype;
    result jsonb;
begin
    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and map_hold and shortcut_request is not null
        and state in ('ready','dispatching','review') for update;
    if not found then return null; end if;
    if p_op='shortcut_stop_verified' then
        -- The exact stop was verified by its authorized engine. The remaining
        -- work is restoration, still fenced by outstanding motion permits.
        if r.shortcut_admitted is null or not exists(select from homehub_private.dreame_manual_control
            where home_id=p_home and device_id=p_device and node_id=p_node and request=p_request
                and hold_run=r.run_id and hold_action='stop') then return null; end if;
    elsif p_op='shortcut_not_dispatched' then
        -- Only the original controller can attest that its exact admitted
        -- request was never given to the transport.
        if r.shortcut_request is distinct from p_request or r.shortcut_actor is distinct from auth.uid()
            or r.shortcut_admitted is null or (p_run is not null and p_run<>r.run_id) then return null; end if;
    -- Admission locks the same row. Once the start is admitted, expiry can never cancel the hold.
    elsif r.run_id is distinct from p_run or r.shortcut_admitted is not null or r.shortcut_until is null
        or r.shortcut_until>clock_timestamp() or r.cancel_requested then return null; end if;
    if not r.cancel_requested then
        result := homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,r.run_id,'cancel',
            r.epoch,r.version,null,null,null,null,null,null,null);
    end if;
    if p_op='shortcut_stop_verified' then
        update homehub_private.dreame_lan_runs set shortcut_stopped_at=coalesce(shortcut_stopped_at,clock_timestamp())
          where home_id=p_home and device_id=p_device and run_id=r.run_id and cancel_requested;
        return jsonb_build_object('verified',true);
    end if;
    if p_op='shortcut_not_dispatched' then
        update homehub_private.dreame_lan_runs set shortcut_admitted=null,shortcut_until=clock_timestamp()
          where home_id=p_home and device_id=p_device and run_id=r.run_id and cancel_requested;
    end if;
    return result;
end;
$$;

create or replace function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid;
    node uuid;
    may_execute boolean;
    now_at timestamptz;
    r homehub_private.dreame_lan_runs%rowtype;
    s homehub_private.dreame_stage_recovery%rowtype;
    engine homehub_private.dreame_executor_readiness%rowtype;
    fresh boolean;
    chosen uuid;
    signature uuid;
    finished text := p_event;
    issued uuid;
    cleanup uuid;
    result jsonb;
begin
    if p_op='area_capability' then
        return jsonb_build_object('protocol',1,'executor',homehub_private.dreame_ready_area_executor(p_home,p_protocol,p_device));
    end if;
    actor := homehub_private.require_principal(p_home,p_protocol,array['node']);
    select n.node_id,b.can_execute into node,may_execute
      from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and n.principal_id=actor
        and n.approved_at is not null and n.revoked_at is null;
    if node is null then raise sqlstate '42501' using message='Dreame history device not delegated'; end if;

    if p_op='shortcut_capability' then
        chosen := homehub_private.dreame_ready_map_holder(p_home,p_device,null,clock_timestamp());
        return jsonb_build_object('protocol',2,'executor',(select node_id from homehub_private.dreame_executor_readiness
            where home_id=p_home and device_id=p_device and node_id=chosen and shortcut_v2));
    elsif p_op in ('prepare','prepare_regular_rooms','prepare_regular_plan','prepare_regular_area',
            'prepare_hold','prepare_shortcut_hold') then
        return homehub_private.dreame_run_prepare(p_home,p_protocol,p_device,node,p_run,p_op,
            p_total,p_checkpoint,p_executor,p_permit);
    elsif p_op in ('shortcut_stop_verified','shortcut_not_dispatched','expire_shortcut_hold') then
        return homehub_private.dreame_shortcut_hold_end(p_home,p_protocol,p_device,node,p_run,p_op,p_permit);
    elsif p_op in ('presence','unavailable') then
        if not may_execute then raise sqlstate '42501' using message='Dreame node has controller permission only'; end if;
        if p_generation is null or p_generation !~ '^([a-f0-9]{32}|[a-f0-9-]{36})$'
        then raise sqlstate '22023' using message='Invalid Dreame engine generation'; end if;
        if p_op='presence' then
            perform homehub_private.dreame_engine_presence(p_home,p_device,node,p_generation,p_event);
        else
            delete from homehub_private.dreame_executor_readiness
              where home_id=p_home and device_id=p_device and node_id=node and generation=p_generation;
        end if;
        return null;
    end if;

    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and history_protocol=2
        and (run_id=p_run or (p_op='read' and p_run is null and state in ('ready','dispatching','review')))
      for update;
    if p_op='read' then
        if r.run_id is null then return null; end if;
        return homehub_private.dreame_run_document(r,homehub_private.dreame_reader_level(p_event),null,null);
    end if;
    now_at := clock_timestamp();
    select * into s from homehub_private.dreame_stage_recovery
      where home_id=p_home and device_id=p_device and run_id=r.run_id and stage=r.stage;
    select * into engine from homehub_private.dreame_executor_readiness
      where home_id=p_home and device_id=p_device and node_id=node and generation=p_generation;
    fresh := coalesce(engine.observed_at>now_at-interval '10 seconds',false);

    -- 1. The engine has to support the kind of the run.
    if r.regular_area and not (fresh and engine.regular_area_v1)
        and p_op in ('claim','begin','renew','checkpoint','observe_completion','witness','confirm','cleanup','cleanup_done','release')
    then raise sqlstate '42501' using message='Executor does not support the Dreame area plan'; end if;
    if p_op in ('witness','late_witness','cleanup_done') and p_recovery ? 'mapSignature' then
        if r.run_id is null or not r.regular_area
        then raise sqlstate '22023' using message='Unexpected Dreame area map proof'; end if;
        signature := (p_recovery->>'mapSignature')::uuid;
        if signature is null then raise sqlstate '22023' using message='Invalid restored map proof'; end if;
        if s.next_map_signature<>signature
        then raise sqlstate '40001' using message='Restored Dreame map proof changed'; end if;
    end if;
    if r.shortcut_request is not null and p_op in ('claim','begin','renew','confirm_hold','cleanup','cleanup_done') then
        if engine.shortcut_v2 is distinct from true then return null; end if;
        if p_op='cleanup' and p_event is distinct from 'shortcut-cleanup-v2' then return null; end if;
    end if;
    if p_op='cleanup' and p_event='shortcut-cleanup-v2' then finished := null; end if;

    -- 2. A map hold has one stage without cleaning. It is held until it is removed.
    if p_op='confirm_hold' and not coalesce(r.map_hold,false) then return null; end if;
    if r.map_hold then
        if p_op='cleanup' and (r.map_motion_until>now_at
            or homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device)) then return null; end if;
        if p_op in ('observe_completion','witness','late_witness','confirm')
        then raise sqlstate '22023' using message='A Dreame map hold has no cleaning stage'; end if;
        if p_op in ('claim','begin','renew','confirm_hold','cleanup','cleanup_done') and not (
            may_execute and fresh and engine.map_hold_v1 and node is not distinct from case when p_op='claim'
                then homehub_private.dreame_ready_map_holder(p_home,p_device,r.history_executor,now_at) else r.owner_node end)
        then raise sqlstate '42501' using message='Dreame map executor is unavailable'; end if;
        if p_op='confirm_hold' then
            if s.permit is null or r.cancel_requested or r.map_held_at is not null or r.state not in ('dispatching','review')
                or r.epoch is distinct from p_epoch or r.version is distinct from p_version or r.lease_until<=now_at
                or r.history_generation is distinct from p_generation or p_permit is null
                or s.permit is distinct from p_permit or r.history_dispatch_permit is distinct from p_permit
                or (r.state='review' and s.safe_after>now_at)
                or (r.state='dispatching' and (r.permit is distinct from p_permit or r.owner_node<>r.history_dispatcher))
            then return null; end if;
            -- Readback confirms the last apply write. Keep a short fence
            -- beyond the previous owner's local permit before removal.
            update homehub_private.dreame_stage_recovery set safe_after=least(safe_after,r.lease_until)
              where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
            -- Keep the slot until explicit removal, without a writing owner.
            update homehub_private.dreame_lan_runs set map_held_at=now_at,state='review',permit=null,
                lease_until=now_at,version=version+1
              where home_id=p_home and device_id=p_device and run_id=p_run returning * into r;
            return homehub_private.dreame_run_document(r,homehub_private.dreame_reader_level('map-hold-v1'),null,null);
        end if;
        if p_op in ('cleanup','cleanup_done') and not r.cancel_requested then return null; end if;
    end if;

    -- 3. A live permit for a control or for a stop comes first.
    if p_op in ('begin','cleanup','confirm') and r.control_revision>0 and exists(
        select from homehub_private.dreame_running_control c where c.home_id=p_home and c.device_id=p_device
            and c.run_id=p_run and c.state in ('claimed','applying') and c.claimed_until>now_at) then return null; end if;
    if p_op in ('claim','cleanup') and s.stop_until>now_at and s.stop_verified_at is null then return null; end if;
    if r.extended_plan and not (fresh and engine.extended_plans)
        and p_op in ('claim','begin','renew','checkpoint','observe_completion','witness','confirm','cleanup','cleanup_done','release')
    then raise sqlstate '42501' using message='This executor does not support the coordinated plan'; end if;
    if r.regular_rooms and not (fresh and engine.regular_rooms)
        and p_op in ('claim','begin','renew','checkpoint','observe_completion','witness','confirm','cleanup','cleanup_done')
    then raise sqlstate '42501' using message='This executor does not support coordinated room plans'; end if;
    if p_op='begin' and r.control_paused
    then raise sqlstate 'PT409' using message='The Dreame run is paused between stages'; end if;
    if p_op='release' and (r.history_generation is distinct from p_generation
        or homehub_private.dreame_boundary_successor(r,now_at) is null)
    then raise sqlstate '40001' using message='No stable Dreame successor at a verified stage boundary'; end if;

    -- 4. The permission of the caller and the generation of its engine.
    if p_op is null or p_run is null or p_op not in ('claim','renew','begin','checkpoint','observe_completion',
        'witness','late_witness','confirm','abandon','release','cancel','stopped','cleanup','cleanup_done')
    then raise sqlstate '22023' using message='Invalid Dreame recovery operation'; end if;
    if not may_execute and p_op<>'cancel'
    then raise sqlstate '42501' using message='Dreame node has controller permission only'; end if;
    if r.run_id is null then return null; end if;
    if not fresh and p_op in ('claim','begin','renew','checkpoint','observe_completion','witness','confirm','cleanup','cleanup_done')
    then raise sqlstate '42501' using message='Dreame executor readiness expired'; end if;
    if r.history_generation is distinct from p_generation and p_op in ('begin','renew','checkpoint','observe_completion',
        'witness','confirm','abandon','cleanup','cleanup_done')
    then raise sqlstate '40001' using message='Dreame executor generation changed'; end if;

    -- 5. The action.
    if p_op='claim' then
        if r.state='ready' then
            chosen := homehub_private.dreame_ready_executor(p_home,p_device,r.history_executor,now_at);
            if chosen is distinct from node or (r.stage=0 and node<>r.history_executor
                and now_at<r.created_at+interval '4 seconds')
            then raise sqlstate '40001' using message='Waiting for a ranked Dreame executor'; end if;
        end if;
        perform homehub_private.dreame_run_transition(p_home,p_protocol,p_device,p_run,'claim',
            p_epoch,p_version,null,null,null,null);
        update homehub_private.dreame_lan_runs set history_generation=p_generation
          where home_id=p_home and device_id=p_device and run_id=p_run;
    elsif p_op in ('checkpoint','observe_completion') then
        if r.state<>'dispatching' or r.cancel_requested or r.owner_node<>node or r.lease_until<=now_at
            or r.version is distinct from p_version or r.epoch is distinct from p_epoch
            or r.permit is distinct from p_permit
        then raise sqlstate '40001' using message='Dreame stage is no longer owned'; end if;
        if p_op='checkpoint' then
            perform homehub_private.require_dreame_envelope(p_recovery);
            if s.permit is null then
                insert into homehub_private.dreame_stage_recovery(home_id,device_id,run_id,stage,permit,snapshot,safe_after)
                  values(p_home,p_device,p_run,r.stage,p_permit,p_recovery,r.lease_until+interval '10 seconds');
            elsif s.permit<>p_permit or s.snapshot is distinct from p_recovery
            then raise sqlstate '22023' using message='Dreame recovery snapshot is immutable'; end if;
        else
            if s.permit is distinct from p_permit or p_event is null or p_event !~ '^[0-9a-f]{64}$'
                or p_event=any(r.evidence) or s.observed_end<>p_event
            then raise sqlstate '22023' using message='Invalid Dreame completion observation'; end if;
            update homehub_private.dreame_stage_recovery set observed_end=p_event
              where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
        end if;
    elsif p_op in ('cleanup','cleanup_done') then
        if r.state<>'review' or s.permit is null or r.owner_node<>node or r.lease_until<=now_at
            or r.epoch is distinct from p_epoch or r.version is distinct from p_version or now_at<s.safe_after
            or (not r.cancel_requested and (finished is null or finished is distinct from s.observed_end))
        then raise sqlstate '40001' using message='Dreame cleanup is not yet authorized'; end if;
        if p_op='cleanup' then
            if s.cleanup_epoch=r.epoch and (s.cleanup_until<=now_at) is not true
            then raise sqlstate '40001' using message='Dreame cleanup already has a live permit'; end if;
            cleanup := gen_random_uuid();
            update homehub_private.dreame_stage_recovery
              set cleanup_permit=cleanup,cleanup_epoch=r.epoch,cleanup_until=least(r.lease_until,now_at+interval '9 seconds')
              where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
        else
            if p_permit is null or s.cleanup_permit is distinct from p_permit
                or s.cleanup_epoch is distinct from r.epoch or s.cleanup_until<=now_at
            then raise sqlstate '40001' using message='Dreame cleanup permit expired'; end if;
            if r.cancel_requested then
                update homehub_private.dreame_lan_runs set state='cancelled',pending_history=null,version=version+1
                  where home_id=p_home and device_id=p_device and run_id=p_run;
            else
                perform homehub_private.dreame_run_transition(p_home,p_protocol,p_device,p_run,'recover',
                    p_epoch,p_version,null,null,null,finished);
                update homehub_private.dreame_lan_runs set pending_history=null
                  where home_id=p_home and device_id=p_device and run_id=p_run;
            end if;
            update homehub_private.dreame_stage_recovery set cleanup_permit=null,cleanup_epoch=null,cleanup_until=null
              where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
        end if;
    else
        if p_op in ('witness','late_witness','confirm')
            and (s.permit is null or (p_op<>'late_witness' and s.observed_end is distinct from p_event)
                or (s.observed_end is not null and s.observed_end is distinct from p_event))
        then raise sqlstate '40001' using message='Dreame recovery snapshot or completion observation differs'; end if;
        result := homehub_private.dreame_history_transition(p_home,p_protocol,p_device,p_run,p_op,
            p_epoch,p_version,null,null,null,p_permit,p_event);
        issued := (result->>'permit')::uuid;
        if p_op in ('renew','cancel') and r.state='dispatching' and s.permit is not null then
            update homehub_private.dreame_stage_recovery
              set safe_after=greatest(safe_after,r.lease_until+interval '10 seconds',
                  case when p_op='renew' then (result->>'leaseUntil')::timestamptz+interval '10 seconds' else now_at end)
              where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
        elsif p_op='late_witness' and s.observed_end is null then
            update homehub_private.dreame_stage_recovery set observed_end=p_event
              where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
        end if;
    end if;
    if signature is not null then
        update homehub_private.dreame_stage_recovery set next_map_signature=signature
          where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
    end if;
    select * into r from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=p_run;
    return homehub_private.dreame_run_document(r,0,issued,cleanup);
end;
$$;

create or replace function homehub_private.dreame_stop_dispatch(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_epoch bigint,p_version bigint,
    p_generation uuid,p_permit uuid,p_op text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    may_execute boolean;
    r homehub_private.dreame_lan_runs%rowtype;
    s homehub_private.dreame_stage_recovery%rowtype;
    now_at timestamptz;
    original_engine boolean;
    older_engine_may_stop boolean;
begin
    select n.node_id,b.can_execute into node,may_execute
      from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and n.principal_id=actor
        and n.approved_at is not null and n.revoked_at is null;
    if node is null then raise sqlstate '42501' using message='Dreame history device not delegated'; end if;
    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and run_id=p_run and history_protocol=2 for update;
    if r.map_hold then return null; end if;
    now_at := clock_timestamp();
    -- A live Resume and a physical Stop must not reach the robot together.
    if p_op in ('reserve','commit','commit_status') and exists(select from homehub_private.dreame_running_control c
        where c.home_id=p_home and c.device_id=p_device and c.run_id=p_run and c.kind='resume'
          and c.state in ('claimed','applying') and c.claimed_until>now_at) then return null; end if;
    if p_op='commit_status' then
        if not may_execute then return null; end if;
    else
        if not may_execute then raise sqlstate '42501' using message='Dreame stop is not delegated'; end if;
        if p_generation is null or p_op is null or p_op not in ('reserve','commit','finish','observe_idle','release_unsent')
        then raise sqlstate '22023' using message='Invalid Dreame stop dispatch request'; end if;
    end if;
    if r.run_id is null or not r.cancel_requested or r.state<>'review' or r.history_dispatcher is null
        or r.epoch is distinct from p_epoch or r.version is distinct from p_version then return null; end if;
    select * into s from homehub_private.dreame_stage_recovery
      where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage for update;
    if not found then return null; end if;

    if p_op='observe_idle' then
        if s.stop_verified_at is not null then return 'true'::jsonb; end if;
        if s.safe_after>now_at or s.stop_until>now_at or s.cleanup_until>now_at then return null; end if;
        update homehub_private.dreame_stage_recovery set stop_verified_at=now_at
          where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
        return 'true'::jsonb;
    end if;
    if p_op<>'reserve' and (p_permit is null or s.stop_dispatch_protocol is distinct from 2
        or s.stop_permit is distinct from p_permit or s.stop_node is distinct from node
        or s.stop_generation is distinct from p_generation::text
        or (s.stop_committed_at is null)<>(p_op='commit')) then return null; end if;
    if p_op='finish' then
        -- The engine observed idle within its permit. A late receipt cannot
        -- authorize a write, and the run/version/stage still have to match.
        update homehub_private.dreame_stage_recovery set stop_verified_at=coalesce(stop_verified_at,now_at)
          where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
        return 'true'::jsonb;
    end if;
    if s.stop_verified_at is not null then return null; end if;
    if p_op='release_unsent' then
        update homehub_private.dreame_stage_recovery
          set stop_permit=null,stop_node=null,stop_generation=null,stop_until=null,stop_committed_at=null
          where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
        return 'true'::jsonb;
    end if;

    if s.cleanup_until>now_at then return null; end if;
    original_engine := r.history_dispatcher=node and r.owner_node=node
        and r.history_generation is not distinct from p_generation::text;
    older_engine_may_stop := exists(select from homehub_private.dreame_executor_readiness e
        where e.home_id=p_home and e.device_id=p_device and e.node_id=r.history_dispatcher
          and e.generation=r.history_generation and not e.stop_dispatch_v2
          and e.observed_at>now_at-interval '10 seconds');
    if not original_engine and (s.safe_after>now_at or older_engine_may_stop) then return null; end if;
    if p_op='reserve' then
        if s.stop_permit is not null and (s.stop_dispatch_protocol is distinct from 2
            or s.stop_committed_at is not null or s.stop_until>now_at) then return null; end if;
        update homehub_private.dreame_stage_recovery
          set stop_permit=gen_random_uuid(),stop_node=node,stop_generation=p_generation::text,
              stop_until=now_at+interval '25 seconds',stop_dispatch_protocol=2
          where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage
          returning * into s;
    else
        if s.stop_until is null or s.stop_until<=now_at+interval '3 seconds' then return null; end if;
        -- A lost commit response may reuse only its still-live permit ('commit_status'). The caller
        -- must not have entered the physical dispatch path before requesting it.
        if p_op='commit' then
            update homehub_private.dreame_stage_recovery set stop_committed_at=now_at
              where home_id=p_home and device_id=p_device and run_id=p_run and stage=r.stage;
        end if;
    end if;
    return jsonb_build_object('permit',s.stop_permit,'stage',s.stage,'expiresAt',s.stop_until,'serverNow',clock_timestamp());
end;
$$;

-- Pause and Resume of installed versions that do not know dreame_control_intent yet.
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
    if node is null then raise sqlstate '42501' using message='Dreame history device not delegated'; end if;
    -- A run is stopped only by its own ID, in dreame_control_intent.
    if p_op='enqueue' and p_value='stop' and exists(select from homehub_private.dreame_lan_runs
        where home_id=p_home and device_id=p_device and history_protocol=2 and state in ('ready','dispatching','review'))
    then return '"denied"'::jsonb; end if;
    -- Once the active run has an intent, this older protocol cannot change it.
    if (p_op in ('take','finish') or (p_op='enqueue' and p_value in ('pause','resume')))
        and exists(select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
          and state in ('ready','dispatching','review') and control_revision>0)
    then return case when p_op='enqueue' then '"denied"'::jsonb end; end if;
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
    if r.state='ready' and not r.cancel_requested then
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
        'queued',now_at+interval '24 seconds');
    return '"queued"'::jsonb;
end;
$$;

create or replace function homehub_private.dreame_control_intent(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_request uuid,p_op text,p_value text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    may_execute boolean;
    r homehub_private.dreame_lan_runs%rowtype;
    c homehub_private.dreame_running_control%rowtype;
    now_at timestamptz;
    deadline timestamptz;
    owned boolean;
begin
    select n.node_id,b.can_execute into node,may_execute from homehub_private.dreame_history_nodes b
      join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and n.principal_id=actor
        and n.approved_at is not null and n.revoked_at is null;
    if node is null then
        if p_op in ('readback','confirm_readback') then return null; end if;
        raise sqlstate '42501' using message='Dreame history device not delegated';
    end if;
    select * into r from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
        and run_id=p_run and history_protocol=2 for update;
    now_at := clock_timestamp();

    if p_op='enqueue' and p_value in ('stop','remove_hold') then
        -- The caller names what it saw. A map hold is removed, a cleaning run is stopped.
        if (p_value='remove_hold') is distinct from coalesce(r.map_hold,false) then return '"runChanged"'::jsonb; end if;
        if p_run is null or p_request is null then
            raise sqlstate '22023' using message='Stop requires the selected Dreame run and a request ID';
        end if;
        select * into c from homehub_private.dreame_running_control
          where home_id=p_home and device_id=p_device and request=p_request;
        if found then
            if c.actor<>actor or c.run_id<>p_run or c.kind<>'stop' then
                raise sqlstate '42501' using message='Dreame control ID already used';
            end if;
            return '"accepted"'::jsonb;
        end if;
        if r.run_id is null or r.state in ('complete','cancelled') then return '"runChanged"'::jsonb; end if;
        if not r.cancel_requested then
            perform homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,p_run,'cancel',r.epoch,r.version,
                null,null,null,null,null,null,null);
        end if;
        update homehub_private.dreame_running_control set state='denied'
          where home_id=p_home and device_id=p_device and run_id=p_run and kind in ('pause','resume') and state in ('queued','requested');
        -- In-flight claims keep their original expiry, which still fences a
        -- competing Resume and the physical Stop of dreame_stop_dispatch.
        insert into homehub_private.dreame_running_control
          (home_id,device_id,run_id,request,actor,stage,epoch,executor,kind,state,expires_at)
        values(p_home,p_device,p_run,p_request,actor,r.stage,r.epoch,r.owner_node,'stop','claimed','infinity');
        return '"accepted"'::jsonb;
    end if;

    if p_op is null or p_op not in ('enqueue','take','finish','readback','confirm_readback')
        or (p_run is null and p_op in ('enqueue','take','finish'))
    then raise sqlstate '22023' using message='Invalid Dreame control intent'; end if;
    if r.run_id is null then
        return case when p_op in ('enqueue','take','finish') then '"denied"'::jsonb end;
    end if;

    if p_op='enqueue' then
        if p_value in ('pause','resume') and r.map_hold then return '"denied"'::jsonb; end if;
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

    -- Everything else belongs to the engine that is cleaning now.
    owned := may_execute and not r.cancel_requested and r.state='dispatching' and r.lease_until>now_at
        and r.owner_node=node and r.history_dispatcher is not distinct from node
        and exists(select from homehub_private.dreame_executor_readiness e where e.home_id=p_home
          and e.device_id=p_device and e.node_id=node and e.generation=r.history_generation
          and e.observed_at>now_at-interval '10 seconds');
    if not owned then return null; end if;
    select * into c from homehub_private.dreame_running_control where home_id=p_home and device_id=p_device
      and run_id=p_run and intent_revision=r.control_revision and stage=r.stage;
    if not found then return null; end if;

    if p_op in ('readback','confirm_readback') then
        -- The receipt was lost. The engine reads the robot before it reports what happened.
        if c.epoch<>r.epoch or c.executor<>node or c.claimed_generation is distinct from r.history_generation
            or c.state not in ('applying','unknown') or c.claimed_until is null or c.claimed_until>now_at then return null; end if;
        if p_op='readback' then
            deadline := least(r.lease_until,now_at+interval '10 seconds');
            return jsonb_build_object('request',c.request,'action',c.kind,'run',p_run,'stage',r.stage,
                'epoch',r.epoch,'expiresAt',deadline,'serverNow',clock_timestamp());
        end if;
        if c.request is distinct from p_request or c.kind is distinct from p_value then return null; end if;
        update homehub_private.dreame_running_control set state='verified'
          where home_id=p_home and device_id=p_device and request=c.request;
        if c.kind='resume' then
            update homehub_private.dreame_lan_runs set control_paused=false
              where home_id=p_home and device_id=p_device and run_id=p_run;
        end if;
        return '"verified"'::jsonb;
    end if;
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

-- A manual command is admitted when no run is active, or for the native controls of a verified map hold.
create or replace function homehub_private.dreame_admit_manual(
    p_home uuid,p_protocol integer,p_device uuid,p_request uuid,p_action text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    r homehub_private.dreame_lan_runs%rowtype;
    s homehub_private.dreame_stage_recovery%rowtype;
    m homehub_private.dreame_manual_control%rowtype;
    now_at timestamptz;
    outcome jsonb;
begin
    select n.node_id into node from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and n.principal_id=actor
        and n.approved_at is not null and n.revoked_at is null;
    if node is null then raise sqlstate '42501' using message='Dreame history device not delegated'; end if;
    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and state in ('ready','dispatching','review') for update;
    -- A hold for one shortcut admits exactly that request, once and in time.
    if r.shortcut_request is not null and (p_action in ('start','rooms','zone') or (p_action='startNativeShortcut'
        and (r.shortcut_actor is distinct from actor or r.shortcut_request is distinct from p_request
            or r.shortcut_admitted is not null or clock_timestamp()>=r.shortcut_until)))
        then return jsonb_build_object('reason','mapHoldConflict'); end if;
    if p_request is null then raise sqlstate '42501' using message='Dreame manual control is not delegated'; end if;
    if r.run_id is null then
        outcome := homehub_private.dreame_claim_manual_control(p_home,p_protocol,p_device,p_request);
        return coalesce(outcome,jsonb_build_object('reason','admissionBusy'));
    end if;
    if not r.map_hold then return jsonb_build_object('reason','activeRunConflict'); end if;
    if r.map_held_at is null or (r.cancel_requested and p_action is distinct from 'stop')
        then return jsonb_build_object('reason','mapRestorePending'); end if;
    if p_action is null or p_action not in ('start','rooms','zone','resume','pause','stop','dock','stopWash',
        'mode','suction','water','wetness','route','startNativeShortcut')
        then return jsonb_build_object('reason','mapHoldConflict'); end if;
    select * into s from homehub_private.dreame_stage_recovery
      where home_id=p_home and device_id=p_device and run_id=r.run_id and stage=0;
    now_at := clock_timestamp();
    if s.snapshot is null or s.cleanup_until>now_at then return jsonb_build_object('reason','mapRestorePending'); end if;
    select * into m from homehub_private.dreame_manual_control where home_id=p_home and device_id=p_device for update;
    if m.expires_at>now_at then
        if m.node_id<>node or m.request<>p_request or m.hold_run is distinct from r.run_id or m.hold_action is distinct from p_action
            then return jsonb_build_object('reason','admissionBusy'); end if;
    elsif m.request=p_request then
        return jsonb_build_object('reason','requestExpired');
    else
        insert into homehub_private.dreame_manual_control(home_id,device_id,node_id,request,expires_at,hold_run,hold_action)
          values(p_home,p_device,node,p_request,now_at+interval '20 seconds',r.run_id,p_action)
          on conflict(home_id,device_id) do update set node_id=excluded.node_id,request=excluded.request,
            expires_at=excluded.expires_at,hold_run=excluded.hold_run,hold_action=excluded.hold_action
          returning * into m;
        if p_action in ('start','rooms','zone','resume','dock','startNativeShortcut') then
            -- A vendor acknowledgment may precede fresh motion telemetry.
            -- Short controls remain available while cleanup waits for that window.
            update homehub_private.dreame_lan_runs set map_motion_until=m.expires_at+interval '10 seconds'
              where home_id=p_home and device_id=p_device and run_id=r.run_id;
        end if;
    end if;
    if p_action='startNativeShortcut' and r.shortcut_request is not null then
        update homehub_private.dreame_lan_runs set shortcut_admitted=clock_timestamp()
          where home_id=p_home and device_id=p_device and run_id=r.run_id;
    end if;
    return jsonb_build_object('request',m.request,'expiresAt',m.expires_at,'serverNow',clock_timestamp(),
      'hold',jsonb_build_object('run',r.run_id,'checkpoint',r.checkpoint,'recovery',s.snapshot));
end;
$$;

revoke all on function
    homehub_private.dreame_history_transition(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text),
    homehub_private.dreame_reader_level(text),
    homehub_private.dreame_run_document(homehub_private.dreame_lan_runs,integer,uuid,uuid),
    homehub_private.dreame_engine_presence(uuid,uuid,uuid,text,text),
    homehub_private.dreame_run_prepare(uuid,integer,uuid,uuid,uuid,text,integer,jsonb,uuid,uuid),
    homehub_private.dreame_shortcut_hold_end(uuid,integer,uuid,uuid,uuid,text,uuid)
    from public,anon,authenticated;

commit;
