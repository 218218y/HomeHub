begin;

-- Production schedules reuse the canonical definition and catalog records.
-- Local profile favorites are not replicated; a schedule captures its action.
create table homehub_private.household_schedule_edits (
    home_id uuid not null references homehub_private.homes(id),
    adapter text not null check (adapter in ('climate','lighting')),
    schedule_id uuid not null,
    actor uuid not null,
    mutation uuid not null,
    revision bigint not null,
    primary key(home_id,adapter,schedule_id)
);
create table homehub_private.household_schedule_dispatch (
    home_id uuid not null references homehub_private.homes(id),
    device_id uuid not null,
    minute timestamptz not null,
    actor uuid not null,
    permit uuid not null unique,
    outcome text not null default 'unknown' check (outcome in ('unknown','verified','rejected')),
    primary key(home_id,device_id,minute)
);
alter table homehub_private.household_schedule_edits enable row level security;
alter table homehub_private.household_schedule_dispatch enable row level security;
revoke all on homehub_private.household_schedule_edits,homehub_private.household_schedule_dispatch from public,anon,authenticated,service_role;

create function homehub_private.household_schedule_row(p_home uuid,p_adapter text,p_id uuid)
returns jsonb language sql stable set search_path='' as $$
    select jsonb_build_object('revision',d.revision,'value',
        case when d.document is not null then d.document || jsonb_build_object('devices',
            (select jsonb_agg(c.vendor_ref order by c.vendor_ref)
             from homehub_private.catalog_devices c where c.home_id=p_home and c.adapter=p_adapter
               and not c.deleted and d.document->'devices' ? c.id::text)) else null end)
    from homehub_private.definition_records d join homehub_private.household_schedule_edits e
      on (d.home_id,d.adapter,d.id)=(e.home_id,e.adapter,e.schedule_id)
    where d.home_id=p_home and d.adapter=p_adapter and d.id=p_id;
$$;

create function public.homehub_household_schedule_read(p_home uuid,p_protocol integer,p_adapter text)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
    perform homehub_private.dreame_default_device_actor(p_home,p_protocol);
    if p_adapter is null or p_adapter not in ('climate','lighting') then raise sqlstate '22023'; end if;
    return jsonb_build_object('revision',coalesce((select revision from homehub_private.definition_streams
        where home_id=p_home and adapter=p_adapter),0),'items',
        (select coalesce(jsonb_object_agg(schedule_id,homehub_private.household_schedule_row(p_home,p_adapter,schedule_id)),'{}')
         from homehub_private.household_schedule_edits where home_id=p_home and adapter=p_adapter));
end;
$$;

