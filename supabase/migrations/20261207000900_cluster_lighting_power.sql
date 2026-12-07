begin;

create table homehub_private.lighting_power_bindings (
    home_id uuid not null,
    device_id uuid not null,
    node_id uuid not null,
    catalog_revision bigint not null,
    primary key (home_id,device_id,node_id),
    foreign key (home_id,device_id) references homehub_private.catalog_devices(home_id,id),
    foreign key (home_id,node_id) references homehub_private.nodes(home_id,node_id)
);

create table homehub_private.lighting_power_executions (
    home_id uuid not null,
    id uuid not null default gen_random_uuid(),
    device_id uuid not null,
    minute_utc timestamptz not null,
    node_id uuid not null,
    token uuid not null,
    plan jsonb not null,
    state text not null check (state in ('claimed','expired','dispatching','verified','unknown')),
    claim_deadline timestamptz not null,
    send_deadline timestamptz not null,
    catalog_revision bigint not null,
    outcome_power boolean,
    receipt_at timestamptz,
    primary key (home_id,id),
    unique (home_id,device_id,minute_utc),
    foreign key (home_id,device_id) references homehub_private.catalog_devices(home_id,id),
    foreign key (home_id,node_id) references homehub_private.nodes(home_id,node_id)
);
create unique index lighting_power_in_flight on homehub_private.lighting_power_executions(home_id,device_id)
    where state in ('claimed','dispatching','unknown');
alter table homehub_private.lighting_power_bindings enable row level security;
alter table homehub_private.lighting_power_executions enable row level security;
revoke all on homehub_private.lighting_power_bindings, homehub_private.lighting_power_executions
from public,anon,authenticated,service_role;

create function homehub_private.lighting_power_plan(p_home uuid,p_device uuid,p_minute timestamptz)
returns jsonb language sql stable set search_path = '' as $$
    with events as materialized (
        select homehub_private.canonical_occurrence(p_home,'lighting',d.id,p_device,x.stamp,e.edge,d.revision) candidate
        from homehub_private.definition_records d
        cross join lateral (
            select 'start'::text as edge,d.document->>'time' as event_time
            union all select 'end',d.document->>'end' where d.document->>'cadence'='range'
        ) e
        cross join lateral (
            select case when d.document->>'cadence'='once' then homehub_private.definition_once_instant(d.document->>'at')
                else homehub_private.first_israel_wall_time((p_minute at time zone 'Asia/Jerusalem')::date + e.event_time::time)
            end as stamp
        ) x
        where d.home_id=p_home and d.adapter='lighting' and d.kind='schedule'
          and d.document->'enabled'='true' and d.document->'devices' ? p_device::text
          and date_bin(interval '1 minute',x.stamp,'2000-01-01T00:00:00Z'::timestamptz)=p_minute
    ), eligible as (
        select candidate from events where candidate is not null and candidate->'skipped'='false'
    )
    select case when count(*)>0
          and count(distinct candidate->>'occurrenceUtc')=1
          and count(distinct candidate->'action')=1
          and bool_and(jsonb_typeof(candidate->'action'->'main_power')='boolean'
                       and (candidate->'action') - 'main_power'::text='{}')
        then jsonb_build_object('occurrenceUtc',min(candidate->>'occurrenceUtc'),
              'power',bool_and((candidate->'action'->>'main_power')::boolean),
              'members',jsonb_agg(candidate order by candidate->>'scheduleId',candidate->>'edge'))
    end from eligible;
$$;

create function homehub_private.lighting_power_binding(p_home uuid,p_protocol integer,p_node uuid,p_device uuid,p_revision bigint)
returns void language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_principal(p_home,p_protocol,array['owner']);
    if p_revision is null then
        delete from homehub_private.lighting_power_bindings where home_id=p_home and device_id=p_device and node_id=p_node;
        return;
    end if;
    if not exists(select from homehub_private.nodes where home_id=p_home and node_id=p_node and approved_at is not null and revoked_at is null)
       or not exists(select from homehub_private.catalog_devices where home_id=p_home and id=p_device and adapter='lighting'
                     and revision=p_revision and not deleted) then
        raise sqlstate '22023' using message='The approved node or catalog revision did not match';
    end if;
    insert into homehub_private.lighting_power_bindings values (p_home,p_device,p_node,p_revision)
        on conflict (home_id,device_id,node_id) do update set catalog_revision=excluded.catalog_revision;
end;
$$;

