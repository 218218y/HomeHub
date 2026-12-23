"""Race three synthetic installations on independent PostgreSQL connections."""

import json
import os
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from queue import Empty, Queue
from uuid import uuid4


def psql(sql):
    result = subprocess.run(
        ["psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1"],
        input=sql,
        text=True,
        capture_output=True,
        timeout=30,
        check=False,
    )
    if result.returncode:
        raise RuntimeError(result.stderr)
    return result.stdout.strip()


def run():
    home, revision, schedule = (uuid4() for _ in range(3))
    agents = [(uuid4(), uuid4(), bytes([number]).hex() * 32) for number in range(1, 4)]
    setup = [
        "CREATE TABLE test.mock_writes(execution_id uuid, node_id uuid);",
        f"INSERT INTO homehub_private.homes(id) VALUES ('{home}');",
    ]
    for actor, node, key in agents:
        setup += [
            f"INSERT INTO auth.users(id) VALUES ('{actor}');",
            f"INSERT INTO homehub_private.principals(home_id,user_id,role) VALUES ('{home}','{actor}','node');",
            "INSERT INTO homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at) "
            f"VALUES ('{home}','{node}','{actor}',decode('{key}','hex'),clock_timestamp());",
        ]

    jobs = [(uuid4(), uuid4()) for _ in range(100)]
    device_rows = [
        f"('{home}','{device}',1,'climate','{index:012x}','Fixture','')" for index, (_, device) in enumerate(jobs)
    ]
    execution_rows = [
        f"('{home}','{job}','{schedule}',clock_timestamp(),'{device}','end','{revision}',false)" for job, device in jobs
    ]
    setup.append(
        "INSERT INTO homehub_private.catalog_devices(home_id,id,revision,adapter,vendor_ref,label,room) VALUES "
        + ",".join(device_rows)
        + ";"
    )
    setup.append(
        "INSERT INTO homehub_private.lab_executions(home_id,id,schedule_id,occurrence_utc,device_id,edge,definition_revision,mock_power) VALUES "
        + ",".join(execution_rows)
        + ";"
    )
    psql("BEGIN;\n" + "\n".join(setup) + "\nCOMMIT;")

    started = threading.Barrier(len(agents))

    def simulate(agent):
        actor, node, _ = agent
        sql = [f"SELECT set_config('request.jwt.claims',jsonb_build_object('sub','{actor}','aal','aal1')::text,false);"]
        for job, _ in jobs:
            args = f"'{home}',1,'{node}','{job}'"
            sql.extend(
                [
                    f"SELECT coalesce(homehub_private.lab_claim({args},'{revision}')::text,'') AS token \\gset",
                    f"SELECT homehub_private.lab_begin_dispatch({args},'{revision}',nullif(:'token','')::uuid) AS accepted \\gset",
                    "\\if :accepted",
                    # This is a separate commitment from both begin and its acknowledgment.
                    f"INSERT INTO test.mock_writes VALUES ('{job}','{node}');",
                    f"SELECT homehub_private.lab_finish_dispatch({args},:'token'::uuid,'verified');",
                    "\\endif",
                ]
            )
        started.wait(timeout=5)
        psql("\n".join(sql) + "\n")

    with ThreadPoolExecutor(max_workers=3) as executor:
        list(executor.map(simulate, agents))

    psql(f"""
        SELECT test.check(count(*) = 100 AND count(DISTINCT execution_id) = 100, 'one mock side effect per occurrence')
        FROM test.mock_writes;
        SELECT test.check(count(*) = 100 AND bool_and(state = 'verified'), 'all mock occurrences completed')
        FROM homehub_private.lab_executions WHERE home_id = '{home}';
    """)
    print("Three competing connections produced 100 single-dispatch mock results.")


