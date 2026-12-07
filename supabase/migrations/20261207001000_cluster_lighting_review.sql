begin;

alter table homehub_private.lighting_power_executions
    drop constraint lighting_power_executions_state_check,
    add column reviewed_at timestamptz,
    add column reviewed_by uuid,
    add column reviewed_power boolean,
    add constraint lighting_power_executions_state_check
        check (state in ('claimed','expired','dispatching','verified','unknown','reviewed')),
    add constraint lighting_power_review_fields check (
        (state='reviewed' and reviewed_at is not null and reviewed_by is not null and reviewed_power is not null)
        or (state<>'reviewed' and reviewed_at is null and reviewed_by is null and reviewed_power is null)
    );

create function homehub_private.lighting_power_review_queue(p_home uuid,p_protocol integer)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
    perform homehub_private.require_principal(p_home,p_protocol,array['owner']);
    return coalesce((
        select jsonb_agg(jsonb_build_object(
            'id',e.id,'deviceId',e.device_id,'nodeId',e.node_id,'minuteUtc',e.minute_utc,
            'expectedPower',e.plan->'power','receiptPower',e.outcome_power
        ) order by e.minute_utc,e.id)
        from (
            select id,device_id,node_id,minute_utc,plan,outcome_power
            from homehub_private.lighting_power_executions
            where home_id=p_home and state in ('dispatching','unknown')
              and send_deadline+interval '10 seconds'<=clock_timestamp()
            order by minute_utc,id limit 100
        ) e
    ),'[]'::jsonb);
end;
$$;

create function homehub_private.lighting_power_review(p_home uuid,p_protocol integer,p_id uuid,p_observed boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['owner']);
    execution homehub_private.lighting_power_executions%rowtype;
begin
    if p_observed is null then raise sqlstate '22023' using message='Lighting review requires an observed state'; end if;
    select * into execution from homehub_private.lighting_power_executions where home_id=p_home and id=p_id;
    if not found then return null; end if;
    if execution.state in ('dispatching','unknown') and execution.send_deadline+interval '10 seconds'<=clock_timestamp() then
        update homehub_private.lighting_power_executions
            set state='reviewed',reviewed_by=actor,reviewed_at=clock_timestamp(),reviewed_power=p_observed
            where home_id=p_home and id=p_id returning * into execution;
    elsif execution.state<>'reviewed' or execution.reviewed_by<>actor or execution.reviewed_power<>p_observed then
        return null;
    end if;
    return jsonb_build_object('id',execution.id,'state','reviewed','observedPower',execution.reviewed_power,'reviewedAt',execution.reviewed_at);
end;
$$;

create function public.homehub_lighting_power_review_queue(p_home uuid,p_protocol integer)
returns jsonb language sql set search_path='' as $$
    select homehub_private.lighting_power_review_queue(p_home,p_protocol);
$$;
create function public.homehub_lighting_power_review(p_home uuid,p_protocol integer,p_id uuid,p_observed boolean)
returns jsonb language sql set search_path='' as $$
    select homehub_private.lighting_power_review(p_home,p_protocol,p_id,p_observed);
$$;

revoke all on function
    homehub_private.lighting_power_review_queue(uuid,integer), public.homehub_lighting_power_review_queue(uuid,integer),
    homehub_private.lighting_power_review(uuid,integer,uuid,boolean), public.homehub_lighting_power_review(uuid,integer,uuid,boolean)
from public,anon,authenticated,service_role;
grant execute on function
    homehub_private.lighting_power_review_queue(uuid,integer), public.homehub_lighting_power_review_queue(uuid,integer),
    homehub_private.lighting_power_review(uuid,integer,uuid,boolean), public.homehub_lighting_power_review(uuid,integer,uuid,boolean)
to authenticated;

commit;
