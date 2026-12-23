"""Pin how local schedules behave on the two Asia/Jerusalem clock changes.

In 2027 clocks move from 02:00 to 03:00 on Friday 26 March and from 02:00 back to
01:00 on Sunday 31 October. The policy: a start that does not exist is skipped with
its end, an end that does not exist moves to 03:00, and a repeated time runs once.
"""

import asyncio
import unittest
from contextlib import contextmanager
from copy import deepcopy
from datetime import UTC, datetime
from unittest.mock import patch

from local_home.cluster_plan import compile_plan
from local_home.scheduler import Scheduler, next_event, next_occurrence, wall_time


def utc(*parts):
    return datetime(*parts, tzinfo=UTC).timestamp()


def weekly(clock, day, end=None):
    item = {
        "enabled": True,
        "paused_until": None,
        "days": [day],
        "time": clock,
        "kind": "range" if end else "weekly",
        "action": {"power": 1},
    }
    if end:
        item["end"] = end
    return item


FRIDAY, SUNDAY = 4, 6


class WallTimeTests(unittest.TestCase):
    def test_a_time_inside_the_spring_gap_does_not_exist(self):
        self.assertIsNone(wall_time(datetime(2027, 3, 26, 2, 30)))

    def test_the_edges_of_the_spring_gap_use_their_own_offsets(self):
        self.assertEqual(wall_time(datetime(2027, 3, 26, 1, 59)), utc(2027, 3, 25, 23, 59))
        self.assertEqual(wall_time(datetime(2027, 3, 26, 3, 0)), utc(2027, 3, 26, 0, 0))

    def test_a_repeated_autumn_time_is_its_first_occurrence(self):
        self.assertEqual(wall_time(datetime(2027, 10, 31, 1, 30)), utc(2027, 10, 30, 22, 30))

    def test_a_time_with_an_offset_is_refused(self):
        with self.assertRaises(ValueError):
            wall_time(datetime(2027, 3, 26, 1, 30, tzinfo=UTC))


