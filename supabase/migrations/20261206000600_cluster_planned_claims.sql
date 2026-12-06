begin;

alter table homehub_private.lab_executions add column planned_candidate jsonb
    check (planned_candidate is null or jsonb_typeof(planned_candidate) = 'object');

create function homehub_private.lab_claim_planned(p_home uuid,p_protocol integer,p_node uuid,p_adapter text,
    p_schedule uuid,p_device uuid,p_occurrence timestamptz,p_edge text,p_revision bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    current_candidate jsonb;
    execution homehub_private.lab_executions%rowtype;
    token uuid;
    observed_at timestamptz;
begin
    -- Use the same serialized home transaction as the dispatch ledger and definition edits.
    perform homehub_private.require_lab_dispatch_node(p_home,p_protocol,p_node);
    observed_at := clock_timestamp();
    if not coalesce(isfinite(p_occurrence),false) or p_occurrence > observed_at or
        p_occurrence + interval '55 seconds' <= observed_at then return null; end if;
    current_candidate := homehub_private.canonical_occurrence(p_home,p_adapter,p_schedule,p_device,p_occurrence,p_edge,p_revision);
    if current_candidate is null or current_candidate->'skipped' = 'true' then return null; end if;

    select * into execution from homehub_private.lab_executions where home_id=p_home and schedule_id=p_schedule
        and occurrence_utc=p_occurrence and device_id=p_device and edge=p_edge;
    if not found then
        insert into homehub_private.lab_executions(home_id,schedule_id,occurrence_utc,device_id,edge,
            definition_revision,mock_power,planned_candidate)
        values (p_home,p_schedule,p_occurrence,p_device,p_edge,gen_random_uuid(),
            current_candidate->'startGraceSeconds' = '12',current_candidate) returning * into execution;
    elsif execution.planned_candidate is null then
        return null;
    elsif execution.planned_candidate <> current_candidate then
        if execution.state not in ('pending','claimed') then return null; end if;
        -- A definition/profile edit invalidates the old claim only if dispatch never started.
        update homehub_private.lab_executions set planned_candidate=current_candidate,definition_revision=gen_random_uuid(),
            mock_power=current_candidate->'startGraceSeconds' = '12',state='pending',node_id=null,claim_token=null,
            claim_expires_at=null,admitted_at=null where home_id=p_home and id=execution.id returning * into execution;
    end if;

    token := homehub_private.lab_claim(p_home,p_protocol,p_node,execution.id,execution.definition_revision);
    if token is null then return null; end if;
    return jsonb_build_object('id',execution.id,'claimRevision',execution.definition_revision,'token',token,'candidate',current_candidate);
end;
$$;

create or replace function homehub_private.lab_begin_dispatch(p_home uuid,p_protocol integer,p_node uuid,
    p_id uuid,p_revision uuid,p_token uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
    v_now timestamptz;
begin
    perform homehub_private.require_lab_dispatch_node(p_home,p_protocol,p_node);
    v_now := clock_timestamp();
    update homehub_private.lab_executions e set state='dispatching',claim_expires_at=null
    where e.home_id=p_home and e.id=p_id and e.definition_revision=p_revision and e.node_id=p_node
      and e.claim_token=p_token and e.state='claimed' and e.claim_expires_at > v_now
      and exists (select from homehub_private.catalog_devices d where d.home_id=e.home_id and d.id=e.device_id and not d.deleted
          and (e.planned_candidate is null or e.planned_candidate = homehub_private.canonical_occurrence(
              e.home_id,d.adapter,e.schedule_id,e.device_id,e.occurrence_utc,e.edge,(e.planned_candidate->>'definitionRevision')::bigint)));
    return found;
end;
$$;

revoke all on function homehub_private.lab_claim_planned(uuid,integer,uuid,text,uuid,uuid,timestamptz,text,bigint),
    homehub_private.lab_begin_dispatch(uuid,integer,uuid,uuid,uuid,uuid) from public, anon, authenticated, service_role;

commit;
