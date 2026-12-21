begin;

create table homehub_private.dreame_local_authority (
    home_id uuid not null references homehub_private.homes(id),
    device_id uuid not null,
    node_id uuid not null,
    request uuid not null,
    primary key (home_id,device_id)
);
alter table homehub_private.dreame_local_authority enable row level security;
revoke all on homehub_private.dreame_local_authority from public,anon,authenticated,service_role;

-- Both generations of cloud run admission and all manual dispatch permits
-- use these tables under the same household lock as local reservation.
create function homehub_private.dreame_guard_local_authority() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
    if exists(select from homehub_private.dreame_local_authority
              where home_id=new.home_id and device_id=new.device_id) then
        if tg_table_name='dreame_executor_readiness' then return null; end if;
        raise sqlstate 'PT409' using message='Dreame is reserved for local execution';
    end if;
    return new;
end;
$$;
revoke all on function homehub_private.dreame_guard_local_authority() from public,anon,authenticated,service_role;
create trigger dreame_local_run_guard before insert or update on homehub_private.dreame_lan_runs
    for each row execute function homehub_private.dreame_guard_local_authority();
create trigger dreame_local_manual_guard before insert or update on homehub_private.dreame_manual_control
    for each row execute function homehub_private.dreame_guard_local_authority();
create trigger dreame_local_readiness_guard before insert or update on homehub_private.dreame_executor_readiness
    for each row execute function homehub_private.dreame_guard_local_authority();

create function homehub_private.dreame_set_local_authority(
    p_home uuid,p_protocol integer,p_device uuid,p_request uuid,p_enable boolean
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    held homehub_private.dreame_local_authority%rowtype;
begin
    select n.node_id into node from homehub_private.nodes n
      where n.home_id=p_home and n.principal_id=actor and n.approved_at is not null and n.revoked_at is null;
    if node is null or p_device is null or p_request is null or p_enable is null
       or (p_enable and not exists(select from homehub_private.dreame_history_nodes
           where home_id=p_home and device_id=p_device and node_id=node and can_execute)) then
        raise sqlstate '42501' using message='Dreame local execution is not delegated';
    end if;
    select * into held from homehub_private.dreame_local_authority
      where home_id=p_home and device_id=p_device;
    if held.request is not null then
        if held.node_id is distinct from node or held.request is distinct from p_request then
            raise sqlstate 'PT409' using message='Dreame is reserved for another installation';
        end if;
        if not p_enable then
            delete from homehub_private.dreame_local_authority where home_id=p_home and device_id=p_device;
        end if;
        return p_enable;
    end if;
    if not p_enable then return false; end if;
    if exists(select from homehub_private.dreame_lan_runs where home_id=p_home and device_id=p_device
        and state in ('ready','dispatching','review'))
        or exists(select from homehub_private.dreame_manual_control where home_id=p_home and device_id=p_device
            and expires_at>clock_timestamp()) then
        raise sqlstate 'PT409' using message='Dreame cloud work must settle before local execution';
    end if;
    insert into homehub_private.dreame_local_authority(home_id,device_id,node_id,request)
        values(p_home,p_device,node,p_request);
    delete from homehub_private.dreame_executor_readiness where home_id=p_home and device_id=p_device;
    return true;
end;
$$;

create function public.homehub_dreame_set_local_authority(
    p_home uuid,p_protocol integer,p_device uuid,p_request uuid,p_enable boolean
) returns boolean language sql set search_path = '' as $$
    select homehub_private.dreame_set_local_authority(p_home,p_protocol,p_device,p_request,p_enable);
$$;
revoke all on function homehub_private.dreame_set_local_authority(uuid,integer,uuid,uuid,boolean),
    public.homehub_dreame_set_local_authority(uuid,integer,uuid,uuid,boolean) from public,anon,authenticated,service_role;
grant execute on function homehub_private.dreame_set_local_authority(uuid,integer,uuid,uuid,boolean),
    public.homehub_dreame_set_local_authority(uuid,integer,uuid,uuid,boolean) to authenticated;

commit;
