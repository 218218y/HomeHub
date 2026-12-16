"""Pin how local schedules behave on the two Asia/Jerusalem clock changes.

In 2027 clocks move from 02:00 to 03:00 on Friday 26 March and from 02:00 back to
01:00 on Sunday 31 October. These tests describe the current policy; changing it
is a product decision and should fail here first.
"""

import unittest
from datetime import UTC, datetime

from local_home.scheduler import next_occurrence, wall_time


def utc(*parts):
    return datetime(*parts, tzinfo=UTC).timestamp()


def weekly(clock, day, end=None):
    item = {"enabled": True, "paused_until": None, "days": [day], "time": clock,
            "kind": "range" if end else "weekly", "action": {"power": 1}}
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

    def test_a_range_whose_end_is_inside_the_gap_has_no_end_that_week(self):
        # The end edge is skipped like any other nonexistent time, so the device
        # stays on until the following start or end edge.
        item = weekly("01:30", FRIDAY, end="02:30")
        start, _, edge = next_occurrence(item, utc(2027, 3, 25, 12))
        self.assertEqual((start, edge), (utc(2027, 3, 25, 23, 30), "start"))
        following, _, edge = next_occurrence(item, start)
        self.assertEqual((following, edge), (utc(2027, 4, 1, 22, 30), "start"))

    def test_a_one_time_schedule_inside_the_gap_never_fires(self):
        item = {"enabled": True, "paused_until": None, "kind": "once",
                "at": "2027-03-26T02:30", "action": {"power": 1}}
        self.assertIsNone(next_occurrence(item, utc(2027, 3, 25)))


if __name__ == "__main__":
    unittest.main()