class OccurrenceTests(unittest.TestCase):
    def test_a_weekly_time_inside_the_gap_is_skipped_for_that_week(self):
        after = utc(2027, 3, 25, 12)
        stamp, _, _ = next_occurrence(weekly("02:30", FRIDAY), after)
        self.assertEqual(stamp, utc(2027, 4, 1, 23, 30))

    def test_a_weekly_time_keeps_its_local_hour_across_the_spring_change(self):
        item = weekly("07:00", FRIDAY)
        self.assertEqual(next_occurrence(item, utc(2027, 3, 18))[0], utc(2027, 3, 19, 5))
        self.assertEqual(next_occurrence(item, utc(2027, 3, 25))[0], utc(2027, 3, 26, 4))

    def test_a_weekly_time_keeps_its_local_hour_across_the_autumn_change(self):
        item = weekly("07:00", SUNDAY)
        self.assertEqual(next_occurrence(item, utc(2027, 10, 23))[0], utc(2027, 10, 24, 4))
        self.assertEqual(next_occurrence(item, utc(2027, 10, 30))[0], utc(2027, 10, 31, 5))

    def test_a_repeated_autumn_time_fires_once(self):
        item = weekly("01:30", SUNDAY)
        first = next_occurrence(item, utc(2027, 10, 30, 12))[0]
        self.assertEqual(first, utc(2027, 10, 30, 22, 30))
        self.assertEqual(next_occurrence(item, first)[0], utc(2027, 11, 6, 23, 30))

    def test_a_range_over_the_autumn_change_lasts_the_extra_hour(self):
        item = weekly("00:30", SUNDAY, end="03:30")
        start, _, edge = next_occurrence(item, utc(2027, 10, 30, 12))
        self.assertEqual(edge, "start")
        end, action, edge = next_occurrence(item, start)
        self.assertEqual((edge, action), ("end", {"power": 0}))
        self.assertEqual(end - start, 4 * 3600)

    def test_a_range_over_the_spring_change_loses_the_missing_hour(self):
        item = weekly("01:30", FRIDAY, end="04:30")
        start = next_occurrence(item, utc(2027, 3, 25, 12))[0]
        end, _, edge = next_occurrence(item, start)
        self.assertEqual(edge, "end")
        self.assertEqual(end - start, 2 * 3600)

    def test_a_range_whose_end_is_inside_the_gap_switches_off_as_the_gap_closes(self):
        item = weekly("01:30", FRIDAY, end="02:30")
        start, _, edge = next_occurrence(item, utc(2027, 3, 25, 12))
        self.assertEqual((start, edge), (utc(2027, 3, 25, 23, 30), "start"))
        event = next_event(item, start)
        self.assertEqual(event, (utc(2027, 3, 26, 0, 0), {"power": 0}, "end", True))
        following, _, edge = next_occurrence(item, event.stamp)
        self.assertEqual((following, edge), (utc(2027, 4, 1, 22, 30), "start"))

    def test_an_overnight_end_inside_the_gap_switches_off_as_the_gap_closes(self):
        item = weekly("23:00", 3, end="02:15")
        start = next_occurrence(item, utc(2027, 3, 25, 12))[0]
        self.assertEqual(start, utc(2027, 3, 25, 21))
        self.assertEqual(next_event(item, start)[::2], (utc(2027, 3, 26, 0, 0), "end"))

    def test_an_end_on_the_first_minute_after_the_gap_is_not_deferred(self):
        item = weekly("01:30", FRIDAY, end="03:00")
        start = next_occurrence(item, utc(2027, 3, 25, 12))[0]
        self.assertFalse(next_event(item, start).deferred)

    def test_a_range_whose_start_is_inside_the_gap_has_neither_edge_that_week(self):
        item = weekly("02:30", FRIDAY, end="04:30")
        following, _, edge = next_occurrence(item, utc(2027, 3, 25, 12))
        self.assertEqual((following, edge), (utc(2027, 4, 1, 23, 30), "start"))

    def test_a_range_entirely_inside_the_gap_has_neither_edge_that_week(self):
        item = weekly("02:10", FRIDAY, end="02:50")
        following, _, edge = next_occurrence(item, utc(2027, 3, 25, 12))
        self.assertEqual((following, edge), (utc(2027, 4, 1, 23, 10), "start"))

    def test_an_overnight_end_is_skipped_with_a_start_that_did_not_exist(self):
        # Starts Friday 02:30, which does not exist, and would end Saturday 01:00.
        item = weekly("02:30", FRIDAY, end="01:00")
        following, _, edge = next_occurrence(item, utc(2027, 3, 25, 12))
        self.assertEqual((following, edge), (utc(2027, 4, 1, 23, 30), "start"))

    def test_the_next_start_wins_when_a_deferred_end_lands_on_it(self):
        item = {**weekly("03:00", 3, end="02:30"), "days": [3, 4]}
        start = next_occurrence(item, utc(2027, 3, 25))[0]
        self.assertEqual(start, utc(2027, 3, 25, 1))
        self.assertEqual(next_event(item, start)[::2], (utc(2027, 3, 26, 0, 0), "start"))

    def test_a_one_time_schedule_inside_the_gap_never_fires(self):
        item = {"enabled": True, "paused_until": None, "kind": "once", "at": "2027-03-26T02:30", "action": {"power": 1}}
        self.assertIsNone(next_occurrence(item, utc(2027, 3, 25)))


def conflicts(action, other):
    return action != other


class Store:
    def __init__(self, schedules):
        self.rows = {"schedules": deepcopy(schedules), "history": {}}

    @contextmanager
    def transaction(self):
        yield

    def all(self, kind):
        return deepcopy(self.rows[kind])

    def get(self, kind, identity):
        return deepcopy(self.rows[kind].get(identity))

    def put(self, kind, identity, value):
        self.rows[kind][identity] = deepcopy(value)

    def record(self, identity, value):
        self.put("history", identity, value)


class Controller:
    def __init__(self):
        self.generations, self.last_override, self.sent = {}, {}, []

    def changed(self):
        pass

    async def command(self, device, action, *, guard, report):
        if not guard():
            return "canceled"
        self.sent.append(action)
        report(lambda _fields: True)
        return "verified"


