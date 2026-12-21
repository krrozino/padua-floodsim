"""Synthetic-only exercise of the forecast acceptance protocol (#46 / EXP-2026-002).

Run from the repository root: python -B -m scripts.research.hydrology.synthetic_forecast
No external inputs or network are used. Times are integer UTC minutes
within independent, chronological synthetic event windows.
"""
from collections import Counter, defaultdict
from dataclasses import dataclass
from hashlib import sha256
import json
from math import ceil, isfinite
from pathlib import Path
from statistics import mean

from .pilot import _forecast_metrics


EVENTS = {
    "fit": ("SIM-01", "SIM-02", "SIM-03", "SIM-04"),
    "calibration": ("SIM-05", "SIM-06", "SIM-07", "SIM-08"),
    "test": ("SIM-09", "SIM-10", "SIM-11", "SIM-12"),
}
THRESHOLD_CM = 200  # Synthetic alarm threshold, unrelated to operational levels.
RAPID_RISE_CM_PER_H = 5.0
CAUSAL_FLATLINE_HOURS = 6
FEATURES = {
    "B0_persistence": (),
    "B1_trend": ("local",),
    "M1_local": ("local",),
    "M2_brauna": ("local", "brauna"),
    "M2_cataguases": ("local", "cataguases"),
    "M2_both": ("local", "brauna", "cataguases"),
    "M2_with_paraoquena": ("local", "brauna", "cataguases", "paraoquena"),
    "M3_with_rain": ("local", "brauna", "cataguases", "rain"),
}
LAG_CANDIDATES = (4, 8, 12)
COVERAGE_NOMINAL = 0.80


@dataclass(frozen=True)
class Reading:
    value: float
    available: int
    valid: bool = True


@dataclass(frozen=True)
class Pair:
    event: str
    target_minute: int
    stage: float
    target: float
    features: dict[str, float]


def build_source_rights_gate() -> dict[str, object]:
    """Explicit governance and causal-availability gate before any empirical EXP-2026-002 run."""
    return {
        "classification": "protocol_governance_gate",
        "exploratory_2026_tainted": True,
        "exploratory_2026_rule": "2026 foi examinado exploratoriamente; proibido declarar 2026 como holdout intocado.",
        "crosswalk_validated": False,
        "public_forecast_allowed": False,
        "sources": {
            "RHN-58790002": {
                "institution": "ANA / SGB-CPRM",
                "license": "public_rhn_with_attribution",
                "causal_latency_audited": False,
                "empirical_forecast_ready": False,
                "note": "Série histórica local verificável por manifesto; latência de publicação real pendente.",
            },
            "RHN-58788600": {
                "institution": "BRAÚNA / ANA",
                "license": "public_rhn_with_attribution",
                "causal_latency_audited": False,
                "empirical_forecast_ready": False,
                "note": "Requer indicador causal online de flatline (EXP-2026-002 §3.3), nunca flag retrospectiva.",
            },
            "RHN-58770000": {
                "institution": "ANA / SGB-CPRM",
                "license": "public_rhn_with_attribution",
                "causal_latency_audited": False,
                "empirical_forecast_ready": False,
                "note": "Estação complementar a montante; latência operacional pendente.",
            },
            "INEA-213042120": {
                "institution": "INEA-RJ",
                "license": "redistribution_blocked_pending_rights",
                "causal_latency_audited": False,
                "empirical_forecast_ready": False,
                "note": "Uso restrito ao pacote privado local; proibido empacotar ou unir por nome com 58790002.",
            },
            "INEA-BE7176FE": {
                "institution": "INEA-RJ",
                "license": "redistribution_blocked_pending_rights",
                "causal_latency_audited": False,
                "empirical_forecast_ready": False,
                "note": "Ponte Paraoquena (ref. ANA 58789000); uso restrito ao pacote privado local.",
            },
        },
    }


def verify_local_manifest_readonly(manifest_path: Path, data_root: Path) -> dict[str, object]:
    """Read-only SHA-256 check of an existing local run_manifest.json without copying raw data."""
    if not manifest_path.is_file() or not data_root.is_dir():
        return {"status": "BLOCKED_LOCAL_DATA", "verified_entries": 0, "failed_entries": 0}
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    entries = []
    for section in ("raw_inputs", "processed_outputs", "metadata_outputs"):
        entries.extend(manifest.get(section, []))
    verified = 0
    failed = 0
    for entry in entries:
        rel = entry.get("relative_path")
        expected = entry.get("sha256")
        if not rel or not expected:
            failed += 1
            continue
        candidate = data_root / rel.replace("data/", "", 1)
        if not candidate.is_file():
            failed += 1
            continue
        digest = sha256(candidate.read_bytes()).hexdigest()
        if digest == expected:
            verified += 1
        else:
            failed += 1
    status = "OK" if failed == 0 and verified > 0 else "BLOCKED_LOCAL_DATA"
    return {"status": status, "verified_entries": verified, "failed_entries": failed}


