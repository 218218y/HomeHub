-- A range that switches a device on must not lose its shutdown when the end time falls
-- inside the spring clock change. This mirrors local_home.scheduler.edge_time: a start that
-- does not exist is skipped with its end, and an end that does not exist moves to the first
-- minute after the gap.
begin;

create function homehub_private.israel_range_end(p_opened date, p_start time, p_end time)
returns timestamptz language sql stable strict set search_path = '' as $$
    with edge as (
        select p_opened + p_start as opens,
               p_opened + case when p_end < p_start then 1 else 0 end + p_end as closes
    )
    select homehub_private.first_israel_wall_time(edge.closes + make_interval(mins => step.minute))
    from edge cross join generate_series(0, 1439) as step(minute)
    where homehub_private.first_israel_wall_time(edge.opens) is not null
      and homehub_private.first_israel_wall_time(edge.closes + make_interval(mins => step.minute)) is not null
    order by step.minute
    limit 1;
$$;

revoke all on function homehub_private.israel_range_end(date, time, time)
from public, anon, authenticated, service_role;

create or replace function homehub_private.canonical_occurrence(p_home uuid,p_adapter text,p_schedule uuid,p_device uuid,
    p_occurrence timestamptz,p_edge text,p_revision bigint)
returns jsonb language plpgsql stable set search_path = '' as $$
declare
    rule homehub_private.definition_records%rowtype;
    profile homehub_private.definition_records%rowtype;
    value jsonb;
    local_day date;
    requested_clock time;
    exact_utc timestamptz;
    resume_at timestamptz;
    profile_id uuid;
    resolved jsonb;
    skipped boolean;
    grace integer;
