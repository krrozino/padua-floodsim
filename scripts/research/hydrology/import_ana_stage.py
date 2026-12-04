"""Import synthetic ANA stage data or validate an observed response without storing it."""

from __future__ import annotations

import argparse
from collections import Counter
from datetime import datetime, timedelta, timezone
import hashlib
import json
import math
from pathlib import Path
import re
import sys
from tempfile import NamedTemporaryFile, gettempdir

from .normalize import deduplicate_and_sort
from .qc import analyze_variable_series

CLASSIFICATION = "synthetic_fixture"
STATION = "58790002"
CADENCE_MIN = 15
MAX_BATCH_BYTES = 256 * 1024
QUALITY = {"0": "valid", "1": "suspect", "2": "invalid"}
CONTRACT = {
    "schemaVersion": 1,
    "classification": CLASSIFICATION,
    "stationId": "RHN-" + STATION,
    "unit": "cm",
    "gaugeReference": "synthetic:RHN-58790002-fixture",
}
ROUTE = "/EstacoesTelemetricas/HidroinfoanaSerieTelemetricaAdotada/v1"
MANUAL = "https://www.gov.br/ana/pt-br/assuntos/monitoramento-e-eventos-criticos/monitoramento-hidrologico/orientacoes-manuais/manuais/manual-hidrowebservice_publica.pdf/view"
FIXTURE_ZONE = timezone(timedelta(hours=-3))
FIXTURE = Path(__file__).resolve().parents[3] / (
    "tests/research/fixtures/synthetic/synthetic_ana_stage_rest.json"
)


def instant(raw, zone):
    parsed = datetime.fromisoformat(raw)
    if (parsed.tzinfo is None) != (zone is not None):
        raise ValueError("Use datas locais na série e recepção com fuso explícito.")
    local = parsed.replace(tzinfo=zone) if zone else parsed
    return local.isoformat(timespec="microseconds"), local.astimezone(timezone.utc).isoformat(
        timespec="microseconds"
    ).replace("+00:00", "Z")


def read_stage(original, code):
    if code is not None and code not in QUALITY:
        raise ValueError("Código de qualidade inválido para a cota.")
    if original is None:
        return None
    if code is None:
        raise ValueError("Cota sem código de qualidade.")
    if not isinstance(original, str) or not re.fullmatch(r"[+-]?\d+(?:\.\d+)?", original):
        raise ValueError("Cota em cm deve ser decimal textual ou nula.")
    value = float(original)
    if not math.isfinite(value):
        raise ValueError("Cota não finita.")
    return value


def synthetic_record(item, received, digest):
    if item["codigoestacao"] != STATION:
        raise ValueError("Estação divergente.")
    measured = item["Data_Hora_Medicao"]
    local, measured_utc = instant(measured, FIXTURE_ZONE)
    if not measured_utc.endswith(".000000Z"):
        raise ValueError("A medição sintética deve usar segundos inteiros.")
    _, updated = instant(item["Data_Atualizacao"], FIXTURE_ZONE)
    if not measured_utc <= updated <= received:
        raise ValueError("Sequência medição, atualização e recepção inválida.")
    original = item["Cota_Adotada"]
    code = item["Cota_Adotada_Status"]
    value = read_stage(original, code)
    flags = ["missing"] if value is None else []
    if code in ("1", "2"):
        flags.append(QUALITY[code])
    return {
        "classification": CLASSIFICATION, "provider": "ANA_FIXTURE", "station_id": STATION,
        "variable": "stage_cm", "timestamp_original": measured, "timestamp_local_iso": local,
        "timestamp_utc_iso": measured_utc, "updated_at_utc": updated, "retrieved_at": received,
        "value_original": original, "value_normalized": value if code != "2" else None,
        "unit_original": "cm", "unit_normalized": "cm", "provider_qc": code,
        "quality_flags": flags, "gauge_reference_id": CONTRACT["gaugeReference"],
        "gauge_zero_m": None, "vertical_datum": None, "source_hash_sha256": digest,
        "source_route": ROUTE, "source_url": MANUAL, "parser_version": "ana-stage-fixture-v1",
    }


def parse_batch(raw):
    batch = json.loads(raw)
    if batch["classification"] != CLASSIFICATION or batch["sourceOffset"] != "-03:00":
        raise ValueError("Contrato sintético com fuso -03:00 obrigatório.")
    if not batch["items"]:
        raise ValueError("Lote sem observações.")
    _, received = instant(batch["receivedAt"], None)
    digest = hashlib.sha256(raw).hexdigest()
    return [synthetic_record(item, received, digest) for item in batch["items"]]


def observed_sample(item):
    if str(item["codigoestacao"]) != STATION:
        raise ValueError("Estação divergente na resposta oficial.")
    measured = datetime.fromisoformat(item["Data_Hora_Medicao"])
    update_text = item.get("Data_Atualizacao")
    if update_text:
        updated = datetime.fromisoformat(update_text)
        if (updated.tzinfo is None) != (measured.tzinfo is None) or updated < measured:
            raise ValueError("Horário de atualização incompatível com a medição.")
    code = item.get("Cota_Adotada_Status")
    stage = read_stage(item.get("Cota_Adotada"), code)
    return measured, not update_text, "missing" if stage is None else QUALITY[code]


