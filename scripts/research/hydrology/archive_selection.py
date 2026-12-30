"""Read-only selection from pinned SOAP archives. No acquisition, publication or fitting."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import re
from collections import Counter
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .acquire import UTC_ISO_FORMAT, sha256_file
from .config import STATIONS, get_sao_paulo_tz
from .normalize import CSV_FIELDNAMES

MANIFEST = Path("data/metadata/hydrology/run_manifest.json")
PROJECT_ROOT = Path(__file__).resolve().parents[3]
QC_VERSION = "soap-selection-v1"
STATIONS_ANA = ("58790002", "58788600", "58770000")
UNITS = {"stage_cm": "cm", "discharge_m3s": "m3/s", "rainfall_mm": "mm"}
KEEP_FLAGS = {"out_of_order_input", "duplicate_collapsed", "revised", "extreme_high_preserved"}


def _utc(value: str) -> datetime:
    if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", value):
        raise ValueError("Expected UTC timestamp with whole seconds and Z")
    return datetime.fromisoformat(value)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime(UTC_ISO_FORMAT)


def _canonical(obj: object) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def _digest(obj: object) -> str:
    return hashlib.sha256(_canonical(obj)).hexdigest()


@dataclass(frozen=True)
class Query:
    station: str
    variable: str
    start: str
    end: str
    as_of: str

    def bounds(self) -> tuple[datetime, datetime, datetime, int]:
        if self.station not in STATIONS_ANA or self.variable not in UNITS:
            raise ValueError("Unsupported SOAP station or variable")
        start, end, cutoff = map(_utc, (self.start, self.end, self.as_of))
        step = STATIONS[self.station].nominal_cadence_min * 60
        if not start < end <= cutoff or end - start > timedelta(days=3660):
            raise ValueError("Use [start, end) of at most 3660 days, end <= as_of")
        if any(t.second or (t.minute * 60) % step for t in (start, end)):
            raise ValueError("Window must align to the station grid")
        return start, end, cutoff, step


@dataclass(frozen=True, slots=True)
class Sample:
    measured_at: str
    retrieved_at: str
    value: float
    flags: tuple[str, ...]
    source_sha256: str
    classification: str


@dataclass(frozen=True)
class Selection:
    samples: tuple[Sample, ...]
    manifest: dict
    acquired: tuple[tuple[datetime, datetime], ...]


def _verify_file(root: Path, item: dict, directory: Path) -> Path:
    path = (root / item["relative_path"]).resolve(strict=True)
    if path.parent != root / directory or path.stat().st_size != item["bytes"]:
        raise ValueError("Unexpected archive path or size")
    if sha256_file(path) != item["sha256"]:
        raise ValueError("Archive hash mismatch")
    return path


def _local_day(day: str, following: bool = False) -> datetime:
    # Only the SOAP archive's acquisition dates use civil days. Its normalized
    # UTC column is already resolved and never receives a second offset.
    naive = datetime.fromisoformat(day) + timedelta(days=int(following))
    return naive.replace(tzinfo=get_sao_paulo_tz(naive)).astimezone(timezone.utc)


def _verified_inputs(root: Path, station: str, manifest: dict):
    filename = f"data/processed/hydrology/{station}_normalized.csv"
    output, = (entry for entry in manifest["processed_outputs"] if entry["relative_path"] == filename)
    csv_path = _verify_file(root, output, Path(filename).parent)
    sources = {}
    acquired = []
    raw_directory = Path("data/raw/hydrology/ana/telemetric") / station
    for item in manifest["raw_inputs"]:
        if item["station_id"] != station or item["dataset_kind"] != "telemetric_series":
            continue
        raw_path = _verify_file(root, item, raw_directory)
        dates = re.fullmatch(r"(\d{4}-\d\d-\d\d)_(\d{4}-\d\d-\d\d)\.xml", raw_path.name)
        if not dates:
            raise ValueError("Unrecognized SOAP archive interval")
        start, end = _local_day(dates[1]), _local_day(dates[2], following=True)
        if end <= start:
            raise ValueError("Invalid acquisition interval")
        acquired.append((start, end))
        sources[(item["sha256"], item["retrieved_at"])] = _utc(item["retrieved_at"])
    if not sources:
        raise ValueError("Missing original SOAP telemetry")
    return csv_path, output, sources, tuple(sorted(acquired))


def select_dataset(root: Path, query: Query, *, synthetic_manifest_sha256: str | None = None) -> Selection:
    """Return a local, ordered selection. Test manifests require synthetic rows."""
    start, end, cutoff, step = query.bounds()
    root = root.resolve(strict=True)
    manifest_path = root / MANIFEST
    if manifest_path.resolve(strict=True) != manifest_path:
        raise ValueError("Archive manifest must be a local file under its original path")
    source_manifest = manifest_path.read_bytes()
    anchor = hashlib.sha256(source_manifest).hexdigest()
    expected_hash = synthetic_manifest_sha256 or sha256_file(PROJECT_ROOT / MANIFEST)
    if anchor != expected_hash:
        raise ValueError("Archive manifest does not match the expected revision")
    classification = "synthetic" if synthetic_manifest_sha256 else "observed"
    source = json.loads(source_manifest)
    # An already deduplicated archive is not an as-issued dataset. A later
    # revision or QC decision could affect even earlier measurements.
    generated = _utc(source["generated_at_utc"])
    if generated > cutoff:
        raise ValueError("Archive generation postdates the requested cutoff")
    spec = STATIONS[query.station]
    path, output, sources, acquired = _verified_inputs(root, query.station, source)
    if any(t > generated for t in sources.values()):
        raise ValueError("Source retrieval postdates the archive")
    unit = UNITS[query.variable]
    samples = []
    rejected = Counter()
    flags_seen = Counter()
    digest = hashlib.sha256()
    previous = None
    intervals = 0
    largest_gap = 0
    last_slot = -1
    count = 0
    with path.open("r", encoding="utf-8", newline="") as stream:
        reader = csv.DictReader(stream)
        if tuple(reader.fieldnames or ()) != CSV_FIELDNAMES:
            raise ValueError("Unexpected normalized CSV contract")
        for row in reader:
            count += 1
            if row["variable"] != query.variable:
                continue
            if (row["classification"] != classification or row["station_id"] != query.station
                    or row["provider"] != spec.provider or row["unit_normalized"] != unit
                    or row["parser_version"] != source["parser_version"]):
                raise ValueError("Unexpected provenance or unit")
            measured = _utc(row["timestamp_utc_iso"])
            if previous is not None and measured <= previous:
                raise ValueError("Expected a unique, strictly ordered normalized series")
            previous = measured
            if not start <= measured < end:
                continue
            key = row["source_hash_sha256"], row["retrieved_at"]
            if key not in sources:
                raise ValueError("Unverified source identity")
            flags = tuple(sorted(set(row["quality_flags"].split(";")) - {""}))
            flags_seen.update(flags)
            elapsed = int((measured - start).total_seconds())
            if measured > sources[key]:
                rejected["future_at_retrieval"] += 1
            elif elapsed % step:
                rejected["off_grid"] += 1
            elif not row["value_normalized"]:
                rejected["missing_value"] += 1
            elif set(flags) - KEEP_FLAGS:
                rejected["qc_excluded"] += 1
            else:
                value = float(row["value_normalized"])
                if not math.isfinite(value):
                    rejected["invalid_value"] += 1
                    continue
                sample = Sample(row["timestamp_utc_iso"], key[1], value, flags, key[0], classification)
                samples.append(sample)
                digest.update(_canonical(asdict(sample)) + b"\n")
                slot = elapsed // step
                largest_gap = max(largest_gap, slot - last_slot - 1)
                intervals += int(slot > last_slot + 1)
                last_slot = slot
    if count != output["record_count"] or sha256_file(path) != output["sha256"]:
        raise ValueError("Unexpected CSV record count or changed input")
    expected = int((end - start).total_seconds()) // step
    largest_gap = max(largest_gap, expected - last_slot - 1)
    intervals += int(last_slot < expected - 1)
    metadata = {
        "query": asdict(query), "window": "[start,end)", "cadence_seconds": step,
        "provider": spec.provider, "station_name": spec.name, "unit": unit,
        "attribution": "ANA — Agência Nacional de Águas e Saneamento Básico / HidroWeb",
        "classification": classification, "scope": "local_research_only",
        "archive_generated_at": source["generated_at_utc"], "input_manifest_sha256": anchor,
        "normalized_csv_sha256": output["sha256"], "samples_sha256": digest.hexdigest(),
        "qc_version": QC_VERSION, "parser_version": source["parser_version"],
        "selector_sha256": sha256_file(Path(__file__)),
        "expected": expected, "accepted": len(samples), "rejected": dict(rejected),
        "first_accepted_utc": samples[0].measured_at if samples else None,
        "last_accepted_utc": samples[-1].measured_at if samples else None,
        "largest_gap_slots": largest_gap,
        "missing_slots": expected - len(samples), "gap_runs": intervals,
        "coverage_percent": round(100 * len(samples) / expected, 3),
        "flags": dict(flags_seen), "no_imputation": True, "as_issued_replay_validated": False,
    }
    return Selection(tuple(samples), metadata, acquired)


def plan_backfill(selection: Selection, checkpoint: dict | None = None) -> dict:
    """Plan only windows outside verified requests. This function does no I/O."""
    query = Query(**selection.manifest["query"])
    if query.station != "58790002":
        raise ValueError("Backfill planning is restricted to 58790002")
    start, end, _, _ = query.bounds()
    jobs = []
    cursor = start
    for left, right in (*selection.acquired, (end, end)):
        while cursor < min(left, end):
            stop = min(cursor + timedelta(days=1), left, end)
            window = {"station": query.station, "start": _iso(cursor), "end": _iso(stop)}
            jobs.append({"id": _digest(window), **window})
            cursor = stop
        cursor = max(cursor, right)
    plan_id = _digest({"archive": selection.manifest["input_manifest_sha256"], "jobs": jobs})
    receipt = {} if checkpoint is None else checkpoint["status_by_id"]
    if checkpoint is not None and checkpoint["plan_id"] != plan_id:
        raise ValueError("Checkpoint belongs to another plan")
    if (not isinstance(receipt, dict) or receipt.keys() - {job["id"] for job in jobs}
            or any(s not in ("complete", "empty", "failed") for s in receipt.values())):
        raise ValueError("Invalid backfill checkpoint")
    pending = [job for job in jobs if receipt.get(job["id"]) not in ("complete", "empty")]
    return {
        "plan_id": plan_id, "status_by_id": receipt, "remaining": pending,
        "collection_enabled": False, "requires_shared_reservation": True,
        "window": "[start,end)", "scope": "unrequested_intervals_only",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo-root", required=True, type=Path)
    parser.add_argument("--station", choices=STATIONS_ANA, default="58790002")
    parser.add_argument("--variable", choices=tuple(UNITS), default="stage_cm")
    for name in ("--start", "--end", "--as-of"):
        parser.add_argument(name, required=True)
    parser.add_argument("--plan-backfill", action="store_true")
    parser.add_argument("--checkpoint", type=Path)
    args = parser.parse_args()
    if args.checkpoint and not args.plan_backfill:
        parser.error("--checkpoint requires --plan-backfill")
    try:
        query = Query(args.station, args.variable, args.start, args.end, args.as_of)
        selection = select_dataset(args.repo_root, query)
        result = {"manifest": selection.manifest}
        if args.plan_backfill:
            checkpoint = json.loads(args.checkpoint.read_bytes()) if args.checkpoint else None
            result["plan"] = plan_backfill(selection, checkpoint)
        print(json.dumps(result, sort_keys=True, ensure_ascii=True, allow_nan=False))
    except (OSError, ValueError, TypeError, KeyError, csv.Error):
        parser.error("Invalid or unverified local archive, selection interval or checkpoint")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
