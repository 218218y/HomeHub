begin;

create table homehub_private.dreame_writers (
    home_id uuid not null,
    node_id uuid not null,
    device_id uuid not null,
    floor_id bigint not null,
    primary key (home_id,node_id,device_id,floor_id),
    foreign key (home_id,node_id) references homehub_private.nodes on delete cascade
);
alter table homehub_private.dreame_writers enable row level security;
revoke all on table homehub_private.dreame_writers from public, anon, authenticated, service_role;

create function homehub_private.dreame_writer(
    p_home uuid, p_protocol integer, p_device uuid, p_floor bigint, p_node uuid, p_allow boolean
) returns void language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_principal(p_home,p_protocol,array['owner']);
    if p_device is null or p_floor is null or p_node is null or p_allow is null then
        raise sqlstate '22023' using message = 'Invalid Dreame writer binding';
    end if;
    if p_allow then
        if not exists (select from homehub_private.nodes where home_id = p_home and node_id = p_node
            and approved_at is not null and revoked_at is null) then
            raise sqlstate '42501' using message = 'Dreame writer requires an approved node';
        end if;
        insert into homehub_private.dreame_writers (home_id,node_id,device_id,floor_id)
        values (p_home,p_node,p_device,p_floor) on conflict do nothing;
    else
        delete from homehub_private.dreame_writers where home_id = p_home and node_id = p_node
            and device_id = p_device and floor_id = p_floor;
    end if;
end;
$$;

create function public.homehub_dreame_writer(
    p_home uuid, p_protocol integer, p_device uuid, p_floor bigint, p_node uuid, p_allow boolean
) returns void language sql set search_path = '' as $$
    select homehub_private.dreame_writer(p_home,p_protocol,p_device,p_floor,p_node,p_allow);
$$;

revoke all on function homehub_private.dreame_writer(uuid,integer,uuid,bigint,uuid,boolean),
    public.homehub_dreame_writer(uuid,integer,uuid,bigint,uuid,boolean) from public, anon, authenticated, service_role;
grant execute on function homehub_private.dreame_writer(uuid,integer,uuid,bigint,uuid,boolean),
    public.homehub_dreame_writer(uuid,integer,uuid,bigint,uuid,boolean) to authenticated;

create or replace function homehub_private.dreame_shortcut_mutate(
    p_home uuid, p_protocol integer, p_device uuid, p_floor bigint, p_shortcut uuid,
    p_mutation uuid, p_expected bigint, p_value jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor_id uuid := homehub_private.require_principal(p_home,p_protocol,array['owner','node']);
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
    if not exists (select from homehub_private.principals where home_id = p_home and user_id = actor_id and role = 'owner')
        and not exists (
            select from homehub_private.dreame_writers w join homehub_private.nodes n using (home_id,node_id)
            where w.home_id = p_home and w.device_id = p_device and w.floor_id = p_floor
                and n.principal_id = actor_id and n.approved_at is not null and n.revoked_at is null
        ) then
        raise sqlstate '42501' using message = 'Dreame shortcut write is not delegated';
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

commit;
