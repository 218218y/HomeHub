begin;

create table homehub_private.camera_presentation (
    home_id uuid not null references homehub_private.homes(id) on delete cascade,
    id text not null check (id ~ '^(device-)?[0-9a-f]{24}$'),
    alias text not null check (length(alias) <= 80 and alias !~ '[[:cntrl:]]'),
    room text not null check (length(room) <= 80 and room !~ '[[:cntrl:]]'),
    revision integer not null check (revision > 0),
    actor uuid not null,
    mutation uuid not null,
    primary key (home_id, id)
);
alter table homehub_private.camera_presentation enable row level security;
revoke all on homehub_private.camera_presentation from public, anon, authenticated, service_role;

create function homehub_private.camera_presentation_actor(p_home uuid, p_protocol integer)
returns uuid language plpgsql set search_path = '' as $$
declare
    v_user uuid := homehub_private.require_principal(p_home, p_protocol, array['node']);
begin
    if not exists (select from homehub_private.nodes where home_id = p_home and principal_id = v_user
                   and approved_at is not null and revoked_at is null) then
        raise sqlstate '42501' using message = 'HomeHub camera presentation access denied';
    end if;
    return v_user;
end;
$$;

create function public.homehub_camera_presentation_read(p_home uuid, p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.camera_presentation_actor(p_home, p_protocol);
    return coalesce((select jsonb_object_agg(id, jsonb_build_object('alias', alias, 'room', room, 'revision', revision))
        from homehub_private.camera_presentation where home_id = p_home), '{}'::jsonb);
end;
$$;

create function public.homehub_camera_presentation_mutate(p_home uuid, p_protocol integer, p_id text,
    p_alias text, p_room text, p_expected integer, p_mutation uuid, p_previous uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid;
    v_row homehub_private.camera_presentation%rowtype;
    v_conflict boolean;
begin
    v_user := homehub_private.camera_presentation_actor(p_home, p_protocol);
    -- Serialize initial import, the per-home limit and revisions, including absent rows.
    perform from homehub_private.homes where id = p_home for update;
    v_user := homehub_private.camera_presentation_actor(p_home, p_protocol);
    if p_id is null or p_id !~ '^(device-)?[0-9a-f]{24}$' or p_expected is null or p_expected < 0
        or p_mutation is null or p_alias is null or length(p_alias) > 80 or p_alias ~ '[[:cntrl:]]'
        or p_room is null or length(p_room) > 80 or p_room ~ '[[:cntrl:]]' then
        raise sqlstate '22023' using message = 'Invalid camera presentation change';
    end if;

    select * into v_row from homehub_private.camera_presentation where home_id = p_home and id = p_id;
    if v_row.mutation = p_mutation and v_row.actor = v_user then
        v_conflict := row(v_row.alias, v_row.room) is distinct from row(p_alias, p_room);
    elsif coalesce(v_row.revision, 0) = p_expected or
        (v_row.actor = v_user and v_row.mutation = p_previous) then
        if v_row.id is null and (select count(*) from homehub_private.camera_presentation where home_id = p_home) >= 512 then
            raise sqlstate '22023' using message = 'HomeHub camera presentation limit reached';
        end if;
        insert into homehub_private.camera_presentation(home_id, id, alias, room, revision, actor, mutation)
        values (p_home, p_id, p_alias, p_room, coalesce(v_row.revision, 0) + 1, v_user, p_mutation)
        on conflict (home_id, id) do update set alias = excluded.alias, room = excluded.room,
            revision = excluded.revision, actor = excluded.actor, mutation = excluded.mutation
        returning * into v_row;
        v_conflict := false;
    else
        v_conflict := true;
    end if;
    return jsonb_build_object('conflict', v_conflict, 'row', case when v_row.id is not null then
        jsonb_build_object('alias', v_row.alias, 'room', v_row.room, 'revision', v_row.revision) end);
end;
$$;

revoke all on function homehub_private.camera_presentation_actor(uuid, integer),
    public.homehub_camera_presentation_read(uuid, integer),
    public.homehub_camera_presentation_mutate(uuid, integer, text, text, text, integer, uuid, uuid)
from public, anon, authenticated, service_role;
grant execute on function public.homehub_camera_presentation_read(uuid, integer),
    public.homehub_camera_presentation_mutate(uuid, integer, text, text, text, integer, uuid, uuid)
to authenticated;

commit;
