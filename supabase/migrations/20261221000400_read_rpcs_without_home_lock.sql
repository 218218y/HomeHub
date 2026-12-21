begin;

-- Every authenticated read used to authorize through require_principal, which takes
-- FOR UPDATE on the single household row. A home polls these reads several times a
-- second, so unrelated reads queued behind each other (and behind writers) until
-- PostgREST statements timed out. Reads authorize here from one MVCC snapshot instead.
-- Mutations keep their existing actor helpers and still lock the household row.
create function homehub_private.require_reader(p_home uuid,p_protocol integer,p_roles text[])
returns uuid language plpgsql stable set search_path = '' as $$
declare
    v_user uuid := auth.uid();
    v_protocol integer;
    v_role text;
begin
    select h.protocol,p.role into v_protocol,v_role
    from homehub_private.homes h join homehub_private.principals p on p.home_id=h.id
    where h.id=p_home and p.user_id=v_user and p.revoked_at is null and p.role=any(p_roles)
    limit 1;
    if v_user is null or v_role is null or (v_role='owner' and auth.jwt()->>'aal' is distinct from 'aal2') then
        raise sqlstate '42501' using message='HomeHub principal denied';
    end if;
    if p_protocol is distinct from v_protocol then
        raise sqlstate '22023' using message='HomeHub protocol mismatch';
    end if;
    return v_user;
end;
$$;

create function homehub_private.require_approved_node_reader(p_home uuid,p_protocol integer,p_denied text)
returns uuid language plpgsql stable set search_path = '' as $$
declare
    v_user uuid := homehub_private.require_reader(p_home,p_protocol,array['node']);
begin
    if not exists (select from homehub_private.nodes where home_id=p_home and principal_id=v_user
                   and approved_at is not null and revoked_at is null) then
        raise sqlstate '42501' using message=p_denied;
    end if;
    return v_user;
end;
$$;

revoke all on function homehub_private.require_reader(uuid,integer,text[]),
    homehub_private.require_approved_node_reader(uuid,integer,text)
    from public,anon,authenticated,service_role;

create or replace function public.homehub_camera_presentation_read(p_home uuid,p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_approved_node_reader(p_home,p_protocol,'HomeHub camera presentation access denied');
    return coalesce((select jsonb_object_agg(id,jsonb_build_object('alias',alias,'room',room,'revision',revision))
        from homehub_private.camera_presentation where home_id=p_home),'{}'::jsonb);
end;
$$;

create or replace function public.homehub_dreame_default_device_read(p_home uuid,p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_approved_node_reader(p_home,p_protocol,'HomeHub Dreame default robot access denied');
    return (select jsonb_build_object('device',device,'revision',revision)
        from homehub_private.dreame_default_device where home_id=p_home);
end;
$$;

create or replace function public.homehub_dreame_cleaning_defaults_read(p_home uuid,p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_approved_node_reader(p_home,p_protocol,'HomeHub Dreame default robot access denied');
    return (select coalesce(jsonb_object_agg(device,jsonb_build_object('value',value,'revision',revision)),'{}')
        from homehub_private.dreame_cleaning_defaults where home_id=p_home);
end;
$$;

create or replace function public.homehub_dreame_alias_read(p_home uuid,p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_approved_node_reader(p_home,p_protocol,'HomeHub Dreame default robot access denied');
    return coalesce((select jsonb_object_agg(device,items) from (
        select device,jsonb_object_agg(shortcut,jsonb_build_object('value',value,'revision',revision)) as items
        from homehub_private.dreame_shortcut_alias where home_id=p_home group by device
    ) as devices),'{}'::jsonb);
end;
$$;

create or replace function public.homehub_household_schedule_read(p_home uuid,p_protocol integer,p_adapter text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_approved_node_reader(p_home,p_protocol,'HomeHub Dreame default robot access denied');
    if p_adapter is null or p_adapter not in ('climate','lighting') then raise sqlstate '22023'; end if;
    return jsonb_build_object('revision',coalesce((select revision from homehub_private.definition_streams
        where home_id=p_home and adapter=p_adapter),0),'items',
        (select coalesce(jsonb_object_agg(schedule_id,homehub_private.household_schedule_row(p_home,p_adapter,schedule_id)),'{}')
         from homehub_private.household_schedule_edits where home_id=p_home and adapter=p_adapter));
end;
$$;

-- The public AirCare read is a wrapper over this v2 function, so both stay lock-free.
create or replace function public.homehub_aircare_schedule_read_v2(p_home uuid,p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_approved_node_reader(p_home,p_protocol,'HomeHub Dreame default robot access denied');
    return jsonb_build_object('serverNow',extract(epoch from clock_timestamp())*1000,
        'items',coalesce((select jsonb_object_agg(s.id,jsonb_build_object('value',s.value,'revision',s.revision,
            'last',(select jsonb_build_object('at',extract(epoch from o.admitted_at)*1000,'outcome',o.outcome)
                    from homehub_private.aircare_occurrence o where o.home_id=s.home_id and o.schedule=s.id
                    order by o.admitted_at desc limit 1))) from homehub_private.aircare_schedule s where s.home_id=p_home),'{}'::jsonb));
end;
$$;

create or replace function homehub_private.dreame_shortcuts_read(
    p_home uuid,p_protocol integer,p_device uuid,p_floor bigint,p_after bigint
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_reader(p_home,p_protocol,array['owner','node']);
    head bigint;
    items jsonb;
begin
    if exists (select from homehub_private.principals where home_id=p_home and user_id=actor and role='node')
        and not exists (select from homehub_private.nodes where home_id=p_home and principal_id=actor
            and approved_at is not null and revoked_at is null) then
        raise sqlstate '42501' using message='Dreame shortcut sync requires an approved node';
    end if;
    select coalesce((select revision from homehub_private.dreame_shortcut_streams
        where home_id=p_home and device_id=p_device and floor_id=p_floor),0) into head;
    if p_device is null or p_floor is null or p_after not between 0 and head then
        raise sqlstate '22023' using message='Invalid Dreame shortcut scope or cursor';
    end if;
    -- A record may change again between pages. Its new revision will then appear on a later page.
    select coalesce(jsonb_agg(jsonb_build_object('id',shortcut_id,'revision',revision,'value',envelope)
        order by revision),'[]'::jsonb) into items
    from (select shortcut_id,revision,envelope from homehub_private.dreame_shortcuts
        where home_id=p_home and device_id=p_device and floor_id=p_floor
            and ((p_after is null and envelope is not null) or revision>p_after)
        order by revision limit 24) page;
    return jsonb_build_object('cursor',case when p_after is null then head
        else coalesce((items->-1->>'revision')::bigint,head) end,'head',head,'items',items);
end;
$$;

commit;
