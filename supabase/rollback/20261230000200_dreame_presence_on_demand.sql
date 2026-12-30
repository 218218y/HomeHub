begin;

drop trigger bell_dreame_readiness_update on homehub_private.dreame_executor_readiness;
drop trigger bell_dreame_readiness on homehub_private.dreame_executor_readiness;
drop trigger dreame_run_needs_presence on homehub_private.dreame_lan_runs;
drop function homehub_private.dreame_run_needs_presence();

create or replace function homehub_private.dreame_engine_presence(
    p_home uuid,p_device uuid,p_node uuid,p_generation text,p_event text
) returns void language plpgsql set search_path = '' as $$
declare
    ability integer := case p_event
        when 'regular-rooms-v1' then 1 when 'regular-plan-v1' then 2 when 'regular-plan-stop-v2' then 3
        when 'regular-plan-map-hold-v1' then 4 when 'shortcut-v2' then 5 when 'area-plan-v1' then 6 else 0 end;
begin
    update homehub_private.dreame_history_nodes set recovery_protocol=true
      where home_id=p_home and device_id=p_device and not recovery_protocol;
    insert into homehub_private.dreame_executor_readiness(home_id,device_id,node_id,generation,observed_at,
        regular_rooms,extended_plans,stop_dispatch_v2,map_hold_v1,shortcut_v2,regular_area_v1)
      values(p_home,p_device,p_node,p_generation,clock_timestamp(),
        ability>=1,ability>=2,ability>=3,ability>=4,ability>=5,ability>=6)
      on conflict(home_id,device_id,node_id) do update set generation=excluded.generation,observed_at=excluded.observed_at,
        regular_rooms=excluded.regular_rooms,extended_plans=excluded.extended_plans,
        stop_dispatch_v2=excluded.stop_dispatch_v2,map_hold_v1=excluded.map_hold_v1,
        shortcut_v2=excluded.shortcut_v2,regular_area_v1=excluded.regular_area_v1;
end;
$$;

drop function homehub_private.dreame_run_in_play(homehub_private.dreame_lan_runs);
comment on column homehub_private.dreame_executor_readiness.observed_at is null;
update homehub_private.dreame_executor_readiness set observed_at=clock_timestamp() where observed_at>clock_timestamp();

commit;
