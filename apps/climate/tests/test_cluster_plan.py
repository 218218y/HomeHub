import unittest
from datetime import datetime
from uuid import uuid4

from backend.cluster_plan import plan


class ClimatePlanTests(unittest.TestCase):
    def setUp(self):
        self.device = str(uuid4())
        self.rule = {
            "id": str(uuid4()),
            "kind": "schedule",
            "revision": 5,
            "value": {
                "name": "Night",
                "devices": [self.device],
                "cadence": "range",
                "days": [6],
                "time": "23:00",
                "end": "01:30",
                "at": None,
                "action": {
                    "power": 1,
                    "mode": 4,
                    "temperature": 26,
                    "fan": 3,
                    "vertical": 9,
                    "horizontal": 4,
                    "quiet": 2,
                    "sleep": 1,
                },
                "profile": None,
                "enabled": True,
                "pausedUntil": None,
                "skipUtc": None,
            },
        }
        self.data = {
            "catalog": {
                "cursor": 2,
                "items": [
                    {
                        "id": self.device,
                        "revision": 2,
                        "value": {
                            "adapter": "climate",
                            "vendorRef": "112233445566",
                        },
                    }
                ],
            },
            "definitions": {"adapter": "climate", "cursor": 5, "items": [self.rule]},
            "afterUtc": "2026-12-06T20:00:00Z",
            "throughUtc": "2026-12-07T01:00:00Z",
        }

    def test_overnight_edges_keep_distinct_utc_keys_and_shutdown_windows(self):
        opening = "2026-12-06T21:00:00Z"
        self.rule["value"]["skipUtc"] = datetime.fromisoformat(opening).timestamp()
        result = plan(self.data)
        start, end = result["occurrences"]
        self.assertEqual(result["catalogCursor"], 2)
        self.assertEqual(result["definitionCursor"], 5)
        self.assertEqual(start["edge"], "start")
        self.assertEqual(start["action"], self.rule["value"]["action"])
        self.assertTrue(start["skipped"])
        self.assertEqual(start["startGraceSeconds"], 12)
        self.assertEqual(start["occurrenceUtc"], "2026-12-06T21:00:00.000000Z")
        self.assertEqual(start["dispatchDeadlineUtc"], "2026-12-06T21:00:55.000000Z")
        self.assertEqual(end["edge"], "end")
        self.assertFalse(end["skipped"])
        self.assertEqual(end["startGraceSeconds"], 55)
        self.assertEqual(end["occurrenceUtc"], "2026-12-06T23:30:00.000000Z")
        self.assertEqual(end["action"], {"power": 0})
        self.assertEqual(end["deviceId"], self.device)

    def test_spring_gap_and_pausing_are_evaluated_by_the_scheduler(self):
        self.rule["value"].update(cadence="weekly", days=[4], time="02:30", end=None)
        self.data.update(afterUtc="2026-03-26T23:00:00Z", throughUtc="2026-04-03T02:00:00Z")
        self.assertEqual(
            [row["occurrenceUtc"] for row in plan(self.data)["occurrences"]], ["2026-04-02T23:30:00.000000Z"]
        )
        self.rule["value"]["pausedUntil"] = "2026-04-03T03:00:00"
        self.assertEqual(plan(self.data)["occurrences"], [])

    def test_conflicting_actions_block_only_the_affected_device_and_minute(self):
        other = str(uuid4())
        self.data["catalog"]["items"].append(
            {
                "id": other,
                "revision": 2,
                "value": {
                    "adapter": "climate",
                    "vendorRef": "665544332211",
                },
            }
        )
        alternate = {
            **self.rule,
            "id": str(uuid4()),
            "value": {**self.rule["value"], "action": {"power": 1, "mode": 3}},
        }
        self.rule["value"]["devices"] = [self.device, other]
        self.data["definitions"]["items"].append(alternate)
        result = plan(self.data)
        self.assertEqual(
            result["conflicts"],
            [
                {
                    "deviceId": self.device,
                    "minuteUtc": "2026-12-06T21:00:00Z",
                    "scheduleIds": sorted((self.rule["id"], alternate["id"])),
                }
            ],
        )
        start, *ends = result["operations"]
        self.assertEqual(start["deviceId"], other)
        self.assertEqual(len(start["members"]), 1)
        self.assertEqual({event["deviceId"] for event in ends}, {self.device, other})
        self.assertEqual(sum(len(event["members"]) for event in ends), 3)

    def test_compatible_actions_merge_only_at_an_identical_instant_and_skips_stay_visible(self):
        self.rule["value"].update(cadence="weekly", end=None)
        self.rule["value"]["skipUtc"] = datetime.fromisoformat("2026-12-06T21:00:00Z").timestamp()

        def another(action, at):
            return {
                **self.rule,
                "id": str(uuid4()),
                "value": {
                    **self.rule["value"],
                    "skipUtc": None,
                    "cadence": "once",
                    "days": [],
                    "time": None,
                    "action": action,
                    "at": at,
                },
            }

        first = another({"power": 1}, "2026-12-06T21:00:20Z")
        second = another({"temperature": 24}, "2026-12-06T21:00:20Z")
        later = another({"mode": 2}, "2026-12-06T21:00:21Z")
        self.data["definitions"]["items"].extend((first, second, later))
        result = plan(self.data)
        self.assertEqual(result["conflicts"], [])
        self.assertEqual(len(result["occurrences"]), 4)
        self.assertTrue(result["occurrences"][0]["skipped"])
        merged, single = result["operations"]
        self.assertEqual(merged["action"], {"power": 1, "temperature": 24})
        self.assertEqual({entry["scheduleId"] for entry in merged["members"]}, {first["id"], second["id"]})
        self.assertEqual(single["members"][0]["scheduleId"], later["id"])

    def test_projection_rejects_missing_devices_and_model_rejected_actions(self):
        original = self.rule["value"]["devices"]
        self.rule["value"]["devices"] = [str(uuid4())]
        with self.assertRaisesRegex(ValueError, "device binding"):
            plan(self.data)
        self.rule["value"].update(devices=original, action={"power": 1, "temperature": 90})
        with self.assertRaises(ValueError):
            plan(self.data)