create function homehub_private.require_lighting_executor(p_home uuid,p_protocol integer,p_node uuid,p_version integer)
returns void language plpgsql set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
begin
    if p_version is distinct from 1 or not exists (
        select from homehub_private.nodes where home_id=p_home and node_id=p_node
          and principal_id=actor and approved_at is not null and revoked_at is null
    ) then raise sqlstate '42501' using message='Lighting executor denied'; end if;
end;
$$;

create function homehub_private.lighting_power_claim(p_home uuid,p_protocol integer,p_node uuid,p_version integer,p_device uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    now_db timestamptz;
    minute_candidate timestamptz;
    minute_due timestamptz;
    due_at timestamptz;
    candidate jsonb;
    catalog homehub_private.catalog_devices%rowtype;
    execution homehub_private.lighting_power_executions%rowtype;
begin
    perform homehub_private.require_lighting_executor(p_home,p_protocol,p_node,p_version);
    select d.* into catalog from homehub_private.catalog_devices d
        join homehub_private.lighting_power_bindings b on b.home_id=d.home_id and b.device_id=d.id
          and b.node_id=p_node and b.catalog_revision=d.revision
        where d.home_id=p_home and d.id=p_device and d.adapter='lighting' and not d.deleted;
    if not found then return null; end if;
    now_db := clock_timestamp();
    update homehub_private.lighting_power_executions set state='expired'
        where home_id=p_home and device_id=p_device and state='claimed' and claim_deadline<=now_db;
    update homehub_private.lighting_power_executions set state='unknown'
        where home_id=p_home and device_id=p_device and state='dispatching' and send_deadline<=now_db;
    if exists(select from homehub_private.lighting_power_executions
              where home_id=p_home and device_id=p_device and state in ('claimed','dispatching','unknown')) then return null; end if;

    minute_candidate := date_bin(interval '1 minute',now_db,'2000-01-01T00:00:00Z'::timestamptz);
    foreach minute_due in array array[minute_candidate-interval '1 minute',minute_candidate] loop
        candidate := homehub_private.lighting_power_plan(p_home,p_device,minute_due);
        due_at := (candidate->>'occurrenceUtc')::timestamptz;
        now_db := clock_timestamp();
        if due_at is null or now_db<due_at or now_db>=due_at+interval '12 seconds' then continue; end if;
        insert into homehub_private.lighting_power_executions as e
            (home_id,device_id,minute_utc,node_id,token,plan,state,claim_deadline,send_deadline,catalog_revision)
        values (p_home,p_device,minute_due,p_node,gen_random_uuid(),candidate,'claimed',
                least(now_db+interval '3 seconds',due_at+interval '12 seconds'),due_at+interval '12 seconds',catalog.revision)
        on conflict (home_id,device_id,minute_utc) do update
          set node_id=excluded.node_id,token=excluded.token,plan=excluded.plan,state=excluded.state,
              claim_deadline=excluded.claim_deadline,send_deadline=excluded.send_deadline,catalog_revision=excluded.catalog_revision
          where e.state='expired'
        returning * into execution;
        if found then
            return jsonb_build_object('id',execution.id,'token',execution.token,'vendorRef',catalog.vendor_ref,'power',candidate->'power');
        end if;
    end loop;
    return null;
end;
$$;

create function homehub_private.lighting_power_begin(p_home uuid,p_protocol integer,p_node uuid,p_version integer,p_id uuid,p_token uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    execution homehub_private.lighting_power_executions%rowtype;
    now_db timestamptz;
    budget integer;
begin
    perform homehub_private.require_lighting_executor(p_home,p_protocol,p_node,p_version);
    select * into execution from homehub_private.lighting_power_executions
        where home_id=p_home and id=p_id and node_id=p_node and token=p_token and state='claimed';
    if not found or not exists (
        select from homehub_private.lighting_power_bindings b join homehub_private.catalog_devices d
            on d.home_id=b.home_id and d.id=b.device_id and d.revision=b.catalog_revision
        where b.home_id=p_home and b.device_id=execution.device_id and b.node_id=p_node
          and b.catalog_revision=execution.catalog_revision and not d.deleted
    ) or execution.plan is distinct from homehub_private.lighting_power_plan(p_home,execution.device_id,execution.minute_utc)
    then return null; end if;
    now_db := clock_timestamp();
    budget := least(1000,floor(extract(epoch from execution.send_deadline-now_db)*1000)::integer);
    if now_db>=execution.claim_deadline or budget<=0 then return null; end if;
    update homehub_private.lighting_power_executions set state='dispatching' where home_id=p_home and id=p_id;
    return jsonb_build_object('budgetMs',budget);
end;
$$;

create function homehub_private.lighting_power_finish(p_home uuid,p_protocol integer,p_node uuid,p_version integer,
    p_id uuid,p_token uuid,p_observed boolean)
returns text language plpgsql security definer set search_path = '' as $$
declare
    execution homehub_private.lighting_power_executions%rowtype;
    outcome text;
begin
    perform homehub_private.require_lighting_executor(p_home,p_protocol,p_node,p_version);
    select * into execution from homehub_private.lighting_power_executions
        where home_id=p_home and id=p_id and node_id=p_node and token=p_token;
    if not found or execution.state not in ('dispatching','verified','unknown') then return null; end if;
    if execution.receipt_at is not null then return execution.state; end if;
    outcome := case when clock_timestamp()<execution.send_deadline+interval '10 seconds'
                    and p_observed is not distinct from (execution.plan->>'power')::boolean then 'verified' else 'unknown' end;
    update homehub_private.lighting_power_executions set state=outcome,outcome_power=p_observed,receipt_at=clock_timestamp()
        where home_id=p_home and id=p_id;
    return outcome;
end;
$$;

create function public.homehub_lighting_power_binding(p_home uuid,p_protocol integer,p_node uuid,p_device uuid,p_revision bigint)
returns void language sql set search_path='' as $$
    select homehub_private.lighting_power_binding(p_home,p_protocol,p_node,p_device,p_revision);
$$;
create function public.homehub_lighting_power_claim(p_home uuid,p_protocol integer,p_node uuid,p_version integer,p_device uuid)
returns jsonb language sql set search_path='' as $$
    select homehub_private.lighting_power_claim(p_home,p_protocol,p_node,p_version,p_device);
$$;
create function public.homehub_lighting_power_begin(p_home uuid,p_protocol integer,p_node uuid,p_version integer,p_id uuid,p_token uuid)
returns jsonb language sql set search_path='' as $$
    select homehub_private.lighting_power_begin(p_home,p_protocol,p_node,p_version,p_id,p_token);
$$;
create function public.homehub_lighting_power_finish(p_home uuid,p_protocol integer,p_node uuid,p_version integer,
    p_id uuid,p_token uuid,p_observed boolean)
returns text language sql set search_path='' as $$
    select homehub_private.lighting_power_finish(p_home,p_protocol,p_node,p_version,p_id,p_token,p_observed);
$$;

revoke all on function homehub_private.lighting_power_plan(uuid,uuid,timestamptz),
    homehub_private.require_lighting_executor(uuid,integer,uuid,integer)
from public,anon,authenticated,service_role;
revoke all on function
    homehub_private.lighting_power_binding(uuid,integer,uuid,uuid,bigint), public.homehub_lighting_power_binding(uuid,integer,uuid,uuid,bigint),
    homehub_private.lighting_power_claim(uuid,integer,uuid,integer,uuid), public.homehub_lighting_power_claim(uuid,integer,uuid,integer,uuid),
    homehub_private.lighting_power_begin(uuid,integer,uuid,integer,uuid,uuid), public.homehub_lighting_power_begin(uuid,integer,uuid,integer,uuid,uuid),
    homehub_private.lighting_power_finish(uuid,integer,uuid,integer,uuid,uuid,boolean), public.homehub_lighting_power_finish(uuid,integer,uuid,integer,uuid,uuid,boolean)
from public,anon,authenticated,service_role;
grant execute on function
    homehub_private.lighting_power_binding(uuid,integer,uuid,uuid,bigint), public.homehub_lighting_power_binding(uuid,integer,uuid,uuid,bigint),
    homehub_private.lighting_power_claim(uuid,integer,uuid,integer,uuid), public.homehub_lighting_power_claim(uuid,integer,uuid,integer,uuid),
    homehub_private.lighting_power_begin(uuid,integer,uuid,integer,uuid,uuid), public.homehub_lighting_power_begin(uuid,integer,uuid,integer,uuid,uuid),
    homehub_private.lighting_power_finish(uuid,integer,uuid,integer,uuid,uuid,boolean), public.homehub_lighting_power_finish(uuid,integer,uuid,integer,uuid,uuid,boolean)
to authenticated;

commit;
