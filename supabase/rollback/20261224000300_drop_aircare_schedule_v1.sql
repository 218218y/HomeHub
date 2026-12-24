-- Returns the AirCare schedule functions that 20261224000300_drop_aircare_schedule_v1.sql removed.
-- The definitions are those of 20261221000100_aircare_schedule_settings.sql. No data changes in either direction.
begin;

create function public.homehub_aircare_schedule_read(p_home uuid,p_protocol integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare snapshot jsonb;
begin
    snapshot := public.homehub_aircare_schedule_read_v2(p_home,p_protocol);
    return jsonb_set(snapshot,'{items}',coalesce((select jsonb_object_agg(k,v) from jsonb_each(snapshot->'items') as item(k,v)
        where not coalesce(v->'value' ? 'settings',false)),'{}'::jsonb));
end;
$$;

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

create function homehub_private.aircare_claim_at(p_home uuid,u uuid,p_id uuid,p_revision integer,
    p_device text,p_model text,utc_now timestamptz) returns jsonb
language plpgsql set search_path = '' as $$
begin
    if exists(select from homehub_private.aircare_schedule where home_id=p_home and id=p_id and value ? 'settings') then return null; end if;
    return homehub_private.aircare_claim_at_base(p_home,u,p_id,p_revision,p_device,p_model,utc_now);
end;
$$;

create function public.homehub_aircare_schedule_claim(p_home uuid,p_protocol integer,p_id uuid,p_revision integer,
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

revoke all on function
    public.homehub_aircare_schedule_read(uuid,integer),
    public.homehub_aircare_schedule_mutate(uuid,integer,uuid,jsonb,integer,uuid,uuid),
    public.homehub_aircare_schedule_claim(uuid,integer,uuid,integer,text,text),
    homehub_private.aircare_claim_at(uuid,uuid,uuid,integer,text,text,timestamptz)
    from public,anon,authenticated,service_role;
grant execute on function
    public.homehub_aircare_schedule_read(uuid,integer),
    public.homehub_aircare_schedule_mutate(uuid,integer,uuid,jsonb,integer,uuid,uuid),
    public.homehub_aircare_schedule_claim(uuid,integer,uuid,integer,text,text) to authenticated;

commit;
