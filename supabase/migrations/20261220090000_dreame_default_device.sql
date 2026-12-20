begin;

-- The robot a browser opens when neither its tab nor the browser chose one.
-- A display preference shared by the home's computers: it selects nothing on
-- a robot, and device is null when the home has no default.
create table homehub_private.dreame_default_device (
    home_id uuid primary key references homehub_private.homes(id) on delete cascade,
    device uuid,
    revision integer not null check (revision > 0),
    actor uuid not null,
    mutation uuid not null
);
alter table homehub_private.dreame_default_device enable row level security;
revoke all on homehub_private.dreame_default_device from public, anon, authenticated, service_role;

create function homehub_private.dreame_default_device_actor(p_home uuid, p_protocol integer)
returns uuid language plpgsql set search_path = '' as $$
declare
    v_user uuid := homehub_private.require_principal(p_home, p_protocol, array['node']);
begin
    if not exists (select from homehub_private.nodes where home_id = p_home and principal_id = v_user
                   and approved_at is not null and revoked_at is null) then
        raise sqlstate '42501' using message = 'HomeHub Dreame default robot access denied';
    end if;
    return v_user;
end;
$$;

create function public.homehub_dreame_default_device_read(p_home uuid, p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.dreame_default_device_actor(p_home, p_protocol);
    return (select jsonb_build_object('device', device, 'revision', revision)
        from homehub_private.dreame_default_device where home_id = p_home);
end;
$$;

create function public.homehub_dreame_default_device_mutate(p_home uuid, p_protocol integer, p_device uuid,
    p_expected integer, p_mutation uuid, p_previous uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid;
    v_row homehub_private.dreame_default_device%rowtype;
    v_conflict boolean;
begin
    v_user := homehub_private.dreame_default_device_actor(p_home, p_protocol);
    -- Serialize revisions, including the first one, under the home row.
    perform from homehub_private.homes where id = p_home for update;
    v_user := homehub_private.dreame_default_device_actor(p_home, p_protocol);
    if p_expected is null or p_expected < 0 or p_mutation is null then
        raise sqlstate '22023' using message = 'Invalid Dreame default robot change';
    end if;

    select * into v_row from homehub_private.dreame_default_device where home_id = p_home;
    if v_row.mutation = p_mutation and v_row.actor = v_user then
        v_conflict := v_row.device is distinct from p_device;
    elsif coalesce(v_row.revision, 0) = p_expected or
        (v_row.actor = v_user and v_row.mutation = p_previous) then
        insert into homehub_private.dreame_default_device(home_id, device, revision, actor, mutation)
        values (p_home, p_device, coalesce(v_row.revision, 0) + 1, v_user, p_mutation)
        on conflict (home_id) do update set device = excluded.device, revision = excluded.revision,
            actor = excluded.actor, mutation = excluded.mutation
        returning * into v_row;
        v_conflict := false;
    else
        v_conflict := true;
    end if;
    return jsonb_build_object('conflict', v_conflict, 'row', case when v_row.home_id is not null then
        jsonb_build_object('device', v_row.device, 'revision', v_row.revision) end);
end;
$$;

revoke all on function homehub_private.dreame_default_device_actor(uuid, integer),
    public.homehub_dreame_default_device_read(uuid, integer),
    public.homehub_dreame_default_device_mutate(uuid, integer, uuid, integer, uuid, uuid)
from public, anon, authenticated, service_role;
grant execute on function public.homehub_dreame_default_device_read(uuid, integer),
    public.homehub_dreame_default_device_mutate(uuid, integer, uuid, integer, uuid, uuid)
to authenticated;

commit;
