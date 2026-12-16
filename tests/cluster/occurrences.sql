begin;
do $$
declare
    h uuid := gen_random_uuid();
    actor uuid := gen_random_uuid();
    ac uuid := gen_random_uuid();
    light uuid := gen_random_uuid();
    ac_rule uuid := gen_random_uuid();
    light_rule uuid := gen_random_uuid();
    prof uuid := gen_random_uuid();
    first_stamp timestamptz := '2026-12-06T21:00:00Z';
    end_stamp timestamptz := '2026-12-06T23:30:00Z';
    fold_stamp timestamptz := '2026-10-24T23:30:00Z';
    ac_doc jsonb := jsonb_build_object('name','Overnight','devices',jsonb_build_array(ac),'cadence','range','days','[6]'::jsonb,
        'time','23:00','end','01:30','at',null,'action','{"power":1,"mode":2}'::jsonb,'profile',null,'enabled',true,
        'pausedUntil',null,'skipUtc',extract(epoch from first_stamp));
    light_doc jsonb := jsonb_build_object('name','Fold','devices',jsonb_build_array(light),'cadence','once','days','[]'::jsonb,
        'time',null,'end',null,'at','2026-10-25T01:30:00+02:00','action',null,'profile',prof,'enabled',true,
        'pausedUntil',null,'skipUtc',null);
    prof_doc jsonb := '{"name":"Off","action":{"main_power":false,"ambient_power":false},"icon":"moon","favorite":false}';
    answer jsonb;
begin
    perform test.check(homehub_private.first_israel_wall_time('2026-03-27T02:30:00') is null,'spring gap yields no valid occurrence');
    perform test.check(homehub_private.first_israel_wall_time('2026-10-25T01:30:00') = '2026-10-24T22:30:00Z'::timestamptz,
        'ambiguous wall time uses the earliest fold');
    perform test.check(homehub_private.definition_once_instant('2026-10-25T01:30:00+02:00') = fold_stamp,
        'absolute offset retains the explicit second fold');
    perform test.check(homehub_private.definition_once_instant('2026-12-07T01:30:00-03:30') = '2026-12-07T05:00:00Z'::timestamptz,
        'negative offset retains minute precision');

    -- 26 March 2027: clocks move from 02:00 to 03:00.
    perform test.check(homehub_private.israel_range_end('2027-03-26','01:30','02:30') = '2027-03-26T00:00:00Z'::timestamptz,
        'an end inside the gap moves to the first minute after it');
    perform test.check(homehub_private.israel_range_end('2027-03-25','23:00','02:15') = '2027-03-26T00:00:00Z'::timestamptz,
        'an overnight end inside the gap moves to the first minute after it');
    perform test.check(homehub_private.israel_range_end('2027-03-26','01:30','04:30') = '2027-03-26T01:30:00Z'::timestamptz,
        'an end after the gap keeps its own time');
    perform test.check(homehub_private.israel_range_end('2027-03-26','02:30','04:30') is null,
        'a start inside the gap takes its end with it');
    perform test.check(homehub_private.israel_range_end('2027-03-26','02:30','01:00') is null,
        'a start inside the gap takes its overnight end with it');
    insert into auth.users(id) values (actor);
    insert into homehub_private.homes(id) values (h);
    insert into homehub_private.principals(home_id,user_id,role) values (h,actor,'owner');
    perform test.actor(actor::text,'aal2');
    perform public.homehub_catalog_mutate(h,1,gen_random_uuid(),ac,0,'{"adapter":"climate","vendorRef":"112233445566","name":"AC","room":""}');
    perform public.homehub_catalog_mutate(h,1,gen_random_uuid(),light,0,'{"adapter":"lighting","vendorRef":"0x22","name":"Light","room":""}');
    perform public.homehub_definitions_mutate(h,1,'climate',gen_random_uuid(),0,
        jsonb_build_array(jsonb_build_object('id',ac_rule,'kind','schedule','value',ac_doc)));
    perform public.homehub_definitions_mutate(h,1,'lighting',gen_random_uuid(),0,
        jsonb_build_array(jsonb_build_object('id',light_rule,'kind','schedule','value',light_doc),
                          jsonb_build_object('id',prof,'kind','profile','value',prof_doc)));

    answer := homehub_private.canonical_occurrence(h,'climate',ac_rule,ac,first_stamp,'start',1);
    perform test.check(answer->>'occurrenceUtc' = '2026-12-06T21:00:00.000000Z' and answer->'skipped' = 'true'
        and answer->>'dispatchDeadlineUtc' = '2026-12-06T21:00:55.000000Z' and answer->'startGraceSeconds' = '12',
        'normal edge is independently computed with its skip and deadline');
    answer := homehub_private.canonical_occurrence(h,'climate',ac_rule,ac,end_stamp,'end',1);
    perform test.check(answer->>'occurrenceUtc' = '2026-12-06T23:30:00.000000Z' and answer->'skipped' = 'false'
        and answer->'action' = '{"power":0}' and answer->'startGraceSeconds' = '55', 'overnight closure uses next local date');
    perform test.check(homehub_private.canonical_occurrence(h,'climate',ac_rule,ac,end_stamp,'start',1) is null,
        'client cannot replace the edge');
    perform test.check(homehub_private.canonical_occurrence(h,'climate',ac_rule,ac,end_stamp+interval '1 second','end',1) is null,
        'client cannot move the exact instant');
    perform test.check(homehub_private.canonical_occurrence(h,'climate',ac_rule,light,end_stamp,'end',1) is null,
        'client cannot replace the device');
    perform test.check(homehub_private.canonical_occurrence(gen_random_uuid(),'climate',ac_rule,ac,end_stamp,'end',1) is null,
        'occurrence is scoped to its own home');

    answer := homehub_private.canonical_occurrence(h,'lighting',light_rule,light,fold_stamp,'start',1);
    perform test.check(answer->'action' = prof_doc->'action' and answer->>'profileId' = prof::text
        and answer->'profileRevision' = '1' and answer->'startGraceSeconds' = '12', 'mock candidate freezes the current profile');
    perform test.check(homehub_private.canonical_occurrence(h,'lighting',light_rule,light,fold_stamp-interval '1 hour','start',1) is null,
        'absolute second fold rejects the first fold');
    perform public.homehub_definitions_mutate(h,1,'lighting',gen_random_uuid(),1,jsonb_build_array(jsonb_build_object('id',prof,'kind','profile','value',
        prof_doc || '{"action":{"main_power":true,"main_brightness":18}}')));
    answer := homehub_private.canonical_occurrence(h,'lighting',light_rule,light,fold_stamp,'start',1);
    perform test.check(answer->'definitionRevision' = '1' and answer->'profileRevision' = '2' and answer->'action'->'main_brightness' = '18',
        'profile edits have their own revision');
    perform public.homehub_definitions_mutate(h,1,'climate',gen_random_uuid(),1,jsonb_build_array(jsonb_build_object('id',ac_rule,'kind','schedule',
        'value',ac_doc || '{"pausedUntil":"2026-12-07T01:30:00.002"}')));
    perform test.check(homehub_private.canonical_occurrence(h,'climate',ac_rule,ac,end_stamp,'end',1) is null,'stale revision rejected');
    perform test.check(homehub_private.canonical_occurrence(h,'climate',ac_rule,ac,end_stamp,'end',2) is null,'paused occurrence rejected');
end;
$$;

set local role authenticated;
select test.denied($s$select homehub_private.canonical_occurrence(null,'climate',null,null,clock_timestamp(),'start',1)$s$);
rollback;
