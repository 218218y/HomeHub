begin;

-- Rules of the home: when, only if, and what to do. A rule may name devices of every application, so it belongs to
-- the home and not to one of them. A schedule that an application keeps by itself stays with that application.
-- The cloud keeps the rules and lets one computer carry each of them out; the devices are read and moved at home.
create table homehub_private.home_rules (
    home_id uuid not null references homehub_private.homes(id) on delete cascade,
    id uuid not null,
    value jsonb not null,
    revision integer not null,
    actor uuid not null,
    updated_at timestamptz not null default clock_timestamp(),
    primary key (home_id, id)
);

create table homehub_private.home_rule_runs (
    home_id uuid not null references homehub_private.homes(id) on delete cascade,
    rule uuid not null,
    -- By the clock on the wall, so that an hour that comes twice in autumn is carried out once.
    occurrence timestamp not null,
    permit uuid not null unique,
    actor uuid not null,
    name text not null,
    steps jsonb not null,
    state text not null check (state in ('running','done','skipped','unreachable')),
    outcomes jsonb,
    claimed_at timestamptz not null default clock_timestamp(),
    primary key (home_id, rule, occurrence)
);
create index home_rule_runs_newest on homehub_private.home_rule_runs (home_id, claimed_at desc);

alter table homehub_private.home_rules enable row level security;
alter table homehub_private.home_rule_runs enable row level security;
revoke all on homehub_private.home_rules, homehub_private.home_rule_runs from public, anon, authenticated, service_role;

