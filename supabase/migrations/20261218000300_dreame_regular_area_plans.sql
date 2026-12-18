begin;

alter table homehub_private.dreame_lan_runs add column regular_area boolean not null default false;
alter table homehub_private.dreame_executor_readiness add column regular_area_v1 boolean not null default false;
alter table homehub_private.dreame_stage_recovery add column next_map_signature uuid;

create function homehub_private.dreame_ready_area_executor(p_home uuid,p_protocol integer,p_device uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare executor uuid;
begin
    perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
    select e.node_id into executor from homehub_private.dreame_executor_readiness e
    join homehub_private.dreame_history_nodes b using(home_id,device_id,node_id)
    join homehub_private.nodes n using(home_id,node_id)
    join homehub_private.principals p on p.home_id=n.home_id and p.user_id=n.principal_id
    left join homehub_private.dreame_executor_priority rank
      on rank.home_id=e.home_id and rank.device_id=e.device_id and rank.node_id=e.node_id
    where e.home_id=p_home and e.device_id=p_device and e.extended_plans and e.regular_rooms and e.regular_area_v1
        and e.observed_at>clock_timestamp()-interval '10 seconds'
        and b.can_execute and n.revoked_at is null and n.approved_at is not null
        and p.role='node' and p.revoked_at is null
    order by (n.principal_id=auth.uid()) desc,rank.position nulls last,e.node_id limit 1;
    return executor;
end;
$$;
revoke all on function homehub_private.dreame_ready_area_executor(uuid,integer,uuid) from public,anon,authenticated,service_role;

create or replace function homehub_private.dreame_ready_cleaning_executor(p_home uuid,p_device uuid,p_preferred uuid,p_now timestamptz)
returns uuid language sql set search_path = '' as $$
    select n.node_id from homehub_private.dreame_executor_readiness e
    join homehub_private.dreame_history_nodes b using(home_id,device_id,node_id)
    join homehub_private.nodes n using(home_id,node_id)
    join homehub_private.principals p on p.home_id=n.home_id and p.user_id=n.principal_id
    left join homehub_private.dreame_executor_priority rank
      on rank.home_id=e.home_id and rank.device_id=e.device_id and rank.node_id=e.node_id
    left join homehub_private.dreame_lan_runs x on x.home_id=e.home_id and x.device_id=e.device_id and x.state in ('ready','dispatching','review')
    where e.home_id=p_home and e.device_id=p_device and e.observed_at>p_now-interval '10 seconds'
        and b.can_execute and n.approved_at is not null and n.revoked_at is null and p.role='node' and p.revoked_at is null
        and (e.regular_rooms or not coalesce(x.regular_rooms,false))
        and (e.extended_plans or not coalesce(x.extended_plan,false))
        and (e.regular_area_v1 or not coalesce(x.regular_area,false))
    order by coalesce(x.retain_executor and x.stage=0 and x.history_dispatcher is null and n.node_id=p_preferred,false) desc,
        rank.position nulls last,(n.node_id=p_preferred) desc,n.node_id limit 1;
$$;

alter function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    rename to dreame_history_transition_043_base;
create function homehub_private.dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,p_generation text,p_recovery jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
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
$$;
revoke all on function homehub_private.dreame_history_transition_043_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_history_run_v2(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb) to authenticated;
commit;
