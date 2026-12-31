begin;

-- Stand-in for the hosted Realtime database function: it records what would be broadcast.
create schema if not exists realtime;
create table realtime.sent(topic text, event text, payload jsonb, private boolean);
create function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void
language sql as $$ insert into realtime.sent values (topic, event, payload, private); $$;

-- One real change is one transaction, which rings a scope at most once. The checks below share a
-- transaction, so they re-arm the once-per-transaction guard between steps.
create function test.rearm(home uuid, scope text) returns void language sql as $$
    select set_config('homehub.bell_'||md5(home::text||':'||scope), '', true);
$$;

do $$
declare
    h uuid := gen_random_uuid();
    other_home uuid := gen_random_uuid();
    node_user uuid := gen_random_uuid();
    pending_user uuid := gen_random_uuid();
    stranger uuid := gen_random_uuid();
    node uuid := gen_random_uuid();
    pending_node uuid := gen_random_uuid();
    device uuid := gen_random_uuid();
    before jsonb;
    after jsonb;
    sent bigint;
begin
    insert into homehub_private.homes(id) values (h),(other_home);
    insert into auth.users(id) values (node_user),(pending_user),(stranger);
    insert into homehub_private.principals(home_id,user_id,role) values (h,node_user,'node'),(h,pending_user,'node'),(other_home,stranger,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
      (h,node,node_user,decode(repeat('01',32),'hex'),clock_timestamp());
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key) values
      (h,pending_node,pending_user,decode(repeat('02',32),'hex'));

    -- Heads are digests of the data and are readable without any lock.
    set local role authenticated;
    perform test.actor(node_user::text);
    before := public.homehub_sync_heads(h,1,node);
    perform test.check(before->>'state' = 'approved' and (before->'heads') ?& array['catalog','climate','lighting','camera',
        'dreame-default','dreame-cleaning','dreame-alias','dreame-shortcuts','climate-timers','aircare','switcher-log','dreame-run'], 'an approved node reads every head');
    perform test.check(public.homehub_sync_heads(h,1,node) = before, 'unchanged data gives identical heads');
    reset role;
    delete from realtime.sent;

    -- One transaction changing two rows of one scope rings once; other scopes stay quiet.
    insert into homehub_private.camera_presentation(home_id,id,alias,room,revision,actor,mutation)
      values (h,'device-'||repeat('a',24),'Door','Hall',1,node_user,gen_random_uuid()),
             (h,'device-'||repeat('b',24),'Yard','Garden',1,node_user,gen_random_uuid());
    select count(*) into sent from realtime.sent where topic = 'home:'||h::text and event = 'bell' and payload = '{"scope":"camera"}'::jsonb and private;
    perform test.check(sent = 1, 'two camera rows in one transaction ring once');
    perform test.check((select count(*) from realtime.sent) = 1, 'no other scope rings');
    set local role authenticated;
    perform test.actor(node_user::text);
    after := public.homehub_sync_heads(h,1,node);
    perform test.check(after->'heads'->>'camera' <> before->'heads'->>'camera', 'the camera head changes with the data');
    perform test.check((after->'heads') - 'camera' = (before->'heads') - 'camera', 'unrelated heads do not change');
    reset role;

    -- The ledger scope rings on a run change but not on a lease renewal.
    delete from realtime.sent;
    insert into homehub_private.dreame_lan_runs(home_id,device_id,run_id,owner_node,lease_until,total,checkpoint)
      values (h,device,gen_random_uuid(),node,clock_timestamp()+interval '15 seconds',2,'{}');
    perform test.check((select count(*) from realtime.sent where payload = '{"scope":"dreame-run"}'::jsonb) = 1, 'a new run rings the ledger scope');
    delete from realtime.sent;
    perform test.rearm(h,'dreame-run');
    update homehub_private.dreame_lan_runs set lease_until = clock_timestamp()+interval '30 seconds' where home_id = h;
    perform test.check((select count(*) from realtime.sent) = 0, 'a lease renewal does not ring');
    perform test.rearm(h,'dreame-run');
    update homehub_private.dreame_lan_runs set stage = 1 where home_id = h;
    perform test.check((select count(*) from realtime.sent) = 1, 'a stage change rings');
    set local role authenticated;
    perform test.actor(node_user::text);
    perform test.check(public.homehub_sync_heads(h,1,node)->'heads'->>'dreame-run' <> after->'heads'->>'dreame-run', 'the ledger head changes with a run');
    reset role;

    -- A readiness heartbeat is not a change.
    delete from realtime.sent;
    insert into homehub_private.dreame_history_nodes(home_id,device_id,node_id,can_execute) values (h,device,node,true);
    perform test.rearm(h,'dreame-run');
    delete from realtime.sent;
    insert into homehub_private.dreame_executor_readiness(home_id,device_id,node_id,generation,observed_at)
      values (h,device,node,'g',clock_timestamp());
    perform test.check((select count(*) from realtime.sent) = 1, 'a computer that becomes ready rings');
    delete from realtime.sent;
    perform test.rearm(h,'dreame-run');
    update homehub_private.dreame_executor_readiness set observed_at = clock_timestamp() + interval '330 seconds' where home_id = h;
    perform test.check((select count(*) from realtime.sent) = 0, 'executor heartbeats never ring');
    update homehub_private.dreame_executor_readiness set generation = 'h' where home_id = h;
    perform test.check((select count(*) from realtime.sent) = 1, 'a new engine rings');
    update homehub_private.dreame_executor_readiness set observed_at = clock_timestamp() - interval '11 seconds' where home_id = h;
    perform test.rearm(h,'dreame-run');
    delete from realtime.sent;
    update homehub_private.dreame_executor_readiness set observed_at = clock_timestamp() where home_id = h;
    perform test.check((select count(*) from realtime.sent) = 1, 'a computer that was silent and returned rings');
    perform test.rearm(h,'dreame-run');

    -- A failing broadcast must not block the change that caused it.
    create or replace function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void
    language plpgsql as $f$ begin raise exception 'realtime is down'; end; $f$;
    perform test.rearm(h,'dreame-default');
    insert into homehub_private.dreame_default_device(home_id,device,revision,actor,mutation) values (h,device,1,node_user,gen_random_uuid());
    perform test.check(exists (select from homehub_private.dreame_default_device where home_id = h), 'the data change survives a broadcast failure');
    drop function realtime.send(jsonb,text,text,boolean);
    insert into homehub_private.camera_presentation(home_id,id,alias,room,revision,actor,mutation)
      values (h,'device-'||repeat('c',24),'Gate','Front',1,node_user,gen_random_uuid());
    perform test.check(true, 'a database without Realtime never rings and never fails');

    -- Authorization.
    set local role authenticated;
    perform test.actor(pending_user::text);
    perform test.check(public.homehub_sync_heads(h,1,pending_node)->>'state' = 'pending', 'an unapproved node sees only that it is pending');
    perform test.actor(stranger::text);
    perform test.denied(format('select public.homehub_sync_heads(%L,1,%L)', h, node));
    perform test.actor(node_user::text);
    perform test.denied(format('select public.homehub_sync_heads(%L,1,%L)', h, pending_node));
    perform test.denied(format('select public.homehub_sync_heads(%L,2,%L)', h, node), '22023');
    perform test.check(homehub_private.hears_bell('home:'||h::text), 'an approved node hears its own household');
    perform test.check(not homehub_private.hears_bell('home:'||other_home::text), 'it does not hear another household');
    perform test.check(not homehub_private.hears_bell('home:'), 'a malformed topic is silent');
    perform test.actor(pending_user::text);
    perform test.check(not homehub_private.hears_bell('home:'||h::text), 'an unapproved node hears nothing');
    reset role;
    update homehub_private.nodes set revoked_at = clock_timestamp() where node_id = node;
    set local role authenticated;
    perform test.actor(node_user::text);
    perform test.check(not homehub_private.hears_bell('home:'||h::text), 'a revoked node stops hearing');
    perform test.denied(format('select public.homehub_sync_heads(%L,1,%L)', h, node));
    reset role;
end;
$$;

rollback;
