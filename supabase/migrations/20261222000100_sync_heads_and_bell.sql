begin;

-- One cheap, lock-free answer to "what changed?" for a whole household, plus a Realtime
-- "bell" that tells connected computers to ask. The heads are digests of the real data, so
-- they are always correct; the bell is only a hint that makes them ask sooner. A missed bell
-- costs latency, never correctness, and a database without Realtime simply never rings.

create function homehub_private.sync_heads(p_home uuid,p_protocol integer,p_node uuid)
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
    return jsonb_build_object('state','approved','heads',jsonb_build_object(
        'catalog',catalog::text,
        'climate',coalesce((select revision from homehub_private.definition_streams where home_id=p_home and adapter='climate'),0)::text
            ||':'||(select md5(coalesce(string_agg(schedule_id::text||':'||revision::text,',' order by schedule_id),''))
                    from homehub_private.household_schedule_edits where home_id=p_home and adapter='climate'),
        'lighting',coalesce((select revision from homehub_private.definition_streams where home_id=p_home and adapter='lighting'),0)::text
            ||':'||(select md5(coalesce(string_agg(schedule_id::text||':'||revision::text,',' order by schedule_id),''))
                    from homehub_private.household_schedule_edits where home_id=p_home and adapter='lighting'),
        'camera',(select md5(coalesce(string_agg(id||':'||revision::text,',' order by id),''))
                  from homehub_private.camera_presentation where home_id=p_home),
        'dreame-default',(select md5(coalesce(string_agg(coalesce(device::text,'')||':'||revision::text,',' order by home_id),''))
                          from homehub_private.dreame_default_device where home_id=p_home),
        'dreame-cleaning',(select md5(coalesce(string_agg(device::text||':'||revision::text,',' order by device),''))
                           from homehub_private.dreame_cleaning_defaults where home_id=p_home),
        'dreame-alias',(select md5(coalesce(string_agg(device::text||':'||shortcut::text||':'||revision::text,',' order by device,shortcut),''))
                        from homehub_private.dreame_shortcut_alias where home_id=p_home),
        'dreame-shortcuts',(select md5(coalesce(string_agg(device_id::text||':'||floor_id::text||':'||revision::text,',' order by device_id,floor_id),''))
                            from homehub_private.dreame_shortcut_streams where home_id=p_home),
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
                             from homehub_private.dreame_history_nodes where home_id=p_home),''))));
end;
$$;

create function public.homehub_sync_heads(p_home uuid,p_protocol integer,p_node uuid)
returns jsonb language sql stable set search_path = '' as $$
    select homehub_private.sync_heads(p_home,p_protocol,p_node);
$$;

-- Hosted Supabase authorizes a private Realtime channel with a row policy on
-- realtime.messages. The channel name is "home:<household id>".
create function homehub_private.hears_bell(p_topic text)
returns boolean language sql stable security definer set search_path = '' as $$
    select exists (
        select from homehub_private.principals p
        where p_topic = 'home:'||p.home_id::text and p.user_id=auth.uid() and p.revoked_at is null
            and (p.role='owner' and auth.jwt()->>'aal'='aal2'
                 or p.role='node' and exists (select from homehub_private.nodes n
                     where n.home_id=p.home_id and n.principal_id=p.user_id and n.approved_at is not null and n.revoked_at is null))
    );
$$;

-- Failure here must never block the data change that caused it, so every send is isolated.
create function homehub_private.bell(p_home uuid,p_scope text)
returns void language plpgsql security definer set search_path = '' as $$
declare
    flag text := 'homehub.bell_'||md5(p_home::text||':'||p_scope);
begin
    if current_setting(flag,true)='1' then return; end if;
    perform set_config(flag,'1',true);
    begin
        if to_regprocedure('realtime.send(jsonb,text,text,boolean)') is not null then
            perform realtime.send(jsonb_build_object('scope',p_scope),'bell','home:'||p_home::text,true);
        end if;
    exception when others then null;
    end;
end;
$$;