begin
    if not coalesce(isfinite(p_occurrence),false) or p_edge is null or p_edge not in ('start','end') or
        p_adapter is null or p_adapter not in ('climate','lighting') then return null; end if;
    select * into rule from homehub_private.definition_records where home_id=p_home and adapter=p_adapter
        and id=p_schedule and kind='schedule' and revision=p_revision and document->'enabled'='true' and document->'devices' ? p_device::text;
    if not found or not exists (select from homehub_private.catalog_devices where home_id=p_home and adapter=p_adapter
                                and id=p_device and not deleted) then return null; end if;
    value := rule.document;
    if p_edge='end' and value->>'cadence' <> 'range' then return null; end if;

    if value->>'cadence' = 'once' then
        exact_utc := homehub_private.definition_once_instant(value->>'at');
    else
        local_day := (p_occurrence at time zone 'Asia/Jerusalem')::date;
        requested_clock := (case when p_edge='start' then value->>'time' else value->>'end' end)::time;
        if not (value->'days' @> jsonb_build_array(extract(isodow from (
            local_day - case when p_edge='end' and value->>'end' < value->>'time' then 1 else 0 end
        ))::integer - 1)) then return null; end if;
        if p_edge='end' then
            exact_utc := homehub_private.israel_range_end(
                local_day - case when value->>'end' < value->>'time' then 1 else 0 end,
                (value->>'time')::time, (value->>'end')::time);
        else
            exact_utc := homehub_private.first_israel_wall_time(local_day + requested_clock);
        end if;
    end if;
    if exact_utc is distinct from p_occurrence then return null; end if;
    resume_at := homehub_private.first_israel_wall_time((value->>'pausedUntil')::timestamp);
    if resume_at is not null and p_occurrence <= resume_at - interval '1 millisecond' then return null; end if;
    skipped := coalesce(extract(epoch from p_occurrence)::double precision = (value->>'skipUtc')::double precision,false);

    if p_edge='end' then
        resolved := case when p_adapter='climate' then '{"power":0}'::jsonb else '{"main_power":false,"ambient_power":false}'::jsonb end;
    else
        resolved := nullif(value->'action','null'::jsonb);
        profile_id := (value->>'profile')::uuid;
    end if;
    -- The worker classifies shutdowns before resolving an indirect Lighting profile.
    grace := case when p_adapter='climate' and resolved = '{"power":0}' then 55
                  when p_adapter='lighting' and resolved->'main_power' = 'false' and resolved->'ambient_power' = 'false'
                       and resolved - array['main_power','ambient_power','transition_ms'] = '{}' then 55 else 12 end;
    if profile_id is not null then
        select * into profile from homehub_private.definition_records where home_id=p_home and adapter=p_adapter and id=profile_id
            and kind='profile' and document is not null;
        if not found then return null; end if;
        resolved := profile.document->'action';
    end if;
    return jsonb_build_object('scheduleId',p_schedule,'deviceId',p_device,
        'occurrenceUtc',to_char(p_occurrence at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'edge',p_edge,'definitionRevision',p_revision,'profileId',profile_id,'profileRevision',profile.revision,
        'skipped',skipped,'startGraceSeconds',grace,
        'dispatchDeadlineUtc',to_char((p_occurrence + interval '55 seconds') at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'action',resolved);
end;
$$;

-- The Lighting pilot is installed only where it is being evaluated.
do $body$
begin
    if to_regprocedure('homehub_private.lighting_power_plan(uuid,uuid,timestamptz)') is null then return; end if;
    execute $definition$
create or replace function homehub_private.lighting_power_plan(p_home uuid,p_device uuid,p_minute timestamptz)
returns jsonb language sql stable set search_path = '' as $$
    with events as materialized (
        select homehub_private.canonical_occurrence(p_home,'lighting',d.id,p_device,x.stamp,e.edge,d.revision) candidate,
            -- True only for a shutdown that was moved out of a clock-change gap.
            e.edge='end' and d.document->>'cadence'='range' and homehub_private.first_israel_wall_time(
                (x.stamp at time zone 'Asia/Jerusalem')::date + e.event_time::time) is null as deferred
        from homehub_private.definition_records d
        cross join lateral (
            select 'start'::text as edge,d.document->>'time' as event_time
            union all select 'end',d.document->>'end' where d.document->>'cadence'='range'
        ) e
        cross join lateral (
            select case
                when d.document->>'cadence'='once' then homehub_private.definition_once_instant(d.document->>'at')
                when e.edge='end' then homehub_private.israel_range_end(
                    (p_minute at time zone 'Asia/Jerusalem')::date
                        - case when d.document->>'end' < d.document->>'time' then 1 else 0 end,
                    (d.document->>'time')::time, (d.document->>'end')::time)
                else homehub_private.first_israel_wall_time((p_minute at time zone 'Asia/Jerusalem')::date + e.event_time::time)
            end as stamp
        ) x
        where d.home_id=p_home and d.adapter='lighting' and d.kind='schedule'
          and d.document->'enabled'='true' and d.document->'devices' ? p_device::text
          and date_bin(interval '1 minute',x.stamp,'2000-01-01T00:00:00Z'::timestamptz)=p_minute
    ), eligible as (
        select candidate from events e where candidate is not null and candidate->'skipped'='false'
          and not (e.deferred and exists (
              select from events placed where not placed.deferred and placed.candidate is not null
                and placed.candidate->'skipped'='false' and placed.candidate->'action' <> e.candidate->'action'))
    )
    select case when count(*)>0
          and count(distinct candidate->>'occurrenceUtc')=1
          and count(distinct candidate->'action')=1
          and bool_and(jsonb_typeof(candidate->'action'->'main_power')='boolean'
                       and (candidate->'action') - 'main_power'::text='{}')
        then jsonb_build_object('occurrenceUtc',min(candidate->>'occurrenceUtc'),
              'power',bool_and((candidate->'action'->>'main_power')::boolean),
              'members',jsonb_agg(candidate order by candidate->>'scheduleId',candidate->>'edge'))
    end from eligible;
$$;
$definition$;
end;
$body$;

commit;
