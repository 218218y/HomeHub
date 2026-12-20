begin;

create table homehub_private.dreame_cleaning_defaults (
    home_id uuid not null references homehub_private.homes(id) on delete cascade,
    device uuid not null,
    value jsonb not null,
    revision integer not null check (revision > 0),
    actor uuid not null,
    mutation uuid not null,
    primary key (home_id, device)
);
alter table homehub_private.dreame_cleaning_defaults enable row level security;
revoke all on homehub_private.dreame_cleaning_defaults from public, anon, authenticated, service_role;

create function public.homehub_dreame_cleaning_defaults_read(p_home uuid, p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.dreame_default_device_actor(p_home, p_protocol);
    return (select coalesce(jsonb_object_agg(device, jsonb_build_object('value', value, 'revision', revision)), '{}')
        from homehub_private.dreame_cleaning_defaults where home_id = p_home);
end;
$$;

create function public.homehub_dreame_cleaning_defaults_mutate(p_home uuid, p_protocol integer, p_device uuid,
    p_value jsonb, p_expected integer, p_mutation uuid, p_previous uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid;
    v_row homehub_private.dreame_cleaning_defaults%rowtype;
    v_conflict boolean;
begin
    perform homehub_private.dreame_default_device_actor(p_home, p_protocol);
    if p_device is null or p_expected is null or p_expected < 0 or p_mutation is null or p_value is null or
        jsonb_typeof(p_value) <> 'object' then
        raise sqlstate '22023' using message = 'Invalid Dreame cleaning defaults';
    end if;
    if p_value - array['mode', 'passes', 'sweepPasses', 'mopPasses', 'separate'] <> '{}' or
        not (p_value ?& array['mode', 'passes', 'sweepPasses', 'mopPasses', 'separate']) or
        not (p_value->'mode' in ('null', '"sweep"', '"mop"', '"both"', '"sweepThenMop"')) or
        not (p_value->'passes' in ('1', '2', '3') and p_value->'sweepPasses' in ('1', '2', '3') and p_value->'mopPasses' in ('1', '2', '3')) or
        jsonb_typeof(p_value->'separate') <> 'boolean' then
        raise sqlstate '22023' using message = 'Invalid Dreame cleaning defaults';
    end if;
    perform from homehub_private.homes where id = p_home for update;
    v_user := homehub_private.dreame_default_device_actor(p_home, p_protocol);
    select * into v_row from homehub_private.dreame_cleaning_defaults where home_id = p_home and device = p_device;
    if v_row.mutation = p_mutation and v_row.actor = v_user then
        v_conflict := v_row.value is distinct from p_value;
    elsif coalesce(v_row.revision, 0) = p_expected or (v_row.actor = v_user and v_row.mutation = p_previous) then
        if v_row.device is null and (select count(*) from homehub_private.dreame_cleaning_defaults where home_id = p_home) >= 32 then
            raise sqlstate '22023' using message = 'Too many Dreame devices';
        end if;
        insert into homehub_private.dreame_cleaning_defaults(home_id, device, value, revision, actor, mutation)
        values (p_home, p_device, p_value, coalesce(v_row.revision, 0) + 1, v_user, p_mutation)
        on conflict (home_id, device) do update set value = excluded.value, revision = excluded.revision,
            actor = excluded.actor, mutation = excluded.mutation
        returning * into v_row;
        v_conflict := false;
    else
        v_conflict := true;
    end if;
    return jsonb_build_object('conflict', v_conflict, 'row', case when v_row.device is not null then
        jsonb_build_object('value', v_row.value, 'revision', v_row.revision) end);
end;
$$;

revoke all on function public.homehub_dreame_cleaning_defaults_read(uuid, integer),
    public.homehub_dreame_cleaning_defaults_mutate(uuid, integer, uuid, jsonb, integer, uuid, uuid)
from public, anon, authenticated, service_role;
grant execute on function public.homehub_dreame_cleaning_defaults_read(uuid, integer),
    public.homehub_dreame_cleaning_defaults_mutate(uuid, integer, uuid, jsonb, integer, uuid, uuid)
to authenticated;

commit;
