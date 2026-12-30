import hashlib
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from scripts.research.hydrology.import_ana_stage import import_stage


FIXTURE = Path(__file__).parent / "fixtures/synthetic/synthetic_ana_stage_rest.json"


class AnaStageImportTests(unittest.TestCase):
    def test_provenance_cadence_order_and_missing_vs_zero(self):
        with TemporaryDirectory() as directory:
            target = Path(directory) / "series.json"
            import_stage(FIXTURE, target)
            data = json.loads(target.read_bytes())
            self.assertEqual(data["classification"], "synthetic_fixture")
            self.assertEqual(data["stationId"], "RHN-58790002")
            self.assertEqual(data["unit"], "cm")
            self.assertEqual([p["stageCm"] for p in data["points"]], [0, None, 42])
            self.assertEqual([p["qualityFlag"] for p in data["points"]], ["valid", "missing", "suspect"])
            self.assertEqual(data["points"][0]["timestampUtc"], "2026-01-01T03:00:00Z")
            self.assertEqual(data["gaps"][0]["durationMinutes"], 45)
            row = data["records"][0]
            self.assertIn("out_of_order_input", row["quality_flags"])
            self.assertEqual(row["source_hash_sha256"], hashlib.sha256(FIXTURE.read_bytes()).hexdigest())
            self.assertTrue(row["timestamp_local_iso"].endswith("-03:00"))
            self.assertTrue(row["updated_at_utc"].startswith("2026-01-01T03:04"))
            self.assertTrue(row["retrieved_at"].startswith("2026-01-01T04:30"))

    def test_retry_revision_failure_and_old_replay_keep_atomic_checkpoint(self):
        with TemporaryDirectory() as directory:
            target = Path(directory) / "series.json"
            revised = Path(directory) / "revised.json"
            import_stage(FIXTURE, target)
            baseline = target.read_bytes()
            import_stage(FIXTURE, target)
            self.assertEqual(target.read_bytes(), baseline)
            data = json.loads(FIXTURE.read_bytes())
            row = data["items"][1]
            row["Cota_Adotada"] = "12"
            revised.write_text(json.dumps(data))
            with self.assertRaisesRegex(ValueError, "mesma atualização"):
                import_stage(revised, target)
            self.assertEqual(target.read_bytes(), baseline)
            row["Data_Atualizacao"] = "2026-01-01 00:23:00.125"
            revised.write_text(json.dumps(data))
            with patch.object(Path, "replace", side_effect=OSError("disco indisponível")):
                with self.assertRaises(OSError):
                    import_stage(revised, target)
            self.assertEqual(target.read_bytes(), baseline)
            self.assertEqual(set(Path(directory).iterdir()), {revised, target})
            import_stage(revised, target)
            result = target.read_bytes()
            self.assertEqual(len(json.loads(result)["points"]), 3)
            self.assertEqual(json.loads(result)["points"][0]["qualityFlag"], "adjusted")
            self.assertEqual(json.loads(result)["points"][0]["stageCm"], 12)
            import_stage(revised, target)
            import_stage(FIXTURE, target)
            self.assertEqual(target.read_bytes(), result)
