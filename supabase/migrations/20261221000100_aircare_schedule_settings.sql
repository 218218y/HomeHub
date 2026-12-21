begin;

-- Preserve power-only definitions and their occurrence key. An older executor
-- must never consume a richer occurrence or silently overwrite its settings.
alter function homehub_private.valid_aircare_schedule(jsonb) rename to valid_aircare_power_schedule;
create function homehub_private.valid_aircare_schedule(v jsonb) returns boolean
language plpgsql immutable set search_path = '' as $$
declare s jsonb := v->'settings'; m integer; n integer; f text;
begin
    if v is null then return true; end if;
    if jsonb_typeof(v) <> 'object' then return false; end if;
    if not homehub_private.valid_aircare_power_schedule(v-'settings') then return false; end if;
    if not coalesce(v ? 'settings',false) then return true; end if;
    if v->'power' <> 'true'::jsonb or jsonb_typeof(s) <> 'object' or s-array['mode','field','value'] <> '{}'::jsonb
        or jsonb_typeof(s->'mode') is distinct from 'number' or s->>'mode' !~ '^[0-3]$' then return false; end if;
    m := (s->>'mode')::integer;
    if not (s ? 'field' or s ? 'value') then return true; end if;
    if jsonb_typeof(s->'field') is distinct from 'string' or jsonb_typeof(s->'value') is distinct from 'number'
        or s->>'value' !~ '^[0-9]{1,4}$' then return false; end if;
    f := s->>'field'; n := (s->>'value')::integer;
    return coalesce((m=2 and ((f='favoriteLevel' and n between 0 and 11) or (f='favoriteSpeed' and n between 200 and 2300)))
        or (m=3 and f in ('fanLevel','manualLevel') and n between 1 and 3),false);
end;
$$;

