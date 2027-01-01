# Cluster sync: a bell and one cheap question

Every paired computer used to poll about ten cloud calls every few seconds. An idle household
sent roughly 280,000 requests a day, which kept a small project saturated. The cloud now tells
computers when something changed, and a computer reads only what changed.

## The parts

- **Heads.** `homehub_sync_heads(home, protocol, node)` returns one short digest per scope:
  `catalog`, `climate`, `lighting`, `climate-timers`, `camera`, `dreame-default`, `dreame-cleaning`, `dreame-alias`,
  `dreame-shortcuts`, `aircare`, `rules`, `switcher-log` and `dreame-run`. Digests are computed from the data (revisions,
  run state, readiness assignments), take no lock and are always correct. A head that differs from
  the last one means "read that scope". The same answer carries `rank`: how many computers of the home
  carry out something shared before this one (see "Who acts first").
- **Bell.** Row triggers call `realtime.send` on the private channel `home:<household id>` once per
  transaction and scope. Repeated reports of readiness, node presence and lease renewals never ring; a
  computer that appears, leaves, returns or changes what it can do rings `dreame-run`. A failing or absent Realtime service cannot block the write that caused the ring.
  A policy on `realtime.messages` lets approved nodes (and aal2 owners) of that household listen,
  nobody else.
- **Client.** `RealtimeBell` keeps one connection per computer (Phoenix protocol, heartbeat every
  25 seconds, jittered backoff up to two minutes, token refresh). `websocket.mts` is a small
  RFC 6455 client so the Windows system certificates work behind a filtering proxy, as for RPCs.
  Against a local test project no bell is started.
- **Gate.** `SyncGate` combines heads, rings, local changes and a safety interval into
  `due(scope)`. A scope is due when its head moved, a ring named it, this computer changed the
  files the replica pushes (a stat fingerprint), an update gave the application a new data folder, or its safety
  interval passed. With heads
  that are missing or too old every scope is polled at a steady pace (10 s, or every turn against a
  server without the heads call).

## What runs when

| Situation | Catalogue snapshot | Heads | Replicas |
| --- | --- | --- | --- |
| Bell healthy | on a ring or every 30 min | on a ring or every 5 min | on a ring, a local change or every 2 h |
| No bell (blocked WebSocket, Realtime down) | on a changed head or every 30 min | every 5 s | on a changed head, a local change or every 2 h |
| Old server without the heads call | every 2.5 s | never (retried after 10 min) | as before |

The slow intervals are only a guard: against an announcement that was lost (5 min), and against a
mistake in the digests (30 min, 2 h). The heads stand for 12 minutes while the bell is healthy, but no
longer than 60 seconds after the last sign of a lost connection and 90 seconds after a question that
failed. A computer that slept therefore trusts nothing until it has asked.

An AirCare schedule fires in the first seconds of its minute, so the cloud is read then.

**Dreame at rest.** There is no run, or a map is only held while the robot cleans by itself, which can
take hours. A computer then asks its own engine every few seconds and tells the cloud that it is ready
every 5 minutes, or at once when something changed. That report stands for a little longer
(`dreame_executor_readiness.observed_at` lies ahead of the clock). The ledger and the view of who is
ready are read when the `dreame-run` head moves, and otherwise every 2 hours; a computer whose own engine
is not ready looks every 5 minutes whether the ready one is still there. A computer that is closed
reports "unavailable".

**A run in play.** The start of a run, or the request to remove a held map, brings every report back to
the present (`dreame_run_needs_presence`) and rings. Each computer reports again at once and then every
3 s, and one that is silent for 10 seconds is passed over. A computer that lost its power up to six
minutes before a start can therefore still be chosen, and the start waits about ten seconds for the
next one. This part takes about twenty seconds of a cleaning. The run's owner polls and renews its lease on every turn.

Measured on 30.12.2026 before this change: one idle computer made about 1,550 requests an hour, and a
map held for three and a half hours raised the whole home to 12,000. A test simulates an hour of an idle
household and of a held map, from the start of the computer, and fails above 55 requests for the heads
and the Dreame part. At this cost the computers that wait need no quieter mode of their own: each one is
current and can take over at once.

## The log of the switches

Each computer hears the switches by itself, and only while it is on and at home. The log is therefore shared, but
slowly: nobody waits for it.

- A line is added once and never changes. There is no revision and no receipt: a line that came back has arrived.
- One call, `homehub_switcher_log_sync`, adds up to 200 lines and answers every line after the last one that this
  computer has. The cloud keeps the newest 1,000 lines of a home.
- The application offers a batch at most every 15 minutes, and none when nothing happened. The home computer tells
  first. Another computer tells of its own commands, and of what it heard only when nobody told it within 20 minutes.
