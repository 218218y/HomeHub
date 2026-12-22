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
  files the replica pushes (a stat fingerprint), or its safety interval passed. With heads
  that are missing or too old every scope is polled at a steady pace (10 s, or every turn against a
  server without the heads call).

## What runs when

| Situation | Catalogue snapshot | Heads | Replicas |
| --- | --- | --- | --- |
| Bell healthy | about every 25 s (presence) or on a ring | every 60 s or on a ring | on a ring, a local change or every 5 min |
| No bell (blocked WebSocket, Realtime down) | about every 25 s | every 4 s | on a changed head, a local change or every 5 min |
| Old server without the heads call | every 2.5 s | never (retried after 10 min) | as before |

An AirCare schedule fires in the first seconds of its minute, so that minute always reads the
cloud. An idle Dreame executor keeps its presence heartbeat (every 5 s) but stops reading the run
ledger until the `dreame-run` head moves; a computer with a run to drive polls as before. Who is
ready is asked again every 30 s (sooner while nobody is), and whether the schema supports a protocol
every 5 minutes. A computer whose Dreame engine is not ready reports "unavailable" once a minute: a
missing readiness row means the same. The Dreame cloud-handoff fixture is read once a minute.

## Data that must look fresh to an application

Reading less often must never make an application believe its data is old. The applications have their
own limits, and past them they stop working, not only warn:

| Consumer | Limit | Past the limit |
| --- | --- | --- |
| Climate and lighting shared schedules (`readAt`) | 15 s | the occurrence is cancelled and not retried |
| AirCare schedules (`readAt`) | 20 s | shown as waiting for sync |
| Dreame run ledger view (`coordinationUpdatedAt`) | 16 s in the page, 15 s in the engine | "ledger not verified"; automatic map release waits |

`SyncGate` therefore answers two questions. `due()` says whether the cloud should be read now.
`current()` says whether the copy already held is proven to be the latest: the heads are trusted,
nothing moved since the last read started, and that read succeeded. While `current()` holds, the
supervisor renews the stamp locally (`confirmProjection` every 5 s, the Dreame view every 4 s) with no
request. Without that proof the stamps age and the applications stop trusting the copy, as intended.
The cloud still decides every schedule claim against the current revision. A test reads the limits
from the applications' own sources and fails if a refresh pace no longer fits inside them.

## Failures

One failed heads call does not invalidate the heads; they stay trusted for the time they were given
and the question is repeated with a growing pause. A scope whose read fails waits 2.5 s, 5 s, up to
60 s, and a bell or a local edit ends the wait. An idle Dreame worker settles at one attempt every
15 s; a run in play is never slowed. Losing the bell asks for the heads at once. After publishing its
own Dreame shortcut a computer reads the cloud again instead of reusing its older saved copy. A
background reconcile does not disconnect the Dreame run worker; maintenance does.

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
