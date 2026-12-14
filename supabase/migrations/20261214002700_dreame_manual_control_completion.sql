begin;

create function homehub_private.dreame_finish_manual_control(p_home uuid,p_protocol integer,p_device uuid,p_request uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
begin
    select n.node_id into node from homehub_private.dreame_history_nodes b join homehub_private.nodes n using(home_id,node_id)
      where b.home_id=p_home and b.device_id=p_device and n.principal_id=actor
        and n.approved_at is not null and n.revoked_at is null;
    if node is null or p_request is null then raise sqlstate '42501' using message='Dreame manual control is not delegated'; end if;
    -- Keep the request as a tombstone until another holder acquires the slot.
    -- Late completion must not shorten another request's write window.
    update homehub_private.dreame_manual_control set expires_at=least(expires_at,clock_timestamp())
      where home_id=p_home and device_id=p_device and node_id=node and request=p_request;
    return found;
end;
$$;

create function public.homehub_dreame_finish_manual_control(p_home uuid,p_protocol integer,p_device uuid,p_request uuid)
returns boolean language sql set search_path = '' as $$
    select homehub_private.dreame_finish_manual_control(p_home,p_protocol,p_device,p_request);
$$;
revoke all on function public.homehub_dreame_finish_manual_control(uuid,integer,uuid,uuid),
    homehub_private.dreame_finish_manual_control(uuid,integer,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.homehub_dreame_finish_manual_control(uuid,integer,uuid,uuid),
    homehub_private.dreame_finish_manual_control(uuid,integer,uuid,uuid) to authenticated;

commit;
