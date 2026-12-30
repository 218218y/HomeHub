import unittest
from pathlib import Path
from unittest.mock import patch

from energy import Meter, history, intervals
from store import Store


class EnergyTests(unittest.TestCase):
    def setUp(self):
        self.store = Store(Path(":memory:"))
        self.addCleanup(self.store.db.close)
        self.meter = Meter(self.store, 55)
        self.start = 1_800_000_000

    def sample(self, seconds, watts, tick=None):
        with patch("energy.time.time", return_value=self.start + seconds):
            self.meter.sample("plug", watts, tick if tick is not None else seconds)

    def test_boundary_and_units(self):
        self.assertEqual(list(intervals(50, 70, 0, 200)), [(0, 500, 10, 200), (60, 1500, 10, 200)])
        self.sample(0, 1000)
        self.sample(15, 1000)
        self.sample(30, 1000)
        self.sample(60, 1000)
        self.sample(120, 2000)
        with patch("energy.time.time", return_value=self.start + 120):
            day = history(self.store.db, "plug", 24)
            week = history(self.store.db, "plug", 168)
            empty = history(self.store.db, "other", 24)
        for report in [day, week]:
            last = report["series"][-1]
            self.assertAlmostEqual(last["kwh"], 1 / 60)
            self.assertEqual(last["seconds"], 60)
            self.assertEqual(last["peak"], 1000)
        self.assertIsNone(empty["series"][-1]["kwh"])

    def test_zero_is_real_but_gaps_invalid_samples_clock_changes_and_restart_are_not(self):
        self.sample(0, 0)
        self.sample(20, 0)
        self.sample(60, None)
        self.sample(64, 500)
        self.sample(80, -1)
        self.sample(90, 500)
        self.sample(160, 500)
        self.sample(190, 600, 161)
        self.sample(180, 600)
        self.meter = Meter(self.store, 55)
        self.sample(200, 800)
        with patch("energy.time.time", return_value=self.start + 3600):
            last = history(self.store.db, "plug", 24)["series"][-1]
        self.assertEqual((last["seconds"], last["kwh"], last["peak"]), (20, 0, 0))

    def test_retention_and_transactions(self):
        self.store.add_energy("plug", [(0, 100, 5, 20), (60, 300, 10, 30)])
        self.store.add_energy("plug", [(604800 + 3600, 0, 1, 0)])
        self.assertEqual(self.store.db.execute("SELECT count(*) FROM energy_minutes").fetchone()[0], 1)
