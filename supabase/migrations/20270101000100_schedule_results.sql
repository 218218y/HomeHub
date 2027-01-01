begin;

-- Every computer of the home may tell that a shared schedule was not carried out, and why, also when another computer
-- did it or nobody did. An outcome says what happened to the device, so a command that a person replaced in the
-- meantime is no failure.
alter table homehub_private.household_schedule_dispatch drop constraint household_schedule_dispatch_outcome_check;
alter table homehub_private.household_schedule_dispatch add constraint household_schedule_dispatch_outcome_check
    check (outcome in ('unknown','verified','rejected','unreachable','unsupported','superseded'));

create or replace function public.homehub_household_schedule_finish(p_home uuid,p_protocol integer,p_permit uuid,p_outcome text)
returns void language plpgsql security definer set search_path='' as $$
declare v_actor uuid:=homehub_private.dreame_default_device_actor(p_home,p_protocol);
begin
    if p_outcome is null or p_outcome not in ('unknown','verified','rejected','unreachable','unsupported','superseded') then
        raise sqlstate '22023';
    end if;
    update homehub_private.household_schedule_dispatch set outcome=p_outcome
    where home_id=p_home and permit=p_permit and household_schedule_dispatch.actor=v_actor and outcome='unknown';
end;
$$;

-- Asked only after a schedule had to act. Oldest first, so a list that is cut short is continued from its end.
create function public.homehub_household_schedule_results(p_home uuid,p_protocol integer,p_since double precision)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
    since timestamptz := to_timestamp(p_since);
begin
    perform homehub_private.dreame_default_device_actor(p_home,p_protocol);
    if p_since is null or not isfinite(since) then raise sqlstate '22023'; end if;
    return (select coalesce(jsonb_agg(jsonb_build_object('adapter',run.adapter,'device',run.vendor_ref,
            'at',floor(extract(epoch from run.minute)*1000),'outcome',run.outcome) order by run.minute),'[]')
        from (select device.adapter,device.vendor_ref,dispatch.minute,dispatch.outcome
            from homehub_private.household_schedule_dispatch dispatch
            join homehub_private.catalog_devices device on device.home_id=dispatch.home_id and device.id=dispatch.device_id
            where dispatch.home_id=p_home and dispatch.minute>=greatest(since,clock_timestamp()-interval '8 days')
            order by dispatch.minute limit 2000) run);
end;
$$;

revoke all on function public.homehub_household_schedule_results(uuid,integer,double precision) from public,anon,authenticated,service_role;
grant execute on function public.homehub_household_schedule_results(uuid,integer,double precision) to authenticated;

commit;
