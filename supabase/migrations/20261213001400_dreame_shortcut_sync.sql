begin;

create table homehub_private.dreame_shortcut_streams (
    home_id uuid not null references homehub_private.homes(id) on delete cascade,
    device_id uuid not null,
    floor_id bigint not null,
    revision bigint not null default 0 check (revision between 0 and 9007199254740991),
    key_id text not null,
    primary key (home_id, device_id, floor_id)
);

create table homehub_private.dreame_shortcuts (
    home_id uuid not null,
    device_id uuid not null,
    floor_id bigint not null,
    shortcut_id uuid not null,
    revision bigint not null check (revision between 1 and 9007199254740991),
    envelope jsonb,
    primary key (home_id, device_id, floor_id, shortcut_id),
    unique (home_id, device_id, floor_id, revision),
    foreign key (home_id, device_id, floor_id)
        references homehub_private.dreame_shortcut_streams on delete cascade
);

create table homehub_private.dreame_shortcut_receipts (
    home_id uuid not null references homehub_private.homes(id) on delete cascade,
    actor uuid not null,
    mutation_id uuid not null,
    request_hash bytea not null,
    receipt jsonb not null,
    primary key (home_id, actor, mutation_id)
);

alter table homehub_private.dreame_shortcut_streams enable row level security;
alter table homehub_private.dreame_shortcuts enable row level security;
alter table homehub_private.dreame_shortcut_receipts enable row level security;
revoke all on table homehub_private.dreame_shortcut_streams, homehub_private.dreame_shortcuts,
    homehub_private.dreame_shortcut_receipts from public, anon, authenticated, service_role;

-- Validate the transport shape only. The client authenticates and validates the document.
create function homehub_private.require_dreame_envelope(p_value jsonb)
returns void language plpgsql set search_path = '' as $$
begin
    perform homehub_private.require_document(p_value, array['v','keyId','nonce','tag','ciphertext']);
    if p_value->'v' is distinct from '1'::jsonb
        or jsonb_typeof(p_value->'keyId') is distinct from 'string'
        or (p_value->>'keyId') !~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'
        or jsonb_typeof(p_value->'nonce') is distinct from 'string'
        or jsonb_typeof(p_value->'tag') is distinct from 'string'
        or jsonb_typeof(p_value->'ciphertext') is distinct from 'string'
        or (p_value->>'nonce') !~ '^[A-Za-z0-9_-]{16}$'
        or (p_value->>'tag') !~ '^[A-Za-z0-9_-]{21}[AQgw]$'
        or length(p_value->>'ciphertext') not between 2 and 10923
        or (p_value->>'ciphertext') !~ '^[A-Za-z0-9_-]+$'
        or length(p_value->>'ciphertext') % 4 = 1 then
        raise sqlstate '22023' using message = 'Invalid Dreame shortcut envelope';
    end if;
end;
$$;

create function homehub_private.dreame_shortcuts_read(
    p_home uuid, p_protocol integer, p_device uuid, p_floor bigint, p_after bigint
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['owner','node']);
    head bigint;
    items jsonb;
begin
    if exists (select from homehub_private.principals where home_id = p_home and user_id = actor and role = 'node')
        and not exists (select from homehub_private.nodes where home_id = p_home and principal_id = actor
            and approved_at is not null and revoked_at is null) then
        raise sqlstate '42501' using message = 'Dreame shortcut sync requires an approved node';
    end if;
    select coalesce((select revision from homehub_private.dreame_shortcut_streams
        where home_id = p_home and device_id = p_device and floor_id = p_floor), 0) into head;
    if p_device is null or p_floor is null or p_after not between 0 and head then
        raise sqlstate '22023' using message = 'Invalid Dreame shortcut scope or cursor';
    end if;
    -- A record may change again between pages. Its new revision will then appear on a later page.
    select coalesce(jsonb_agg(jsonb_build_object('id',shortcut_id,'revision',revision,'value',envelope)
        order by revision), '[]'::jsonb) into items
    from (select shortcut_id, revision, envelope from homehub_private.dreame_shortcuts
        where home_id = p_home and device_id = p_device and floor_id = p_floor
            and ((p_after is null and envelope is not null) or revision > p_after)
        order by revision limit 24) page;
    return jsonb_build_object('cursor',case when p_after is null then head
        else coalesce((items->-1->>'revision')::bigint,head) end,'head',head,'items',items);
end;
$$;

