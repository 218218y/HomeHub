begin;

create function test.home_rule(changes jsonb default '{}') returns jsonb language sql as $$
    select jsonb_build_object('name', 'ערב שבת', 'enabled', true,
        'when', jsonb_build_object('kind', 'time', 'time', '08:00', 'days', 127), 'only', '[]'::jsonb,
        'do', jsonb_build_array(jsonb_build_object('app', 'camera', 'device', repeat('a', 24), 'name', 'חצר',
            'set', jsonb_build_object('power', false)))) || changes;
$$;

do $$
declare
    home uuid := gen_random_uuid();
    other_home uuid := gen_random_uuid();
    a uuid := gen_random_uuid();
    b uuid := gen_random_uuid();
    node_a uuid := gen_random_uuid();
    node_b uuid := gen_random_uuid();
    rule uuid := gen_random_uuid();
    watcher uuid := gen_random_uuid();
    eve uuid := gen_random_uuid();
    ticket uuid := gen_random_uuid();
    many uuid := gen_random_uuid();
    seat uuid := gen_random_uuid();
    wall timestamp := clock_timestamp() at time zone 'Asia/Jerusalem';
    minute timestamp;
    before jsonb;
    result jsonb;
    bad jsonb;
begin
    insert into homehub_private.homes(id) values (home), (other_home);
    insert into auth.users(id) values (a), (b);
    insert into homehub_private.principals(home_id, user_id, role) values (home, a, 'node'), (home, b, 'node');
    insert into homehub_private.nodes(home_id, node_id, principal_id, public_key, approved_at) values
        (home, node_a, a, decode(repeat('07', 32), 'hex'), clock_timestamp()),
        (home, node_b, b, decode(repeat('08', 32), 'hex'), clock_timestamp());
    -- The present minute, unless it is about to end while this test runs.
    if extract(second from wall) > 50 then
        perform pg_sleep(61 - extract(second from wall));
        wall := clock_timestamp() at time zone 'Asia/Jerusalem';
    end if;
    minute := date_trunc('minute', wall);

    set local role authenticated;
    perform test.actor(a::text);
    before := public.homehub_sync_heads(home, 1, node_a);
    perform test.check(public.homehub_rules_read(home, 1)->'rules' = '{}', 'an empty home');
    result := public.homehub_rules_change(home, 1, rule, test.home_rule(), 0);
    perform test.check(result->>'conflict' = 'false' and result#>>'{row,revision}' = '1', 'the first save');
    perform test.check(public.homehub_rules_change(home, 1, rule, test.home_rule(), 0) = result, 'a repeated request gets the same answer');
    perform test.check(public.homehub_rules_read(home, 1)->'rules'->(rule::text) = result->'row', 'the rule comes back whole');
    perform test.check((public.homehub_sync_heads(home, 1, node_a)->'heads') - 'rules' = (before->'heads') - 'rules'
        and public.homehub_sync_heads(home, 1, node_a)#>>'{heads,rules}' <> before#>>'{heads,rules}', 'only the head of the rules moves');

    perform test.actor(b::text);
    perform test.check(public.homehub_rules_change(home, 1, rule, test.home_rule('{"name":"אחר"}'), 0)->>'conflict' = 'true',
        'a page that saw an older rule does not write over it');
    perform test.check(public.homehub_rules_change(home, 1, rule, null, 7)->>'conflict' = 'true', 'nor does it delete it');
    foreach bad in array array['1', '{}', test.home_rule('{"x":1}'), test.home_rule('{"name":""}'), test.home_rule('{"enabled":1}'),
        test.home_rule('{"do":[]}'), test.home_rule(jsonb_build_object('do', (select jsonb_agg('{}'::jsonb) from generate_series(1, 25)))), test.home_rule('{"only":{}}'), test.home_rule('{"when":{"kind":"time","time":"24:00","days":1}}'),
        test.home_rule('{"when":{"kind":"time","time":"08:00","days":0}}'), test.home_rule('{"when":{"kind":"time","time":"08:00"}}'),
        test.home_rule('{"when":{"kind":"time","time":"08:00","date":"2026-1-1"}}'), test.home_rule('{"when":{"kind":"sun"}}'),
        test.home_rule('{"when":{"kind":"rest","edge":"before","minutes":20,"of":"all"}}'), test.home_rule('{"when":{"kind":"rest","minutes":60,"of":"all"}}'),
        test.home_rule('{"when":{"kind":"state","minutes":500,"device":"a"}}'), test.home_rule('{"only":[1,2,3,4,5]}'),
        test.home_rule(jsonb_build_object('name', repeat('א', 81)))]::jsonb[] loop
        perform test.denied(format('select public.homehub_rules_change(%L,1,%L,%L,0)', home, gen_random_uuid(), bad), '22023');
    end loop;
    perform test.denied(format('select public.homehub_rules_read(%L,1)', other_home));
    perform test.denied(format('select public.homehub_rules_change(%L,1,%L,%L,0)', other_home, rule, test.home_rule()));

    -- Every camera of the home, each with its own settings, and an outcome for each.
    perform public.homehub_rules_change(home, 1, many, test.home_rule(jsonb_build_object('do',
        (select jsonb_agg(jsonb_build_object('app', 'camera', 'n', n)) from generate_series(1, 24) n))), 0);
    reset role;
    insert into homehub_private.home_rule_runs(home_id, rule, occurrence, permit, actor, name, steps, state)
        select home, many, wall, seat, b, 'x', value->'do', 'running' from homehub_private.home_rules where id = many;
    perform test.actor(b::text);
    perform test.check(public.homehub_rules_finish(home, 1, seat, (select jsonb_agg('verified'::text) from generate_series(1, 24))), 'twenty four outcomes');
    reset role;
    delete from homehub_private.home_rule_runs run where run.rule = many;
    delete from homehub_private.home_rules where id = many;

    -- One occurrence, one computer.
    perform test.actor(a::text);
    perform public.homehub_rules_change(home, 1, rule, test.home_rule(jsonb_build_object('when',
        jsonb_build_object('kind', 'time', 'time', to_char(wall, 'HH24:MI'), 'days', 127))), 1);
    perform test.check(public.homehub_rules_claim(home, 1, rule, 2, minute, ticket, 'running') = 'changed',
        'a rule that was saved within its minute waits for the next time');
    reset role;
    update homehub_private.home_rules set updated_at = clock_timestamp() - interval '3 days' where home_id = home;
    set local role authenticated;
    perform test.check(public.homehub_rules_claim(home, 1, rule, 1, minute, ticket, 'running') = 'changed', 'an older revision');
    perform test.check(public.homehub_rules_claim(home, 1, rule, 2, minute + interval '1 minute', ticket, 'running') = 'changed', 'another minute');
    perform test.check(public.homehub_rules_claim(home, 1, rule, 2, minute + interval '1 day', ticket, 'running') = 'early', 'tomorrow');
    perform test.check(public.homehub_rules_claim(home, 1, rule, 2, minute - interval '1 day', ticket, 'running') = 'late', 'nothing is made up for yesterday');
    perform test.check(public.homehub_rules_claim(home, 1, rule, 2, minute, ticket, 'running') = 'granted', 'the first computer');
    perform test.check(public.homehub_rules_claim(home, 1, rule, 2, minute, ticket, 'running') = 'granted', 'its lost answer');
    perform test.actor(b::text);
    perform test.check(public.homehub_rules_claim(home, 1, rule, 2, minute, gen_random_uuid(), 'running') = 'taken', 'the second computer');
    perform test.check(public.homehub_rules_claim(home, 1, rule, 2, minute, ticket, 'running') = 'late', 'a permit belongs to its computer');
    perform test.check(not public.homehub_rules_finish(home, 1, ticket, '["verified"]'), 'and so does its outcome');
    perform test.actor(a::text);
    perform test.check(not public.homehub_rules_finish(home, 1, ticket, '["verified","verified"]'), 'an outcome for every step');
    perform test.denied(format('select public.homehub_rules_finish(%L,1,%L,%L)', home, ticket, '["great"]'), '22023');
    perform test.check(public.homehub_rules_finish(home, 1, ticket, '["verified"]'), 'the outcome');
    perform test.check(public.homehub_rules_finish(home, 1, ticket, '["verified"]'), 'the same outcome again');
    perform test.check(not public.homehub_rules_finish(home, 1, ticket, '["rejected"]'), 'an outcome does not change');
    result := public.homehub_rules_runs(home, 1)->0;
    perform test.check(result->>'state' = 'done' and result->'outcomes' = '["verified"]' and result->>'place' = 'this'
        and result->>'name' = 'ערב שבת' and jsonb_array_length(result->'steps') = 1, 'the page can tell what was done');

    -- A rule for one date.
    perform public.homehub_rules_change(home, 1, rule, test.home_rule(jsonb_build_object('when', jsonb_build_object('kind', 'time',
        'time', to_char(wall, 'HH24:MI'), 'date', to_char(wall + interval '1 day', 'YYYY-MM-DD')))), 2);
    perform test.check(public.homehub_rules_claim(home, 1, rule, 3, minute, gen_random_uuid(), 'running') = 'changed', 'another date');

    -- A rule that watches a device: the same change is noticed by every computer.
    perform public.homehub_rules_change(home, 1, watcher, test.home_rule(
        '{"when":{"kind":"state","app":"aircare","device":"12345678","name":"סלון","field":"pm25","op":"above","value":35,"minutes":2}}'), 0);
    perform test.check(public.homehub_rules_claim(home, 1, watcher, 1, wall, gen_random_uuid(), 'unreachable') = 'granted', 'the first to notice');
    perform test.actor(b::text);
    perform test.check(public.homehub_rules_claim(home, 1, watcher, 1, wall, gen_random_uuid(), 'running') = 'taken', 'the second to notice');
    reset role;
    update homehub_private.home_rule_runs set claimed_at = claimed_at - interval '11 minutes' where home_id = home;
    set local role authenticated;
    perform test.check(public.homehub_rules_claim(home, 1, watcher, 1, wall, gen_random_uuid(), 'running') = 'granted', 'a later change is a new event');
    perform public.homehub_rules_change(home, 1, watcher, test.home_rule('{"enabled":false}'), 1);

    -- Before Shabbat: the moment is counted at home, and the cloud knows that it is now.
    perform public.homehub_rules_change(home, 1, eve, test.home_rule(
        '{"when":{"kind":"rest","edge":"before","minutes":120,"of":"all","whole":true,"place":"jerusalem"}}'), 0);
    perform test.check(public.homehub_rules_claim(home, 1, eve, 1, minute, gen_random_uuid(), 'running') = 'changed', 'saved within its minute');
    reset role;
    update homehub_private.home_rules set updated_at = clock_timestamp() - interval '1 day' where home_id = home and id = eve;
    set local role authenticated;
    perform test.check(public.homehub_rules_claim(home, 1, eve, 1, minute + interval '1 minute', gen_random_uuid(), 'running') = 'early', 'not yet');
    perform test.check(public.homehub_rules_claim(home, 1, eve, 1, minute - interval '22 minutes', gen_random_uuid(), 'running') = 'late', 'too late');
    perform test.check(public.homehub_rules_claim(home, 1, eve, 1, minute + interval '3 seconds', gen_random_uuid(), 'running') = 'changed', 'whole minutes');
    perform test.check(public.homehub_rules_claim(home, 1, eve, 1, minute - interval '15 minutes', gen_random_uuid(), 'running') = 'granted', 'a network that came back');
    perform test.actor(a::text);
    perform test.check(public.homehub_rules_claim(home, 1, eve, 1, minute - interval '14 minutes', gen_random_uuid(), 'running') = 'taken', 'a count that differs by a minute');
    perform test.check(public.homehub_rules_change(home, 1, eve, null, 1)->>'conflict' = 'false', 'removed');
    perform test.actor(b::text);
    perform test.check(public.homehub_rules_claim(home, 1, watcher, 2, minute, gen_random_uuid(), 'running') = 'changed', 'a paused rule');
    perform test.check(public.homehub_rules_change(home, 1, watcher, null, 2) = '{"row": null, "conflict": false}', 'deleted');
    perform test.check(public.homehub_rules_claim(home, 1, watcher, 2, minute, gen_random_uuid(), 'running') = 'changed', 'a deleted rule');
    perform test.check(jsonb_array_length(public.homehub_rules_runs(home, 1)) = 4, 'what it did is still told');

    reset role;
    insert into homehub_private.home_rule_runs(home_id, rule, occurrence, permit, actor, name, steps, state, claimed_at)
        select home, rule, minute - make_interval(days => n), gen_random_uuid(), a, 'ישן', '[]', 'done', clock_timestamp() - make_interval(days => n)
        from generate_series(2, 520) n;
    update homehub_private.home_rules set value = test.home_rule(jsonb_build_object('when', jsonb_build_object('kind', 'time',
        'time', to_char(wall, 'HH24:MI'), 'days', 127))), updated_at = clock_timestamp() - interval '1 day' where home_id = home;
    delete from homehub_private.home_rule_runs where permit = ticket;
    set local role authenticated;
    perform test.check(public.homehub_rules_claim(home, 1, rule, 3, minute, gen_random_uuid(), 'skipped') = 'granted', 'a time that was left out is told too');
    reset role;
    perform test.check((select count(*) from homehub_private.home_rule_runs where home_id = home) = 500, 'the log does not grow for ever');
end;
$$;

rollback;
