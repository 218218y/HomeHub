begin;

-- The timer of each air conditioner, the time it always gets after it is turned on, and the lengths
-- that the page offers. A row is one of them: 'timer:<mac>', 'auto-off:<mac>' or 'shortcuts'. A
-- value that was cleared stays as a row without a value, so an old copy cannot bring it back.
create table homehub_private.climate_timers (
    home_id uuid not null references homehub_private.homes(id) on delete cascade,
    key text not null check (key ~ '^(shortcuts|(timer|auto-off):[0-9a-f]{12})$'),
    value jsonb,
    revision integer not null check (revision > 0),
    actor uuid not null,
    mutation uuid not null,
    primary key (home_id, key)
);
alter table homehub_private.climate_timers enable row level security;
revoke all on homehub_private.climate_timers from public, anon, authenticated, service_role;

create function homehub_private.climate_minutes(p_value jsonb)
returns boolean language sql immutable set search_path = '' as $$
    select jsonb_typeof(p_value) = 'number' and (p_value #>> '{}') ~ '^[1-9][0-9]{0,3}$' and (p_value #>> '{}')::integer <= 1440;
$$;

create function homehub_private.valid_climate_timer(p_key text, p_value jsonb)
returns boolean language sql immutable set search_path = '' as $$
    select coalesce(case
        when jsonb_typeof(p_value) <> 'object' then false
        when p_key like 'timer:%' then p_value - array['offAt','canceled'] = '{}' and jsonb_typeof(p_value->'canceled') = 'boolean'
            and (p_value->'offAt' = 'null' or jsonb_typeof(p_value->'offAt') = 'number' and (p_value->>'offAt') ~ '^[1-9][0-9]{9}$')
        when p_key like 'auto-off:%' then p_value - 'minutes' = '{}' and homehub_private.climate_minutes(p_value->'minutes')
        when p_key = 'shortcuts' and jsonb_typeof(p_value->'minutes') = 'array' then p_value - 'minutes' = '{}'
            and jsonb_array_length(p_value->'minutes') <= 8
            and (select coalesce(bool_and(homehub_private.climate_minutes(item)), true) from jsonb_array_elements(p_value->'minutes') item)
        else false end, false);
$$;

create function public.homehub_climate_timers_read(p_home uuid, p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.dreame_default_device_actor(p_home, p_protocol);
    return (select coalesce(jsonb_object_agg(key, jsonb_build_object('value', value, 'revision', revision)), '{}')
        from homehub_private.climate_timers where home_id = p_home);
end;
$$;

create function public.homehub_climate_timers_mutate(p_home uuid, p_protocol integer, p_key text,
    p_value jsonb, p_expected integer, p_mutation uuid, p_previous uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid;
    v_row homehub_private.climate_timers%rowtype;
    v_conflict boolean;
begin
    perform homehub_private.dreame_default_device_actor(p_home, p_protocol);
    p_value := nullif(p_value, 'null'::jsonb);
    if p_key is null or p_key !~ '^(shortcuts|(timer|auto-off):[0-9a-f]{12})$' or p_expected is null or p_expected < 0
        or p_mutation is null or p_value is not null and not homehub_private.valid_climate_timer(p_key, p_value) then
        raise sqlstate '22023' using message = 'Invalid climate timer';
    end if;
    perform from homehub_private.homes where id = p_home for update;
    v_user := homehub_private.dreame_default_device_actor(p_home, p_protocol);
    select * into v_row from homehub_private.climate_timers where home_id = p_home and key = p_key;
    if v_row.mutation = p_mutation and v_row.actor = v_user then
        v_conflict := v_row.value is distinct from p_value;
    elsif coalesce(v_row.revision, 0) = p_expected or (v_row.actor = v_user and v_row.mutation = p_previous) then
        if v_row.key is null and (select count(*) from homehub_private.climate_timers where home_id = p_home) >= 401 then
            raise sqlstate '22023' using message = 'Too many climate timers';
        end if;
        insert into homehub_private.climate_timers(home_id, key, value, revision, actor, mutation)
        values (p_home, p_key, p_value, coalesce(v_row.revision, 0) + 1, v_user, p_mutation)
        on conflict (home_id, key) do update set value = excluded.value, revision = excluded.revision,
            actor = excluded.actor, mutation = excluded.mutation
        returning * into v_row;
        v_conflict := false;
    else
        v_conflict := true;
    end if;
    return jsonb_build_object('conflict', v_conflict, 'row', case when v_row.key is not null then
        jsonb_build_object('value', v_row.value, 'revision', v_row.revision) end);
end;
$$;

create trigger bell_climate_timers after insert or update or delete on homehub_private.climate_timers
    for each row execute function homehub_private.bell_changed('climate-timers');

-- The place of a computer among those that may carry out something shared: 0 goes first. It is the
-- order that the owner already chose for the robot. Computers outside the order go last, and
-- without an order nobody waits. It decides only who tries first, never who may. The answer to "what
-- changed" carries it, and that answer now also tells when another computer became ready for the robot.
create function homehub_private.executor_rank(p_home uuid, p_node uuid)
returns integer language sql stable security definer set search_path = '' as $$
    select coalesce(
        (select min(position) - 1 from homehub_private.dreame_executor_priority where home_id = p_home and node_id = p_node),
        (select max(position) from homehub_private.dreame_executor_priority where home_id = p_home),
        0)::integer;
$$;

create or replace function homehub_private.sync_heads(p_home uuid,p_protocol integer,p_node uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
    actor uuid := auth.uid();
    approved timestamptz;
    version integer;
    catalog bigint;
begin
    select n.approved_at,h.protocol,h.catalog_head into approved,version,catalog
    from homehub_private.homes h
    join homehub_private.principals p on p.home_id=h.id
    join homehub_private.nodes n on n.home_id=h.id and n.principal_id=p.user_id
    where h.id=p_home and p.user_id=actor and p.role='node' and p.revoked_at is null
        and n.node_id=p_node and n.revoked_at is null;
    if not found then raise sqlstate '42501' using message='HomeHub node denied'; end if;
    if p_protocol is distinct from version then raise sqlstate '22023' using message='HomeHub protocol mismatch'; end if;
    if approved is null then return jsonb_build_object('state','pending'); end if;
    return jsonb_build_object('state','approved','rank',homehub_private.executor_rank(p_home,p_node),'heads',jsonb_build_object(
        'catalog',catalog::text,
        'climate',coalesce((select revision from homehub_private.definition_streams where home_id=p_home and adapter='climate'),0)::text
            ||':'||(select md5(coalesce(string_agg(schedule_id::text||':'||revision::text,',' order by schedule_id),''))
                    from homehub_private.household_schedule_edits where home_id=p_home and adapter='climate'),
        'lighting',coalesce((select revision from homehub_private.definition_streams where home_id=p_home and adapter='lighting'),0)::text
            ||':'||(select md5(coalesce(string_agg(schedule_id::text||':'||revision::text,',' order by schedule_id),''))
                    from homehub_private.household_schedule_edits where home_id=p_home and adapter='lighting'),
        'camera',(select md5(coalesce(string_agg(id||':'||revision::text,',' order by id),''))
                  from homehub_private.camera_presentation where home_id=p_home),
        'dreame-default',(select md5(coalesce(string_agg(coalesce(device::text,'')||':'||revision::text,',' order by home_id),''))
                          from homehub_private.dreame_default_device where home_id=p_home),
        'dreame-cleaning',(select md5(coalesce(string_agg(device::text||':'||revision::text,',' order by device),''))
                           from homehub_private.dreame_cleaning_defaults where home_id=p_home),
        'dreame-alias',(select md5(coalesce(string_agg(device::text||':'||shortcut::text||':'||revision::text,',' order by device,shortcut),''))
                        from homehub_private.dreame_shortcut_alias where home_id=p_home),
        'dreame-shortcuts',(select md5(coalesce(string_agg(device_id::text||':'||floor_id::text||':'||revision::text,',' order by device_id,floor_id),''))
                            from homehub_private.dreame_shortcut_streams where home_id=p_home),
        'climate-timers',(select md5(coalesce(string_agg(key||':'||revision::text,',' order by key),''))
                          from homehub_private.climate_timers where home_id=p_home),
        'aircare',(select md5(coalesce(string_agg(id::text||':'||revision::text,',' order by id),''))
                   from homehub_private.aircare_schedule where home_id=p_home)
            ||':'||(select md5(coalesce(string_agg(schedule::text||':'||admitted_at::text||':'||outcome,',' order by schedule),''))
                    from (select distinct on (schedule) schedule,admitted_at,outcome from homehub_private.aircare_occurrence
                          where home_id=p_home order by schedule,admitted_at desc) latest),
        'dreame-run',md5(
            coalesce((select string_agg(r.run_id::text||':'||r.state||':'||r.epoch::text||':'||r.stage::text||':'||
                          coalesce(r.permit::text,'')||':'||r.control_revision::text||':'||r.control_paused::text||':'||r.version::text,
                          ',' order by r.created_at,r.run_id)
                      from (select * from homehub_private.dreame_lan_runs where home_id=p_home order by created_at desc limit 4) r),'')
            ||'|'||coalesce((select string_agg(device_id::text||':'||node_id::text||':'||request::text,',' order by device_id)
                             from homehub_private.dreame_manual_control where home_id=p_home),'')
            ||'|'||coalesce((select string_agg(request::text||':'||state,',' order by request)
                             from homehub_private.dreame_running_control where home_id=p_home),'')
            ||'|'||coalesce((select string_agg(device_id::text||':'||node_id::text||':'||request::text,',' order by device_id)
                             from homehub_private.dreame_local_authority where home_id=p_home),'')
            ||'|'||coalesce((select string_agg(device_id::text||':'||node_id::text||':'||can_execute::text,',' order by device_id,node_id)
                             from homehub_private.dreame_history_nodes where home_id=p_home),'')
            ||'|'||coalesce((select string_agg(concat_ws(':',device_id,node_id,generation,regular_rooms,extended_plans,stop_dispatch_v2,
                                 map_hold_v1,shortcut_v2,regular_area_v1),',' order by device_id,node_id)
                             from homehub_private.dreame_executor_readiness where home_id=p_home),''))));
end;
$$;

revoke all on function homehub_private.climate_minutes(jsonb),
    homehub_private.valid_climate_timer(text, jsonb),
    homehub_private.executor_rank(uuid, uuid),
    public.homehub_climate_timers_read(uuid, integer),
    public.homehub_climate_timers_mutate(uuid, integer, text, jsonb, integer, uuid, uuid)
    from public, anon, authenticated, service_role;
grant execute on function public.homehub_climate_timers_read(uuid, integer),
    public.homehub_climate_timers_mutate(uuid, integer, text, jsonb, integer, uuid, uuid) to authenticated;

commit;
