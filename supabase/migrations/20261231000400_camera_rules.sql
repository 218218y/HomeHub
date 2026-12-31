begin;

create table homehub_private.camera_rules (
    home_id uuid not null references homehub_private.homes(id) on delete cascade,
    id text not null check (id ~ '^[0-9a-f]{24}$'),
    rules jsonb not null,
    revision integer not null check (revision > 0),
    actor uuid not null,
    mutation uuid not null,
    primary key (home_id, id)
);
alter table homehub_private.camera_rules enable row level security;
revoke all on homehub_private.camera_rules from public, anon, authenticated, service_role;

create function homehub_private.valid_camera_rules(p_rules jsonb)
returns boolean language sql immutable set search_path = '' as $$
    select coalesce(case when jsonb_typeof(p_rules) <> 'array' then false
      when jsonb_array_length(p_rules) > 12 then false
      else (select count(distinct item->>'time') = count(*) and coalesce(bool_and(coalesce(
        jsonb_typeof(item)='object' and item - array['time','days','setting','on']='{}'
        and item->>'time' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
        and jsonb_typeof(item->'days')='number' and item->>'days' ~ '^([1-9]|[1-9][0-9]|1[01][0-9]|12[0-7])$'
        and item->>'setting' in ('humanTracking','motionTracking') and jsonb_typeof(item->'on')='boolean',
        false)),true) from jsonb_array_elements(p_rules) item) end,false);
$$;
create function public.homehub_camera_rules_read(p_home uuid, p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.dreame_default_device_actor(p_home, p_protocol);
    return (select coalesce(jsonb_object_agg(id, jsonb_build_object('rules', rules, 'revision', revision)), '{}')
        from homehub_private.camera_rules where home_id = p_home);
end;
$$;

create function public.homehub_camera_rules_mutate(p_home uuid, p_protocol integer, p_id text,
    p_rules jsonb, p_expected integer, p_mutation uuid, p_previous uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid;
    v_row homehub_private.camera_rules%rowtype;
    v_conflict boolean;
begin
    perform homehub_private.dreame_default_device_actor(p_home, p_protocol);
    if p_id is null or p_id !~ '^[0-9a-f]{24}$' or p_expected is null or p_expected < 0
        or p_mutation is null or not homehub_private.valid_camera_rules(p_rules) then
        raise sqlstate '22023' using message = 'Invalid camera rules';
    end if;
    perform from homehub_private.homes where id = p_home for update;
    v_user := homehub_private.dreame_default_device_actor(p_home, p_protocol);
    select * into v_row from homehub_private.camera_rules where home_id = p_home and id = p_id;
    if v_row.mutation = p_mutation and v_row.actor = v_user then
        v_conflict := v_row.rules is distinct from p_rules;
    elsif coalesce(v_row.revision, 0) = p_expected or (v_row.actor = v_user and v_row.mutation = p_previous) then
        if v_row.id is null and (select count(*) from homehub_private.camera_rules where home_id = p_home) >= 64 then
            raise sqlstate '22023' using message = 'Too many cameras';
        end if;
        insert into homehub_private.camera_rules(home_id, id, rules, revision, actor, mutation)
        values (p_home, p_id, p_rules, coalesce(v_row.revision, 0) + 1, v_user, p_mutation)
        on conflict (home_id, id) do update set rules = excluded.rules, revision = excluded.revision,
            actor = excluded.actor, mutation = excluded.mutation
        returning * into v_row;
        v_conflict := false;
    else
        v_conflict := true;
    end if;
    return jsonb_build_object('conflict', v_conflict, 'row', case when v_row.id is not null then
        jsonb_build_object('rules', v_row.rules, 'revision', v_row.revision) end);
end;
$$;

create trigger bell_camera_rules after insert or update or delete on homehub_private.camera_rules for each row execute function homehub_private.bell_changed('camera');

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
                    from homehub_private.camera_angles where home_id=p_home)
            ||':'||(select md5(coalesce(string_agg(id||':'||revision::text,',' order by id),'')) from homehub_private.camera_rules where home_id=p_home),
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

revoke all on function homehub_private.valid_camera_rules(jsonb),
    public.homehub_camera_rules_read(uuid, integer),
    public.homehub_camera_rules_mutate(uuid, integer, text, jsonb, integer, uuid, uuid)
    from public, anon, authenticated, service_role;
grant execute on function public.homehub_camera_rules_read(uuid, integer),
    public.homehub_camera_rules_mutate(uuid, integer, text, jsonb, integer, uuid, uuid) to authenticated;

create table homehub_private.camera_rule_runs (
    home_id uuid not null references homehub_private.homes(id) on delete cascade,
    id text not null, minute timestamp not null, actor uuid not null, revision integer not null,
    permit uuid unique not null default gen_random_uuid(), claimed timestamptz not null default clock_timestamp(),
    outcome text not null default 'unknown', primary key(home_id,id,minute)
);
alter table homehub_private.camera_rule_runs enable row level security;
revoke all on homehub_private.camera_rule_runs from public, anon, authenticated, service_role;

create function public.homehub_camera_rule_claim(p_home uuid,p_protocol integer,p_id text,p_revision integer,p_rule jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
    actor_id uuid;
    wall timestamp;
    ticket uuid;
begin
    perform homehub_private.dreame_default_device_actor(p_home,p_protocol);
    perform from homehub_private.homes where id=p_home for update;
    actor_id := homehub_private.dreame_default_device_actor(p_home,p_protocol);
    wall := clock_timestamp() at time zone 'Asia/Jerusalem';
    if extract(second from wall)>=45 or not exists(
        select 1 from homehub_private.camera_rules r cross join lateral jsonb_array_elements(r.rules) item
        where home_id=p_home and id=p_id and revision=p_revision and item=p_rule
        and item->>'time'=to_char(wall,'HH24:MI')
        and ((item->>'days')::integer & (1<<extract(dow from wall)::integer))<>0
    ) then return null; end if;
    insert into homehub_private.camera_rule_runs(home_id,id,minute,actor,revision)
        values(p_home,p_id,date_trunc('minute',wall),actor_id,p_revision)
        on conflict do nothing returning permit into ticket;
    return ticket;
end;
$$;

create function public.homehub_camera_rule_finish(p_home uuid,p_protocol integer,p_permit uuid,p_outcome text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare actor_id uuid;
begin
    actor_id := homehub_private.dreame_default_device_actor(p_home,p_protocol);
    update homehub_private.camera_rule_runs set outcome=p_outcome
        where home_id=p_home and permit=p_permit and actor=actor_id and outcome='unknown'
        and p_outcome in ('verified','unchanged','expired','unconfirmed') and claimed>clock_timestamp()-interval '2 minutes';
    return found;
end;
$$;
revoke all on function public.homehub_camera_rule_claim(uuid,integer,text,integer,jsonb),
    public.homehub_camera_rule_finish(uuid,integer,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.homehub_camera_rule_claim(uuid,integer,text,integer,jsonb),
    public.homehub_camera_rule_finish(uuid,integer,uuid,text) to authenticated;
commit;
