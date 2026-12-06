begin;

alter table homehub_private.homes add column catalog_head bigint not null default 0
    check (catalog_head between 0 and 9007199254740991);

create table homehub_private.catalog_devices (
    home_id uuid not null references homehub_private.homes(id),
    id uuid not null,
    revision bigint not null check (revision > 0),
    adapter text not null,
    vendor_ref text not null,
    label text not null check (label = btrim(label) and char_length(label) between 1 and 80),
    room text not null check (room = btrim(room) and char_length(room) <= 80),
    deleted boolean not null default false,
    primary key (home_id, id),
    unique (home_id, adapter, vendor_ref),
    check ((adapter = 'climate' and vendor_ref ~ '^[a-f0-9]{12}$') or
           (adapter = 'lighting' and vendor_ref ~ '^0x[a-f0-9]{1,32}$'))
);

create table homehub_private.catalog_changes (
    home_id uuid not null,
    revision bigint not null,
    device_id uuid not null,
    record jsonb not null,
    primary key (home_id, revision),
    foreign key (home_id, device_id) references homehub_private.catalog_devices (home_id, id)
);

create table homehub_private.catalog_receipts (
    home_id uuid not null,
    actor uuid not null,
    mutation_id uuid not null,
    request jsonb not null,
    result jsonb not null,
    created_at timestamptz not null default clock_timestamp(),
    primary key (home_id, actor, mutation_id),
    foreign key (home_id, actor) references homehub_private.principals (home_id, user_id)
);
create index catalog_receipts_expiry on homehub_private.catalog_receipts (home_id, created_at);

alter table homehub_private.catalog_devices enable row level security;
alter table homehub_private.catalog_changes enable row level security;
alter table homehub_private.catalog_receipts enable row level security;
revoke all on table homehub_private.catalog_devices, homehub_private.catalog_changes, homehub_private.catalog_receipts
from public, anon, authenticated, service_role;

create function homehub_private.catalog_record(row_data homehub_private.catalog_devices)
returns jsonb language sql immutable strict set search_path = '' as $$
    select jsonb_build_object('id', row_data.id, 'revision', row_data.revision,
        'value', case when row_data.deleted then null else jsonb_build_object(
            'adapter', row_data.adapter, 'vendorRef', row_data.vendor_ref, 'name', row_data.label, 'room', row_data.room) end);
$$;

