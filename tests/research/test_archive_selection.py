"""All inputs are synthetic. Do not use credentials, network or the private archive."""
import json
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path

from scripts.research.hydrology.acquire import sha256_file
from scripts.research.hydrology.archive_selection import (
    MANIFEST, Query, plan_backfill, select_dataset,
)
from scripts.research.hydrology.normalize import write_normalized_csv


class ArchiveSelectionTests(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.root = Path(td.name)
        self.query = Query("58790002", "stage_cm", "2026-01-01T03:00:00Z",
                           "2026-01-01T04:00:00Z", "2026-01-08T00:00:00Z")
        self.raw = self.root / "data/raw/hydrology/ana/telemetric/58790002/2026-01-01_2026-01-01.xml"
        self.raw.parent.mkdir(parents=True)
        self.raw.write_bytes(b"<synthetic/>")
        self.csv = self.root / "data/processed/hydrology/58790002_normalized.csv"
        self.manifest = self.root / MANIFEST
        self.manifest.parent.mkdir(parents=True)
        self.received = "2026-01-07T00:00:00Z"
        self.rows = [
            self.row("03:00", 0),
            self.row("03:15", None, "missing"),
            self.row("03:30", 300, "duplicate_conflict"),
            self.row("03:45", 610, "extreme_high_preserved"),
            self.row("04:00", 900),
        ]
        self.pin()

    def row(self, clock, value, flags=""):
        return {
            "classification": "synthetic", "station_id": "58790002", "provider": "ANA_RHN_SOAP",
            "variable": "stage_cm", "unit_normalized": "cm", "parser_version": "test",
            "timestamp_utc_iso": f"2026-01-01T{clock}:00Z", "retrieved_at": self.received,
            "quality_flags": flags, "source_hash_sha256": sha256_file(self.raw),
            "value_normalized": value,
        }

    def pin(self):
        def item(path):
            return {"relative_path": path.relative_to(self.root).as_posix(),
                    "sha256": sha256_file(path), "bytes": path.stat().st_size}

        write_normalized_csv(self.rows, self.csv)
        self.manifest.write_text(json.dumps({
            "parser_version": "test", "generated_at_utc": "2026-01-07T01:00:00Z",
            "raw_inputs": [{**item(self.raw), "dataset_kind": "telemetric_series",
                            "station_id": self.query.station, "retrieved_at": self.received}],
            "processed_outputs": [{**item(self.csv), "record_count": len(self.rows)}],
        }), encoding="utf-8")
        self.digest = sha256_file(self.manifest)

    def select(self, **overrides):
        return select_dataset(self.root, replace(self.query, **overrides), synthetic_manifest_sha256=self.digest)

    def test_reproducible_selection_preserves_zero_extreme_and_limits(self):
        first = self.select()
        self.assertEqual(first, self.select())
        self.assertEqual([s.value for s in first.samples], [0, 610])
        self.assertEqual(first.manifest["classification"], "synthetic")
        self.assertEqual(first.manifest["expected"], 4)
        self.assertEqual(first.manifest["coverage_percent"], 50)
        self.assertEqual(first.manifest["gap_runs"], 1)
        self.assertEqual(first.manifest["largest_gap_slots"], 2)
        self.assertEqual(first.manifest["last_accepted_utc"], "2026-01-01T03:45:00Z")
        self.assertEqual(first.manifest["rejected"], {"missing_value": 1, "qc_excluded": 1})
        self.assertNotIn("value_normalized", json.dumps(first.manifest))
        self.assertNotIn(str(self.root), json.dumps(first.manifest))

    def test_empty_window_is_one_gap_not_a_zero_measurement(self):
        no_data = self.select(start="2026-01-02T03:00:00Z", end="2026-01-02T04:00:00Z")
        self.assertEqual(no_data.samples, ())
        self.assertIsNone(no_data.manifest["first_accepted_utc"])
        self.assertEqual(no_data.manifest["largest_gap_slots"], 4)
        self.assertEqual(no_data.manifest["gap_runs"], 1)
        self.assertEqual(no_data.manifest["coverage_percent"], 0)

    def test_lateness_and_prior_issuance_fail_closed(self):
        for request in ({"as_of": "2026-01-02T00:00:00Z"}, {"end": "2026-01-09T00:00:00Z"},
                        {"start": "2026-01-01T03:01:00Z"}, {"end": "2026-01-01T05:00:00-03:00"},
                        {"variable": "daily_stage_cm"}, {"station": "INEA-213042120"}):
            with self.subTest(request=request), self.assertRaises(ValueError):
                self.select(**request)

    def test_rejects_unpinned_manifest_or_damaged_csv(self):
        with self.assertRaises(ValueError):
            select_dataset(self.root, self.query)
        self.csv.write_bytes(self.csv.read_bytes().replace(b"610", b"611"))
        with self.assertRaises(ValueError):
            self.select()

    def test_rejects_missing_or_replaced_raw_input(self):
        self.raw.write_bytes(b"<unverified/>")
        with self.assertRaises(ValueError):
            self.select()

    def test_provenance_and_monotonicity(self):
        for mutation in ({"source_hash_sha256": "unknown"}, {"unit_normalized": "m"},
                         {"provider": "INEA"}, {"classification": "observed"},
                         {"timestamp_utc_iso": self.rows[0]["timestamp_utc_iso"]}):
            previous = self.rows[1].copy()
            self.rows[1].update(mutation)
            self.pin()
            with self.subTest(mutation=mutation), self.assertRaises(ValueError):
                self.select()
            self.rows[1] = previous

    def test_off_grid_and_nonfinite_are_not_usable(self):
        self.rows[1] = self.row("03:11", 3)
        self.rows[2] = self.row("03:30", float("nan"))
        self.pin()
        selected = self.select()
        self.assertEqual(selected.manifest["rejected"], {"off_grid": 1, "invalid_value": 1})

    def test_recovery_excludes_acquired_days_and_resumes_without_repeating_empty_windows(self):
        self.assertEqual(plan_backfill(self.select())["remaining"], [])
        selection = self.select(end="2026-01-05T03:00:00Z")
        plan = plan_backfill(selection)
        jobs = plan["remaining"]
        self.assertFalse(plan["collection_enabled"])
        self.assertEqual(len(jobs), 3)
        self.assertEqual(jobs[0]["start"], "2026-01-02T03:00:00Z")
        self.assertEqual(jobs[0]["end"], jobs[1]["start"])
        plan["status_by_id"] = {job["id"]: status for job, status in
                               zip(jobs, ["empty", "complete", "failed"])}
        resumed = plan_backfill(selection, plan)
        self.assertEqual(resumed["remaining"], jobs[2:])
        self.assertEqual(resumed, plan_backfill(selection, resumed))
        for mutation in ({"plan_id": "other"}, {"status_by_id": {"unknown": "complete"}},
                         {"status_by_id": {jobs[0]["id"]: "invalid"}}):
            with self.subTest(mutation=mutation), self.assertRaises(ValueError):
                plan_backfill(selection, {**plan, **mutation})
