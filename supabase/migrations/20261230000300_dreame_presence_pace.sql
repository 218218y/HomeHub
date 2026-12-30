begin;

-- Between runs a computer that can drive the robot now reports every five minutes, together with the
-- slow question of what changed, and one report stands a little longer than that. The start of a run
-- still brings every report back to the present and gives each computer ten seconds to show itself.
create or replace function homehub_private.dreame_engine_presence(
    p_home uuid,p_device uuid,p_node uuid,p_generation text,p_event text
) returns void language plpgsql set search_path = '' as $$
declare
    ability integer := case p_event
        when 'regular-rooms-v1' then 1 when 'regular-plan-v1' then 2 when 'regular-plan-stop-v2' then 3
        when 'regular-plan-map-hold-v1' then 4 when 'shortcut-v2' then 5 when 'area-plan-v1' then 6 else 0 end;
    in_play boolean := exists(select from homehub_private.dreame_lan_runs r
        where r.home_id=p_home and r.device_id=p_device and homehub_private.dreame_run_in_play(r));
begin
    update homehub_private.dreame_history_nodes set recovery_protocol=true
      where home_id=p_home and device_id=p_device and not recovery_protocol;
    insert into homehub_private.dreame_executor_readiness(home_id,device_id,node_id,generation,observed_at,
        regular_rooms,extended_plans,stop_dispatch_v2,map_hold_v1,shortcut_v2,regular_area_v1)
      values(p_home,p_device,p_node,p_generation,
        clock_timestamp()+case when in_play then interval '0 seconds' else interval '330 seconds' end,
        ability>=1,ability>=2,ability>=3,ability>=4,ability>=5,ability>=6)
      on conflict(home_id,device_id,node_id) do update set generation=excluded.generation,observed_at=excluded.observed_at,
        regular_rooms=excluded.regular_rooms,extended_plans=excluded.extended_plans,
        stop_dispatch_v2=excluded.stop_dispatch_v2,map_hold_v1=excluded.map_hold_v1,
        shortcut_v2=excluded.shortcut_v2,regular_area_v1=excluded.regular_area_v1;
end;
$$;

-- A computer returns when its last report no longer stood. Before, the length of the step told it,
-- and that depended on the pace of the reports.
drop trigger bell_dreame_readiness_update on homehub_private.dreame_executor_readiness;
create trigger bell_dreame_readiness_update after update on homehub_private.dreame_executor_readiness
    for each row when ((old.generation,old.regular_rooms,old.extended_plans,old.stop_dispatch_v2,old.map_hold_v1,old.shortcut_v2,old.regular_area_v1)
        is distinct from (new.generation,new.regular_rooms,new.extended_plans,new.stop_dispatch_v2,new.map_hold_v1,new.shortcut_v2,new.regular_area_v1)
        or old.observed_at<clock_timestamp()-interval '10 seconds')
    execute function homehub_private.bell_changed('dreame-run');

commit;
