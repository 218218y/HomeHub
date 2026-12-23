import unittest
from uuid import uuid4

from cluster_plan import plan


class LightingPlanTests(unittest.TestCase):
    def setUp(self):
        self.device, self.profile_id, self.schedule_id = [str(uuid4()) for _ in range(3)]
        self.profile = {
            "id": self.profile_id,
            "kind": "profile",
            "revision": 3,
            "value": {
                "name": "Evening",
                "action": {"main_power": True, "main_brightness": 35},
                "icon": "moon",
                "favorite": False,
            },
        }
        self.rule = {
            "id": self.schedule_id,
            "kind": "schedule",
            "revision": 4,
            "value": {
                "name": "Second fold",
                "devices": [self.device],
                "cadence": "once",
                "days": [],
                "time": None,
                "end": None,
                "at": "2026-10-25T01:30:00+02:00",
                "action": None,
                "profile": self.profile_id,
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
                            "adapter": "lighting",
                            "vendorRef": "0x22",
                        },
                    }
                ],
            },
            "definitions": {"adapter": "lighting", "cursor": 4, "items": [self.rule, self.profile]},
            "afterUtc": "2026-10-24T22:00:00Z",
            "throughUtc": "2026-10-25T01:00:00Z",
        }

    def test_fold_and_profile_revision_are_frozen_in_occurrence(self):
        (first,) = plan(self.data)["occurrences"]
        self.assertEqual(first["occurrenceUtc"], "2026-10-24T23:30:00.000000Z")
        self.assertEqual(first["profileId"], self.profile_id)
        self.assertEqual(first["profileRevision"], 3)
        self.assertEqual(first["definitionRevision"], 4)
        self.profile["value"]["action"]["main_brightness"] = 70
        self.profile["revision"] = self.data["definitions"]["cursor"] = 5
        (later,) = plan(self.data)["occurrences"]
        self.assertEqual(first["action"]["main_brightness"], 35)
        self.assertEqual(later["profileRevision"], 5)
        self.assertEqual(later["action"]["main_brightness"], 70)
        self.assertEqual(first["occurrenceUtc"], later["occurrenceUtc"])

    def test_profile_shutdown_uses_the_same_initial_grace_as_the_local_worker(self):
        self.profile["value"]["action"] = {"main_power": False, "ambient_power": False}
        (via_profile,) = plan(self.data)["occurrences"]
        self.rule["value"].update(profile=None, action=self.profile["value"]["action"])
        (direct,) = plan(self.data)["occurrences"]
        self.assertEqual(via_profile["action"], direct["action"])
        self.assertEqual(via_profile["startGraceSeconds"], 12)
        self.assertEqual(direct["startGraceSeconds"], 55)

    def test_profile_deletion_blocks_plan_even_with_cached_schedule(self):
        self.data["definitions"]["items"] = [self.rule]
        with self.assertRaisesRegex(ValueError, "profile is missing"):
            plan(self.data)

    def test_compatible_profile_and_direct_action_keep_their_independent_revisions(self):
        other = {
            **self.rule,
            "id": str(uuid4()),
            "revision": 2,
            "value": {**self.rule["value"], "profile": None, "action": {"main_power": True, "ambient_brightness": 20}},
        }
        self.data["definitions"]["items"].append(other)
        result = plan(self.data)
        self.assertEqual(result["conflicts"], [])
        (proposed,) = result["operations"]
        self.assertEqual(proposed["action"], {"main_power": True, "main_brightness": 35, "ambient_brightness": 20})
        members = {event["scheduleId"]: event for event in proposed["members"]}
        self.assertEqual(members[other["id"]]["definitionRevision"], 2)
        self.assertEqual(members[self.schedule_id]["profileRevision"], 3)
        other["value"]["action"]["main_brightness"] = 40
        result = plan(self.data)
        self.assertEqual(result["operations"], [])
        self.assertEqual(result["conflicts"][0]["deviceId"], self.device)