create function public.homehub_household_schedule_mutate(p_home uuid,p_protocol integer,p_adapter text,p_id uuid,
    p_value jsonb,p_expected bigint,p_mutation uuid,p_previous uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
    actor uuid;
    old_edit homehub_private.household_schedule_edits%rowtype;
    old_definition homehub_private.definition_records%rowtype;
    binding homehub_private.catalog_devices%rowtype;
    document jsonb;
    devices jsonb := '[]';
    vendor text;
    head bigint;
    conflict boolean := false;
begin
    perform homehub_private.dreame_default_device_actor(p_home,p_protocol);
    if p_adapter is null or p_adapter not in ('climate','lighting') or p_id is null or p_expected is null or p_expected<0
       or p_mutation is null then raise sqlstate '22023'; end if;
    p_value := nullif(p_value,'null'::jsonb);
    perform from homehub_private.homes where id=p_home for update;
    actor := homehub_private.dreame_default_device_actor(p_home,p_protocol);
    select * into old_edit from homehub_private.household_schedule_edits where home_id=p_home and adapter=p_adapter and schedule_id=p_id;
    select * into old_definition from homehub_private.definition_records where home_id=p_home and adapter=p_adapter and id=p_id;
    if old_definition.id is not null and old_edit.schedule_id is null then raise sqlstate '42501'; end if;
    if old_edit.mutation=p_mutation and old_edit.actor=actor then
        conflict := (homehub_private.household_schedule_row(p_home,p_adapter,p_id)->'value') is distinct from coalesce(p_value,'null'::jsonb);
    elsif coalesce(old_definition.revision,0)=p_expected or (old_edit.actor=actor and old_edit.mutation=p_previous
          and old_definition.revision=old_edit.revision) then
        if old_edit.schedule_id is null and (select count(*) from homehub_private.household_schedule_edits where home_id=p_home and adapter=p_adapter)>=512 then
            raise sqlstate '22023' using message='Too many household schedules';
        end if;
        if p_value is not null then
            if p_value->'profile' is distinct from 'null'::jsonb or jsonb_typeof(p_value->'devices') is distinct from 'array'
                or jsonb_array_length(p_value->'devices') not between 1 and 200 then raise sqlstate '22023'; end if;
            for vendor in select distinct v from jsonb_array_elements_text(p_value->'devices') v order by v loop
                if (p_adapter='climate' and vendor !~ '^[a-f0-9]{12}$') or
                   (p_adapter='lighting' and vendor !~ '^0x[a-f0-9]{1,32}$') then raise sqlstate '22023'; end if;
                select * into binding from homehub_private.catalog_devices where home_id=p_home and adapter=p_adapter and vendor_ref=vendor;
                if binding.deleted then raise sqlstate '42501'; end if;
                if binding.id is null then
                    if (select count(*) from homehub_private.catalog_devices where home_id=p_home)>=200 then raise sqlstate '22023'; end if;
                    update homehub_private.homes set catalog_head=catalog_head+1 where id=p_home returning catalog_head into head;
                    insert into homehub_private.catalog_devices(home_id,id,revision,adapter,vendor_ref,label,room)
                    values(p_home,gen_random_uuid(),head,p_adapter,vendor,vendor,'') returning * into binding;
                    insert into homehub_private.catalog_changes(home_id,revision,device_id,record)
                    values(p_home,head,binding.id,homehub_private.catalog_record(binding));
                end if;
                devices := devices || jsonb_build_array(binding.id::text);
            end loop;
            document := p_value || jsonb_build_object('devices',devices);
            perform homehub_private.require_definition(p_adapter,'schedule',document);
        else document := null;
        end if;
        insert into homehub_private.definition_streams(home_id,adapter) values(p_home,p_adapter) on conflict do nothing;
        update homehub_private.definition_streams set revision=revision+1 where home_id=p_home and adapter=p_adapter returning revision into head;
        insert into homehub_private.definition_records(home_id,adapter,id,kind,revision,document)
        values(p_home,p_adapter,p_id,'schedule',head,document)
        on conflict(home_id,adapter,id) do update set revision=excluded.revision,document=excluded.document;
        insert into homehub_private.household_schedule_edits values(p_home,p_adapter,p_id,actor,p_mutation,head)
        on conflict(home_id,adapter,schedule_id) do update set actor=excluded.actor,mutation=excluded.mutation,revision=excluded.revision;
    else conflict := true;
    end if;
    return jsonb_build_object('conflict',conflict,'row',homehub_private.household_schedule_row(p_home,p_adapter,p_id));
end;
$$;

-- An entire device/minute is admitted once, across all approved computers.
-- Recompute the merged action from the canonical schedule snapshot.
create function public.homehub_household_schedule_claim(p_home uuid,p_protocol integer,p_adapter text,p_vendor text,
    p_revision bigint,p_stamp double precision,p_action jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
    actor uuid;
    device uuid;
    stamp timestamptz := to_timestamp(p_stamp);
    minute timestamptz := date_trunc('minute',stamp);
    now_at timestamptz;
    candidate jsonb;
    merged jsonb := '{}';
    field record;
    grace integer := 55;
    permit uuid := gen_random_uuid();
    duration integer;
begin
    perform homehub_private.dreame_default_device_actor(p_home,p_protocol);
    if p_adapter is null or p_adapter not in ('climate','lighting') or p_stamp is null or not isfinite(stamp) then return null; end if;
    perform from homehub_private.homes where id=p_home for update;
    actor := homehub_private.dreame_default_device_actor(p_home,p_protocol);
    now_at := clock_timestamp();
    if stamp>now_at or now_at-stamp>=interval '55 seconds' or p_revision is distinct from
        (select revision from homehub_private.definition_streams where home_id=p_home and adapter=p_adapter) then return null; end if;
    select id into device from homehub_private.catalog_devices where home_id=p_home and adapter=p_adapter and vendor_ref=p_vendor and not deleted;
    if device is null then return null; end if;
    -- A cloud pilot or owner-defined schedule addressing the same device must
    -- never compete with this production scheduler.
    if exists(select from homehub_private.definition_records d where d.home_id=p_home and d.adapter=p_adapter and d.kind='schedule'
        and d.document->'enabled'='true' and d.document->'devices' ? device::text and not exists(
            select from homehub_private.household_schedule_edits e where (e.home_id,e.adapter,e.schedule_id)=(d.home_id,d.adapter,d.id))) then return null; end if;
    for candidate in
        select homehub_private.canonical_occurrence(p_home,p_adapter,d.id,device,x.at,e.edge,d.revision)
        from homehub_private.definition_records d join homehub_private.household_schedule_edits edit
        on (d.home_id,d.adapter,d.id)=(edit.home_id,edit.adapter,edit.schedule_id)
        cross join (values('start'),('end')) e(edge)
        cross join lateral (select case
          when d.document->>'cadence'='once' then homehub_private.definition_once_instant(d.document->>'at')
          when e.edge='end' and d.document->>'cadence'='range' then homehub_private.israel_range_end(
              (minute at time zone 'Asia/Jerusalem')::date - case when d.document->>'end'<d.document->>'time' then 1 else 0 end,
              (d.document->>'time')::time,(d.document->>'end')::time)
          when e.edge='start' then homehub_private.first_israel_wall_time((minute at time zone 'Asia/Jerusalem')::date+(d.document->>'time')::time)
        end as at) x
        where d.home_id=p_home and d.adapter=p_adapter and d.document->'enabled'='true' and d.document->'devices' ? device::text
          and date_trunc('minute',x.at)=minute
    loop
        if candidate is null or candidate->'skipped'='true' then continue; end if;
        if (candidate->>'occurrenceUtc')::timestamptz is distinct from stamp then return null; end if;
        grace := least(grace,(candidate->>'startGraceSeconds')::integer);
        for field in select * from jsonb_each(candidate->'action') loop
            if merged ? field.key and merged->field.key is distinct from field.value then return null; end if;
            merged := merged || jsonb_build_object(field.key,field.value);
        end loop;
    end loop;
    if merged='{}' or merged is distinct from p_action then return null; end if;
    perform homehub_private.require_definition_action(p_adapter,merged);
    duration := floor(extract(epoch from stamp+make_interval(secs=>grace)-clock_timestamp())*1000);
    if duration<=0 then return null; end if;
    insert into homehub_private.household_schedule_dispatch(home_id,device_id,minute,actor,permit)
    values(p_home,device,minute,actor,permit) on conflict on constraint household_schedule_dispatch_pkey do nothing;
    if not found then return null; end if;
    return jsonb_build_object('permit',permit,'remainingMs',duration);
end;
$$;

create function public.homehub_household_schedule_finish(p_home uuid,p_protocol integer,p_permit uuid,p_outcome text)
returns void language plpgsql security definer set search_path='' as $$
declare v_actor uuid:=homehub_private.dreame_default_device_actor(p_home,p_protocol);
begin
    if p_outcome not in ('unknown','verified','rejected') then raise sqlstate '22023'; end if;
    update homehub_private.household_schedule_dispatch set outcome=p_outcome
    where home_id=p_home and permit=p_permit and household_schedule_dispatch.actor=v_actor and outcome='unknown';
end;
$$;

revoke all on function homehub_private.household_schedule_row(uuid,text,uuid),
 public.homehub_household_schedule_read(uuid,integer,text),
 public.homehub_household_schedule_mutate(uuid,integer,text,uuid,jsonb,bigint,uuid,uuid),
 public.homehub_household_schedule_claim(uuid,integer,text,text,bigint,double precision,jsonb),
 public.homehub_household_schedule_finish(uuid,integer,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.homehub_household_schedule_read(uuid,integer,text),
 public.homehub_household_schedule_mutate(uuid,integer,text,uuid,jsonb,bigint,uuid,uuid),
 public.homehub_household_schedule_claim(uuid,integer,text,text,bigint,double precision,jsonb),
 public.homehub_household_schedule_finish(uuid,integer,uuid,text) to authenticated;
commit;