def validate_observed_batch(raw: bytes):
    """Check a single official window without assuming its timezone or retaining rows."""
    batch = json.loads(raw)
    if batch.get("code") != 200 or not isinstance(batch.get("items"), list) or not batch["items"]:
        raise ValueError("A resposta oficial não contém uma série para validar.")

    measurements, without_update, flags = zip(*(observed_sample(item) for item in batch["items"]))
    explicit_timezone = measurements[0].tzinfo is not None
    if any((time.tzinfo is not None) != explicit_timezone for time in measurements):
        raise ValueError("Horários de medição combinam bases de tempo incompatíveis.")
    ordered = sorted(set(measurements))
    if ordered[-1] - ordered[0] > timedelta(hours=24):
        raise ValueError("Use uma janela oficial de até 24 horas.")
    steps = {
        (right - left).total_seconds() for left, right in zip(ordered, ordered[1:])
    }
    quality_counts = Counter(flags)
    return {
        "classification": "observed_validation",
        "stationId": CONTRACT["stationId"],
        "sourceRoute": ROUTE,
        "sourceHashSha256": hashlib.sha256(raw).hexdigest(),
        "records": len(measurements),
        "withStage": len(measurements) - quality_counts["missing"],
        "withoutUpdateTime": sum(without_update),
        "uniqueMeasurementTimes": len(ordered),
        "measurementDates": sorted({time.date().isoformat() for time in ordered}),
        "measurementIntervalSeconds": sorted(steps),
        "sourceTimezoneExplicit": explicit_timezone,
        "quality": {flag: quality_counts[flag] for flag in (*QUALITY.values(), "missing")},
    }


def should_replace(row, current):
    if current is None:
        return True
    if row["updated_at_utc"] > current["updated_at_utc"]:
        row["quality_flags"].append("revised")
        return True
    if row["updated_at_utc"] == current["updated_at_utc"] and (
        row["value_original"], row["provider_qc"]
    ) != (current["value_original"], current["provider_qc"]):
        raise ValueError("Observações divergentes na mesma atualização.")
    return False


def merge_records(incoming, existing):
    by_time = {row["timestamp_utc_iso"]: row for row in existing}
    previous = ""
    for row in incoming:
        measured = row["timestamp_utc_iso"]
        if measured < previous:
            row["quality_flags"].append("out_of_order_input")
        previous = measured
        if should_replace(row, by_time.get(measured)):
            by_time[measured] = row
    records, _, _ = deduplicate_and_sort([by_time[key] for key in sorted(by_time)])
    return records


def to_point(row):
    value = row["value_normalized"]
    flag = "valid"
    if value is None:
        flag = "missing"
    elif row["provider_qc"] == "1":
        flag = "suspect"
    elif "revised" in row["quality_flags"]:
        flag = "adjusted"
    return {
        "timestampUtc": row["timestamp_utc_iso"].replace(".000000Z", "Z"),
        "stageCm": value,
        "qualityFlag": flag,
    }


def find_gaps(points):
    gaps = []
    for left, right in zip(points, points[1:]):
        start, end = left["timestampUtc"], right["timestampUtc"]
        minutes = (datetime.fromisoformat(end) - datetime.fromisoformat(start)).total_seconds() / 60
        if minutes > CADENCE_MIN:
            gaps.append({"startUtc": start, "endUtc": end, "durationMinutes": minutes})
    return gaps


def read_snapshot(destination: Path):
    if not destination.exists():
        return []
    snapshot = json.loads(destination.read_bytes())
    if any(snapshot.get(key) != value for key, value in CONTRACT.items()):
        raise ValueError("Destino incompatível com a série sintética.")
    return snapshot["records"]


def write_snapshot(destination: Path, payload):
    temporary = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=destination.parent,
                                newline="\n", delete=False) as handle:
            temporary = Path(handle.name)
            json.dump(payload, handle, indent=2, ensure_ascii=False, allow_nan=False)
            handle.write("\n")
        temporary.replace(destination)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def import_stage(raw: bytes, destination: Path):
    incoming = parse_batch(raw)
    existing = read_snapshot(destination)
    records = merge_records(incoming, existing)
    if records == existing:
        return
    points = [to_point(row) for row in records]
    payload = dict(CONTRACT, records=records, points=points, cadenceMinutes=CADENCE_MIN,
                   gaps=find_gaps(points),
                   quality=analyze_variable_series(records, nominal_cadence_min=CADENCE_MIN))
    write_snapshot(destination, payload)


def synthetic_destination(name: str):
    if not re.fullmatch(r"[a-zA-Z0-9-]{1,40}", name):
        raise ValueError("Use de 1 a 40 letras ASCII, números ou hífens no nome.")
    root = Path(gettempdir()).resolve()
    destination = root / ("floodsim-ana-" + name + ".json")
    if destination.resolve() != destination:
        raise ValueError("O arquivo de demonstração deve ser local, sem redirecionamento.")
    return destination


def read_stdin():
    raw = sys.stdin.buffer.read(MAX_BATCH_BYTES + 1)
    if len(raw) > MAX_BATCH_BYTES:
        raise ValueError("O lote deve ter até 256 KiB.")
    return raw


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--stdin", action="store_true", help="Leia um lote sintético pela entrada padrão.")
    mode.add_argument("--validate-observed", action="store_true",
                      help="Resuma uma resposta oficial da entrada padrão, sem gravar medições.")
    parser.add_argument("--name", default="demo", help="Nome curto do snapshot sintético no diretório temporário.")
    args = parser.parse_args()
    try:
        if args.validate_observed:
            print(json.dumps(validate_observed_batch(read_stdin()), ensure_ascii=False))
            return
        destination = synthetic_destination(args.name)
        raw = read_stdin() if args.stdin else FIXTURE.read_bytes()
        import_stage(raw, destination)
    except (OSError, KeyError, ValueError, TypeError, AttributeError) as error:
        parser.exit(1, f"Importação recusada: {error}\n")
    print(destination)


if __name__ == "__main__":
    main()
