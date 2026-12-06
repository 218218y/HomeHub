begin;

create table homehub_private.definition_streams (
    home_id uuid not null references homehub_private.homes(id),
    adapter text not null check (adapter in ('climate','lighting')),
    revision bigint not null default 0 check (revision between 0 and 9007199254740991),
    primary key (home_id,adapter)
);

create table homehub_private.definition_records (
    home_id uuid not null,
    adapter text not null,
    id uuid not null,
    kind text not null check (kind in ('profile','group','schedule')),
    revision bigint not null check (revision > 0),
    document jsonb,
    primary key (home_id,adapter,id),
    foreign key (home_id,adapter) references homehub_private.definition_streams(home_id,adapter),
    check (kind = 'schedule' or (kind = 'profile' and adapter = 'lighting') or (kind = 'group' and adapter = 'climate'))
);
create index definition_records_revision on homehub_private.definition_records (home_id,adapter,revision);

create table homehub_private.definition_receipts (
    home_id uuid not null,
    actor uuid not null,
    mutation_id uuid not null,
    request_hash bytea not null check (octet_length(request_hash) = 32),
    receipt jsonb not null,
    created_at timestamptz not null default clock_timestamp(),
    primary key (home_id,actor,mutation_id),
    foreign key (home_id,actor) references homehub_private.principals(home_id,user_id)
);
create index definition_receipts_expiry on homehub_private.definition_receipts (home_id,created_at);

alter table homehub_private.definition_streams enable row level security;
alter table homehub_private.definition_records enable row level security;
alter table homehub_private.definition_receipts enable row level security;
revoke all on homehub_private.definition_streams, homehub_private.definition_records, homehub_private.definition_receipts
from public, anon, authenticated, service_role;

create function homehub_private.require_document(doc jsonb, fields text[])
returns void language plpgsql immutable set search_path = '' as $$
begin
    if jsonb_typeof(doc) is distinct from 'object' or not (doc ?& fields) or doc - fields <> '{}'::jsonb then
        raise sqlstate '22023' using message = 'Invalid HomeHub definition fields';
    end if;
end;
$$;

create function homehub_private.definition_uuid(value text)
returns boolean language sql immutable set search_path = '' as $$
    select coalesce(value ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$', false);
$$;

create function homehub_private.require_definition_action(adapter text, action jsonb)
returns void language plpgsql immutable set search_path = '' as $$
declare
    f record;
    bounds int[];
begin
    if jsonb_typeof(action) is distinct from 'object' or action = '{}' then
        raise sqlstate '22023' using message = 'HomeHub action is empty';
    end if;
    for f in select * from jsonb_each(action) loop
        if adapter = 'climate' then
            bounds := case f.key
                when 'temperature' then array[16,30] when 'mode' then array[0,4] when 'fan' then array[0,5]
                when 'vertical' then array[0,11] when 'horizontal' then array[0,6] when 'quiet' then array[0,2]
                else case when f.key in ('power','turbo','sleep','display','energy','xfan','health','air','clean','ifeel','lock')
                          then array[0,1] end end;
        else
            if f.key in ('main_power','ambient_power','main_night') and jsonb_typeof(f.value) = 'boolean' then continue; end if;
            bounds := case f.key
                when 'main_brightness' then array[1,100] when 'ambient_brightness' then array[1,100]
                when 'main_kelvin' then array[2700,6500] when 'ambient_kelvin' then array[2700,6500]
                when 'ambient_rgb' then array[1,16777215] when 'ambient_hue' then array[0,359]
                when 'ambient_saturation' then array[0,100] when 'transition_ms' then array[0,10000] end;
        end if;
        if bounds is null or jsonb_typeof(f.value) <> 'number' or f.value::text !~ '^[0-9]{1,8}$'
            or (f.value::numeric not between bounds[1] and bounds[2]) or (f.key = 'quiet' and f.value = '1') then
            raise sqlstate '22023' using message = 'Invalid HomeHub action field';
        end if;
    end loop;
    if (adapter = 'climate' and action->'power' = '0' and action - 'power' <> '{}') or
       (adapter = 'lighting' and (
            action - 'transition_ms' = '{}' or (action ? 'ambient_hue') <> (action ? 'ambient_saturation') or
            (select count(*) from jsonb_object_keys(action) k where k in ('ambient_kelvin','ambient_rgb','ambient_hue')) > 1 or
            (action->'main_night' = 'true' and action ? 'main_kelvin') or
            exists (select from jsonb_object_keys(action) k where
                (k like 'main\_%' and k <> 'main_power' and action->'main_power' = 'false') or
                (k like 'ambient\_%' and k <> 'ambient_power' and action->'ambient_power' = 'false')))) then
        raise sqlstate '22023' using message = 'Conflicting HomeHub action fields';
    end if;
end;
$$;

create function homehub_private.definition_time_valid(value text, allow_offset boolean)
returns boolean language plpgsql stable set search_path = '' as $$
declare
    wall timestamp;
begin
    if value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,6})?$'
        and pg_input_is_valid(value,'timestamp without time zone') then
        wall := value::timestamp;
        return (wall at time zone 'Asia/Jerusalem') at time zone 'Asia/Jerusalem' = wall;
    end if;
    return coalesce(allow_offset and value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,6})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$'
        and pg_input_is_valid(regexp_replace(value,'(Z|[+-][0-9]{2}:[0-9]{2})$',''),'timestamp without time zone'),false);
