begin;

create function homehub_private.valid_aircare_dated(v jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
begin
    if v is null then return true; end if;
    if jsonb_typeof(v)<>'object' or not homehub_private.valid_aircare_schedule(v-array['date','sensor','threshold']) then return false; end if;
    if (v ? 'sensor' or v ? 'threshold') and not coalesce(jsonb_typeof(v->'sensor')='string'
        and v->>'sensor' ~ '^[0-9a-f]{8}$' and jsonb_typeof(v->'threshold')='number'
        and v->>'threshold' ~ '^([1-9][0-9]{0,2}|1000)$',false) then return false; end if;
    if not v ? 'date' then return true; end if;
    return coalesce(jsonb_typeof(v->'date')='string' and v->>'date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        and (v->>'days')::integer=(1<<extract(dow from (v->>'date')::date)::integer),false);
exception when datetime_field_overflow or invalid_datetime_format then return false;
end;
$$;

create function public.homehub_aircare_schedule_mutate_v3(p_home uuid,p_protocol integer,p_id uuid,p_value jsonb,
    p_expected integer,p_mutation uuid,p_previous uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    u uuid;
    r homehub_private.aircare_schedule%rowtype;
    conflict boolean;
begin
    u := homehub_private.dreame_default_device_actor(p_home,p_protocol);
    perform from homehub_private.homes where id=p_home for update;
    u := homehub_private.dreame_default_device_actor(p_home,p_protocol);
    if p_id is null or p_expected is null or p_expected < 0 or p_mutation is null
        or not homehub_private.valid_aircare_dated(p_value) then
        raise sqlstate '22023' using message='Invalid AirCare schedule';
    end if;
    select * into r from homehub_private.aircare_schedule where home_id=p_home and id=p_id;
    if r.actor=u and r.mutation=p_mutation then
        conflict := r.value is distinct from p_value;
    elsif coalesce(r.revision,0)=p_expected or (r.actor=u and r.mutation=p_previous) then
        if r.id is null and (select count(*) from homehub_private.aircare_schedule where home_id=p_home)>=512 then
            raise sqlstate '22023' using message='AirCare schedule limit reached';
        end if;
        -- Even identical overlapping definitions would make the receipt ambiguous.
        if p_value->'enabled'='true'::jsonb and exists(
            select from homehub_private.aircare_schedule s where s.home_id=p_home and s.id<>p_id
              and s.value->'enabled'='true'::jsonb and s.value->>'device'=p_value->>'device'
              and s.value->'minute'=p_value->'minute'
              and (not s.value ? 'date' or (s.value->>'date')::date + make_interval(mins=>(s.value->>'minute')::integer) >= date_trunc('minute',clock_timestamp() at time zone 'Asia/Jerusalem'))
              and (not (s.value ? 'date' and p_value ? 'date') or s.value->>'date'=p_value->>'date')
              and ((s.value->>'days')::integer & (p_value->>'days')::integer)<>0
        ) then
            return jsonb_build_object('conflict',true,'row',case when r.id is not null then jsonb_build_object('value',r.value,'revision',r.revision) end);
        end if;
        insert into homehub_private.aircare_schedule(home_id,id,value,revision,actor,mutation)
        values(p_home,p_id,p_value,coalesce(r.revision,0)+1,u,p_mutation)
        on conflict(home_id,id) do update set value=excluded.value,revision=excluded.revision,actor=excluded.actor,mutation=excluded.mutation
            ,updated_at=clock_timestamp()
        returning * into r;
        conflict := false;
    else conflict := true;
    end if;
    return jsonb_build_object('conflict',conflict,'row',case when r.id is not null then jsonb_build_object('value',r.value,'revision',r.revision) end);
end;
$$;

create or replace function homehub_private.aircare_claim_at_base(p_home uuid,u uuid,p_id uuid,p_revision integer,
    p_device text,p_model text,utc_now timestamptz) returns jsonb
language plpgsql set search_path = '' as $$
declare
    v jsonb;
    local_now timestamp;
    minute_no integer;
    permit_id uuid := gen_random_uuid();
begin
    local_now := utc_now at time zone 'Asia/Jerusalem';
    minute_no := extract(hour from local_now)::integer*60 + extract(minute from local_now)::integer;
    select value into v from homehub_private.aircare_schedule where home_id=p_home and id=p_id and revision=p_revision
      and updated_at < date_trunc('minute',utc_now);
    if v is null or v->'enabled' <> 'true'::jsonb or v->>'device' is distinct from p_device
       or v->>'model' is distinct from p_model or (v->>'minute')::integer<>minute_no
       or ((v->>'days')::integer & (1 << extract(dow from local_now)::integer))=0
       or (v ? 'date' and v->>'date'<>to_char(local_now,'YYYY-MM-DD'))
       or extract(second from local_now)>=12 then return null; end if;
    -- A response lost after commit consumes this occurrence. No physical replay.
    insert into homehub_private.aircare_occurrence(home_id,device,local_day,local_minute,schedule,revision,actor,permit,power,admitted_at)
    values(p_home,p_device,local_now::date,minute_no,p_id,p_revision,u,permit_id,(v->>'power')::boolean,utc_now)
    on conflict(home_id,device,local_day,local_minute) do nothing;
    if not found then return null; end if;
    -- Keep 14 days of receipts, including the civil-time fold key.
    delete from homehub_private.aircare_occurrence where home_id=p_home and local_day<local_now::date-14;
    return jsonb_build_object('permit',permit_id,'device',p_device,'power',(v->>'power')::boolean,
        'remainingMs',floor((12-extract(second from local_now))*1000));
end;
$$;

create or replace function public.homehub_aircare_schedule_read_v3(p_home uuid,p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_approved_node_reader(p_home,p_protocol,'HomeHub Dreame default robot access denied');
    return jsonb_build_object('dated',true,'serverNow',extract(epoch from clock_timestamp())*1000,
        'items',coalesce((select jsonb_object_agg(s.id,jsonb_build_object('value',s.value,'revision',s.revision,
            'last',(select jsonb_build_object('at',extract(epoch from o.admitted_at)*1000,'outcome',o.outcome)
                    from homehub_private.aircare_occurrence o where o.home_id=s.home_id and o.schedule=s.id
                    order by o.admitted_at desc limit 1))) from homehub_private.aircare_schedule s where s.home_id=p_home),'{}'::jsonb));
end;
$$;

create or replace function public.homehub_aircare_schedule_read_v2(p_home uuid,p_protocol integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_approved_node_reader(p_home,p_protocol,'HomeHub Dreame default robot access denied');
    return jsonb_build_object('serverNow',extract(epoch from clock_timestamp())*1000,
        'items',coalesce((select jsonb_object_agg(s.id,jsonb_build_object('value',s.value,'revision',s.revision,
            'last',(select jsonb_build_object('at',extract(epoch from o.admitted_at)*1000,'outcome',o.outcome)
                    from homehub_private.aircare_occurrence o where o.home_id=s.home_id and o.schedule=s.id
                    order by o.admitted_at desc limit 1))) from homehub_private.aircare_schedule s where s.home_id=p_home and not coalesce(s.value ?| array['date','sensor'],false)),'{}'::jsonb));
end;
$$;

create or replace function public.homehub_aircare_schedule_mutate_v2(p_home uuid,p_protocol integer,p_id uuid,p_value jsonb,
    p_expected integer,p_mutation uuid,p_previous uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
    perform homehub_private.dreame_default_device_actor(p_home,p_protocol);
    perform from homehub_private.homes where id=p_home for update;
    perform homehub_private.dreame_default_device_actor(p_home,p_protocol);
    if p_value ?| array['date','sensor'] or exists(select from homehub_private.aircare_schedule
        where home_id=p_home and id=p_id and value ?| array['date','sensor']) then
        return jsonb_build_object('conflict',true,'row',null);
    end if;
    return public.homehub_aircare_schedule_mutate_v3(p_home,p_protocol,p_id,p_value,p_expected,p_mutation,p_previous);
end;
$$;

revoke all on function homehub_private.valid_aircare_dated(jsonb),
    public.homehub_aircare_schedule_mutate_v3(uuid,integer,uuid,jsonb,integer,uuid,uuid),
    public.homehub_aircare_schedule_read_v3(uuid,integer) from public,anon,authenticated,service_role;
grant execute on function public.homehub_aircare_schedule_mutate_v3(uuid,integer,uuid,jsonb,integer,uuid,uuid),
    public.homehub_aircare_schedule_read_v3(uuid,integer) to authenticated;

create function public.homehub_aircare_schedule_claim_v3(p_home uuid,p_protocol integer,p_id uuid,p_revision integer,
    p_device text,p_model text,p_sample jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare u uuid; v jsonb; instant timestamptz;
begin
    perform homehub_private.dreame_default_device_actor(p_home,p_protocol);
    perform from homehub_private.homes where id=p_home for update;
    u:=homehub_private.dreame_default_device_actor(p_home,p_protocol);
    select value into v from homehub_private.aircare_schedule where home_id=p_home and id=p_id and revision=p_revision;
    instant:=clock_timestamp();
    if v ? 'sensor' then
        if not coalesce(p_sample->>'sensor'=v->>'sensor' and jsonb_typeof(p_sample->'checkedAt')='number'
            and extract(epoch from instant)-(p_sample->>'checkedAt')::numeric between -3 and 45
            and jsonb_typeof(p_sample->'pm25')='number'
            and (p_sample->>'pm25')::numeric between (v->>'threshold')::integer and 1000,false)
            then return null; end if;
    end if;
    return homehub_private.aircare_claim_at_v2(p_home,u,p_id,p_revision,p_device,p_model,instant);
end;
$$;

create or replace function public.homehub_aircare_schedule_claim_v2(p_home uuid,p_protocol integer,p_id uuid,p_revision integer,
    p_device text,p_model text) returns jsonb language sql security definer set search_path='' as $$
    select public.homehub_aircare_schedule_claim_v3(p_home,p_protocol,p_id,p_revision,p_device,p_model,null);
$$;

revoke all on function public.homehub_aircare_schedule_claim_v3(uuid,integer,uuid,integer,text,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.homehub_aircare_schedule_claim_v3(uuid,integer,uuid,integer,text,text,jsonb) to authenticated;
commit;
