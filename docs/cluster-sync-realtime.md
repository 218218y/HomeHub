# Cluster sync: a bell and one cheap question

Every paired computer used to poll about ten cloud calls every few seconds. An idle household
sent roughly 280,000 requests a day, which kept a small project saturated. The cloud now tells
computers when something changed, and a computer reads only what changed.

## The parts

- **Heads.** `homehub_sync_heads(home, protocol, node)` returns one short digest per scope:
  `catalog`, `climate`, `lighting`, `camera`, `dreame-default`, `dreame-cleaning`, `dreame-alias`,
  `dreame-shortcuts`, `aircare` and `dreame-run`. Digests are computed from the data (revisions,
  run state, readiness assignments), take no lock and are always correct. A head that differs from
  the last one means "read that scope".
- **Bell.** Row triggers call `realtime.send` on the private channel `home:<household id>` once per
  transaction and scope. Heartbeats (`dreame_executor_readiness`, node presence) and lease renewals
  never ring. A failing or absent Realtime service cannot block the write that caused the ring.
  A policy on `realtime.messages` lets approved nodes (and aal2 owners) of that household listen,
  nobody else.
- **Client.** `RealtimeBell` keeps one connection per computer (Phoenix protocol, heartbeat every
  25 seconds, jittered backoff up to two minutes, token refresh). `websocket.mts` is a small
  RFC 6455 client so the Windows system certificates work behind a filtering proxy, as for RPCs.
  Against a local test project no bell is started.
- **Gate.** `SyncGate` combines heads, rings, local changes and a safety interval into
  `due(scope)`. A scope is due when its head moved, a ring named it, this computer changed the
  files the replica pushes (a stat fingerprint), or its safety interval passed. Heads that are
  missing or too old make everything due, which is the previous polling behaviour.

## What runs when

| Situation | Catalogue snapshot | Heads | Replicas |
| --- | --- | --- | --- |
| Bell healthy | about every 25 s (presence) or on a ring | every 60 s or on a ring | on a ring, a local change or every 5 min |
| No bell (blocked WebSocket, Realtime down) | about every 25 s | every 4 s | on a changed head, a local change or every 5 min |
| Old server without the heads call | every 2.5 s | never (retried after 10 min) | as before |

An AirCare schedule fires in the first seconds of its minute, so that minute always reads the
cloud. An idle Dreame executor keeps its presence heartbeat (every 5 s) but stops reading the run
ledger and the "who is ready" answers until the `dreame-run` head moves; a computer with a run to
drive polls as before.

The local app's view of the ledger and of who is ready is refreshed about twice a minute while the
household is idle (every turn while a run is in play). A computer whose Dreame engine is not ready
reports "unavailable" once per minute instead of every turn: the server treats a missing readiness
row as unavailable anyway. The Dreame cloud-handoff fixture is read every 10 s when it has no run.

## Safety properties

- A missed bell delays a sync; it never changes what is read. The safety interval and the heads
  bound the delay.
- Revisions and permits are still checked by the database on every claim and write.
- Pause: `Manage.cmd cluster-pause` stops every cloud request from one computer.
- Rolling out: the migration adds objects only; clients without the new code ignore them, and
  new clients without the migration fall back to polling.

## Verified

`tests/cluster/sync-heads.sql` (heads, ring once per scope and transaction, silence for
heartbeats, failure isolation, authorization), `tests/cluster/realtime-bell.test.mjs` (a fake
Phoenix server), `tests/cluster/sync-gate.test.mjs` and `tests/cluster/shadow-agent.test.mjs`.
On the hosted sandbox project the same ring, policy and client were exercised with two real
users: each heard only its own household, an outsider's join was refused, and a ring arrived
right after the commit.
