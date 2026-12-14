begin;

create function homehub_private.dreame_ready_extended_executor(p_home uuid,p_protocol integer,p_device uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
    executor uuid;
begin
    perform homehub_private.dreame_has_manual_control(p_home,p_protocol,p_device);
    select e.node_id into executor
      from homehub_private.dreame_executor_readiness e
      join homehub_private.dreame_history_nodes b using(home_id,device_id,node_id)
      join homehub_private.nodes n using(home_id,node_id)
      join homehub_private.principals p on p.home_id=n.home_id and p.user_id=n.principal_id
      left join homehub_private.dreame_executor_priority rank
        on rank.home_id=e.home_id and rank.device_id=e.device_id and rank.node_id=e.node_id
      where e.home_id=p_home and e.device_id=p_device and e.extended_plans and e.regular_rooms
        and e.observed_at>clock_timestamp()-interval '10 seconds'
        and b.can_execute and n.revoked_at is null and n.approved_at is not null
        and p.role='node' and p.revoked_at is null
      order by rank.position nulls last,e.node_id limit 1;
    return executor;
end;
$$;

create function public.homehub_dreame_ready_extended_executor(p_home uuid,p_protocol integer,p_device uuid)
returns uuid language sql set search_path = '' as $$
    select homehub_private.dreame_ready_extended_executor(p_home,p_protocol,p_device);
$$;
revoke all on function public.homehub_dreame_ready_extended_executor(uuid,integer,uuid),
    homehub_private.dreame_ready_extended_executor(uuid,integer,uuid) from public,anon,authenticated,service_role;
grant execute on function public.homehub_dreame_ready_extended_executor(uuid,integer,uuid),
    homehub_private.dreame_ready_extended_executor(uuid,integer,uuid) to authenticated;

commit;