alter function public.homehub_aircare_schedule_read(uuid,integer) rename to homehub_aircare_schedule_read_v2;
create function public.homehub_aircare_schedule_read(p_home uuid,p_protocol integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare snapshot jsonb;
begin
    snapshot := public.homehub_aircare_schedule_read_v2(p_home,p_protocol);
    return jsonb_set(snapshot,'{items}',coalesce((select jsonb_object_agg(k,v) from jsonb_each(snapshot->'items') as item(k,v)
        where not coalesce(v->'value' ? 'settings',false)),'{}'::jsonb));
end;
$$;

alter function public.homehub_aircare_schedule_mutate(uuid,integer,uuid,jsonb,integer,uuid,uuid) rename to homehub_aircare_schedule_mutate_v2;
create function public.homehub_aircare_schedule_mutate(p_home uuid,p_protocol integer,p_id uuid,p_value jsonb,
    p_expected integer,p_mutation uuid,p_previous uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.dreame_default_device_actor(p_home,p_protocol);
    perform from homehub_private.homes where id=p_home for update;
    perform homehub_private.dreame_default_device_actor(p_home,p_protocol);
    if coalesce(p_value ? 'settings',false) or exists(select from homehub_private.aircare_schedule
        where home_id=p_home and id=p_id and value ? 'settings') then
        return jsonb_build_object('conflict',true,'row',null);
    end if;
    return public.homehub_aircare_schedule_mutate_v2(p_home,p_protocol,p_id,p_value,p_expected,p_mutation,p_previous);
end;
$$;

alter table homehub_private.aircare_occurrence add column settings jsonb;
alter table homehub_private.aircare_occurrence drop constraint aircare_occurrence_outcome_check;
alter table homehub_private.aircare_occurrence add constraint aircare_occurrence_outcome_check
    check (outcome in ('unknown','verified','rejected','partial'));

alter function homehub_private.aircare_claim_at(uuid,uuid,uuid,integer,text,text,timestamptz) rename to aircare_claim_at_base;
create function homehub_private.aircare_claim_at(p_home uuid,u uuid,p_id uuid,p_revision integer,
    p_device text,p_model text,utc_now timestamptz) returns jsonb
language plpgsql set search_path = '' as $$
begin
    if exists(select from homehub_private.aircare_schedule where home_id=p_home and id=p_id and value ? 'settings') then return null; end if;
    return homehub_private.aircare_claim_at_base(p_home,u,p_id,p_revision,p_device,p_model,utc_now);
end;
$$;
create function homehub_private.aircare_claim_at_v2(p_home uuid,u uuid,p_id uuid,p_revision integer,
    p_device text,p_model text,utc_now timestamptz) returns jsonb
language plpgsql set search_path = '' as $$
declare result jsonb; s jsonb;
begin
    select value->'settings' into s from homehub_private.aircare_schedule where home_id=p_home and id=p_id and revision=p_revision;
    result := homehub_private.aircare_claim_at_base(p_home,u,p_id,p_revision,p_device,p_model,utc_now);
    if result is null or s is null then return result; end if;
    update homehub_private.aircare_occurrence set settings=s where home_id=p_home and permit=(result->>'permit')::uuid;
    return result || jsonb_build_object('settings',s);
end;
$$;
create function public.homehub_aircare_schedule_claim_v2(p_home uuid,p_protocol integer,p_id uuid,p_revision integer,
    p_device text,p_model text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid;
begin
    u := homehub_private.dreame_default_device_actor(p_home,p_protocol);
    perform from homehub_private.homes where id=p_home for update;
    u := homehub_private.dreame_default_device_actor(p_home,p_protocol);
    return homehub_private.aircare_claim_at_v2(p_home,u,p_id,p_revision,p_device,p_model,clock_timestamp());
end;
$$;
create or replace function public.homehub_aircare_schedule_claim(p_home uuid,p_protocol integer,p_id uuid,p_revision integer,
    p_device text,p_model text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid;
begin
    u := homehub_private.dreame_default_device_actor(p_home,p_protocol);
    perform from homehub_private.homes where id=p_home for update;
    u := homehub_private.dreame_default_device_actor(p_home,p_protocol);
    return homehub_private.aircare_claim_at(p_home,u,p_id,p_revision,p_device,p_model,clock_timestamp());
end;
$$;
create or replace function public.homehub_aircare_schedule_finish(p_home uuid,p_protocol integer,p_permit uuid,p_outcome text)
returns void language plpgsql security definer set search_path = '' as $$
declare u uuid := homehub_private.dreame_default_device_actor(p_home,p_protocol);
begin
    if p_outcome not in ('verified','rejected','unknown','partial') or p_outcome is null then
        raise sqlstate '22023' using message='Invalid AirCare result';
    end if;
    update homehub_private.aircare_occurrence set outcome=p_outcome where home_id=p_home and permit=p_permit and actor=u and outcome='unknown'
        and (p_outcome <> 'partial' or settings is not null);
end;
$$;

revoke all on function homehub_private.valid_aircare_power_schedule(jsonb), homehub_private.valid_aircare_schedule(jsonb),
    homehub_private.aircare_claim_at(uuid,uuid,uuid,integer,text,text,timestamptz),
    homehub_private.aircare_claim_at_base(uuid,uuid,uuid,integer,text,text,timestamptz),
    homehub_private.aircare_claim_at_v2(uuid,uuid,uuid,integer,text,text,timestamptz),
    public.homehub_aircare_schedule_read(uuid,integer), public.homehub_aircare_schedule_read_v2(uuid,integer),
    public.homehub_aircare_schedule_mutate(uuid,integer,uuid,jsonb,integer,uuid,uuid), public.homehub_aircare_schedule_mutate_v2(uuid,integer,uuid,jsonb,integer,uuid,uuid),
    public.homehub_aircare_schedule_claim_v2(uuid,integer,uuid,integer,text,text), public.homehub_aircare_schedule_finish(uuid,integer,uuid,text)
    from public,anon,authenticated,service_role;
grant execute on function public.homehub_aircare_schedule_read(uuid,integer), public.homehub_aircare_schedule_read_v2(uuid,integer),
    public.homehub_aircare_schedule_mutate(uuid,integer,uuid,jsonb,integer,uuid,uuid), public.homehub_aircare_schedule_mutate_v2(uuid,integer,uuid,jsonb,integer,uuid,uuid),
    public.homehub_aircare_schedule_claim_v2(uuid,integer,uuid,integer,text,text), public.homehub_aircare_schedule_finish(uuid,integer,uuid,text) to authenticated;
commit;
