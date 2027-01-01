import unittest
from datetime import date
from pathlib import Path
from unittest.mock import patch

from energy import JAN_2027, Meter, history, intervals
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

    def test_continuous_load_requires_adjacent_reports(self):
        for t, watts in [(0, 1200), (30, 1000), (60, 650), (90, 700), (150, 900), (180, None)]:
            with patch("energy.time.time", return_value=self.start + t):
                self.meter.track_load("a", watts, t)
            load = self.meter.load_seconds("a", t)
            if t == 90:
                self.assertEqual(load, {"50": 90, "250": 90, "500": 90})
                self.assertEqual(self.meter.load_seconds("a", 145), {})
                self.assertEqual(self.meter.load_seconds("b", 90), {})
            if t == 150:
                self.assertEqual(load["500"], 0)
        self.assertEqual(self.meter.load_seconds("a", 180), {})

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

    def test_calendar_days_and_tariff_boundary(self):
        self.store.add_energy("plug", [(JAN_2027 - 60, 60000, 60, 1000), (JAN_2027, 120000, 60, 2000)])
        with patch("energy.time.time", return_value=JAN_2027 + 3600):
            for report in (
                history(self.store.db, "plug", 720),
                history(self.store.db, "plug", 0, date(2026, 12, 31), date(2027, 1, 1)),
            ):
                self.assertAlmostEqual(report["cost"], (0.6352 + 2 * 0.6464) / 60)
                self.assertEqual(report["rate"], 0.6464)
            for day, hrs in ((date(2026, 3, 27), 23), (date(2026, 10, 25), 25)):
                bar = history(self.store.db, "plug", 0, day, day)["series"][0]
                self.assertEqual(bar["end"] - bar["at"], hrs * 3600)
            with self.assertRaises(ValueError):
                history(self.store.db, "plug", 0, date(2027, 1, 1), date(2026, 12, 31))

    def test_one_calendar_day_includes_evening_and_excludes_following_midnight(self):
        self.store.add_energy("plug", [(JAN_2027 - 60, 60000, 60, 1000), (JAN_2027, 120000, 60, 2000)])
        with patch("energy.time.time", return_value=JAN_2027 + 3600):
            day = date(2026, 12, 31)
            report = history(self.store.db, "plug", 0, day, day)
        self.assertEqual(report["until"], JAN_2027)
        self.assertEqual(report["series"][0]["seconds"], 60)
        self.assertAlmostEqual(report["cost"], 0.6352 / 60)

    def test_retention_and_transactions(self):
        self.store.add_energy("plug", [(0, 100, 5, 20), (60, 300, 10, 30)])
        self.store.add_energy("plug", [(31 * 86400, 0, 1, 0)])
        self.assertEqual(self.store.db.execute("SELECT count(*) FROM energy_minutes").fetchone()[0], 3)
        self.store.add_energy("plug", [(400 * 86400, 0, 1, 0)])
        self.assertEqual(self.store.db.execute("SELECT count(*) FROM energy_minutes").fetchone()[0], 1)
