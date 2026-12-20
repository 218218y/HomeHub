begin;

create table homehub_private.dreame_shortcut_alias (
    home_id uuid not null references homehub_private.homes(id) on delete cascade,
    device uuid not null,
    shortcut bigint not null check (shortcut between 1 and 4294967295),
    value jsonb,
    revision integer not null check (revision > 0),
    actor uuid not null,
    mutation uuid not null,
    primary key (home_id, device, shortcut)
);
alter table homehub_private.dreame_shortcut_alias enable row level security;
revoke all on homehub_private.dreame_shortcut_alias from public, anon, authenticated, service_role;

create function homehub_private.valid_dreame_alias(p_shortcut bigint, p_value jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
    v_marks jsonb;
begin
    if p_value is null then return true; end if;
    if jsonb_typeof(p_value) <> 'object' or p_value - array['id','name','alias','marks'] <> '{}'::jsonb
       or jsonb_typeof(p_value->'id') is distinct from 'number'
       or p_value->'id' <> to_jsonb(p_shortcut)
       or jsonb_typeof(p_value->'name') is distinct from 'string'
       or length(p_value->>'name') not between 1 and 200
       or jsonb_typeof(p_value->'alias') is distinct from 'string'
       or length(p_value->>'alias') > 40 or p_value->>'alias' ~ '[[:cntrl:]]'
       or btrim(p_value->>'alias') <> p_value->>'alias' then return false; end if;
    v_marks := coalesce(p_value->'marks', '[]'::jsonb);
    if jsonb_typeof(v_marks) <> 'array' then return false; end if;
    if jsonb_array_length(v_marks) > 4 or (p_value->>'alias' = '' and jsonb_array_length(v_marks) = 0) then return false; end if;
    return not exists (
        select from jsonb_array_elements(v_marks) as m
        where jsonb_typeof(m) <> 'object' or m - array['mode','passes'] <> '{}'::jsonb
            or not coalesce(m->>'mode' in ('sweep','mop','both','sweepThenMop'), false)
            or not coalesce(m->'passes' in ('1'::jsonb,'2'::jsonb,'3'::jsonb), false)
    ) and (select count(distinct m->>'mode') = count(*) from jsonb_array_elements(v_marks) as m);
end;
$$;

create function public.homehub_dreame_alias_read(p_home uuid, p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.dreame_default_device_actor(p_home, p_protocol);
    return coalesce((select jsonb_object_agg(device, items) from (
        select device, jsonb_object_agg(shortcut, jsonb_build_object('value', value, 'revision', revision)) as items
        from homehub_private.dreame_shortcut_alias where home_id = p_home group by device
    ) as devices), '{}'::jsonb);
end;
$$;

create function public.homehub_dreame_alias_mutate(p_home uuid, p_protocol integer, p_device uuid, p_shortcut bigint,
    p_value jsonb, p_expected integer, p_mutation uuid, p_previous uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid;
    v_row homehub_private.dreame_shortcut_alias%rowtype;
    v_conflict boolean;
begin
    v_user := homehub_private.dreame_default_device_actor(p_home, p_protocol);
    perform from homehub_private.homes where id = p_home for update;
    v_user := homehub_private.dreame_default_device_actor(p_home, p_protocol);
    if p_device is null or p_shortcut is null or p_shortcut not between 1 and 4294967295
       or p_expected is null or p_expected < 0 or p_mutation is null
       or not homehub_private.valid_dreame_alias(p_shortcut, p_value) then
        raise sqlstate '22023' using message = 'Invalid Dreame shortcut alias change';
    end if;
    select * into v_row from homehub_private.dreame_shortcut_alias
      where home_id = p_home and device = p_device and shortcut = p_shortcut;
    if v_row.mutation = p_mutation and v_row.actor = v_user then
        v_conflict := v_row.value is distinct from p_value;
    elsif coalesce(v_row.revision, 0) = p_expected or (v_row.actor = v_user and v_row.mutation = p_previous) then
        if v_row.device is null and (select count(*) from homehub_private.dreame_shortcut_alias where home_id = p_home) >= 2048 then
            raise sqlstate '22023' using message = 'HomeHub Dreame alias limit reached';
        end if;
        if p_value is not null and v_row.value is null and
            (select count(*) from homehub_private.dreame_shortcut_alias
             where home_id = p_home and device = p_device and value is not null) >= 128 then
            raise sqlstate '22023' using message = 'HomeHub Dreame robot alias limit reached';
        end if;
        insert into homehub_private.dreame_shortcut_alias(home_id, device, shortcut, value, revision, actor, mutation)
        values (p_home, p_device, p_shortcut, p_value, coalesce(v_row.revision, 0) + 1, v_user, p_mutation)
        on conflict (home_id, device, shortcut) do update set value = excluded.value, revision = excluded.revision,
            actor = excluded.actor, mutation = excluded.mutation returning * into v_row;
        v_conflict := false;
    else
        v_conflict := true;
    end if;
    return jsonb_build_object('conflict', v_conflict, 'row', case when v_row.device is not null then
        jsonb_build_object('value', v_row.value, 'revision', v_row.revision) end);
end;
$$;

revoke all on function homehub_private.valid_dreame_alias(bigint,jsonb),
    public.homehub_dreame_alias_read(uuid,integer),
    public.homehub_dreame_alias_mutate(uuid,integer,uuid,bigint,jsonb,integer,uuid,uuid)
from public, anon, authenticated, service_role;
grant execute on function public.homehub_dreame_alias_read(uuid,integer),
    public.homehub_dreame_alias_mutate(uuid,integer,uuid,bigint,jsonb,integer,uuid,uuid)
to authenticated;

commit;
