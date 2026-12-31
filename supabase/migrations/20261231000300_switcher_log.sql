begin;

-- What the switches did, as each computer of the home heard it. A line is added once and never changes, so a
-- computer asks only for the lines after the last one it has. Several computers may tell of the same change; the
-- application that shows them joins such lines into one. Only the newest lines are kept.
create table homehub_private.switcher_log (
    home_id uuid not null references homehub_private.homes(id) on delete cascade,
    id uuid not null,
    seq bigint generated always as identity,
    actor uuid not null,
    device text not null,
    name text not null,
    action text not null,
    result text not null,
    -- Milliseconds since 1970, by the clock of the computer that heard it.
    at bigint not null,
    cause text,
    seconds integer,
    primary key (home_id, id)
);
create unique index switcher_log_seq on homehub_private.switcher_log (home_id, seq);
alter table homehub_private.switcher_log enable row level security;
revoke all on homehub_private.switcher_log from public, anon, authenticated, service_role;

create function homehub_private.valid_switcher_event(p_event jsonb)
returns boolean language sql immutable set search_path = '' as $$
    select coalesce(case
        when jsonb_typeof(p_event) <> 'object' then false
        when p_event - array['id','device','name','action','result','at','cause','seconds'] <> '{}' then false
        when jsonb_typeof(p_event->'name') <> 'string' or jsonb_typeof(p_event->'at') <> 'number' then false
        else p_event->>'id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
            and p_event->>'device' ~ '^[0-9a-f]{24}$'
            and char_length(p_event->>'name') between 1 and 100
            and p_event->>'action' ~ '^[a-z_]{2,32}$'
            and p_event->>'result' in ('observed','verified','unverified','failed')
            and p_event->>'at' ~ '^[1-9][0-9]{12}$'
            and (p_event->>'cause' is null or p_event->>'cause' ~ '^[a-z_]{2,32}$')
            and (p_event->>'seconds' is null or p_event->>'seconds' ~ '^[0-9]{1,8}$')
        end, false);
$$;

-- One question does both: it adds the lines of this computer and answers every line after p_after.
create function public.homehub_switcher_log_sync(p_home uuid, p_protocol integer, p_after bigint, p_events jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid := homehub_private.dreame_default_device_actor(p_home, p_protocol);
begin
    if p_after is null or p_after < 0 or jsonb_typeof(p_events) is distinct from 'array' then
        raise sqlstate '22023' using message = 'Invalid Switcher log request';
    end if;
    if jsonb_array_length(p_events) > 200
        or exists (select from jsonb_array_elements(p_events) event where not homehub_private.valid_switcher_event(event)) then
        raise sqlstate '22023' using message = 'Invalid Switcher log lines';
    end if;
    if jsonb_array_length(p_events) > 0 then
        -- Lines become visible in the order of their numbers, so nobody can pass over one that is still being added.
        perform from homehub_private.homes where id = p_home for update;
        v_user := homehub_private.dreame_default_device_actor(p_home, p_protocol);
        -- A computer whose clock runs ahead keeps its lines until their time has come.
        insert into homehub_private.switcher_log(home_id, id, actor, device, name, action, result, at, cause, seconds)
        select p_home, event.id, v_user, event.device, event.name, event.action, event.result, event.at, event.cause, event.seconds
        from jsonb_to_recordset(p_events)
            as event(id uuid, device text, name text, action text, result text, at bigint, cause text, seconds integer)
        where event.at <= extract(epoch from clock_timestamp() + interval '10 minutes') * 1000
        order by event.at
        on conflict (home_id, id) do nothing;
        delete from homehub_private.switcher_log where home_id = p_home and id in (
            select id from homehub_private.switcher_log where home_id = p_home order by at desc, id offset 1000);
    end if;
    return (select jsonb_build_object(
        'cursor', greatest(p_after, coalesce(max(log.seq), 0)),
        'rows', coalesce(jsonb_agg(jsonb_build_object('id', log.id, 'device', log.device, 'name', log.name,
            'action', log.action, 'result', log.result, 'at', log.at, 'cause', log.cause, 'seconds', log.seconds,
            'computer', log.actor, 'place', case when log.actor = v_user then 'this'
                when exists (select from homehub_private.dreame_executor_priority priority
                    join homehub_private.nodes node on node.home_id = priority.home_id and node.node_id = priority.node_id
                    where priority.home_id = p_home and priority.position = 1 and node.principal_id = log.actor) then 'home'
                else 'other' end) order by log.seq), '[]'))
        from homehub_private.switcher_log log where log.home_id = p_home and log.seq > p_after);
end;
$$;

-- No bell: a log may be some minutes late, and every computer asks "what changed" every few minutes anyway.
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
                  from homehub_private.camera_presentation where home_id=p_home)
            ||':'||(select md5(coalesce(string_agg(id||':'||revision::text,',' order by id),''))
                    from homehub_private.camera_angles where home_id=p_home),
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
        'switcher-log',(select coalesce(max(seq),0) from homehub_private.switcher_log where home_id=p_home)::text,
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

revoke all on function homehub_private.valid_switcher_event(jsonb),
    public.homehub_switcher_log_sync(uuid, integer, bigint, jsonb)
    from public, anon, authenticated, service_role;
grant execute on function public.homehub_switcher_log_sync(uuid, integer, bigint, jsonb) to authenticated;

commit;
