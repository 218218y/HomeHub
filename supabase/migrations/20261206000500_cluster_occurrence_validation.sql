-- Private validation used to compare a requested occurrence with the current shared definition.
-- This is a read-only calculation. The future caller must serialize it with a durable claim.
begin;

create function homehub_private.first_israel_wall_time(wall timestamp)
returns timestamptz language sql stable strict set search_path = '' as $$
    -- PostgreSQL picks the later instant in a fall-back fold. Consider the offsets on both
    -- sides and keep the earliest exact round-trip, matching the component schedulers.
    with pivot as (select wall at time zone 'Asia/Jerusalem' as stamp), candidates as (
        select (wall at time zone 'UTC') - ((sample at time zone 'Asia/Jerusalem') - (sample at time zone 'UTC')) as stamp
        from pivot cross join lateral unnest(array[stamp - interval '24 hours',stamp,stamp + interval '24 hours']) sample
    )
    select min(stamp) from candidates where stamp at time zone 'Asia/Jerusalem' = wall;
$$;

create function homehub_private.definition_once_instant(iso text)
returns timestamptz language plpgsql stable strict set search_path = '' as $$
declare
    tail text := substring(iso from '(Z|[+-][0-9]{2}:[0-9]{2})$');
    wall timestamp;
    offset_minutes integer;
begin
    if tail is null then return homehub_private.first_israel_wall_time(iso::timestamp); end if;
    if tail = 'Z' then return substring(iso,1,length(iso)-1)::timestamp at time zone 'UTC'; end if;
    wall := substring(iso,1,length(iso)-6)::timestamp;
    offset_minutes := substring(tail,2,2)::integer * 60 + substring(tail,5,2)::integer;
    if left(tail,1) = '-' then offset_minutes := -offset_minutes; end if;
    return (wall at time zone 'UTC') - make_interval(mins => offset_minutes);
end;
$$;

create function homehub_private.canonical_occurrence(p_home uuid,p_adapter text,p_schedule uuid,p_device uuid,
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
        exact_utc := homehub_private.first_israel_wall_time(local_day + requested_clock);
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

revoke all on function homehub_private.first_israel_wall_time(timestamp), homehub_private.definition_once_instant(text),
    homehub_private.canonical_occurrence(uuid,text,uuid,uuid,timestamptz,text,bigint) from public, anon, authenticated, service_role;

commit;