def dreame_race():
    """Hold a committed-to-be transition open and submit the same stale fence.

    The second session must actually wait on a database lock before the first
    commits; this exercises the race instead of relying on a scheduling guess.
    """
    home, device, job, actor, node = (uuid4() for _ in range(5))
    envelope = json.dumps(dict(v=1, keyId="A" * 43, nonce="B" * 16, tag="A" * 22, ciphertext="abcd"))
    claims = json.dumps(dict(sub=str(actor), aal="aal1", role="authenticated"))
    auth = f"SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claims = '{claims}';"
    args = f"'{home}',1,'{device}','{job}'"
    psql(f"""
        BEGIN;
        INSERT INTO auth.users(id) VALUES ('{actor}');
        INSERT INTO homehub_private.homes(id) VALUES ('{home}');
        INSERT INTO homehub_private.principals(home_id,user_id,role) VALUES ('{home}','{actor}','node');
        INSERT INTO homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at)
            VALUES ('{home}','{node}','{actor}',decode(repeat('0a',32),'hex'),clock_timestamp());
        INSERT INTO homehub_private.dreame_lan_nodes VALUES ('{home}','{device}','{node}');
        {auth}
        SELECT public.homehub_dreame_lan_run({args},'prepare',null,null,2,'{envelope}',null,null);
        COMMIT;
    """)
    app = f"dreame-race-{uuid4()}"
    command = f"SELECT public.homehub_dreame_lan_run({args},'begin',1,1,null,null,null,null);"
    # Session one obtains its permit, but keeps the transaction open.
    first = subprocess.Popen(
        ["psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    replies = Queue(maxsize=1)
    reader = threading.Thread(target=lambda: replies.put(first.stdout.readline()), daemon=True)
    reader.start()
    second = None
    try:
        first.stdin.write(f"BEGIN; SET LOCAL statement_timeout = '20s'; {auth} {command}\n")
        first.stdin.flush()
        try:
            reply = replies.get(timeout=10)
        except Empty as error:
            raise AssertionError("first Dreame transition did not return a permit") from error
        assert reply, "first Dreame transition closed its response without a permit"
        result = json.loads(reply)
        assert result["permit"] and result["state"] == "dispatching"
        second = subprocess.Popen(
            [
                "psql",
                "-X",
                "-qAt",
                "-v",
                "ON_ERROR_STOP=1",
                "-v",
                "VERBOSITY=verbose",
                "-c",
                f"BEGIN; SET LOCAL statement_timeout = '15s'; {auth} {command} COMMIT;",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env={**os.environ, "PGAPPNAME": app},
        )
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if (
                psql(
                    f"SELECT count(*) FROM pg_stat_activity WHERE application_name='{app}' AND wait_event_type='Lock';"
                )
                == "1"
            ):
                break
            if second.poll() is not None:
                raise AssertionError("competing request did not wait for the first transaction")
            time.sleep(0.05)
        else:
            raise AssertionError("competing Dreame request never reached the held row")
        first.stdin.write("COMMIT;\n\\q\n")
        first.stdin.flush()
        first.wait(timeout=10)
        assert first.returncode == 0, first.stderr.read()
        output, error = second.communicate(timeout=15)
        assert second.returncode != 0 and "40001" in error, (output, error)
        assert (
            psql(f"SELECT state || ':' || version FROM homehub_private.dreame_lan_runs WHERE run_id='{job}';")
            == "dispatching:2"
        )
        print("Concurrent Dreame begin: exactly one permit; stale fence rejected after lock.")
    finally:
        for process in (first, second):
            if process is not None and process.poll() is None:
                process.kill()
                process.wait(timeout=5)
        reader.join(timeout=5)
        psql(f"""DELETE FROM homehub_private.dreame_lan_runs WHERE home_id='{home}';
            DELETE FROM homehub_private.dreame_lan_nodes WHERE home_id='{home}';
            DELETE FROM homehub_private.nodes WHERE home_id='{home}';
            DELETE FROM homehub_private.principals WHERE home_id='{home}';
            DELETE FROM homehub_private.homes WHERE id='{home}';
            DELETE FROM auth.users WHERE id='{actor}';""")


def control_pair(first_sql, second_sql):
    """Run a committed winner against a second session while the first holds its locks."""
    application = f"dreame-control-{uuid4()}"
    args = ["psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose"]
    with subprocess.Popen(
        args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    ) as first:
        reply = Queue(maxsize=1)
        reader = threading.Thread(target=lambda: reply.put(first.stdout.readline()), daemon=True)
        reader.start()
        second = None
        try:
            first.stdin.write(f"BEGIN; SET LOCAL statement_timeout='15s'; {first_sql}\n")
            first.stdin.flush()
            winner = reply.get(timeout=8).strip()
            assert winner, "the first transaction did not return a result"
            second = subprocess.Popen(
                [*args, "-c", f"BEGIN; SET LOCAL statement_timeout='15s'; {second_sql} COMMIT;"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env={**os.environ, "PGAPPNAME": application},
            )
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                if (
                    psql(
                        f"SELECT count(*) FROM pg_stat_activity WHERE application_name='{application}' AND wait_event_type='Lock';"
                    )
                    == "1"
                ):
                    break
                assert second.poll() is None, "the competitor completed without waiting for the device fence"
                time.sleep(0.05)
            else:
                raise AssertionError("the competitor did not reach the held device lock")
            first.stdin.write("COMMIT;\n\\q\n")
            first.stdin.flush()
            assert first.wait(timeout=8) == 0, first.stderr.read()
            output, error = second.communicate(timeout=8)
            return winner, output.strip(), error
        finally:
            for process in (second, first):
                if process is not None and process.poll() is None:
                    process.kill()
                    process.wait(timeout=5)
            reader.join(timeout=5)


def idle_observation_contention():
    """Authenticated polls and replica reads must not wait on a writer's home lock."""
    home, actor, node, device, generation, other_device = (uuid4() for _ in range(6))
    revisions = '{"catalog":0,"climate":0,"lighting":0}'
    claims = json.dumps(dict(sub=str(actor), aal="aal1", role="authenticated"))
    psql(f"""
        INSERT INTO homehub_private.homes(id) VALUES ('{home}');
        INSERT INTO auth.users(id) VALUES ('{actor}');
        INSERT INTO homehub_private.principals(home_id,user_id,role) VALUES ('{home}','{actor}','node');
        INSERT INTO homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at)
            VALUES ('{home}','{node}','{actor}',decode(repeat('0b',32),'hex'),clock_timestamp());
        INSERT INTO homehub_private.dreame_history_nodes(home_id,device_id,node_id,can_execute)
            VALUES ('{home}','{device}','{node}',true);
        INSERT INTO homehub_private.dreame_executor_readiness(
            home_id,device_id,node_id,generation,observed_at,map_hold_v1,shortcut_v2,extended_plans,regular_rooms,regular_area_v1
        ) VALUES ('{home}','{device}','{node}','{generation}',clock_timestamp(),true,true,true,true,true);
    """)
    scope = f"'{home}',1,'{device}'"

    def observe(operation):
        return (
            f"public.homehub_dreame_history_run_v2({scope},null,'{operation}',"
            "null,null,null,null,null,null,'native-hold-v3',null,null)"
        )

    denied_device = f"SELECT public.homehub_dreame_map_hold_executor('{home}',1,'{other_device}')"
    wrong_protocol = f"SELECT public.homehub_dreame_map_hold_executor('{home}',2,'{device}')"
    manual = f"SELECT public.homehub_dreame_claim_manual_control({scope},'{uuid4()}')"
    # Replica polls that repeat every few seconds: each must authorize from a snapshot, never from the home lock.
    reads = {
        "camera": f"public.homehub_camera_presentation_read('{home}',1)",
        "defaultDevice": f"public.homehub_dreame_default_device_read('{home}',1)",
        "cleaning": f"public.homehub_dreame_cleaning_defaults_read('{home}',1)",
        "alias": f"public.homehub_dreame_alias_read('{home}',1)",
        "climate": f"public.homehub_household_schedule_read('{home}',1,'climate')",
        "aircare": f"public.homehub_aircare_schedule_read('{home}',1)->'items'",
        "aircareV2": f"public.homehub_aircare_schedule_read_v2('{home}',1)->'items'",
        "shortcuts": f"public.homehub_dreame_shortcuts_read('{home}',1,'{device}',1,0)",
    }
    wrong_read = f"SELECT public.homehub_camera_presentation_read('{home}',2)"
    quote = lambda query: query.replace("'", "''")
    args = ["psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1"]
    try:
        with subprocess.Popen(
            args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
        ) as holder:
            try:
                holder.stdin.write(f"""
                    BEGIN;
                    SET LOCAL idle_in_transaction_session_timeout='15s';
                    SELECT id FROM homehub_private.homes WHERE id='{home}' FOR UPDATE;
                    SELECT node_id FROM homehub_private.nodes WHERE home_id='{home}' AND node_id='{node}' FOR UPDATE;
                """)
                holder.stdin.flush()
                assert holder.stdout.readline().strip() == str(home)
                assert holder.stdout.readline().strip() == str(node)
                result = json.loads(
                    psql(f"""
                    BEGIN;
                    SET LOCAL ROLE authenticated;
                    SET LOCAL request.jwt.claims='{claims}';
                    SET LOCAL lock_timeout='300ms';
                    SELECT jsonb_build_object(
                      'catalogue',public.homehub_shadow_snapshot('{home}',1,'{node}','{revisions}'),
                      'ledger',{observe("read")},
                      'mapHold',public.homehub_dreame_map_hold_executor({scope}),
                      'shortcut',{observe("shortcut_capability")},
                      'extended',public.homehub_dreame_extended_executor({scope}),
                      'extendedReady',public.homehub_dreame_ready_extended_executor({scope}),
                      'area',{observe("area_capability")},
                      'reads',jsonb_build_object({",".join(f"'{name}',{call}" for name, call in reads.items())}));
                    SELECT test.denied('{quote(denied_device)}');
                    SELECT test.denied('{quote(wrong_read)}','22023');
                    SELECT test.denied('{quote(wrong_protocol)}','22023');
                    SELECT test.denied('{quote(manual)}','55P03');
                    ROLLBACK;
                """)
                )
                assert result == {
                    "catalogue": {"state": "approved", "revisions": json.loads(revisions), "snapshot": None},
                    "ledger": None,
                    "mapHold": str(node),
                    "shortcut": {"protocol": 2, "executor": str(node)},
                    "extended": str(node),
                    "extendedReady": str(node),
                    "area": {"protocol": 1, "executor": str(node)},
                    "reads": {
                        "camera": {},
                        "defaultDevice": None,
                        "cleaning": {},
                        "alias": {},
                        "climate": {"revision": 0, "items": {}},
                        "aircare": {},
                        "aircareV2": {},
                        "shortcuts": {"cursor": 0, "head": 0, "items": []},
                    },
                }, result
            finally:
                holder.stdin.close()
                holder.wait(timeout=5)
        psql(f"""
            UPDATE homehub_private.nodes SET revoked_at=clock_timestamp() WHERE home_id='{home}' AND node_id='{node}';
            BEGIN;
            SET LOCAL ROLE authenticated;
            SET LOCAL request.jwt.claims='{claims}';
            SELECT test.denied('{quote("SELECT " + observe("read"))}');
            SELECT test.denied('{quote("SELECT " + observe("shortcut_capability"))}');
            SELECT test.denied('{quote("SELECT " + reads["camera"])}');
            SELECT test.denied('{quote("SELECT " + reads["shortcuts"])}');
            ROLLBACK;
        """)
    finally:
        psql(f"""DELETE FROM homehub_private.dreame_executor_readiness WHERE home_id='{home}';
            DELETE FROM homehub_private.dreame_history_nodes WHERE home_id='{home}';
            DELETE FROM homehub_private.nodes WHERE home_id='{home}';
            DELETE FROM homehub_private.principals WHERE home_id='{home}';
            DELETE FROM homehub_private.homes WHERE id='{home}';
            DELETE FROM auth.users WHERE id='{actor}';""")
    print(
        "Idle observations, catalogue snapshots and replica reads return during a held home lock; manual admission waits."
    )


def dreame_control_race():
    home, device, run_id, engine, backup_engine = (uuid4() for _ in range(5))
    controller, executor, backup = [(uuid4(), uuid4()) for _ in range(3)]
    envelope = json.dumps(dict(v=1, keyId="A" * 43, nonce="B" * 16, tag="A" * 22, ciphertext="abcd"))
    psql(f"INSERT INTO homehub_private.homes(id) VALUES ('{home}');")
    for (actor, node), key, can_execute in [
        (controller, "0a", "false"),
        (executor, "0b", "true"),
        (backup, "0c", "true"),
    ]:
        psql(f"""
            INSERT INTO auth.users(id) VALUES ('{actor}');
            INSERT INTO homehub_private.principals(home_id,user_id,role) VALUES ('{home}','{actor}','node');
            INSERT INTO homehub_private.nodes(home_id,node_id,principal_id,public_key,approved_at)
                VALUES ('{home}','{node}','{actor}',decode(repeat('{key}',32),'hex'),clock_timestamp());
            INSERT INTO homehub_private.dreame_history_nodes(home_id,device_id,node_id,can_execute,recovery_protocol)
                VALUES ('{home}','{device}','{node}',{can_execute},true);
            INSERT INTO homehub_private.dreame_lan_nodes(home_id,device_id,node_id)
                VALUES ('{home}','{device}','{node}');
        """)

    def auth(agent):
        return (
            f"""SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claims = '{{"sub":"{agent[0]}","aal":"aal1"}}';"""
        )

    scope = f"'{home}',1,'{device}'"

    def manual(agent, request):
        return f"{auth(agent)} SELECT coalesce(public.homehub_dreame_claim_manual_control({scope},'{request}')::text,'held');"

    def history(operation, parameters):
        return f"SELECT public.homehub_dreame_history_run_v2({scope},'{run_id}','{operation}',{parameters});"

    first_request = uuid4()
    first, second, error = control_pair(manual(controller, first_request), manual(executor, uuid4()))
    assert json.loads(first)["request"] == str(first_request) and second == "held" and not error, (first, second, error)
    assert psql(f"BEGIN; {manual(controller, uuid4())} COMMIT;") == "held", "the same PC must not replace a live permit"

    psql(f"UPDATE homehub_private.dreame_manual_control SET expires_at = clock_timestamp() WHERE home_id='{home}';")
    prepare = history("prepare", f"null,null,2,'{envelope}','{executor[1]}',null,null,null,null")
    first, second, error = control_pair(manual(controller, uuid4()), auth(executor) + prepare)
    assert json.loads(first)["request"] and not second and "PT409" in error, (first, second, error)
    psql(f"UPDATE homehub_private.dreame_manual_control SET expires_at = clock_timestamp() WHERE home_id='{home}';")
    psql(
        f"BEGIN; {auth(executor)} {prepare} "
        f"SELECT public.homehub_dreame_history_run_v2({scope},null,'presence',null,null,null,null,null,null,null,'{engine}',null); "
        + history("claim", f"1,1,null,null,null,null,null,'{engine}',null")
        + history("begin", f"2,2,null,null,null,null,null,'{engine}',null")
        + " COMMIT;"
    )
    stage_permit = psql(f"SELECT permit FROM homehub_private.dreame_lan_runs WHERE run_id='{run_id}';")
    psql(
        f"BEGIN; {auth(executor)} "
        + history("checkpoint", f"2,3,null,null,null,'{stage_permit}',null,'{engine}','{envelope}'")
        + " COMMIT;"
    )
    pause = uuid4()
    psql(
        f"BEGIN; {auth(controller)} SELECT public.homehub_dreame_running_control({scope},'{pause}','enqueue','pause'); COMMIT;"
    )
    take = f"{auth(executor)} SELECT coalesce(public.homehub_dreame_running_control({scope},null,'take',null)::text,'held');"
    first, second, error = control_pair(take, take)
    assert json.loads(first)["request"] == str(pause) and second == "held" and not error, (first, second, error)
    psql(f"UPDATE homehub_private.dreame_lan_runs SET lease_until=clock_timestamp() WHERE run_id='{run_id}';")
    try:
        psql(
            f"BEGIN; {auth(executor)} SELECT public.homehub_dreame_running_control({scope},'{pause}','finish','verified'); COMMIT;"
        )
    except RuntimeError as error:
        assert "Dreame control" in str(error), error
    else:
        raise AssertionError("the expired executor marked a control verified")
    print("Dreame control races: one manual grant, no competing prepare, one take, stale finish rejected.")

    psql(f"BEGIN; {auth(controller)} " + history("cancel", "2,3,null,null,null,null,null,null,null") + " COMMIT;")
    psql(f"""
        UPDATE homehub_private.dreame_stage_recovery SET safe_after=clock_timestamp() WHERE run_id='{run_id}';
        UPDATE homehub_private.dreame_executor_readiness
          SET observed_at=clock_timestamp()-interval '11 seconds' WHERE home_id='{home}';
    """)

    def stop(agent, generation, operation, permit="null"):
        return (
            f"{auth(agent)} SELECT coalesce(public.homehub_dreame_stop_dispatch("
            f"{scope},'{run_id}',2,4,'{generation}',{permit},'{operation}')::text,'held');"
        )

    first, second, error = control_pair(stop(executor, engine, "reserve"), stop(backup, backup_engine, "reserve"))
    stop_permit = json.loads(first)["permit"]
    assert second == "held" and not error, (first, second, error)
    commit = stop(executor, engine, "commit", f"'{stop_permit}'")
    lookup = stop(executor, engine, "commit_status", f"'{stop_permit}'")
    assert psql(f"BEGIN; {lookup} COMMIT;") == "held", "reservation alone cannot authorize a Stop"
    first, second, error = control_pair(commit, lookup)
    assert first and second and not error, (first, second, error)
    committed, readback = json.loads(first), json.loads(second)
    assert committed["permit"] == readback["permit"] == stop_permit, (first, second)
    assert committed["expiresAt"] == readback["expiresAt"], "readback must not extend the permit"
    assert psql(f"BEGIN; {commit} COMMIT;") == "held"
    assert psql(f"BEGIN; {stop(executor, uuid4(), 'commit_status', repr(stop_permit))} COMMIT;") == "held"
    assert psql(f"BEGIN; {stop(backup, engine, 'commit_status', repr(stop_permit))} COMMIT;") == "held"
    psql(f"UPDATE homehub_private.dreame_stage_recovery SET stop_until=clock_timestamp() WHERE run_id='{run_id}';")
    assert psql(f"BEGIN; {lookup} COMMIT;") == "held"
    assert psql(f"BEGIN; {stop(backup, backup_engine, 'reserve')} COMMIT;") == "held"
    assert psql(f"BEGIN; {stop(backup, backup_engine, 'observe_idle')} COMMIT;") == "true"
    print("Concurrent Dreame Stop: one reservation, one dispatch commit, read-only reconciliation after expiry.")

    psql(f"UPDATE homehub_private.dreame_lan_runs SET state='cancelled' WHERE run_id='{run_id}';")
    next_run, delayed_stop = uuid4(), uuid4()
    prepare_next = (
        f"{auth(controller)} SELECT public.homehub_dreame_history_run_v2("
        f"{scope},'{next_run}','prepare',null,null,2,'{envelope}','{executor[1]}',null,null,null,null);"
    )
    delayed = (
        f"{auth(controller)} SELECT public.homehub_dreame_control_intent("
        f"{scope},'{run_id}','{delayed_stop}','enqueue','stop');"
    )
    first, second, error = control_pair(prepare_next, delayed)
    assert json.loads(first)["runId"] == str(next_run) and json.loads(second) == "runChanged" and not error
    assert psql(f"SELECT state FROM homehub_private.dreame_lan_runs WHERE run_id='{next_run}';") == "ready"
    print("Delayed Stop targeting the old run cannot cancel a concurrent replacement.")

    run_id = next_run
    fresh = f"SELECT public.homehub_dreame_history_run_v2({scope},null,'presence',null,null,null,null,null,null,null,'{engine}',null);"
    claim = history("claim", f"1,1,null,null,null,null,null,'{engine}',null")
    begin = history("begin", f"2,2,null,null,null,null,null,'{engine}',null")
    output = psql(f"BEGIN; {auth(executor)} {fresh} {claim} {begin} COMMIT;")
    permit = json.loads(output.splitlines()[-1])["permit"]
    digest, event = "b" * 64, "c" * 64
    snapshot = history("checkpoint", f"2,3,null,null,null,'{permit}',null,'{engine}','{envelope}'")
    stage = f"{scope},'{run_id}',2,3,'{permit}','{engine}','{digest}'"
    psql(f"""BEGIN; {auth(executor)} {snapshot}
        SELECT public.homehub_dreame_record_stage_intent({stage},'{envelope}');
        SELECT public.homehub_dreame_stage_observation({stage},'{envelope}',true,null);
        SELECT public.homehub_dreame_station_progress({stage},'{event}',false); COMMIT;""")
    cancel = f"{auth(controller)} SELECT public.homehub_dreame_control_intent({scope},'{run_id}','{uuid4()}','enqueue','stop');"
    verify_station = f"{auth(executor)} SELECT public.homehub_dreame_station_progress({stage},'{event}',true);"
    first, second, error = control_pair(cancel, verify_station)
    assert json.loads(first) == "accepted" and second == "f" and not error, (first, second, error)
    assert (
        psql(f"""SELECT count(*) FROM homehub_private.dreame_stage_recovery
        WHERE run_id='{run_id}' AND station_cleaning_end='{event}' AND observed_end IS NULL AND station_verified_at IS NULL;""")
        == "1"
    )
    print("Station verification racing a committed Stop cannot unlock the next stage.")

    psql(f"UPDATE homehub_private.dreame_lan_runs SET state='cancelled' WHERE run_id='{run_id}';")
    run_id = uuid4()
    presence = f"SELECT public.homehub_dreame_history_run_v2({scope},null,'presence',null,null,null,null,null,null,'regular-plan-map-hold-v1','{engine}',null);"
    prepare_hold = history("prepare_hold", f"null,null,1,'{envelope}','{executor[1]}',null,null,null,null")
    claim_hold = history("claim", f"1,1,null,null,null,null,null,'{engine}',null")
    begin_hold = history("begin", f"2,2,null,null,null,null,null,'{engine}',null")
    output = psql(f"BEGIN; {auth(executor)} {presence} {prepare_hold} {claim_hold} {begin_hold} COMMIT;")
    permit = json.loads(output.splitlines()[-1])["permit"]
    checkpoint = history("checkpoint", f"2,3,null,null,null,'{permit}',null,'{engine}','{envelope}'")
    confirm = history("confirm_hold", f"2,3,null,null,null,'{permit}',null,'{engine}',null")
    psql(f"BEGIN; {auth(executor)} {checkpoint} {confirm} COMMIT;")
    remove = f"{auth(controller)} SELECT public.homehub_dreame_control_intent({scope},'{run_id}','{uuid4()}','enqueue','remove_hold');"
    native = f"{auth(backup)} SELECT public.homehub_dreame_admit_manual({scope},'{uuid4()}','start');"
    first, second, error = control_pair(remove, native)
    assert json.loads(first) == "accepted" and json.loads(second)["reason"] == "mapRestorePending" and not error, (
        first,
        second,
        error,
    )
    print("Temporary-map removal prevents a competing native Start from obtaining authority.")


if __name__ == "__main__":
    run()
    dreame_race()
    dreame_control_race()
    idle_observation_contention()
