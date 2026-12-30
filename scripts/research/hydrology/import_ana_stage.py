"""Import the offline, synthetic ANA stage-series contract for RHN 58790002."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile

from .normalize import deduplicate_and_sort
from .qc import analyze_variable_series

CLASSIFICATION = "synthetic_fixture"
STATION = "58790002"
CADENCE_MIN = 15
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


def instant(raw, zone):
    parsed = datetime.fromisoformat(raw)
    if (parsed.tzinfo is None) != (zone is not None):
        raise ValueError("Use datas locais na série e recepção com fuso explícito.")
    local = parsed.replace(tzinfo=zone) if zone else parsed
    return local.isoformat(timespec="microseconds"), local.astimezone(timezone.utc).isoformat(
        timespec="microseconds"
    ).replace("+00:00", "Z")


def parse_batch(raw):
    batch = json.loads(raw)
    if batch["classification"] != CLASSIFICATION or batch["sourceOffset"] != "-03:00":
        raise ValueError("Contrato sintético com fuso -03:00 obrigatório.")
    _, received = instant(batch["receivedAt"], None)
    digest = hashlib.sha256(raw).hexdigest()
    records = []
    for item in batch["items"]:
        if item["codigoestacao"] != STATION:
            raise ValueError("Estação divergente.")
        measured = item["Data_Hora_Medicao"]
        local, measured_utc = instant(measured, FIXTURE_ZONE)
        if not measured_utc.endswith("000000Z"):
            raise ValueError("A medição sintética deve usar segundos inteiros.")
        _, updated = instant(item["Data_Atualizacao"], FIXTURE_ZONE)
        if not measured_utc <= updated <= received:
            raise ValueError("Sequência medição, atualização e recepção inválida.")
        original = item["Cota_Adotada"]
        code = item["Cota_Adotada_Status"]
        if code not in ("0", "1", "2", None) or (original is not None and code is None):
            raise ValueError("Código de qualidade inválido para a cota.")
        if original is not None and (not isinstance(original, str)
                                     or not re.fullmatch(r"[+-]?\d+(?:\.\d+)?", original)):
            raise ValueError("Cota em cm deve ser decimal textual ou nula.")
        value = float(original) if original is not None else None
        if value is not None and not math.isfinite(value):
            raise ValueError("Cota não finita.")
        flags = []
        if original is None:
            flags.append("missing")
        if code in ("1", "2"):
            flags.append("suspect" if code == "1" else "invalid")
        records.append({
            "classification": CLASSIFICATION, "provider": "ANA_FIXTURE", "station_id": STATION,
            "variable": "stage_cm", "timestamp_original": measured, "timestamp_local_iso": local,
            "timestamp_utc_iso": measured_utc, "updated_at_utc": updated, "retrieved_at": received,
            "value_original": original, "value_normalized": value if code != "2" else None,
            "unit_original": "cm", "unit_normalized": "cm", "provider_qc": code,
            "quality_flags": flags, "gauge_reference_id": CONTRACT["gaugeReference"],
            "gauge_zero_m": None, "vertical_datum": None, "source_hash_sha256": digest,
            "source_route": ROUTE, "source_url": MANUAL, "parser_version": "ana-stage-fixture-v1",
        })
    if not records:
        raise ValueError("Lote sem observações.")
    return records


def import_stage(source: Path, destination: Path):
    incoming = parse_batch(source.read_bytes())
    if destination.exists():
        snapshot = json.loads(destination.read_bytes())
        if any(snapshot[key] != value for key, value in CONTRACT.items()):
            raise ValueError("Destino incompatível com a série sintética.")
        existing = snapshot["records"]
    else:
        existing = []
    by_time = {row["timestamp_utc_iso"]: row for row in existing}
    previous = ""
    for row in incoming:
        measured = row["timestamp_utc_iso"]
        if measured < previous:
            row["quality_flags"].append("out_of_order_input")
        previous = measured
        current = by_time.get(measured)
        if current:
            if row["updated_at_utc"] < current["updated_at_utc"]:
                continue
            if row["updated_at_utc"] == current["updated_at_utc"]:
                if (row["value_original"], row["provider_qc"]) != (
                    current["value_original"], current["provider_qc"]
                ):
                    raise ValueError("Observações divergentes na mesma atualização.")
                continue
            row["quality_flags"].append("revised")
        by_time[measured] = row

    records, _, _ = deduplicate_and_sort([by_time[key] for key in sorted(by_time)])
    if records == existing:
        return
    points = []
    for row in records:
        value = row["value_normalized"]
        flag = "missing" if value is None else "valid"
        if value is not None:
            if row["provider_qc"] == "1":
                flag = "suspect"
            elif "revised" in row["quality_flags"]:
                flag = "adjusted"
        points.append({"timestampUtc": row["timestamp_utc_iso"].replace(".000000Z", "Z"),
                       "stageCm": value, "qualityFlag": flag})
    gaps = []
    for left, right in zip(points, points[1:]):
        start, end = left["timestampUtc"], right["timestampUtc"]
        minutes = (datetime.fromisoformat(end) - datetime.fromisoformat(start)).total_seconds() / 60
        if minutes > CADENCE_MIN:
            gaps.append({"startUtc": start, "endUtc": end, "durationMinutes": minutes})

    payload = dict(CONTRACT, records=records, points=points, cadenceMinutes=CADENCE_MIN,
                   gaps=gaps, quality=analyze_variable_series(records, nominal_cadence_min=CADENCE_MIN))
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    if args.source.resolve() == args.destination.resolve():
        parser.error("Entrada e saída devem ser arquivos distintos.")
    try:
        import_stage(args.source, args.destination)
    except (OSError, KeyError, ValueError, TypeError) as error:
        parser.exit(1, f"Importação recusada: {error}\n")
    print(args.destination)


if __name__ == "__main__":
    main()