create function homehub_private.bell_changed()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
    changed jsonb := to_jsonb(case when tg_op='DELETE' then old else new end);
    scope text := tg_argv[0];
begin
    if scope = 'adapter' then scope := changed->>'adapter'; end if;
    perform homehub_private.bell(coalesce(changed->>'home_id',changed->>'id')::uuid,scope);
    return null;
end;
$$;

create trigger bell_catalog after update of catalog_head on homehub_private.homes
    for each row when (old.catalog_head is distinct from new.catalog_head) execute function homehub_private.bell_changed('catalog');
create trigger bell_definitions after insert or update or delete on homehub_private.definition_streams
    for each row execute function homehub_private.bell_changed('adapter');
create trigger bell_household after insert or update or delete on homehub_private.household_schedule_edits
    for each row execute function homehub_private.bell_changed('adapter');
create trigger bell_camera after insert or update or delete on homehub_private.camera_presentation
    for each row execute function homehub_private.bell_changed('camera');
create trigger bell_dreame_default after insert or update or delete on homehub_private.dreame_default_device
    for each row execute function homehub_private.bell_changed('dreame-default');
create trigger bell_dreame_cleaning after insert or update or delete on homehub_private.dreame_cleaning_defaults
    for each row execute function homehub_private.bell_changed('dreame-cleaning');
create trigger bell_dreame_alias after insert or update or delete on homehub_private.dreame_shortcut_alias
    for each row execute function homehub_private.bell_changed('dreame-alias');
create trigger bell_dreame_shortcuts after insert or update or delete on homehub_private.dreame_shortcut_streams
    for each row execute function homehub_private.bell_changed('dreame-shortcuts');
create trigger bell_aircare after insert or update or delete on homehub_private.aircare_schedule
    for each row execute function homehub_private.bell_changed('aircare');
create trigger bell_aircare_occurrence after insert or update or delete on homehub_private.aircare_occurrence
    for each row execute function homehub_private.bell_changed('aircare');
create trigger bell_dreame_run_insert after insert or delete on homehub_private.dreame_lan_runs
    for each row execute function homehub_private.bell_changed('dreame-run');
create trigger bell_dreame_run_update after update on homehub_private.dreame_lan_runs
    for each row when ((old.state,old.epoch,old.stage,old.owner_node,old.permit,old.control_revision,old.control_paused,old.version)
        is distinct from (new.state,new.epoch,new.stage,new.owner_node,new.permit,new.control_revision,new.control_paused,new.version))
    execute function homehub_private.bell_changed('dreame-run');
create trigger bell_dreame_manual after insert or update or delete on homehub_private.dreame_manual_control
    for each row execute function homehub_private.bell_changed('dreame-run');
create trigger bell_dreame_control after insert or update or delete on homehub_private.dreame_running_control
    for each row execute function homehub_private.bell_changed('dreame-run');
create trigger bell_dreame_authority after insert or update or delete on homehub_private.dreame_local_authority
    for each row execute function homehub_private.bell_changed('dreame-run');
create trigger bell_dreame_history_nodes after insert or update or delete on homehub_private.dreame_history_nodes
    for each row execute function homehub_private.bell_changed('dreame-run');

revoke all on function homehub_private.sync_heads(uuid,integer,uuid),
    homehub_private.hears_bell(text),
    homehub_private.bell(uuid,text),
    homehub_private.bell_changed(),
    public.homehub_sync_heads(uuid,integer,uuid)
    from public,anon,authenticated,service_role;
grant execute on function homehub_private.sync_heads(uuid,integer,uuid),
    homehub_private.hears_bell(text),
    public.homehub_sync_heads(uuid,integer,uuid) to authenticated;

do $policy$
begin
    if to_regclass('realtime.messages') is not null then
        execute 'drop policy if exists homehub_receive_bell on realtime.messages';
        execute $p$create policy homehub_receive_bell on realtime.messages for select to authenticated
            using (realtime.messages.extension = 'broadcast' and homehub_private.hears_bell(realtime.topic()))$p$;
    end if;
end;
$policy$;

commit;
