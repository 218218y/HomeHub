-- 20261216003800 corrects this function too, but only where the pilot is already installed.
-- This is the same definition for a project that installs the pilot afterwards.
begin;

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

commit;
