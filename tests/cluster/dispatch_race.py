"""Race three synthetic installations on independent PostgreSQL connections."""

import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4


def psql(sql):
    result = subprocess.run(
        ["psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1"], input=sql, text=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=False,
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
    device_rows = [f"('{home}','{device}',1,'climate','{index:012x}','Fixture','')" for index, (_, device) in enumerate(jobs)]
    execution_rows = [f"('{home}','{job}','{schedule}',clock_timestamp(),'{device}','end','{revision}',false)" for job, device in jobs]
    setup.append("INSERT INTO homehub_private.catalog_devices(home_id,id,revision,adapter,vendor_ref,label,room) VALUES " + ",".join(device_rows) + ";")
    setup.append("INSERT INTO homehub_private.lab_executions(home_id,id,schedule_id,occurrence_utc,device_id,edge,definition_revision,mock_power) VALUES " +
                 ",".join(execution_rows) + ";")
    psql("BEGIN;\n" + "\n".join(setup) + "\nCOMMIT;")

    started = threading.Barrier(len(agents))

    def simulate(agent):
        actor, node, _ = agent
        sql = [f"SELECT set_config('request.jwt.claims',jsonb_build_object('sub','{actor}','aal','aal1')::text,false);"]
        for job, _ in jobs:
            args = f"'{home}',1,'{node}','{job}'"
            sql.extend([
                f"SELECT coalesce(homehub_private.lab_claim({args},'{revision}')::text,'') AS token \\gset",
                f"SELECT homehub_private.lab_begin_dispatch({args},'{revision}',nullif(:'token','')::uuid) AS accepted \\gset",
                "\\if :accepted",
                # This is a separate commitment from both begin and its acknowledgment.
                f"INSERT INTO test.mock_writes VALUES ('{job}','{node}');",
                f"SELECT homehub_private.lab_finish_dispatch({args},:'token'::uuid,'verified');",
                "\\endif",
            ])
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


if __name__ == "__main__":
    run()
