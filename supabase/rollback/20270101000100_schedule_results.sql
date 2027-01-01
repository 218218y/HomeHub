begin;

drop function public.homehub_household_schedule_results(uuid,integer,double precision);

create or replace function public.homehub_household_schedule_finish(p_home uuid,p_protocol integer,p_permit uuid,p_outcome text)
returns void language plpgsql security definer set search_path='' as $$
declare v_actor uuid:=homehub_private.dreame_default_device_actor(p_home,p_protocol);
begin
    if p_outcome not in ('unknown','verified','rejected') then raise sqlstate '22023'; end if;
    update homehub_private.household_schedule_dispatch set outcome=p_outcome
    where home_id=p_home and permit=p_permit and household_schedule_dispatch.actor=v_actor and outcome='unknown';
end;
$$;

update homehub_private.household_schedule_dispatch set outcome='rejected'
    where outcome in ('unreachable','unsupported','superseded');
alter table homehub_private.household_schedule_dispatch drop constraint household_schedule_dispatch_outcome_check;
alter table homehub_private.household_schedule_dispatch add constraint household_schedule_dispatch_outcome_check
    check (outcome in ('unknown','verified','rejected'));

commit;