- There is no bell for this scope. The other computers see the new head in their regular question, which comes at
  least every 5 minutes, so a line reaches them after about a quarter of an hour, and an idle home makes no request.
- `apps/switcher/shared_log.py` joins the lines that tell of the same change, up to 30 seconds apart, and shows the
  one that knows the most: a command, then a report with a reason, then a report without one.

## The rules of the home

What an application can keep by itself (an hour for an air conditioner, a lamp, a purifier or a switch) is saved
in that application, and the home page only shows it and writes it there. Anything more is a rule of the home:
several devices, a condition, a camera, a robot, or something that a device reports.

- `shared/contracts/home-rules.mts` is the one definition of a rule, for the page, the Hub and the Platform.
- `platform/cluster/home-rules.mts` knows the rules in memory and watches the devices of this network through the
  Hub, from what the applications already know. Nothing about a device's state goes to the cloud.
- Only when a rule is about to act does each computer that reaches the devices ask
  `homehub_rules_claim`, and one gets the permit. The outcome is written once. An occurrence therefore costs one
  request from each computer and one more from the computer that acted, however many devices the rule has.
- One rule tells up to 24 devices, each in its own way. The page offers every setting that one of the chosen devices
  has, marks those that only some of them have, and writes to each device only what it has. Cameras are asked two at a
  time, because their application refuses more than that at once.
- Around Shabbat and holidays a device that was told nothing, because it did not answer, is tried again every minute
  until the end of the window. The outcome is written after the last attempt.
- An occurrence whose devices nobody reached within 90 seconds (19 minutes for a rule of Shabbat and
  holidays) is written in the log as such and is not carried out later. A step whose answer was lost is not sent again.
- A rule that waits for a device acts when the state begins, not on how things stood when the watching began, and
  at most once in ten minutes.
- A rule may act before Shabbat and holidays begin or after they are over, and any other rule may leave them out.
  `shared/contracts/rest-days.mts` counts the Hebrew calendar (holidays as kept in Israel) and the sunset of a chosen
  city, on every computer alike and without a network; the page shows the coming moments from the same file. Days of
  rest that touch each other are one, so nothing happens between them. The cloud only checks that the moment is now.
  Such a rule may act up to twenty minutes late, because nobody can make up for a network that was down.
- The log is read from the cloud while somebody has it open, and once after a rule had to act:
  `platform/cluster/schedule-watch.mts` of every computer looks whether it was carried out, and tells of a rule that
  failed, that no computer carried out, or whose outcome was lost. It remembers until when it looked, so a computer
  that was off catches up. Rules that wait for a device have no hour and are looked up every six hours.
- The shared schedules of climate and lighting are looked up in the same way, in one request for all that had to act
  (`homehub_household_schedule_results`). The cloud keeps one outcome for each device and minute. A minute without one
  was carried out by nobody, unless this computer knows that the schedules contradicted each other or that a person
  used the device at that moment.

## Who acts first

The owner's order of computers for the robot (`dreame_executor_priority`) is the order for everything
that the home's computers share. The first one is the home computer, which is always on. The order only
says who tries first; every other computer covers for it after a pause:

| Shared action | Pause for each computer that comes before |
| --- | --- |
| Climate, lighting and AirCare schedules | 3 s, inside the 12 s in which a start is allowed; one computer gets the permit |
| Rules of the home | 4 s; one computer gets the permit |
| End of an air conditioner's timer | 20 s; turning off twice is harmless, so no permit is needed |
| Constant time after turning on | 15 s, after 5 s in which a time chosen by a person arrives |

A computer acts on a shared timer only while its copy is confirmed. Without the cloud it waits 90
seconds, counted also from the moment it woke, and then acts alone on what it knows.

## Data that must look fresh to an application

Reading less often must never make an application believe its data is old. The applications have their
own limits, and past them they stop working, not only warn:

| Consumer | Limit | Past the limit |
| --- | --- | --- |
| Climate and lighting shared schedules (`readAt`) | 15 s | the occurrence is cancelled and not retried |
| Climate timers (`readAt`) | 15 s | the computer acts only after 90 s |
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

`tests/cluster/dreame-presence.sql` and `tests/cluster/climate-timers.sql`,
`tests/cluster/switcher-log.sql`, `tests/cluster/camera-angles.sql` (saved camera angles, which share the head and the ring `camera` with names and
rooms), `tests/cluster/sync-heads.sql` (heads, ring once per scope and transaction, silence for
heartbeats, failure isolation, authorization), `tests/cluster/realtime-bell.test.mjs` (a fake
Phoenix server), `tests/cluster/sync-gate.test.mjs` and `tests/cluster/shadow-agent.test.mjs`.
On the hosted sandbox project the same ring, policy and client were exercised with two real
users: each heard only its own household, an outsider's join was refused, and a ring arrived
right after the commit.
