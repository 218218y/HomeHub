begin;

-- A computer that can drive the robot said so every few seconds, day and night, because every rule
-- counts it as ready for ten seconds after observed_at. That pace matters only while a run needs a
-- computer that acts now. Between runs, and while a map is only held for a cleaning that the robot
-- does by itself, one report now stands for a minute and a half.
--
-- observed_at is therefore the last moment that the computer vouched for, and may lie ahead. The
-- start of a run, or the request to remove a held map, brings it back to the present: from then on
-- every computer has ten seconds to show itself again, and one that is gone is passed over as before.
comment on column homehub_private.dreame_executor_readiness.observed_at is
    'The last moment for which the computer vouched. Ahead of the clock while no run is in play.';

create function homehub_private.dreame_run_in_play(r homehub_private.dreame_lan_runs)
returns boolean language sql immutable set search_path = '' as $$
    select r.state in ('ready','dispatching','review') and (r.map_held_at is null or r.cancel_requested);
$$;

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
        clock_timestamp()+case when in_play then interval '0 seconds' else interval '80 seconds' end,
        ability>=1,ability>=2,ability>=3,ability>=4,ability>=5,ability>=6)
      on conflict(home_id,device_id,node_id) do update set generation=excluded.generation,observed_at=excluded.observed_at,
        regular_rooms=excluded.regular_rooms,extended_plans=excluded.extended_plans,
        stop_dispatch_v2=excluded.stop_dispatch_v2,map_hold_v1=excluded.map_hold_v1,
        shortcut_v2=excluded.shortcut_v2,regular_area_v1=excluded.regular_area_v1;
end;
$$;

create function homehub_private.dreame_run_needs_presence()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
    if homehub_private.dreame_run_in_play(new) and (tg_op='INSERT' or not homehub_private.dreame_run_in_play(old)) then
        update homehub_private.dreame_executor_readiness set observed_at=clock_timestamp()
          where home_id=new.home_id and device_id=new.device_id and observed_at>clock_timestamp();
    end if;
    return null;
end;
$$;
create trigger dreame_run_needs_presence after insert or update on homehub_private.dreame_lan_runs
    for each row execute function homehub_private.dreame_run_needs_presence();

-- The other computers hear when one appears, leaves, returns or changes what it can do, and no longer
-- have to ask for it. A repeated report changes none of these and never rings.
create trigger bell_dreame_readiness after insert or delete on homehub_private.dreame_executor_readiness
    for each row execute function homehub_private.bell_changed('dreame-run');
create trigger bell_dreame_readiness_update after update on homehub_private.dreame_executor_readiness
    for each row when ((old.generation,old.regular_rooms,old.extended_plans,old.stop_dispatch_v2,old.map_hold_v1,old.shortcut_v2,old.regular_area_v1)
        is distinct from (new.generation,new.regular_rooms,new.extended_plans,new.stop_dispatch_v2,new.map_hold_v1,new.shortcut_v2,new.regular_area_v1)
        or new.observed_at-old.observed_at>interval '100 seconds')
    execute function homehub_private.bell_changed('dreame-run');

revoke all on function homehub_private.dreame_run_in_play(homehub_private.dreame_lan_runs),
    homehub_private.dreame_run_needs_presence()
    from public, anon, authenticated, service_role;

commit;