-- The outline only. What each device can do is known at home, and a step that a device does not have is refused there.
create function homehub_private.valid_home_rule(p_rule jsonb)
returns boolean language sql immutable set search_path = '' as $$
    select coalesce(case
        when jsonb_typeof(p_rule) <> 'object' or octet_length(p_rule::text) > 12000 then false
        when p_rule - array['name','enabled','when','only','do'] <> '{}' then false
        when jsonb_typeof(p_rule->'name') <> 'string' or jsonb_typeof(p_rule->'enabled') <> 'boolean'
            or jsonb_typeof(p_rule->'when') <> 'object' or jsonb_typeof(p_rule->'only') <> 'array'
            or jsonb_typeof(p_rule->'do') <> 'array' then false
        else char_length(p_rule->>'name') between 1 and 80
            and jsonb_array_length(p_rule->'only') <= 4
            and jsonb_array_length(p_rule->'do') between 1 and 8
            and case p_rule#>>'{when,kind}'
                when 'time' then p_rule#>>'{when,time}' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                    and case when p_rule->'when' ? 'date' then p_rule#>>'{when,date}' ~ '^20[0-9]{2}-[01][0-9]-[0-3][0-9]$'
                        else p_rule#>>'{when,days}' ~ '^([1-9]|[1-9][0-9]|1[01][0-9]|12[0-7])$' end
                when 'state' then p_rule#>>'{when,minutes}' ~ '^([0-9]|[1-9][0-9]|1[01][0-9]|120)$'
                    and char_length(p_rule#>>'{when,device}') between 1 and 96
                else false end
        end, false);
$$;

create function public.homehub_rules_read(p_home uuid, p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.dreame_default_device_actor(p_home, p_protocol);
    return jsonb_build_object('serverNow', floor(extract(epoch from clock_timestamp()) * 1000),
        'rules', (select coalesce(jsonb_object_agg(id, jsonb_build_object('value', value, 'revision', revision)), '{}')
            from homehub_private.home_rules where home_id = p_home));
end;
$$;

-- Asked only when somebody looks at the page.
create function public.homehub_rules_runs(p_home uuid, p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid := homehub_private.dreame_default_device_actor(p_home, p_protocol);
begin
    return (select coalesce(jsonb_agg(jsonb_build_object('rule', run.rule, 'name', run.name, 'state', run.state,
            'steps', run.steps, 'outcomes', run.outcomes, 'at', floor(extract(epoch from run.claimed_at) * 1000),
            'place', case when run.actor = v_user then 'this'
                when exists (select from homehub_private.dreame_executor_priority priority
                    join homehub_private.nodes node on node.home_id = priority.home_id and node.node_id = priority.node_id
                    where priority.home_id = p_home and priority.position = 1 and node.principal_id = run.actor) then 'home'
                else 'other' end) order by run.claimed_at desc), '[]')
        from (select * from homehub_private.home_rule_runs where home_id = p_home
              order by claimed_at desc limit 60) run);
end;
$$;

-- Nothing waits in a queue: a change is written now or refused, so the page always tells what the home will do.
create function public.homehub_rules_change(p_home uuid, p_protocol integer, p_id uuid, p_value jsonb, p_expected integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid;
    v_row homehub_private.home_rules%rowtype;
begin
    perform homehub_private.dreame_default_device_actor(p_home, p_protocol);
    perform from homehub_private.homes where id = p_home for update;
    v_user := homehub_private.dreame_default_device_actor(p_home, p_protocol);
    if p_id is null or p_expected is null or p_expected < 0
        or (p_value is not null and not homehub_private.valid_home_rule(p_value)) then
        raise sqlstate '22023' using message = 'Invalid home rule';
    end if;
    select * into v_row from homehub_private.home_rules where home_id = p_home and id = p_id;
    if p_value is null then
        if v_row.id is null or v_row.revision = p_expected then
            delete from homehub_private.home_rules where home_id = p_home and id = p_id;
            return jsonb_build_object('conflict', false, 'row', null);
        end if;
    elsif coalesce(v_row.revision, 0) = p_expected then
        if v_row.id is null and (select count(*) from homehub_private.home_rules where home_id = p_home) >= 100 then
            raise sqlstate '22023' using message = 'Home rule limit reached';
        end if;
        insert into homehub_private.home_rules(home_id, id, value, revision, actor)
            values (p_home, p_id, p_value, p_expected + 1, v_user)
            on conflict (home_id, id) do update set value = excluded.value, revision = excluded.revision,
                actor = excluded.actor, updated_at = clock_timestamp()
            returning * into v_row;
        return jsonb_build_object('conflict', false, 'row', jsonb_build_object('value', v_row.value, 'revision', v_row.revision));
    elsif v_row.revision = p_expected + 1 and v_row.actor = v_user and v_row.value = p_value then
        -- The answer to the same request was lost, and it was sent again.
        return jsonb_build_object('conflict', false, 'row', jsonb_build_object('value', v_row.value, 'revision', v_row.revision));
    end if;
    return jsonb_build_object('conflict', true, 'row', case when v_row.id is not null then
        jsonb_build_object('value', v_row.value, 'revision', v_row.revision) end);
end;
$$;

-- Gives one occurrence of a rule to one computer. The computer brings its own permit, so a question whose answer
-- was lost may be asked again. An occurrence that was given is never given to another computer.
create function public.homehub_rules_claim(p_home uuid, p_protocol integer, p_id uuid, p_revision integer,
    p_occurrence timestamp, p_permit uuid, p_state text)
returns text language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid;
    v_rule homehub_private.home_rules%rowtype;
    v_run homehub_private.home_rule_runs%rowtype;
    v_when jsonb;
    v_wall timestamp;
begin
    perform homehub_private.dreame_default_device_actor(p_home, p_protocol);
    perform from homehub_private.homes where id = p_home for update;
    v_user := homehub_private.dreame_default_device_actor(p_home, p_protocol);
    if p_id is null or p_permit is null or p_occurrence is null or p_state is null
        or p_state not in ('running','skipped','unreachable') then
        raise sqlstate '22023' using message = 'Invalid home rule claim';
    end if;
    select * into v_run from homehub_private.home_rule_runs where permit = p_permit;
    if found then
        return case when v_run.home_id = p_home and v_run.actor = v_user and v_run.rule = p_id
            and v_run.claimed_at > clock_timestamp() - interval '30 seconds' then 'granted' else 'late' end;
    end if;
    select * into v_rule from homehub_private.home_rules where home_id = p_home and id = p_id;
    if v_rule.id is null or v_rule.revision <> p_revision or v_rule.value->'enabled' <> 'true' then return 'changed'; end if;
    v_when := v_rule.value->'when';
    v_wall := clock_timestamp() at time zone 'Asia/Jerusalem';
    if v_when->>'kind' = 'time' then
        if to_char(p_occurrence, 'HH24:MI:SS.US') <> (v_when->>'time') || ':00.000000'
            or (case when v_when ? 'date' then to_char(p_occurrence, 'YYYY-MM-DD') <> v_when->>'date'
                else ((v_when->>'days')::integer & (1 << extract(dow from p_occurrence)::integer)) = 0 end)
            -- A rule that was saved in the middle of its minute begins with the next occurrence.
            or v_rule.updated_at at time zone 'Asia/Jerusalem' >= p_occurrence then return 'changed'; end if;
        if v_wall < p_occurrence then return 'early'; end if;
        if v_wall > p_occurrence + interval '150 seconds' then return 'late'; end if;
    else
        -- Computers that watch the same device notice the same change some seconds apart, and a reading that moves
        -- around its limit is not a new event every time.
        p_occurrence := v_wall;
        if exists (select from homehub_private.home_rule_runs where home_id = p_home and rule = p_id
            and claimed_at > clock_timestamp() - interval '10 minutes') then return 'taken'; end if;
    end if;
    insert into homehub_private.home_rule_runs(home_id, rule, occurrence, permit, actor, name, steps, state)
        values (p_home, p_id, p_occurrence, p_permit, v_user, v_rule.value->>'name', v_rule.value->'do', p_state)
        on conflict (home_id, rule, occurrence) do nothing;
    if not found then return 'taken'; end if;
    delete from homehub_private.home_rule_runs where home_id = p_home and permit in (
        select permit from homehub_private.home_rule_runs where home_id = p_home order by claimed_at desc offset 500);
    return 'granted';
end;
$$;

create function public.homehub_rules_finish(p_home uuid, p_protocol integer, p_permit uuid, p_outcomes jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid := homehub_private.dreame_default_device_actor(p_home, p_protocol);
begin
    if jsonb_typeof(p_outcomes) is distinct from 'array' or jsonb_array_length(p_outcomes) > 8 or exists (
        select from jsonb_array_elements(p_outcomes) outcome where outcome #>> '{}' is null
            or outcome #>> '{}' not in ('verified','sent','unconfirmed','rejected','unreachable','unsupported')) then
        raise sqlstate '22023' using message = 'Invalid home rule outcome';
    end if;
    update homehub_private.home_rule_runs set state = 'done', outcomes = p_outcomes
        where home_id = p_home and permit = p_permit and actor = v_user and state = 'running'
            and jsonb_array_length(steps) = jsonb_array_length(p_outcomes);
    return found or exists (select from homehub_private.home_rule_runs
        where home_id = p_home and permit = p_permit and actor = v_user and state = 'done' and outcomes = p_outcomes);
end;
$$;

create trigger bell_home_rules after insert or update or delete on homehub_private.home_rules
    for each row execute function homehub_private.bell_changed('rules');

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
        'rules',(select md5(coalesce(string_agg(id::text||':'||revision::text,',' order by id),''))
                 from homehub_private.home_rules where home_id=p_home),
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

revoke all on function homehub_private.valid_home_rule(jsonb),
    public.homehub_rules_read(uuid, integer),
    public.homehub_rules_runs(uuid, integer),
    public.homehub_rules_change(uuid, integer, uuid, jsonb, integer),
    public.homehub_rules_claim(uuid, integer, uuid, integer, timestamp, uuid, text),
    public.homehub_rules_finish(uuid, integer, uuid, jsonb)
    from public, anon, authenticated, service_role;
grant execute on function public.homehub_rules_read(uuid, integer),
    public.homehub_rules_runs(uuid, integer),
    public.homehub_rules_change(uuid, integer, uuid, jsonb, integer),
    public.homehub_rules_claim(uuid, integer, uuid, integer, timestamp, uuid, text),
    public.homehub_rules_finish(uuid, integer, uuid, jsonb) to authenticated;

commit;