create function homehub_private.dreame_shortcut_mutate(
    p_home uuid, p_protocol integer, p_device uuid, p_floor bigint, p_shortcut uuid,
    p_mutation uuid, p_expected bigint, p_value jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor_id uuid := homehub_private.require_principal(p_home,p_protocol,array['owner']);
    prior homehub_private.dreame_shortcut_receipts%rowtype;
    previous homehub_private.dreame_shortcuts%rowtype;
    request_digest bytea;
    stream_key text;
    next_revision bigint;
    result jsonb;
    value jsonb := nullif(p_value,'null'::jsonb);
begin
    if p_device is null or p_floor is null or p_shortcut is null or p_mutation is null
        or p_expected is null or p_expected not between 0 and 9007199254740991 then
        raise sqlstate '22023' using message = 'Invalid Dreame shortcut mutation';
    end if;
    if value is not null then perform homehub_private.require_dreame_envelope(value); end if;
    request_digest := sha256(convert_to(jsonb_build_array(p_device,p_floor,p_shortcut,p_expected,value)::text,'UTF8'));
    select * into prior from homehub_private.dreame_shortcut_receipts
        where home_id = p_home and actor = actor_id and mutation_id = p_mutation;
    if found then
        if prior.request_hash <> request_digest then raise sqlstate '22023' using message = 'Mutation ID already used'; end if;
        return prior.receipt;
    end if;

    select * into previous from homehub_private.dreame_shortcuts
        where home_id = p_home and device_id = p_device and floor_id = p_floor and shortcut_id = p_shortcut;
    if coalesce(previous.revision,0) <> p_expected then
        result := jsonb_build_object('status','conflict','revision',coalesce(previous.revision,0));
    else
        if (previous.revision is not null and previous.envelope is null)
            or (previous.revision is null and value is null) then
            raise sqlstate '22023' using message = 'Dreame shortcut is deleted or missing';
        end if;
        if previous.revision is null and (select count(*) from homehub_private.dreame_shortcuts
            where home_id = p_home and device_id = p_device and floor_id = p_floor and envelope is not null) >= 12 then
            raise sqlstate '22023' using message = 'Dreame shortcut floor limit reached';
        end if;
        -- require_principal locks the home for the transaction, including concurrent writes and revocations.
        select key_id into stream_key from homehub_private.dreame_shortcut_streams
            where home_id = p_home and device_id = p_device and floor_id = p_floor;
        if value is not null and stream_key is not null and stream_key <> value->>'keyId' then
            raise sqlstate '22023' using message = 'Dreame shortcut key changed';
        end if;
        insert into homehub_private.dreame_shortcut_streams (home_id,device_id,floor_id,revision,key_id)
        values (p_home,p_device,p_floor,1,coalesce(stream_key,value->>'keyId'))
        on conflict (home_id,device_id,floor_id) do update set revision = dreame_shortcut_streams.revision + 1
        returning revision into next_revision;
        insert into homehub_private.dreame_shortcuts (home_id,device_id,floor_id,shortcut_id,revision,envelope)
        values (p_home,p_device,p_floor,p_shortcut,next_revision,value)
        on conflict (home_id,device_id,floor_id,shortcut_id) do update
            set revision = excluded.revision, envelope = excluded.envelope;
        result := jsonb_build_object('status','applied','revision',next_revision);
    end if;
    insert into homehub_private.dreame_shortcut_receipts (home_id,actor,mutation_id,request_hash,receipt)
    values (p_home,actor_id,p_mutation,request_digest,result);
    return result;
end;
$$;

create function public.homehub_dreame_shortcuts_read(
    p_home uuid, p_protocol integer, p_device uuid, p_floor bigint, p_after bigint
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_shortcuts_read(p_home,p_protocol,p_device,p_floor,p_after);
$$;

create function public.homehub_dreame_shortcut_mutate(
    p_home uuid, p_protocol integer, p_device uuid, p_floor bigint, p_shortcut uuid,
    p_mutation uuid, p_expected bigint, p_value jsonb
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_shortcut_mutate(p_home,p_protocol,p_device,p_floor,p_shortcut,p_mutation,p_expected,p_value);
$$;

revoke all on function homehub_private.require_dreame_envelope(jsonb),
    homehub_private.dreame_shortcuts_read(uuid,integer,uuid,bigint,bigint),
    homehub_private.dreame_shortcut_mutate(uuid,integer,uuid,bigint,uuid,uuid,bigint,jsonb),
    public.homehub_dreame_shortcuts_read(uuid,integer,uuid,bigint,bigint),
    public.homehub_dreame_shortcut_mutate(uuid,integer,uuid,bigint,uuid,uuid,bigint,jsonb)
    from public, anon, authenticated, service_role;
grant execute on function homehub_private.dreame_shortcuts_read(uuid,integer,uuid,bigint,bigint),
    homehub_private.dreame_shortcut_mutate(uuid,integer,uuid,bigint,uuid,uuid,bigint,jsonb),
    public.homehub_dreame_shortcuts_read(uuid,integer,uuid,bigint,bigint),
    public.homehub_dreame_shortcut_mutate(uuid,integer,uuid,bigint,uuid,uuid,bigint,jsonb)
    to authenticated;

commit;
