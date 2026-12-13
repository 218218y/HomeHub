begin;
do $$
declare
    h uuid := gen_random_uuid();
    o uuid := gen_random_uuid();
    a_user uuid := gen_random_uuid();
    b_user uuid := gen_random_uuid();
    c_user uuid := gen_random_uuid();
    a uuid := gen_random_uuid();
    b uuid := gen_random_uuid();
    c uuid := gen_random_uuid();
    device uuid := '00000000-0000-5000-8000-000000000018';
    job uuid := gen_random_uuid();
    other_job uuid := gen_random_uuid();
    envelope jsonb := jsonb_build_object('v',1,'keyId',repeat('A',43),'nonce',repeat('B',16),'tag',repeat('A',22),'ciphertext','abcd');
    step jsonb;
    permit uuid;
begin
    insert into auth.users(id) values(o),(a_user),(b_user),(c_user);
    insert into homehub_private.homes(id) values(h);
    insert into homehub_private.principals(home_id,user_id,role) values
        (h,o,'owner'),(h,a_user,'node'),(h,b_user,'node'),(h,c_user,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
        (h,a,a_user,decode(repeat('0a',32),'hex'),clock_timestamp()),
        (h,b,b_user,decode(repeat('0b',32),'hex'),clock_timestamp()),
        (h,c,c_user,decode(repeat('0c',32),'hex'),clock_timestamp());
    set local role authenticated;
    perform test.actor(o::text);
    perform test.denied(format('select public.homehub_dreame_history_bind(%L,1,%L,%L,%L)',h,device,a,'controller'));
    perform test.actor(o::text,'aal2');
    perform public.homehub_dreame_history_bind(h,1,device,a,'controller');
    perform public.homehub_dreame_history_bind(h,1,device,b,'executor');
    perform public.homehub_dreame_history_bind(h,1,device,c,'executor');
    perform test.actor(a_user::text);
    step := public.homehub_dreame_history_run(h,1,device,job,'prepare',null,null,2,envelope,b,null,null);
    perform test.check(step->>'stage'='0' and step->>'preferred'=b::text,'the controller queues the encrypted plan for the always-on PC');
    perform test.denied(format('select public.homehub_dreame_history_run(%L,1,%L,%L,%L,1,1,null,null,null,null,null)',h,device,job,'begin'));
    perform test.denied(format('select public.homehub_dreame_lan_run(%L,1,%L,%L,%L,null,null,null,null,null,null)',h,device,job,'read'));
    perform test.actor(c_user::text);
    perform test.denied(format('select public.homehub_dreame_history_run(%L,1,%L,%L,%L,1,1,null,null,null,null,null)',h,device,job,'claim'));
    perform test.actor(b_user::text);
    step := public.homehub_dreame_history_run(h,1,device,job,'claim',1,1,null,null,null,null,null);
    step := public.homehub_dreame_history_run(h,1,device,job,'begin',2,2,null,null,null,null,null);
    permit := (step->>'permit')::uuid;
    perform test.check(permit is not null and step->>'dispatcher'=b::text,'one permit records the exact dispatcher');
    perform test.check(public.homehub_dreame_history_run(h,1,device,job,'read',null,null,null,null,null,null,null)->>'permit' is null,'read cannot retrieve a permit');
    perform test.denied(format('select public.homehub_dreame_history_run(%L,1,%L,%L,%L,2,3,null,null,null,null,%L)',h,device,job,'confirm',repeat('a',64)), '40001');
    step := public.homehub_dreame_history_run(h,1,device,job,'witness',2,3,null,null,null,permit,repeat('a',64));
    perform test.check(step->>'stage'='0' and step->>'pendingHistory'=repeat('a',64),'the witness is durable before advancing the plan');
    reset role;
    update homehub_private.dreame_lan_runs set lease_until=clock_timestamp()-interval '1 second' where run_id=job;
    set local role authenticated;
    perform test.actor(c_user::text);
    step := public.homehub_dreame_history_run(h,1,device,job,'claim',2,4,null,null,null,null,null);
    perform test.check(step->>'state'='review' and step->>'pendingHistory'=repeat('a',64),'an expired dispatch preserves its exact witness');
    perform test.denied(format('select public.homehub_dreame_history_run(%L,1,%L,%L,%L,3,5,null,null,null,null,%L)',h,device,job,'confirm',repeat('b',64)), '40001');
    step := public.homehub_dreame_history_run(h,1,device,job,'confirm',3,5,null,null,null,null,repeat('a',64));
    perform test.check(step->>'stage'='1' and step->>'lastHistory'=repeat('a',64),'the successor confirms the known event without replay');

    step := public.homehub_dreame_history_run(h,1,device,job,'begin',3,6,null,null,null,null,null);
    permit := (step->>'permit')::uuid;
    reset role;
    update homehub_private.dreame_lan_runs set lease_until=clock_timestamp()-interval '1 second' where run_id=job;
    set local role authenticated;
    perform test.actor(b_user::text);
    step := public.homehub_dreame_history_run(h,1,device,job,'claim',3,7,null,null,null,null,null);
    perform test.denied(format('select public.homehub_dreame_history_run(%L,1,%L,%L,%L,4,8,null,null,null,%L,%L)',h,device,job,'late_witness',permit,repeat('c',64)), '40001');
    perform test.denied(format('select public.homehub_dreame_history_run(%L,1,%L,%L,%L,4,8,null,null,null,null,null)',h,device,job,'begin'), '40001');
    perform test.actor(c_user::text);
    step := public.homehub_dreame_history_run(h,1,device,job,'late_witness',4,8,null,null,null,permit,repeat('c',64));
    perform test.actor(b_user::text);
    step := public.homehub_dreame_history_run(h,1,device,job,'confirm',4,9,null,null,null,null,repeat('c',64));
    perform test.check(step->>'state'='complete' and step->>'stage'='2','only the original dispatch permit can provide a late witness');

    perform test.actor(a_user::text);
    perform public.homehub_dreame_history_run(h,1,device,other_job,'prepare',null,null,2,envelope,b,null,null);
    perform test.actor(b_user::text);
    perform public.homehub_dreame_history_run(h,1,device,other_job,'claim',1,1,null,null,null,null,null);
    step := public.homehub_dreame_history_run(h,1,device,other_job,'begin',2,2,null,null,null,null,null);
    permit := (step->>'permit')::uuid;
    perform test.actor(a_user::text);
    step := public.homehub_dreame_history_run(h,1,device,other_job,'cancel',2,3,null,null,null,null,null);
    perform test.check(step->>'state'='cancel_review','another computer can cancel the running stage');
    perform test.actor(b_user::text);
    perform test.denied(format('select public.homehub_dreame_history_run(%L,1,%L,%L,%L,2,4,null,null,null,%L,%L)',h,device,other_job,'witness',permit,repeat('d',64)), '40001');
    step := public.homehub_dreame_history_run(h,1,device,other_job,'stopped',2,4,null,null,null,null,null);
    perform test.check(step->>'state'='cancelled' and step->>'stage'='0','a verified stop cannot advance a cancelled run');
end;
$$;
rollback;
