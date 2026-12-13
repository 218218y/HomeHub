begin;
do $$
declare
    h uuid := gen_random_uuid();
    owner_user uuid := gen_random_uuid();
    a_user uuid := gen_random_uuid();
    b_user uuid := gen_random_uuid();
    a uuid := gen_random_uuid();
    b uuid := gen_random_uuid();
    device uuid := gen_random_uuid();
    shortcut uuid := gen_random_uuid();
    job uuid := gen_random_uuid();
    second_job uuid := gen_random_uuid();
    envelope jsonb := jsonb_build_object('v',1,'keyId',repeat('A',43),'nonce',repeat('B',16),'tag',repeat('A',22),'ciphertext','abcd');
    step jsonb;
begin
    insert into auth.users(id) values (owner_user),(a_user),(b_user);
    insert into homehub_private.homes(id) values (h);
    insert into homehub_private.principals(home_id,user_id,role) values (h,owner_user,'owner'),(h,a_user,'node'),(h,b_user,'node');
    insert into homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) values
        (h,a,a_user,decode(repeat('0a',32),'hex'),clock_timestamp()), (h,b,b_user,decode(repeat('0b',32),'hex'),clock_timestamp());
    set local role authenticated;
    perform test.actor(owner_user::text);
    perform test.denied(format('select public.homehub_dreame_writer(%L,1,%L,1,%L,true)',h,device,a));
    perform test.actor(owner_user::text,'aal2');
    perform public.homehub_dreame_writer(h,1,device,1,a,true);
    perform public.homehub_dreame_lan_bind(h,1,device,a,true);
    perform public.homehub_dreame_lan_bind(h,1,device,b,true);

    perform test.actor(a_user::text);
    perform test.check(public.homehub_dreame_shortcut_mutate(h,1,device,1,shortcut,gen_random_uuid(),0,envelope)->>'status' = 'applied',
        'approved writer can publish its bound floor');
    perform test.denied(format('select public.homehub_dreame_shortcut_mutate(%L,1,%L,2,%L,%L,0,%L)',
        h,device,shortcut,gen_random_uuid(),envelope));
    perform test.actor(b_user::text);
    perform test.denied(format('select public.homehub_dreame_shortcut_mutate(%L,1,%L,1,%L,%L,1,%L)',
        h,device,shortcut,gen_random_uuid(),envelope));
    perform test.actor(owner_user::text,'aal2');
    perform public.homehub_dreame_writer(h,1,device,1,a,false);
    perform test.actor(a_user::text);
    perform test.denied(format('select public.homehub_dreame_shortcut_mutate(%L,1,%L,1,%L,%L,1,%L)',
        h,device,shortcut,gen_random_uuid(),envelope));

    step := public.homehub_dreame_lan_run(h,1,device,job,'prepare',null,null,2,envelope,null,null);
    perform test.check(step->>'owner' = a::text and step->>'state' = 'ready' and step->>'epoch' = '1', 'first node holds prepared run');
    perform test.denied(format('select public.homehub_dreame_lan_run(%L,1,%L,%L,%L,null,null,2,%L,null,null)',
        h,device,second_job,'prepare',envelope), '23505');
    perform test.actor(b_user::text);
    perform test.denied(format('select public.homehub_dreame_lan_run(%L,1,%L,%L,%L,1,1,null,null,null,null)',h,device,job,'claim'), '40001');
    perform test.actor(a_user::text);
    perform public.homehub_dreame_lan_run(h,1,device,job,'release',1,1,null,null,null,null);
    perform test.actor(b_user::text);
    step := public.homehub_dreame_lan_run(h,1,device,job,'claim',1,2,null,null,null,null);
    perform test.check(step->>'owner' = b::text and step->>'epoch' = '2', 'second node takes an orderly handoff');
    perform test.actor(a_user::text);
    perform test.denied(format('select public.homehub_dreame_lan_run(%L,1,%L,%L,%L,1,2,null,null,null,null)',h,device,job,'begin'), '40001');
    perform test.actor(b_user::text);
    step := public.homehub_dreame_lan_run(h,1,device,job,'begin',2,3,null,null,null,null);
    perform test.check(step->>'permit' is not null, 'dispatch permit only returned on begin');
    perform test.check(public.homehub_dreame_lan_run(h,1,device,job,'read',null,null,null,null,null,null)->>'permit' is null,
        'reading after a lost begin reply cannot reissue permit');
    step := public.homehub_dreame_lan_run(h,1,device,job,'settle',2,4,null,null,(step->>'permit')::uuid,repeat('a',64));
    perform test.check(step->>'stage' = '1' and step->>'state' = 'ready', 'stage advances only after its completion receipt');
    step := public.homehub_dreame_lan_run(h,1,device,job,'begin',2,5,null,null,null,null);
    reset role;
    update homehub_private.dreame_lan_runs set lease_until = clock_timestamp() - interval '1 second' where run_id = job;
    set local role authenticated;
    perform test.actor(a_user::text);
    step := public.homehub_dreame_lan_run(h,1,device,job,'claim',2,6,null,null,null,null);
    perform test.check(step->>'state' = 'review' and step->>'stage' = '1' and step->>'epoch' = '3',
        'crash after command intent quarantines the unconfirmed stage on transfer');
    perform test.denied(format('select public.homehub_dreame_lan_run(%L,1,%L,%L,%L,3,7,null,null,null,null)',h,device,job,'begin'), '40001');
    perform test.denied(format('select public.homehub_dreame_lan_run(%L,1,%L,%L,%L,3,7,null,null,null,%L)',
        h,device,job,'recover',repeat('a',64)), '22023');
    step := public.homehub_dreame_lan_run(h,1,device,job,'recover',3,7,null,null,null,repeat('b',64));
    perform test.check(step->>'state' = 'complete' and step->>'stage' = '2', 'new verified evidence resolves without dispatching again');
    -- Cancellation after dispatch retains the exclusive slot until the
    -- uncertain physical outcome is resolved, and never advances the plan.
    step := public.homehub_dreame_lan_run(h,1,device,second_job,'prepare',null,null,2,envelope,null,null);
    step := public.homehub_dreame_lan_run(h,1,device,second_job,'begin',1,1,null,null,null,null);
    perform test.actor(b_user::text);
    step := public.homehub_dreame_lan_run(h,1,device,second_job,'cancel',1,2,null,null,null,null);
    perform test.check(step->>'state' = 'cancel_review' and step->>'permit' is null, 'cancelled dispatch remains quarantined');
    perform test.denied(format('select public.homehub_dreame_lan_run(%L,1,%L,%L,%L,null,null,2,%L,null,null)',
        h,device,gen_random_uuid(),'prepare',envelope), '23505');
    step := public.homehub_dreame_lan_run(h,1,device,second_job,'claim',1,3,null,null,null,null);
    perform test.check(step->>'state' = 'cancel_review', 'handoff cannot clear cancellation');
    perform test.denied(format('select public.homehub_dreame_lan_run(%L,1,%L,%L,%L,2,4,null,null,null,null)',
        h,device,second_job,'begin'), '40001');
    step := public.homehub_dreame_lan_run(h,1,device,second_job,'recover',2,4,null,null,null,null);
    perform test.check(step->>'state' = 'cancel_review', 'missing evidence does not release the slot');
    step := public.homehub_dreame_lan_run(h,1,device,second_job,'recover',2,5,null,null,null,repeat('c',64));
    perform test.check(step->>'state' = 'cancelled' and step->>'stage' = '0', 'resolved cancellation is terminal without advancing stages');
    perform test.denied(format('select public.homehub_dreame_lan_run(%L,1,%L,%L,%L,2,6,null,null,null,null)',
        h,device,second_job,'begin'), '40001');
    step := public.homehub_dreame_lan_run(h,1,device,gen_random_uuid(),'prepare',null,null,1,envelope,null,null);
    perform test.check(step->>'state' = 'ready', 'resolved cancellation releases the exclusive slot');
    perform test.actor(owner_user::text,'aal2');
    perform public.homehub_revoke_node(h,1,a);
    perform test.actor(a_user::text);
    perform test.denied(format('select public.homehub_dreame_lan_run(%L,1,%L,%L,%L,null,null,null,null,null,null)',h,device,job,'read'));
end;
$$;
rollback;
