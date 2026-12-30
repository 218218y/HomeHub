begin;
do $$
declare
    home uuid := gen_random_uuid();
    device uuid := gen_random_uuid();
    a uuid := gen_random_uuid();
    node uuid := gen_random_uuid();
    run uuid := gen_random_uuid();
    ahead interval;
begin
    insert into homehub_private.homes(id) values(home);
    insert into auth.users(id) values(a);
    insert into homehub_private.principals(home_id,user_id,role) values(home,a,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at)
        values(home,node,a,decode(repeat('05',32),'hex'),clock_timestamp());
    insert into homehub_private.dreame_history_nodes(home_id,device_id,node_id,can_execute) values(home,device,node,true);

    perform homehub_private.dreame_engine_presence(home,device,node,node::text,'area-plan-v1');
    select observed_at-clock_timestamp() into ahead from homehub_private.dreame_executor_readiness where home_id=home;
    perform test.check(ahead between interval '325 seconds' and interval '330 seconds', 'at rest one report stands for a while');
    perform test.check(homehub_private.dreame_ready_map_holder(home,device,null,clock_timestamp()+interval '335 seconds')=node
        and homehub_private.dreame_ready_map_holder(home,device,null,clock_timestamp()+interval '345 seconds') is null, 'and not longer');

    insert into homehub_private.dreame_lan_runs(home_id,device_id,run_id,owner_node,lease_until,total,checkpoint)
        values(home,device,run,node,clock_timestamp(),1,'{}');
    select observed_at-clock_timestamp() into ahead from homehub_private.dreame_executor_readiness where home_id=home;
    perform test.check(ahead<=interval '0 seconds', 'a run asks every computer to show itself again');
    perform homehub_private.dreame_engine_presence(home,device,node,node::text,'area-plan-v1');
    perform test.check(homehub_private.dreame_ready_map_holder(home,device,null,clock_timestamp()+interval '11 seconds') is null,
        'a computer that is gone is passed over within ten seconds');

    update homehub_private.dreame_lan_runs set state='review',history_protocol=2,map_hold=true,map_held_at=clock_timestamp() where home_id=home;
    perform homehub_private.dreame_engine_presence(home,device,node,node::text,'area-plan-v1');
    select observed_at-clock_timestamp() into ahead from homehub_private.dreame_executor_readiness where home_id=home;
    perform test.check(ahead>interval '325 seconds', 'a map that is only held waits for nobody');
    update homehub_private.dreame_lan_runs set cancel_requested=true where home_id=home;
    select observed_at-clock_timestamp() into ahead from homehub_private.dreame_executor_readiness where home_id=home;
    perform test.check(ahead<=interval '0 seconds', 'its removal needs a computer that is there now');
end;
$$;
rollback;
