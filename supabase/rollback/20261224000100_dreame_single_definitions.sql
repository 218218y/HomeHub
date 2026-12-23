-- Returns from 20261224000100_dreame_single_definitions.sql to the functions before it.
-- It works only while 20261224000200_drop_dreame_wrappers.sql is not applied. No data changes in either direction.
begin;

do $$
begin
    if to_regprocedure('homehub_private.dreame_history_transition_043_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)') is null
    then raise exception 'The earlier functions were removed. This rollback no longer works.'; end if;
end;
$$;

CREATE OR REPLACE FUNCTION homehub_private.dreame_history_run(p_home uuid, p_protocol integer, p_device uuid, p_run uuid, p_op text, p_epoch bigint, p_version bigint, p_total integer, p_checkpoint jsonb, p_executor uuid, p_permit uuid, p_event text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$;

CREATE OR REPLACE FUNCTION homehub_private.dreame_history_run_v2(p_home uuid, p_protocol integer, p_device uuid, p_run uuid, p_op text, p_epoch bigint, p_version bigint, p_total integer, p_checkpoint jsonb, p_executor uuid, p_permit uuid, p_event text, p_generation text, p_recovery jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare result jsonb; existing homehub_private.dreame_lan_runs%rowtype; map_signature uuid;
begin
    if p_op='area_capability' then
        return jsonb_build_object('protocol',1,'executor',homehub_private.dreame_ready_area_executor(p_home,p_protocol,p_device));
    end if;
    if p_op='prepare_regular_area' then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        select * into existing from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=p_run for update;
        if (existing.run_id is not null and not existing.regular_area) or
            (existing.run_id is null and (p_executor is null or p_executor is distinct from homehub_private.dreame_ready_area_executor(p_home,p_protocol,p_device)))
            then raise sqlstate 'PT409' using message='No compatible Dreame area-plan executor'; end if;
        result := homehub_private.dreame_history_transition_043_base(p_home,p_protocol,p_device,p_run,'prepare_regular_plan',
            p_epoch,p_version,p_total,p_checkpoint,p_executor,p_permit,p_event,p_generation,p_recovery);
        update homehub_private.dreame_lan_runs set regular_area=true
          where home_id=p_home and device_id=p_device and run_id=p_run;
        return result;
    end if;
    if p_op in ('claim','begin','renew','checkpoint','observe_completion','witness','confirm','cleanup','cleanup_done','release') then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        if exists(select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=p_run and regular_area)
            and not exists(select from homehub_private.dreame_executor_readiness e join homehub_private.nodes n using(home_id,node_id)
                where e.home_id=p_home and e.device_id=p_device and n.principal_id=auth.uid() and e.regular_area_v1
                    and e.generation=p_generation and e.observed_at>clock_timestamp()-interval '10 seconds')
            then raise sqlstate '42501' using message='Executor does not support the Dreame area plan'; end if;
    end if;
    if p_op in ('witness','late_witness','cleanup_done') and p_recovery ? 'mapSignature' then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        select * into existing from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=p_run for update;
        if not found or not existing.regular_area then raise sqlstate '22023' using message='Unexpected Dreame area map proof'; end if;
        map_signature := (p_recovery->>'mapSignature')::uuid;
        if map_signature is null then raise sqlstate '22023' using message='Invalid restored map proof'; end if;
        if exists(select from homehub_private.dreame_stage_recovery where home_id=p_home and device_id=p_device
            and run_id=p_run and stage=existing.stage and next_map_signature is not null and next_map_signature<>map_signature)
            then raise sqlstate '40001' using message='Restored Dreame map proof changed'; end if;
    end if;
    result := homehub_private.dreame_history_transition_043_base(p_home,p_protocol,p_device,p_run,p_op,
        p_epoch,p_version,p_total,p_checkpoint,p_executor,p_permit,
        case when p_op='presence' and p_event='area-plan-v1' then 'shortcut-v2'
             when p_op='read' and p_event='native-hold-v3' then 'native-hold-v2' else p_event end,p_generation,
        case when map_signature is not null then null else p_recovery end);
    if map_signature is not null and result is not null then
        update homehub_private.dreame_stage_recovery set next_map_signature=map_signature
          where home_id=p_home and device_id=p_device and run_id=p_run and stage=existing.stage;
    end if;
    if p_op='read' and p_event='native-hold-v3' and result is not null then
        select * into existing from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device and run_id=(result->>'runId')::uuid;
        if existing.regular_area and existing.stage>0 then
            select next_map_signature into map_signature from homehub_private.dreame_stage_recovery
              where home_id=p_home and device_id=p_device and run_id=existing.run_id and stage=existing.stage-1
                and observed_end=existing.evidence[existing.stage];
            if map_signature is not null then result := result || jsonb_build_object('previousMapSignature',map_signature); end if;
        end if;
    end if;
    if p_op='presence' then
        update homehub_private.dreame_executor_readiness e set regular_area_v1=(p_event is not distinct from 'area-plan-v1')
          from homehub_private.nodes n where n.home_id=e.home_id and n.node_id=e.node_id and n.principal_id=auth.uid()
            and e.home_id=p_home and e.device_id=p_device and e.generation=p_generation;
    end if;
    return result;
end;
$function$;

CREATE OR REPLACE FUNCTION homehub_private.dreame_stop_dispatch(p_home uuid, p_protocol integer, p_device uuid, p_run uuid, p_epoch bigint, p_version bigint, p_generation uuid, p_permit uuid, p_op text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
    perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
    if exists(select from homehub_private.dreame_lan_runs
        where home_id=p_home and device_id=p_device and run_id=p_run and map_hold) then return null; end if;
    return homehub_private.dreame_stop_dispatch_036_base(
        p_home,p_protocol,p_device,p_run,p_epoch,p_version,p_generation,p_permit,p_op);
end;
$function$;

CREATE OR REPLACE FUNCTION homehub_private.dreame_running_control(p_home uuid, p_protocol integer, p_device uuid, p_request uuid, p_op text, p_value text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
    if p_op='enqueue' and p_value='stop' then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        if exists(select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
          and history_protocol=2 and state in ('ready','dispatching','review'))
        then return '"denied"'::jsonb; end if;
    end if;
    return homehub_private.dreame_running_control_030(p_home,p_protocol,p_device,p_request,p_op,p_value);
end;
$function$;

CREATE OR REPLACE FUNCTION homehub_private.dreame_control_intent(p_home uuid, p_protocol integer, p_device uuid, p_run uuid, p_request uuid, p_op text, p_value text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
    hold boolean;
begin
    if p_op='enqueue' and p_value in ('stop','remove_hold') then
        perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
        select map_hold into hold from homehub_private.dreame_lan_runs
          where home_id=p_home and device_id=p_device and run_id=p_run;
        if (p_value='remove_hold') is distinct from coalesce(hold,false) then return '"runChanged"'::jsonb; end if;
        return homehub_private.dreame_control_intent_037_base(p_home,p_protocol,p_device,p_run,p_request,p_op,'stop');
    end if;
    return homehub_private.dreame_control_intent_037_base(p_home,p_protocol,p_device,p_run,p_request,p_op,p_value);
end;
$function$;

CREATE OR REPLACE FUNCTION homehub_private.dreame_admit_manual(p_home uuid, p_protocol integer, p_device uuid, p_request uuid, p_action text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    r homehub_private.dreame_lan_runs%rowtype;
    result jsonb;
begin
    perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
    select * into r from homehub_private.dreame_lan_runs
      where home_id=p_home and device_id=p_device and state in ('ready','dispatching','review') for update;
    if r.shortcut_request is not null then
        if p_action='startNativeShortcut' then
            if r.shortcut_actor is distinct from actor or r.shortcut_request is distinct from p_request
                or r.shortcut_admitted is not null or clock_timestamp() >= r.shortcut_until
                then return jsonb_build_object('reason','mapHoldConflict'); end if;
        elsif p_action in ('start','rooms','zone') then
            return jsonb_build_object('reason','mapHoldConflict');
        end if;
    end if;
    result := homehub_private.dreame_admit_manual_040_base(p_home,p_protocol,p_device,p_request,p_action);
    if p_action='startNativeShortcut' and r.shortcut_request is not null and result->'hold'->>'run'=r.run_id::text then
        update homehub_private.dreame_lan_runs set shortcut_admitted=clock_timestamp()
          where home_id=p_home and device_id=p_device and run_id=r.run_id;
    end if;
    return result;
end;
$function$;

drop function
    homehub_private.dreame_engine_presence(uuid,uuid,uuid,text,text),
    homehub_private.dreame_history_transition(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text),
    homehub_private.dreame_reader_level(text),
    homehub_private.dreame_run_document(homehub_private.dreame_lan_runs,integer,uuid,uuid),
    homehub_private.dreame_run_prepare(uuid,integer,uuid,uuid,uuid,text,integer,jsonb,uuid,uuid),
    homehub_private.dreame_shortcut_hold_end(uuid,integer,uuid,uuid,uuid,text,uuid);

commit;
