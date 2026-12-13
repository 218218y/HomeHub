begin;

create table homehub_private.dreame_lan_nodes (
    home_id uuid not null,
    device_id uuid not null,
    node_id uuid not null,
    primary key (home_id,device_id,node_id),
    foreign key (home_id,node_id) references homehub_private.nodes on delete cascade
);
create table homehub_private.dreame_lan_runs (
    home_id uuid not null references homehub_private.homes on delete cascade,
    device_id uuid not null,
    run_id uuid not null,
    created_at timestamptz not null default clock_timestamp(),
    owner_node uuid not null,
    epoch bigint not null default 1,
    version bigint not null default 1,
    lease_until timestamptz not null,
    state text not null default 'ready' check (state in ('ready','dispatching','review','complete','cancelled')),
    stage integer not null default 0,
    total integer not null check (total between 1 and 8),
    checkpoint jsonb not null,
    permit uuid,
    evidence text[] not null default '{}',
    primary key (home_id,device_id,run_id),
    check (stage between 0 and total),
    check ((state = 'dispatching') = (permit is not null))
);
create unique index dreame_lan_one_active_run on homehub_private.dreame_lan_runs(home_id,device_id)
    where state in ('ready','dispatching','review');
alter table homehub_private.dreame_lan_nodes enable row level security;
alter table homehub_private.dreame_lan_runs enable row level security;
revoke all on table homehub_private.dreame_lan_nodes, homehub_private.dreame_lan_runs
    from public, anon, authenticated, service_role;