create function homehub_private.catalog_read(p_home uuid, p_protocol integer, p_after bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid := homehub_private.require_principal(p_home, p_protocol, array['owner','node']);
    v_head bigint;
    v_items jsonb;
begin
    if not exists (select from homehub_private.principals where user_id = v_user and home_id = p_home and role = 'owner')
        and not exists (select from homehub_private.nodes where home_id = p_home and principal_id = v_user
                        and approved_at is not null and revoked_at is null) then
        raise sqlstate '42501' using message = 'HomeHub catalog access denied';
    end if;
    select catalog_head into v_head from homehub_private.homes where id = p_home;
    if p_after < 0 or p_after > v_head then
        raise sqlstate '22023' using message = 'HomeHub catalog cursor is invalid';
    end if;
    if p_after is null or p_after < v_head - 256 then
        select jsonb_agg(homehub_private.catalog_record(d) order by d.revision) into v_items
        from homehub_private.catalog_devices d where d.home_id = p_home and not d.deleted;
        return jsonb_build_object('kind','snapshot','cursor',v_head,'items',coalesce(v_items,'[]'::jsonb));
    end if;
    select jsonb_agg(record order by revision) into v_items from homehub_private.catalog_changes
        where home_id = p_home and revision > p_after;
    return jsonb_build_object('kind','delta','cursor',v_head,'items',coalesce(v_items,'[]'::jsonb));
end;
$$;

create function homehub_private.catalog_mutate(p_home uuid, p_protocol integer, p_mutation uuid, p_id uuid,
    p_expected bigint, p_value jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid := homehub_private.require_principal(p_home, p_protocol, array['owner']);
    v_request jsonb;
    v_result jsonb;
    v_receipt homehub_private.catalog_receipts%rowtype;
    v_device homehub_private.catalog_devices%rowtype;
    v_duplicate homehub_private.catalog_devices%rowtype;
    v_head bigint;
begin
    if p_value = 'null'::jsonb then p_value := null; end if;
    if p_mutation is null or p_id is null or p_expected is null or p_expected < 0 or p_expected > 9007199254740991
        or (p_value is null and p_expected = 0) then
        raise sqlstate '22023' using message = 'Invalid HomeHub catalog mutation';
    end if;
    if p_value is not null then
        if jsonb_typeof(p_value) <> 'object' or octet_length(p_value::text) > 2048
            or not (p_value ?& array['adapter','vendorRef','name','room'])
            or p_value - array['adapter','vendorRef','name','room'] <> '{}'::jsonb
            or exists (select from jsonb_each(p_value) where jsonb_typeof(value) <> 'string') then
            raise sqlstate '22023' using message = 'Invalid HomeHub catalog value';
        end if;
        if not ((p_value->>'adapter' = 'climate' and p_value->>'vendorRef' ~ '^[a-f0-9]{12}$') or
                (p_value->>'adapter' = 'lighting' and p_value->>'vendorRef' ~ '^0x[a-f0-9]{1,32}$'))
            or p_value->>'name' <> btrim(p_value->>'name') or char_length(p_value->>'name') not between 1 and 80
            or p_value->>'room' <> btrim(p_value->>'room') or char_length(p_value->>'room') > 80
            or p_value->>'name' ~ '[[:cntrl:]]' or p_value->>'room' ~ '[[:cntrl:]]' then
            raise sqlstate '22023' using message = 'Invalid HomeHub catalog value';
        end if;
    end if;

    v_request := jsonb_build_object('id',p_id,'expected',p_expected,'value',p_value);
    select * into v_receipt from homehub_private.catalog_receipts
        where home_id = p_home and actor = v_user and mutation_id = p_mutation;
    if found then
        if v_receipt.request <> v_request then raise sqlstate '22023' using message = 'Mutation ID already used'; end if;
        return v_receipt.result;
    end if;

    select * into v_device from homehub_private.catalog_devices where home_id = p_home and id = p_id;
    if coalesce(v_device.revision, 0) <> p_expected or v_device.deleted then
        v_result := jsonb_build_object('status','conflict','current',
            case when v_device.id is not null then homehub_private.catalog_record(v_device) end);
    elsif v_device.id is null then
        select * into v_duplicate from homehub_private.catalog_devices
            where home_id = p_home and adapter = p_value->>'adapter' and vendor_ref = p_value->>'vendorRef';
        if found then
            v_result := jsonb_build_object('status','conflict','current',homehub_private.catalog_record(v_duplicate));
        elsif (select count(*) from homehub_private.catalog_devices where home_id = p_home) >= 200 then
            raise sqlstate '22023' using message = 'HomeHub lab catalog limit reached';
        end if;
    elsif p_value is not null and (v_device.adapter <> p_value->>'adapter' or v_device.vendor_ref <> p_value->>'vendorRef') then
        raise sqlstate '22023' using message = 'HomeHub catalog device identity is immutable';
    end if;

    if v_result is null then
        update homehub_private.homes set catalog_head = catalog_head + 1 where id = p_home returning catalog_head into v_head;
        if v_device.id is null then
            insert into homehub_private.catalog_devices (home_id,id,revision,adapter,vendor_ref,label,room)
            values (p_home,p_id,v_head,p_value->>'adapter',p_value->>'vendorRef',p_value->>'name',p_value->>'room')
            returning * into v_device;
        else
            update homehub_private.catalog_devices set revision = v_head, deleted = p_value is null,
                label = coalesce(p_value->>'name', label), room = coalesce(p_value->>'room', room)
            where home_id = p_home and id = p_id returning * into v_device;
        end if;
        insert into homehub_private.catalog_changes (home_id,revision,device_id,record)
        values (p_home,v_head,p_id,homehub_private.catalog_record(v_device));
        delete from homehub_private.catalog_changes where home_id = p_home and revision <= v_head - 256;
        v_result := jsonb_build_object('status','applied','current',homehub_private.catalog_record(v_device));
    end if;

    delete from homehub_private.catalog_receipts where home_id = p_home and created_at < clock_timestamp() - interval '30 days';
    insert into homehub_private.catalog_receipts (home_id,actor,mutation_id,request,result)
    values (p_home,v_user,p_mutation,v_request,v_result);
    return v_result;
end;
$$;

create function public.homehub_catalog_read(p_home uuid, p_protocol integer, p_after bigint)
returns jsonb language sql set search_path = '' as $$
    select homehub_private.catalog_read(p_home,p_protocol,p_after);
$$;
create function public.homehub_catalog_mutate(p_home uuid, p_protocol integer, p_mutation uuid, p_id uuid,
    p_expected bigint, p_value jsonb)
returns jsonb language sql set search_path = '' as $$
    select homehub_private.catalog_mutate(p_home,p_protocol,p_mutation,p_id,p_expected,p_value);
$$;

revoke all on function homehub_private.catalog_record(homehub_private.catalog_devices),
    homehub_private.catalog_read(uuid,integer,bigint), homehub_private.catalog_mutate(uuid,integer,uuid,uuid,bigint,jsonb),
    public.homehub_catalog_read(uuid,integer,bigint), public.homehub_catalog_mutate(uuid,integer,uuid,uuid,bigint,jsonb)
from public, anon, authenticated, service_role;
grant execute on function homehub_private.catalog_read(uuid,integer,bigint),
    homehub_private.catalog_mutate(uuid,integer,uuid,uuid,bigint,jsonb), public.homehub_catalog_read(uuid,integer,bigint),
    public.homehub_catalog_mutate(uuid,integer,uuid,uuid,bigint,jsonb) to authenticated;

commit;
