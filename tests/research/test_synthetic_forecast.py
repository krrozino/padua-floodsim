from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from scripts.research.hydrology.synthetic_forecast import (
    EVENTS,
    FEATURES,
    Reading,
    assess,
    build_source_rights_gate,
    is_causal_flatline,
    pairs_for,
    value_at,
    verify_local_manifest_readonly,
)


class SyntheticForecastTest(unittest.TestCase):
    def test_excludes_future_measurements_and_delayed_publication(self):
        rows = {45: Reading(0, 45), 60: Reading(900, 90), 75: Reading(800, 75)}
        self.assertEqual(value_at(rows, 45, 60), (0, None))
        self.assertEqual(value_at(rows, 60, 60), (None, "not_yet_published"))
        self.assertEqual(value_at(rows, 75, 60), (None, "future_measurement"))

    def test_causal_flatline_uses_only_past_readings_up_to_cutoff(self):
        rows = {h * 60: Reading(100.0, h * 60 + 25) for h in range(1, 7)}
        # At cutoff=6*60+25, all 6 hours up to t=360 are available and identical -> flatline.
        self.assertTrue(is_causal_flatline(rows, 360, 360 + 25, window_hours=6))
        # At cutoff=360, the latest reading (available at 385) is not published yet -> False.
        self.assertFalse(is_causal_flatline(rows, 360, 360, window_hours=6))
        # Adding a future variation after t=360 does not change the causal decision at t=360.
        rows[420] = Reading(250.0, 420)
        self.assertTrue(is_causal_flatline(rows, 360, 360 + 25, window_hours=6))

    def test_source_rights_gate_and_missing_manifest_fail_closed(self):
        gate = build_source_rights_gate()
        self.assertTrue(gate["exploratory_2026_tainted"])
        self.assertFalse(gate["crosswalk_validated"])
        self.assertFalse(gate["public_forecast_allowed"])
        self.assertEqual(
            gate["sources"]["INEA-213042120"]["license"],
            "redistribution_blocked_pending_rights",
        )
        with TemporaryDirectory() as tmp:
            res = verify_local_manifest_readonly(Path(tmp) / "missing.json", Path(tmp))
            self.assertEqual(res["status"], "BLOCKED_LOCAL_DATA")

    def test_whole_events_common_support_and_regimes_across_all_horizons(self):
        ids = [event for block in EVENTS.values() for event in block]
        self.assertEqual(ids, sorted(set(ids)))
        pairs, rejects = pairs_for(EVENTS["test"], 1)
        self.assertEqual({pair.event for pair in pairs}, set(EVENTS["test"]))
        self.assertEqual(len(pairs), len({(p.event, p.target_minute) for p in pairs}))
        self.assertGreater(rejects["excluded_pairs"], 0)
        for expected in (
            "rain_missing:incomplete_hour",
            "rain_not_yet_published:incomplete_hour",
            "brauna_8h:quality",
            "brauna_8h:causal_flatline",
            "paraoquena_4h:missing",
            "target:missing",
        ):
            self.assertGreater(rejects[expected], 0)
        for horizon in range(1, 11):
            with self.subTest(horizon=horizon):
                result = assess(horizon)
                self.assertEqual(set(result["metrics"]), set(FEATURES))
                for model in result["metrics"].values():
                    self.assertEqual(model["n_pairs"], result["same_pairs_per_model"])
                    self.assertEqual(model["n_events"], len(EVENTS["test"]))
                    self.assertGreaterEqual(model["interval_coverage"], 0)
                    self.assertLessEqual(model["interval_coverage"], 1)
                    self.assertGreaterEqual(model["interval_mean_width_cm"], 0)
                    self.assertIn("flood_stage", model["regimes"])
                    self.assertIn("rapid_rise", model["regimes"])


if __name__ == "__main__":
    unittest.main()
