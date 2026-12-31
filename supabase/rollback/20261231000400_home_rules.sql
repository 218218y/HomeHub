begin;

create or replace function homehub_private.sync_heads(p_home uuid,p_protocol integer,p_node uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
    actor uuid := auth.uid();
    approved timestamptz;
    version integer;
    catalog bigint;
begin
    select n.approved_at,h.protocol,h.catalog_head into approved,version,catalog
    from homehub_private.homes h
    join homehub_private.principals p on p.home_id=h.id
    join homehub_private.nodes n on n.home_id=h.id and n.principal_id=p.user_id
    where h.id=p_home and p.user_id=actor and p.role='node' and p.revoked_at is null
        and n.node_id=p_node and n.revoked_at is null;
    if not found then raise sqlstate '42501' using message='HomeHub node denied'; end if;
    if p_protocol is distinct from version then raise sqlstate '22023' using message='HomeHub protocol mismatch'; end if;
    if approved is null then return jsonb_build_object('state','pending'); end if;
    return jsonb_build_object('state','approved','rank',homehub_private.executor_rank(p_home,p_node),'heads',jsonb_build_object(
        'catalog',catalog::text,
        'climate',coalesce((select revision from homehub_private.definition_streams where home_id=p_home and adapter='climate'),0)::text
            ||':'||(select md5(coalesce(string_agg(schedule_id::text||':'||revision::text,',' order by schedule_id),''))
                    from homehub_private.household_schedule_edits where home_id=p_home and adapter='climate'),
        'lighting',coalesce((select revision from homehub_private.definition_streams where home_id=p_home and adapter='lighting'),0)::text
            ||':'||(select md5(coalesce(string_agg(schedule_id::text||':'||revision::text,',' order by schedule_id),''))
                    from homehub_private.household_schedule_edits where home_id=p_home and adapter='lighting'),
        'camera',(select md5(coalesce(string_agg(id||':'||revision::text,',' order by id),''))
                  from homehub_private.camera_presentation where home_id=p_home)
            ||':'||(select md5(coalesce(string_agg(id||':'||revision::text,',' order by id),''))
                    from homehub_private.camera_angles where home_id=p_home),
        'dreame-default',(select md5(coalesce(string_agg(coalesce(device::text,'')||':'||revision::text,',' order by home_id),''))
                          from homehub_private.dreame_default_device where home_id=p_home),
        'dreame-cleaning',(select md5(coalesce(string_agg(device::text||':'||revision::text,',' order by device),''))
                           from homehub_private.dreame_cleaning_defaults where home_id=p_home),
        'dreame-alias',(select md5(coalesce(string_agg(device::text||':'||shortcut::text||':'||revision::text,',' order by device,shortcut),''))
                        from homehub_private.dreame_shortcut_alias where home_id=p_home),
        'dreame-shortcuts',(select md5(coalesce(string_agg(device_id::text||':'||floor_id::text||':'||revision::text,',' order by device_id,floor_id),''))
                            from homehub_private.dreame_shortcut_streams where home_id=p_home),
        'climate-timers',(select md5(coalesce(string_agg(key||':'||revision::text,',' order by key),''))
                          from homehub_private.climate_timers where home_id=p_home),
        'switcher-log',(select coalesce(max(seq),0) from homehub_private.switcher_log where home_id=p_home)::text,
        'aircare',(select md5(coalesce(string_agg(id::text||':'||revision::text,',' order by id),''))
                   from homehub_private.aircare_schedule where home_id=p_home)
            ||':'||(select md5(coalesce(string_agg(schedule::text||':'||admitted_at::text||':'||outcome,',' order by schedule),''))
                    from (select distinct on (schedule) schedule,admitted_at,outcome from homehub_private.aircare_occurrence
                          where home_id=p_home order by schedule,admitted_at desc) latest),
        'dreame-run',md5(
            coalesce((select string_agg(r.run_id::text||':'||r.state||':'||r.epoch::text||':'||r.stage::text||':'||
                          coalesce(r.permit::text,'')||':'||r.control_revision::text||':'||r.control_paused::text||':'||r.version::text,
                          ',' order by r.created_at,r.run_id)
                      from (select * from homehub_private.dreame_lan_runs where home_id=p_home order by created_at desc limit 4) r),'')
            ||'|'||coalesce((select string_agg(device_id::text||':'||node_id::text||':'||request::text,',' order by device_id)
                             from homehub_private.dreame_manual_control where home_id=p_home),'')
            ||'|'||coalesce((select string_agg(request::text||':'||state,',' order by request)
                             from homehub_private.dreame_running_control where home_id=p_home),'')
            ||'|'||coalesce((select string_agg(device_id::text||':'||node_id::text||':'||request::text,',' order by device_id)
                             from homehub_private.dreame_local_authority where home_id=p_home),'')
            ||'|'||coalesce((select string_agg(device_id::text||':'||node_id::text||':'||can_execute::text,',' order by device_id,node_id)
                             from homehub_private.dreame_history_nodes where home_id=p_home),'')
            ||'|'||coalesce((select string_agg(concat_ws(':',device_id,node_id,generation,regular_rooms,extended_plans,stop_dispatch_v2,
                                 map_hold_v1,shortcut_v2,regular_area_v1),',' order by device_id,node_id)
                             from homehub_private.dreame_executor_readiness where home_id=p_home),''))));
end;
$$;

drop function public.homehub_rules_read(uuid, integer);
drop function public.homehub_rules_runs(uuid, integer);
drop function public.homehub_rules_change(uuid, integer, uuid, jsonb, integer);
drop function public.homehub_rules_claim(uuid, integer, uuid, integer, timestamp, uuid, text);
drop function public.homehub_rules_finish(uuid, integer, uuid, jsonb);
drop table homehub_private.home_rule_runs;
drop table homehub_private.home_rules;
drop function homehub_private.valid_home_rule(jsonb);

commit;