create function homehub_private.dreame_lan_bind(p_home uuid,p_protocol integer,p_device uuid,p_node uuid,p_allow boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
    perform homehub_private.require_principal(p_home,p_protocol,array['owner']);
    if p_device is null or p_node is null or p_allow is null then
        raise sqlstate '22023' using message = 'Invalid Dreame LAN binding';
    end if;
    if p_allow then
        if not exists (select from homehub_private.nodes
            where home_id = p_home and node_id = p_node and approved_at is not null and revoked_at is null)
        then raise sqlstate '42501' using message = 'Dreame LAN binding requires approved node'; end if;
        insert into homehub_private.dreame_lan_nodes(home_id,device_id,node_id)
        values (p_home,p_device,p_node) on conflict do nothing;
    else
        delete from homehub_private.dreame_lan_nodes where home_id = p_home and device_id = p_device and node_id = p_node;
    end if;
end;
$$;

create function homehub_private.dreame_lan_run(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_permit uuid,p_evidence text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
    actor uuid := homehub_private.require_principal(p_home,p_protocol,array['node']);
    node uuid;
    r homehub_private.dreame_lan_runs%rowtype;
    now_at timestamptz := clock_timestamp();
    issued uuid;
    complete_stage boolean;
begin
    select n.node_id into node from homehub_private.dreame_lan_nodes b join homehub_private.nodes n using (home_id,node_id)
        where b.home_id = p_home and b.device_id = p_device and n.principal_id = actor
            and n.approved_at is not null and n.revoked_at is null;
    if node is null then raise sqlstate '42501' using message = 'Dreame LAN device not delegated'; end if;
    if p_op is null or p_op not in ('read','prepare','claim','renew','begin','settle','release','cancel','recover') or
        (p_run is null and p_op <> 'read') then
        raise sqlstate '22023' using message = 'Invalid Dreame LAN operation';
    end if;

    if p_run is null then
        select * into r from homehub_private.dreame_lan_runs
        where home_id = p_home and device_id = p_device and state in ('ready','dispatching','review');
    else
        select * into r from homehub_private.dreame_lan_runs where home_id = p_home and device_id = p_device and run_id = p_run;
    end if;
    if p_op = 'prepare' then
        if r.run_id is null then
            perform homehub_private.require_dreame_envelope(p_checkpoint);
            insert into homehub_private.dreame_lan_runs(home_id,device_id,run_id,owner_node,lease_until,total,checkpoint)
            values (p_home,p_device,p_run,node,now_at + interval '15 seconds',p_total,p_checkpoint) returning * into r;
        elsif r.owner_node <> node or r.total is distinct from p_total or r.checkpoint is distinct from p_checkpoint then
            raise sqlstate '22023' using message = 'Dreame run ID already in use';
        end if;
    elsif r.run_id is null then return null;
    elsif p_op = 'read' then null;
    elsif p_epoch is distinct from r.epoch or p_version is distinct from r.version or r.state in ('cancelled','complete') then
        raise sqlstate '40001' using message = 'Dreame LAN state changed';
    elsif p_op = 'claim' then
        if r.lease_until > now_at then raise sqlstate '40001' using message = 'Dreame LAN lease is active'; end if;
        r.owner_node := node;
        r.epoch := r.epoch + 1;
        r.version := r.version + 1;
        r.lease_until := now_at + interval '15 seconds';
        if r.state = 'dispatching' then
            r.state := 'review';
            r.permit := null;
        end if;
    elsif p_op = 'cancel' then
        r.state := case when r.state = 'ready' then 'cancelled' else 'review' end;
        r.permit := null;
        r.lease_until := now_at;
        r.version := r.version + 1;
    else
        if r.owner_node <> node or r.lease_until <= now_at then
            raise sqlstate '42501' using message = 'Dreame LAN owner expired';
        end if;
        if p_op = 'renew' then r.lease_until := now_at + interval '15 seconds';
        elsif p_op = 'release' and r.state = 'ready' then
            r.version := r.version + 1;
            r.lease_until := now_at;
        elsif p_op = 'begin' and r.state = 'ready' then
            r.state := 'dispatching';
            r.version := r.version + 1;
            r.lease_until := now_at + interval '15 seconds';
            r.permit := gen_random_uuid();
            issued := r.permit;
        elsif (p_op = 'settle' and r.state = 'dispatching' and p_permit = r.permit) or
              (p_op = 'recover' and r.state = 'review' and p_permit is null) then
            complete_stage := p_evidence is not null;
            if complete_stage and (p_evidence !~ '^[0-9a-f]{64}$' or p_evidence = any(r.evidence)) then
                raise sqlstate '22023' using message = 'Dreame stage evidence is invalid or already used';
            end if;
            r.version := r.version + 1;
            r.permit := null;
            if complete_stage then
                r.evidence := array_append(r.evidence,p_evidence);
                r.stage := r.stage + 1;
                r.state := case when r.stage = r.total then 'complete' else 'ready' end;
            else
                r.state := 'review';
            end if;
        else
            raise sqlstate '40001' using message = 'Dreame LAN stage is not eligible to proceed';
        end if;
    end if;
    if p_op not in ('read','prepare') then
        update homehub_private.dreame_lan_runs set owner_node=r.owner_node,epoch=r.epoch,version=r.version,
            lease_until=r.lease_until,state=r.state,stage=r.stage,permit=r.permit,evidence=r.evidence
        where home_id = p_home and device_id = p_device and run_id = r.run_id;
    end if;
    return jsonb_build_object('runId',r.run_id,'owner',r.owner_node,'epoch',r.epoch,'version',r.version,
        'leaseUntil',r.lease_until,'state',r.state,'stage',r.stage,'total',r.total,'checkpoint',r.checkpoint,'permit',issued);
end;
$$;

create function public.homehub_dreame_lan_bind(p_home uuid,p_protocol integer,p_device uuid,p_node uuid,p_allow boolean)
returns void language sql set search_path = '' as $$
    select homehub_private.dreame_lan_bind(p_home,p_protocol,p_device,p_node,p_allow);
$$;
create function public.homehub_dreame_lan_run(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_permit uuid,p_evidence text
) returns jsonb language sql set search_path = '' as $$
    select homehub_private.dreame_lan_run(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,p_total,p_checkpoint,p_permit,p_evidence);
$$;
revoke all on function homehub_private.dreame_lan_bind(uuid,integer,uuid,uuid,boolean),
    public.homehub_dreame_lan_bind(uuid,integer,uuid,uuid,boolean),
    homehub_private.dreame_lan_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,text),
    public.homehub_dreame_lan_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,text)
    from public, anon, authenticated, service_role;
grant execute on function homehub_private.dreame_lan_bind(uuid,integer,uuid,uuid,boolean),
    public.homehub_dreame_lan_bind(uuid,integer,uuid,uuid,boolean),
    homehub_private.dreame_lan_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,text),
    public.homehub_dreame_lan_run(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,text)
    to authenticated;

commit;