def make_event(number):
    """An asymmetric pulse, staggered upstream and varied across whole events."""
    peak = 27 + number % 4
    amplitude = 88 + (number * 17) % 85

    def pulse(hour, shift=0):
        distance = hour + shift - peak
        return max(0.0, 1 - abs(distance) / (14 if distance <= 0 else 22))

    rows = defaultdict(dict)
    for hour in range(64):
        stamp = hour * 60
        rows["padua"][stamp] = Reading(75 + amplitude * pulse(hour), stamp)
        rows["brauna"][stamp] = Reading(95 + amplitude * pulse(hour, 8), stamp + 25)
        rows["cataguases"][stamp] = Reading(90 + amplitude * pulse(hour, 12), stamp + 10)
        rows["paraoquena"][stamp] = Reading(80 + amplitude * pulse(hour, 4), stamp + 20)
        for quarter in (0, 15, 30, 45):
            measured = stamp - quarter
            rows["rain"][measured] = Reading(
                3 * pulse(hour, 11) if (hour + number) % 3 else 0.0,
                measured + (20 if hour % 17 == 0 else 0),
            )
    del rows["paraoquena"][27 * 60]
    del rows["padua"][46 * 60]
    rows["brauna"][21 * 60] = Reading(999, 21 * 60 + 25, valid=False)
    # Inject a causal flatline episode (>= 6h unchanged up to hour 42) in brauna.
    for h in range(37, 43):
        rows["brauna"][h * 60] = Reading(112.0, h * 60 + 25, valid=True)
    del rows["rain"][36 * 60 - 15]
    return rows


def value_at(rows, minute, cutoff):
    if minute > cutoff:
        return None, "future_measurement"
    reading = rows.get(minute)
    if reading is None:
        return None, "missing"
    if reading.available > cutoff:
        return None, "not_yet_published"
    if not reading.valid or not isfinite(reading.value):
        return None, "quality"
    return reading.value, None


def is_causal_flatline(rows, minute, cutoff, window_hours=CAUSAL_FLATLINE_HOURS):
    """Detect sensor flatline using ONLY observations with timestamp <= minute and available <= cutoff."""
    samples = []
    for step in range(window_hours):
        val, reason = value_at(rows, minute - step * 60, cutoff)
        if reason is not None or val is None:
            return False
        samples.append(val)
    return max(samples) - min(samples) <= 0.01


def pairs_for(events, horizon):
    pairs, rejects = [], Counter()
    for event in events:
        data = make_event(int(event.split("-")[1]))
        for hour in range(13, 64 - horizon):
            issue = hour * 60
            target_minute = issue + horizon * 60
            stage, reason_stage = value_at(data["padua"], issue, issue)
            prior, reason_prior = value_at(data["padua"], issue - 60, issue)
            target, reason_target = value_at(data["padua"], target_minute, target_minute)
            reasons = {key: reason for key, reason in (
                ("padua", reason_stage), ("local", reason_prior), ("target", reason_target),
            ) if reason}
            features = {}
            if not (reason_stage or reason_prior):
                features["local"] = stage - prior
            for station in ("brauna", "cataguases", "paraoquena"):
                for lag in LAG_CANDIDATES:
                    key = f"{station}_{lag}h"
                    measured = issue - lag * 60
                    datum, recent_reason = value_at(data[station], measured, issue)
                    before, prior_reason = value_at(data[station], measured - 60, issue)
                    if recent_reason or prior_reason:
                        reasons[key] = recent_reason or prior_reason
                    elif station == "brauna" and is_causal_flatline(data[station], measured, issue):
                        reasons[key] = "causal_flatline"
                    else:
                        features[key] = datum - before
            rain = [value_at(data["rain"], issue - offset, issue) for offset in (0, 15, 30, 45)]
            if any(reason for _, reason in rain):
                for reason in {reason for _, reason in rain if reason}:
                    reasons[f"rain_{reason}"] = "incomplete_hour"
            else:
                features["rain"] = sum(value for value, _ in rain)
            if reasons:
                rejects.update(f"{key}:{reason}" for key, reason in reasons.items())
                rejects["excluded_pairs"] += 1
                continue
            pairs.append(Pair(event, target_minute, stage, target, features))
    return pairs, dict(sorted(rejects.items()))


def feature(pair, keys):
    # Fixed synthetic scales (4 mm, 10 cm) make the combined input dimensionless.
    return mean(pair.features[key] / (4 if key == "rain" else 10) for key in keys)


def fit_delta(pairs, keys):
    """Fit a one-feature linear candidate to changes, using fit events only."""
    x = [feature(pair, keys) for pair in pairs]
    y = [pair.target - pair.stage for pair in pairs]
    center_x, center_y = mean(x), mean(y)
    variance = sum((value - center_x) ** 2 for value in x)
    slope = (sum((a - center_x) * (b - center_y) for a, b in zip(x, y))
             / variance if variance else 0.0)
    return center_y - slope * center_x, slope