end;
$$;

create function homehub_private.require_definition(p_adapter text, p_kind text, doc jsonb)
returns void language plpgsql stable set search_path = '' as $$
declare
    item record;
    cadence text;
begin
    if octet_length(doc::text) > 32768 or jsonb_typeof(doc->'name') is distinct from 'string' or
        char_length(doc->>'name') not between 1 and 80 or doc->>'name' <> btrim(doc->>'name') or doc->>'name' ~ '[[:cntrl:]]' then
        raise sqlstate '22023' using message = 'Invalid HomeHub definition name';
    end if;
    case p_kind
    when 'profile' then
        perform homehub_private.require_document(doc,array['name','action','icon','favorite']);
        if p_adapter <> 'lighting' or coalesce(doc->>'icon','') not in ('sun','moon','work','color') or
            jsonb_typeof(doc->'favorite') is distinct from 'boolean' then
            raise sqlstate '22023' using message = 'Invalid HomeHub profile';
        end if;
        perform homehub_private.require_definition_action(p_adapter,doc->'action');
    when 'group' then
        perform homehub_private.require_document(doc,array['name','actions']);
        if p_adapter <> 'climate' or jsonb_typeof(doc->'actions') is distinct from 'object' or doc->'actions' = '{}' then
            raise sqlstate '22023' using message = 'Invalid HomeHub group';
        end if;
        for item in select * from jsonb_each(doc->'actions') loop
            if not homehub_private.definition_uuid(item.key) then raise sqlstate '22023' using message = 'Invalid HomeHub group member'; end if;
            perform homehub_private.require_definition_action(p_adapter,item.value);
        end loop;
    when 'schedule' then
        perform homehub_private.require_document(doc,array['name','devices','cadence','days','time','end','at','action','profile','enabled','pausedUntil','skipUtc']);
        if jsonb_typeof(doc->'devices') is distinct from 'array' or jsonb_typeof(doc->'days') is distinct from 'array' or
            jsonb_typeof(doc->'enabled') is distinct from 'boolean' then
            raise sqlstate '22023' using message = 'Invalid HomeHub schedule fields';
        end if;
        if jsonb_array_length(doc->'devices') not between 1 and (case when p_adapter = 'lighting' then 1 else 200 end) or
            exists (select from jsonb_array_elements_text(doc->'devices') d where not homehub_private.definition_uuid(d)) or
            jsonb_array_length(doc->'devices') <> (select count(distinct d) from jsonb_array_elements_text(doc->'devices') d) or
            (doc->>'pausedUntil' is not null and not homehub_private.definition_time_valid(doc->>'pausedUntil',false)) or
            (doc->>'skipUtc' is not null and (jsonb_typeof(doc->'skipUtc') <> 'number' or abs((doc->>'skipUtc')::numeric) > 253402300799)) then
            raise sqlstate '22023' using message = 'Invalid HomeHub schedule targets or controls';
        end if;
        if doc->>'profile' is null then
            perform homehub_private.require_definition_action(p_adapter,doc->'action');
        elsif p_adapter <> 'lighting' or not homehub_private.definition_uuid(doc->>'profile') or doc->'action' <> 'null' then
            raise sqlstate '22023' using message = 'Invalid HomeHub schedule profile';
        end if;
        cadence := doc->>'cadence';
        if cadence = 'once' then
            if doc->'days' <> '[]' or doc->>'time' is not null or doc->>'end' is not null or
                not homehub_private.definition_time_valid(doc->>'at',true) then
                raise sqlstate '22023' using message = 'Invalid HomeHub one-time schedule';
            end if;
        elsif cadence in ('weekly','range') then
            if jsonb_array_length(doc->'days') not between 1 and 7 or
                exists (select from jsonb_array_elements(doc->'days') d where d::text !~ '^[0-6]$') or
                jsonb_array_length(doc->'days') <> (select count(distinct d) from jsonb_array_elements(doc->'days') d) or
                coalesce(doc->>'time','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' or doc->>'at' is not null or
                (cadence = 'weekly' and doc->>'end' is not null) or
                (cadence = 'range' and (coalesce(doc->>'end','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' or
                    doc->>'time' = doc->>'end' or (p_adapter = 'climate' and doc->'action'->'power' is distinct from '1'))) then
                raise sqlstate '22023' using message = 'Invalid HomeHub recurring schedule';
            end if;
        else
            raise sqlstate '22023' using message = 'Unknown HomeHub cadence';
        end if;
    else
        raise sqlstate '22023' using message = 'Unknown HomeHub definition type';
    end case;
end;
$$;

create function homehub_private.assert_definition_references(p_home uuid, p_adapter text)
returns void language plpgsql stable set search_path = '' as $$
begin
    if exists (
        select from homehub_private.definition_records d
        cross join lateral jsonb_array_elements_text(case d.kind
            when 'schedule' then d.document->'devices'
            when 'group' then (select jsonb_agg(k) from jsonb_object_keys(d.document->'actions') k) end) target
        where d.home_id = p_home and d.adapter = p_adapter and d.document is not null and not exists (
            select from homehub_private.catalog_devices c where c.home_id = d.home_id and c.adapter = d.adapter
                and c.id = target::uuid and not c.deleted)
    ) or exists (
        select from homehub_private.definition_records d
        where d.home_id = p_home and d.adapter = p_adapter and d.kind = 'schedule' and d.document->>'profile' is not null
          and not exists (select from homehub_private.definition_records p where p.home_id = d.home_id and p.adapter = d.adapter
                            and p.id = (d.document->>'profile')::uuid and p.kind = 'profile' and p.document is not null)
    ) then
        raise sqlstate '23503' using message = 'HomeHub definition has a missing device or profile';
    end if;
end;
$$;

create function homehub_private.protect_definition_devices()
returns trigger language plpgsql set search_path = '' as $$
begin
    if exists (select from homehub_private.definition_records d where d.home_id = old.home_id and d.adapter = old.adapter
        and ((d.kind = 'schedule' and d.document->'devices' ? old.id::text) or
             (d.kind = 'group' and d.document->'actions' ? old.id::text))) then
        raise sqlstate '23503' using message = 'HomeHub device is referenced by a shared definition';
    end if;
    return new;
end;
$$;
create trigger catalog_device_references before update of deleted on homehub_private.catalog_devices
for each row when (new.deleted and not old.deleted) execute function homehub_private.protect_definition_devices();

create function homehub_private.definitions_read(p_home uuid,p_protocol integer,p_adapter text,p_after bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['owner','node']);
    head bigint;
    items jsonb;
begin
    if not exists (select from homehub_private.principals where user_id = actor and home_id = p_home and role = 'owner') and
       not exists (select from homehub_private.nodes where home_id = p_home and principal_id = actor and approved_at is not null and revoked_at is null) then
        raise sqlstate '42501' using message = 'HomeHub definitions access denied';
    end if;
    if p_adapter is null or p_adapter not in ('climate','lighting') then raise sqlstate '22023' using message = 'Invalid HomeHub adapter'; end if;
    select coalesce((select revision from homehub_private.definition_streams where home_id = p_home and adapter = p_adapter),0) into head;
    if p_after < 0 or p_after > head then raise sqlstate '22023' using message = 'Invalid HomeHub definition cursor'; end if;
    select jsonb_agg(jsonb_build_object('id',id,'kind',kind,'revision',revision,'value',document) order by revision,id)
      into items from homehub_private.definition_records where home_id = p_home and adapter = p_adapter
        and ((p_after is null and document is not null) or revision > p_after);
    return jsonb_build_object('adapter',p_adapter,'kind',case when p_after is null then 'snapshot' else 'delta' end,
        'cursor',head,'items',coalesce(items,'[]'));
end;
$$;

create function homehub_private.definitions_mutate(p_home uuid,p_protocol integer,p_adapter text,p_mutation uuid,p_expected bigint,p_changes jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_actor uuid := homehub_private.require_principal(p_home,p_protocol,array['owner']);
    head bigint;
    next_revision bigint;
    prior homehub_private.definition_receipts%rowtype;
    request_hash bytea;
    result jsonb;
    entry jsonb;
    value jsonb;
    record_id uuid;
    record_kind text;
    previous homehub_private.definition_records%rowtype;
begin
    if p_adapter is null or p_adapter not in ('climate','lighting') or p_mutation is null or p_expected is null or
        p_expected not between 0 and 9007199254740991 or
        jsonb_typeof(p_changes) is distinct from 'array' or octet_length(p_changes::text) > 96000 then
        raise sqlstate '22023' using message = 'Invalid HomeHub definition mutation';
    end if;
    if jsonb_array_length(p_changes) not between 1 and 64 then raise sqlstate '22023' using message = 'Invalid HomeHub change count'; end if;
    request_hash := sha256(convert_to(jsonb_build_object('adapter',p_adapter,'expected',p_expected,'changes',p_changes)::text,'UTF8'));
    select * into prior from homehub_private.definition_receipts where home_id = p_home and actor = v_actor and mutation_id = p_mutation;
    if found then
        if prior.request_hash <> request_hash then raise sqlstate '22023' using message = 'Mutation ID already used'; end if;
        return prior.receipt;
    end if;
    if jsonb_array_length(p_changes) <> (select count(distinct c->>'id') from jsonb_array_elements(p_changes) c) then
        raise sqlstate '22023' using message = 'HomeHub definition IDs must be unique';
    end if;
    for entry in select * from jsonb_array_elements(p_changes) loop
        perform homehub_private.require_document(entry,array['id','kind','value']);
        if not homehub_private.definition_uuid(entry->>'id') or coalesce(entry->>'kind','') not in ('profile','group','schedule') then
            raise sqlstate '22023' using message = 'Invalid HomeHub definition identity';
        end if;
        if entry->'value' <> 'null' then perform homehub_private.require_definition(p_adapter,entry->>'kind',entry->'value'); end if;
    end loop;
    insert into homehub_private.definition_streams(home_id,adapter) values (p_home,p_adapter) on conflict do nothing;
    select revision into strict head from homehub_private.definition_streams where home_id = p_home and adapter = p_adapter;
    if head = p_expected then
        next_revision := head + 1;
        for entry in select * from jsonb_array_elements(p_changes) loop
            record_id := (entry->>'id')::uuid;
            record_kind := entry->>'kind';
            value := nullif(entry->'value','null');
            select * into previous from homehub_private.definition_records where home_id = p_home and adapter = p_adapter and id = record_id;
            if (found and (previous.kind <> record_kind or previous.document is null)) or (not found and value is null) then
                raise sqlstate '22023' using message = 'HomeHub definition is deleted, missing, or changed type';
            end if;
            insert into homehub_private.definition_records(home_id,adapter,id,kind,revision,document)
            values (p_home,p_adapter,record_id,record_kind,next_revision,value)
            on conflict (home_id,adapter,id) do update set revision = excluded.revision, document = excluded.document;
        end loop;
        if (select coalesce(sum(coalesce(octet_length(document::text),0) + 128),0)
            from homehub_private.definition_records where home_id = p_home and adapter = p_adapter) > 240000 then
            raise sqlstate '22023' using message = 'HomeHub definition stream is at its lab size limit';
        end if;
        perform homehub_private.assert_definition_references(p_home,p_adapter);
        update homehub_private.definition_streams set revision = next_revision where home_id = p_home and adapter = p_adapter;
        result := jsonb_build_object('status','applied','cursor',next_revision);
    else
        result := jsonb_build_object('status','conflict','cursor',head);
    end if;
    delete from homehub_private.definition_receipts where home_id = p_home and created_at < clock_timestamp() - interval '30 days';
    insert into homehub_private.definition_receipts(home_id,actor,mutation_id,request_hash,receipt) values (p_home,v_actor,p_mutation,request_hash,result);
    return result;
end;
$$;

create function public.homehub_definitions_read(p_home uuid,p_protocol integer,p_adapter text,p_after bigint)
returns jsonb language sql set search_path = '' as $$
    select homehub_private.definitions_read(p_home,p_protocol,p_adapter,p_after);
$$;
create function public.homehub_definitions_mutate(p_home uuid,p_protocol integer,p_adapter text,p_mutation uuid,p_expected bigint,p_changes jsonb)
returns jsonb language sql set search_path = '' as $$
    select homehub_private.definitions_mutate(p_home,p_protocol,p_adapter,p_mutation,p_expected,p_changes);
$$;

revoke all on function homehub_private.require_document(jsonb,text[]), homehub_private.definition_uuid(text),
    homehub_private.require_definition_action(text,jsonb), homehub_private.definition_time_valid(text,boolean),
    homehub_private.require_definition(text,text,jsonb), homehub_private.assert_definition_references(uuid,text),
    homehub_private.protect_definition_devices(), homehub_private.definitions_read(uuid,integer,text,bigint),
    homehub_private.definitions_mutate(uuid,integer,text,uuid,bigint,jsonb), public.homehub_definitions_read(uuid,integer,text,bigint),
    public.homehub_definitions_mutate(uuid,integer,text,uuid,bigint,jsonb) from public, anon, authenticated, service_role;
grant execute on function homehub_private.definitions_read(uuid,integer,text,bigint),
    homehub_private.definitions_mutate(uuid,integer,text,uuid,bigint,jsonb), public.homehub_definitions_read(uuid,integer,text,bigint),
    public.homehub_definitions_mutate(uuid,integer,text,uuid,bigint,jsonb) to authenticated;

commit;
