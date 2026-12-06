begin;

create table homehub_private.initial_imports (
    home_id uuid primary key references homehub_private.homes(id) on delete cascade,
    import_id uuid not null,
    request_hash bytea not null check (octet_length(request_hash) = 32),
    actor uuid not null,
    revisions jsonb not null,
    imported_at timestamptz not null default clock_timestamp()
);
alter table homehub_private.initial_imports enable row level security;
revoke all on homehub_private.initial_imports from public, anon, authenticated, service_role;

create function homehub_private.seed_definitions(p_home uuid,p_protocol integer,p_adapter text,p_items jsonb)
returns bigint language plpgsql set search_path = '' as $$
declare
    entry jsonb;
    batch jsonb := '[]';
    candidate jsonb;
    head bigint := 0;
    result jsonb;
begin
    if jsonb_array_length(p_items) <> (select count(distinct item->>'id') from jsonb_array_elements(p_items) item) then
        raise sqlstate '22023' using message='Duplicate initial definition ID';
    end if;
    -- Profiles must already exist when a batch of schedules is validated.
    for entry in select item from jsonb_array_elements(p_items) item order by (item->>'kind' = 'schedule'), item->>'id'
    loop
        if jsonb_typeof(entry->'value') is distinct from 'object' then
            raise sqlstate '22023' using message='Initial definitions cannot delete records';
        end if;
        candidate := batch || jsonb_build_array(entry);
        if jsonb_array_length(candidate) > 64 or octet_length(candidate::text) > 96000 then
            if batch = '[]' then raise sqlstate '22023' using message='Initial definition is too large'; end if;
            result := homehub_private.definitions_mutate(p_home,p_protocol,p_adapter,gen_random_uuid(),head,batch);
            if result->>'status' is distinct from 'applied' then raise sqlstate '40001' using message='Initial definitions changed'; end if;
            head := (result->>'cursor')::bigint;
            batch := jsonb_build_array(entry);
        else
            batch := candidate;
        end if;
    end loop;
    if batch <> '[]' then
        result := homehub_private.definitions_mutate(p_home,p_protocol,p_adapter,gen_random_uuid(),head,batch);
        if result->>'status' is distinct from 'applied' then raise sqlstate '40001' using message='Initial definitions changed'; end if;
        head := (result->>'cursor')::bigint;
    end if;
    return head;
end;
$$;

create function homehub_private.initial_import(p_home uuid,p_protocol integer,p_import uuid,p_devices jsonb,p_climate jsonb,p_lighting jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['owner']);
    prior homehub_private.initial_imports%rowtype;
    request_hash bytea;
    entry jsonb;
    result jsonb;
    revisions jsonb;
    catalog bigint;
    climate bigint;
    lighting bigint;
begin
    if p_import is null or jsonb_typeof(p_devices) is distinct from 'array' or
       jsonb_typeof(p_climate) is distinct from 'array' or jsonb_typeof(p_lighting) is distinct from 'array' then
        raise sqlstate '22023' using message='Invalid initial shadow import';
    end if;
    if jsonb_array_length(p_devices) not between 1 and 200 or jsonb_array_length(p_climate)>1875 or
       jsonb_array_length(p_lighting)>1875 or octet_length(p_devices::text)+octet_length(p_climate::text)+octet_length(p_lighting::text)>768000 then
        raise sqlstate '22023' using message='Initial shadow import exceeds its limits';
    end if;
    request_hash := sha256(convert_to(jsonb_build_array(p_devices,p_climate,p_lighting)::text,'UTF8'));
    select * into prior from homehub_private.initial_imports i where i.home_id=p_home;
    if found then
        if prior.import_id=p_import and prior.request_hash=request_hash then return prior.revisions; end if;
        raise sqlstate '23505' using message='This home already has an initial import';
    end if;
    if exists (select from homehub_private.homes h where h.id=p_home and h.catalog_head<>0) or
       exists (select from homehub_private.definition_streams d where d.home_id=p_home and d.revision<>0) then
        raise sqlstate '23505' using message='Initial import requires a home without prior configuration';
    end if;

    for entry in select * from jsonb_array_elements(p_devices) loop
        perform homehub_private.require_document(entry,array['id','value']);
        if not homehub_private.definition_uuid(entry->>'id') or jsonb_typeof(entry->'value') is distinct from 'object' then
            raise sqlstate '22023' using message='Invalid initial shadow device';
        end if;
        result := homehub_private.catalog_mutate(p_home,p_protocol,gen_random_uuid(),(entry->>'id')::uuid,0,entry->'value');
        if result->>'status' is distinct from 'applied' then raise sqlstate '23505' using message='Initial catalog contains a duplicate device'; end if;
    end loop;
    select catalog_head into strict catalog from homehub_private.homes h where h.id=p_home;
    climate := homehub_private.seed_definitions(p_home,p_protocol,'climate',p_climate);
    lighting := homehub_private.seed_definitions(p_home,p_protocol,'lighting',p_lighting);
    revisions := jsonb_build_object('catalog',catalog,'climate',climate,'lighting',lighting);
    insert into homehub_private.initial_imports(home_id,import_id,request_hash,actor,revisions) values (p_home,p_import,request_hash,actor,revisions);
    return revisions;
end;
$$;

create function public.homehub_initial_import(p_home uuid,p_protocol integer,p_import uuid,p_devices jsonb,p_climate jsonb,p_lighting jsonb)
returns jsonb language sql set search_path = '' as $$
    select homehub_private.initial_import(p_home,p_protocol,p_import,p_devices,p_climate,p_lighting);
$$;

revoke all on function homehub_private.seed_definitions(uuid,integer,text,jsonb),
    homehub_private.initial_import(uuid,integer,uuid,jsonb,jsonb,jsonb),
    public.homehub_initial_import(uuid,integer,uuid,jsonb,jsonb,jsonb) from public, anon, authenticated, service_role;
grant execute on function homehub_private.initial_import(uuid,integer,uuid,jsonb,jsonb,jsonb),
    public.homehub_initial_import(uuid,integer,uuid,jsonb,jsonb,jsonb) to authenticated;

commit;