def _subset_metrics(pairs, predictions, mask):
    sub_actual = [pair.target for pair, keep in zip(pairs, mask) if keep]
    sub_pred = [pred for pred, keep in zip(predictions, mask) if keep]
    if not sub_actual:
        return {"n_pairs": 0, "mae_cm": None, "rmse_cm": None}
    m = _forecast_metrics(sub_actual, sub_pred)
    return {"n_pairs": len(sub_actual), "mae_cm": m["mae_cm"], "rmse_cm": m["rmse_cm"]}


def scores(pairs, predictions, width):
    actual = [pair.target for pair in pairs]
    metrics = _forecast_metrics(actual, predictions)
    by_event = defaultdict(list)
    for pair, predicted in zip(pairs, predictions):
        by_event[pair.event].append((pair.target_minute, pair.target, predicted))
    peak_errors, time_errors = [], []
    false_alarms = missed = 0
    for event_rows in by_event.values():
        observed_peak = max(event_rows, key=lambda row: row[1])
        predicted_peak = max(event_rows, key=lambda row: row[2])
        peak_errors.append(predicted_peak[2] - observed_peak[1])
        time_errors.append((predicted_peak[0] - observed_peak[0]) / 60)
        observed_alert = observed_peak[1] >= THRESHOLD_CM
        predicted_alert = predicted_peak[2] >= THRESHOLD_CM
        false_alarms += predicted_alert and not observed_alert
        missed += observed_alert and not predicted_alert
    flood_mask = [pair.stage >= THRESHOLD_CM for pair in pairs]
    rise_mask = [pair.features["local"] >= RAPID_RISE_CM_PER_H for pair in pairs]
    metrics.update(
        n_events=len(by_event),
        peak_mae_cm=round(mean(map(abs, peak_errors)), 2),
        peak_time_mae_h=round(mean(map(abs, time_errors)), 2),
        false_alarm_events=false_alarms,
        missed_events=missed,
        interval_coverage=round(mean(abs(p - o) <= width for o, p in zip(actual, predictions)), 3),
        interval_mean_width_cm=round(2 * width, 2),
        regimes={
            "flood_stage": _subset_metrics(pairs, predictions, flood_mask),
            "rapid_rise": _subset_metrics(pairs, predictions, rise_mask),
        },
    )
    return metrics


def assess(horizon):
    fit, fit_skips = pairs_for(EVENTS["fit"], horizon)
    cal, cal_skips = pairs_for(EVENTS["calibration"], horizon)
    test, test_skips = pairs_for(EVENTS["test"], horizon)
    reports, diagnostics = {}, {}
    for station in ("brauna", "cataguases", "paraoquena"):
        # Freeze the documented research offsets below. Report alternatives on the
        # same development pairs, never choose from the synthetic test scores.
        diagnostics[station] = {}
        for lag in LAG_CANDIDATES:
            keys = ("local", f"{station}_{lag}h")
            a, b = fit_delta(fit, keys)
            diagnostics[station][lag] = _forecast_metrics(
                [pair.target for pair in cal],
                [pair.stage + a + b * feature(pair, keys) for pair in cal],
            )["mae_cm"]
    frozen = {"brauna": "brauna_8h", "cataguases": "cataguases_12h", "paraoquena": "paraoquena_4h"}
    for model, names in FEATURES.items():
        keys = tuple(frozen.get(key, key) for key in names)
        if model == "B0_persistence":
            predict = lambda pair: pair.stage
        elif model == "B1_trend":
            predict = lambda pair: pair.stage + horizon * pair.features["local"]
        else:
            a, b = fit_delta(fit, keys)
            predict = lambda pair: pair.stage + a + b * feature(pair, keys)
        residuals = sorted(abs(predict(pair) - pair.target) for pair in cal)
        rank = ceil((len(residuals) + 1) * COVERAGE_NOMINAL)
        if rank > len(residuals):
            raise ValueError("Insufficient synthetic calibration pairs")
        reports[model] = scores(test, [predict(pair) for pair in test], residuals[rank - 1])
    return {
        "horizon_h": horizon, "same_pairs_per_model": len(test),
        "fit_pairs": len(fit), "interval_calibration_pairs": len(cal),
        "excluded": {"fit": fit_skips, "calibration": cal_skips, "test": test_skips},
        "development_lag_mae_cm": diagnostics, "metrics": reports,
    }


def main():
    print(json.dumps({
        "classification": "synthetic_fixture",
        "source_rights_gate": build_source_rights_gate(),
        "events": EVENTS,
        "interval_nominal": COVERAGE_NOMINAL,
        "synthetic_alarm_cm": THRESHOLD_CM,
        "event_peaks_on_common_support_only": True,
        "horizons": [assess(h) for h in range(1, 11)],
    }, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