class DeferredDispatchTests(unittest.IsolatedAsyncioTestCase):
    due = utc(2027, 3, 26, 0, 0)

    def rule(self, item):
        return {**item, "name": "rule", "devices": ["ac"], "revision": 1, "cursor": self.due - 60, "skip": None}

    async def run_tick(self, rules, before_dispatch=lambda store: None):
        store = Store({key: self.rule(item) for key, item in rules.items()})
        controller = Controller()
        engine = Scheduler(store, controller, conflicts, is_shutdown=lambda action: action == {"power": 0})
        with patch("local_home.scheduler.time", return_value=self.due + 1):
            engine.tick(self.due + 1)
            before_dispatch(store)
            await asyncio.gather(*engine.active)
        return controller.sent, {row["schedule"]: row["status"] for row in store.rows["history"].values()}

    async def test_the_deferred_shutdown_is_sent(self):
        sent, statuses = await self.run_tick({"night": weekly("01:30", FRIDAY, end="02:30")})
        self.assertEqual(sent, [{"power": 0}])
        self.assertEqual(statuses, {"night": "verified"})

    async def test_it_gives_way_to_a_rule_placed_at_three(self):
        sent, statuses = await self.run_tick(
            {"night": weekly("01:30", FRIDAY, end="02:30"), "dawn": weekly("03:00", FRIDAY)}
        )
        self.assertEqual(sent, [{"power": 1}])
        self.assertEqual(statuses, {"night": "superseded", "dawn": "verified"})

    async def test_it_still_runs_when_that_rule_is_disabled_before_dispatch(self):
        def disable(store):
            store.rows["schedules"]["dawn"]["enabled"] = False

        sent, statuses = await self.run_tick(
            {"night": weekly("01:30", FRIDAY, end="02:30"), "dawn": weekly("03:00", FRIDAY)}, disable
        )
        self.assertEqual(sent, [{"power": 0}])
        self.assertEqual(statuses, {"night": "verified", "dawn": "canceled"})

    async def test_two_placed_rules_in_one_minute_still_conflict(self):
        other = {**weekly("03:00", FRIDAY), "action": {"power": 0}}
        sent, statuses = await self.run_tick({"on": weekly("03:00", FRIDAY), "off": other})
        self.assertEqual(sent, [])
        self.assertEqual(statuses, {"on": "conflict", "off": "conflict"})


class ClusterPlanTests(unittest.TestCase):
    device = "11111111-1111-4111-8111-111111111111"
    night = "22222222-2222-4222-8222-222222222222"
    dawn = "33333333-3333-4333-8333-333333333333"

    def plan(self, rules):
        def row(identity, cadence, clock, end):
            return {
                "id": identity,
                "kind": "schedule",
                "revision": 1,
                "value": {
                    "name": "rule",
                    "devices": [self.device],
                    "cadence": cadence,
                    "days": [FRIDAY],
                    "time": clock,
                    "end": end,
                    "at": None,
                    "enabled": True,
                    "action": {"power": 1},
                    "pausedUntil": None,
                    "skipUtc": None,
                },
            }

        request = {
            "afterUtc": "2027-03-25T23:45:00+00:00",
            "throughUtc": "2027-03-26T00:30:00+00:00",
            "catalog": {
                "cursor": 1,
                "items": [{"id": self.device, "revision": 1, "value": {"adapter": "climate", "vendorRef": "ac"}}],
            },
            "definitions": {"adapter": "climate", "cursor": 1, "items": [row(*rule) for rule in rules]},
        }

        def normalize(form, _devices):
            return {key: value for key, value in form.items() if value is not None or key == "paused_until"}

        return compile_plan(
            request,
            "climate",
            normalize=normalize,
            actions_conflict=conflicts,
            is_shutdown=lambda action: action == {"power": 0},
        )

    def test_the_plan_carries_the_deferred_shutdown(self):
        plan = self.plan([(self.night, "range", "01:30", "02:30")])
        self.assertEqual(
            [(op["occurrenceUtc"], op["action"]) for op in plan["operations"]],
            [("2027-03-26T00:00:00.000000Z", {"power": 0})],
        )

    def test_the_plan_prefers_a_rule_placed_at_three(self):
        plan = self.plan([(self.night, "range", "01:30", "02:30"), (self.dawn, "weekly", "03:00", None)])
        self.assertEqual(plan["conflicts"], [])
        self.assertEqual(
            [(op["action"], [m["scheduleId"] for m in op["members"]]) for op in plan["operations"]],
            [({"power": 1}, [self.dawn])],
        )


if __name__ == "__main__":
    unittest.main()
