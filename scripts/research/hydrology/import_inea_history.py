"""Read only the designated level columns of private INEA XLSX workbooks."""

from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
from hashlib import file_digest
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import sqlite3
from tempfile import NamedTemporaryFile
import unicodedata
import xml.etree.ElementTree as ET
from zipfile import ZipFile

STATIONS = {
    "INEA-213042120": ("Santo Antonio de Pádua.xlsx", "58774000", "2141094"),
    "INEA-BE7176FE": ("Ponte Paraoquena.xlsx", "58789000", "2142083"),
}
NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
REL_ID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
EPOCH = datetime(1899, 12, 30)
HEADER_KEYS = {
    "clock": {"data e hora", "data e hora utc", "data e hora (utc)", "data e hora (gmt)"},
    "raw": {"nivel (m)"},
    "corrected": {"correcao nivel", "correcao nivel (m)", "nivel corrigido", "nivel corrigido (m)"},
    "origin": {"origem nivel", "origem nivel (m)", "origem"},
    "quality": {"classificacao de dados de nivel", "classificacao nivel", "classificacao"},
}
QUALITY = {"bruto", "ajustado", "suspeito", "invalidado", "ausente", "consolidado"}
VERIFIED_QUALITY = {"ajustado", "consolidado"}

SCHEMA = """
CREATE TABLE provenance (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE source_rows (
  sheet TEXT NOT NULL, row_number INTEGER NOT NULL, source_time_cell TEXT NOT NULL,
  timestamp_wall TEXT NOT NULL,
  timestamp_utc TEXT, clock_rule TEXT NOT NULL, level_raw_cm REAL, level_corrected_cm REAL,
  origin TEXT, quality TEXT, verification_state TEXT NOT NULL DEFAULT 'unverified',
  PRIMARY KEY (sheet, row_number)
);
CREATE INDEX utc_index ON source_rows(timestamp_utc);
CREATE VIEW normalized AS
WITH matched AS (
  SELECT timestamp_utc, min(rowid) AS first_row, count(*) AS source_count,
         count(DISTINCT quote(level_raw_cm) || ':' || quote(level_corrected_cm)
           || ':' || quote(origin) || ':' || quote(quality)) > 1 AS conflict
  FROM source_rows WHERE timestamp_utc IS NOT NULL GROUP BY timestamp_utc
)
SELECT s.timestamp_utc, s.sheet, s.row_number, s.clock_rule,
       CASE WHEN m.conflict = 0 THEN s.level_raw_cm END AS level_raw_cm,
       CASE WHEN m.conflict = 0 THEN s.level_corrected_cm END AS level_corrected_cm,
       CASE WHEN m.conflict = 0 THEN s.origin END AS origin,
       CASE WHEN m.conflict = 0 THEN s.quality END AS quality,
       CASE WHEN m.conflict = 0 THEN s.verification_state ELSE 'unverified' END AS verification_state,
       m.source_count, m.conflict
FROM matched m JOIN source_rows s ON s.rowid = m.first_row;
"""


# Official Brazilian Daylight Saving Time (BRST, UTC-2) windows under Decree 6.558/2008 (2008-2014).
# End timestamp is the local wall-clock instant when 00:00 BRST steps back to 23:00 BRT.
BRST_WINDOWS_2008_2014 = (
    (datetime(2008, 10, 19, 0, 0), datetime(2009, 2, 15, 0, 0)),
    (datetime(2009, 10, 18, 0, 0), datetime(2010, 2, 21, 0, 0)),
    (datetime(2010, 10, 17, 0, 0), datetime(2011, 2, 20, 0, 0)),
    (datetime(2011, 10, 16, 0, 0), datetime(2012, 2, 26, 0, 0)),
    (datetime(2012, 10, 21, 0, 0), datetime(2013, 2, 17, 0, 0)),
    (datetime(2013, 10, 20, 0, 0), datetime(2014, 2, 16, 0, 0)),
    (datetime(2014, 10, 19, 0, 0), datetime(2015, 2, 22, 0, 0)),
)


def resolve_pre_2015_local_clock(naive_dt: datetime) -> tuple[str | None, str]:
    """Convert pre-2015 INEA local wall time (BRT/BRST) to UTC, rejecting DST folds."""
    if naive_dt.year < 2008:
        return None, "local_dst_unconfirmed"
    for start_dt, end_dt in BRST_WINDOWS_2008_2014:
        fold_start = end_dt - timedelta(hours=1)
        if fold_start <= naive_dt < end_dt:
            return None, "local_dst_ambiguous"
        if start_dt <= naive_dt < fold_start:
            utc_dt = naive_dt + timedelta(hours=2)
            return utc_dt.strftime("%Y-%m-%dT%H:%M:%SZ"), "local_brst_to_utc"
    utc_dt = naive_dt + timedelta(hours=3)
    return utc_dt.strftime("%Y-%m-%dT%H:%M:%SZ"), "local_brt_to_utc"


def normalize_label(value):
    return " ".join(unicodedata.normalize("NFKD", value).encode("ascii", "ignore").decode().lower().split())


def xml_part(book, path, limit):
    if book.getinfo(path).file_size > limit:
        raise ValueError(f"Parte XLSX acima do limite: {path}")
    return ET.fromstring(book.read(path))


def sheet_paths(book):
    workbook = xml_part(book, "xl/workbook.xml", 1024 * 1024)
    properties = workbook.find(NS + "workbookPr")
    if properties is not None and properties.get("date1904") in {"1", "true"}:
        raise ValueError("Calendário Excel 1904 requer contrato próprio")
    relations = xml_part(book, "xl/_rels/workbook.xml.rels", 1024 * 1024)
    targets = {item.get("Id"): item.get("Target") for item in relations
               if item.get("Type", "").endswith("/worksheet") and item.get("TargetMode") != "External"}
    sheets = workbook.find(NS + "sheets")
    for sheet in sheets if sheets is not None else ():
        name = sheet.get("name", "").strip()
        if not re.fullmatch(r"20\d{2}", name):
            continue
        target = targets[sheet.attrib[REL_ID]]
        path = target.lstrip("/") if target.startswith("/") else f"xl/{target}"
        if not path.startswith("xl/worksheets/") or ".." in PurePosixPath(path).parts:
            raise ValueError("Caminho de aba inválido")
        yield name, path


def workbook_rows(book, path):
    if book.getinfo(path).file_size > 128 * 1024 * 1024:
        raise ValueError(f"Aba acima do limite: {path}")
    with book.open(path) as stream:
        container = None
        for event, element in ET.iterparse(stream, events=("start", "end")):
            if event == "start" and element.tag == NS + "sheetData":
                container = element
            if event == "end" and element.tag == NS + "row" and container is not None:
                yield element
                container.remove(element)


def cell_text(cell, shared):
    if cell is None or cell.get("t") in {"e", "b"}:
        return ""
    kind = cell.get("t")
    if kind == "inlineStr":
        return "".join(text.text or "" for text in cell.iter(NS + "t")).strip()
    value = (cell.findtext(NS + "v") or "").strip()
    return shared[int(value)].strip() if kind == "s" and value else value


def header(cells, shared):
    columns = {}
    labels_by_column = [(key, normalize_label(cell_text(cell, shared))) for key, cell in cells.items()]
    for name, labels in HEADER_KEYS.items():
        matches = [item for item in labels_by_column if item[1] in labels]
        if len(matches) > 1:
            raise ValueError(f"Cabeçalho ambíguo: {name}")
        if matches:
            columns[name] = matches[0]
    return columns if {"clock", "raw"} <= columns.keys() else None


def excel_datetime(text):
    if re.fullmatch(r"\d+(?:\.\d+)?", text):
        serial = float(text)
        if not 36526 <= serial < 73416:
            raise ValueError("Serial Excel fora do período 2000–2100")
        return EPOCH + timedelta(seconds=round(serial * 86400))
    try:
        return datetime.fromisoformat(text)
    except ValueError:
        return datetime.strptime(text, "%d/%m/%Y %H:%M")


def level_cm(text):
    if not re.fullmatch(r"[+-]?\d+(?:[.,]\d+)?(?:[eE][+-]?\d+)?", text):
        return None
    value = float(text.replace(",", ".")) * 100
    return round(value, 9) if math.isfinite(value) else None


def read_sheet(book, path, year, station, shared, reports):
    columns = None
    stats = reports[year] = {"rows": 0, "invalid_time": 0, "missing_time": 0, "year_mismatch": 0}
    for row in workbook_rows(book, path):
        cells = {cell.attrib["r"].rstrip("0123456789"): cell for cell in row if cell.tag == NS + "c"}
        number = int(row.attrib["r"])
        if columns is None:
            columns = header(cells, shared)
            if columns is not None:
                stats["header"] = {key: value[1] for key, value in columns.items()}
            elif number >= 12:
                raise ValueError(f"Aba {year} sem cabeçalho contratado")
            continue

        def value(key):
            return cell_text(cells.get(columns[key][0]), shared) if key in columns else ""

        text = value("clock")
        raw = level_cm(value("raw"))
        corrected = level_cm(value("corrected"))
        if not text:
            stats["missing_time"] += raw is not None or corrected is not None
            continue
        try:
            date = excel_datetime(text)
            known_mismatch = station == "INEA-213042120" and year == "2013" and date.year == 2014
            if date.tzinfo is not None or (date.year != int(year) and not known_mismatch):
                raise ValueError("Data fora da aba")
        except (ValueError, OverflowError):
            stats["invalid_time"] += 1
            continue
        original = date.isoformat(timespec="seconds")
        stats["year_mismatch"] += known_mismatch
        # Official INEA guide (30/01/2023): <= 2014 is local time (BRT/BRST), >= 2015 is UTC.
        # Early Ponte UTC headers before 2015 still conflict with the guide and stay excluded.
        explicit_utc = "utc" in columns["clock"][1] or "gmt" in columns["clock"][1]
        if date.year >= 2015:
            utc = original + "Z" if explicit_utc else None
            clock = "utc_archive" if utc else "unmarked_clock"
        elif explicit_utc:
            utc = None
            clock = "unresolved_header_conflict"
        else:
            utc, clock = resolve_pre_2015_local_clock(date)
        quality = normalize_label(value("quality"))
        origin = normalize_label(value("origin"))
        safe_origin = origin if origin in QUALITY else None
        safe_quality = quality if quality in QUALITY else None
        verification_state = (
            "verified"
            if (safe_quality in VERIFIED_QUALITY or (safe_quality is None and safe_origin in VERIFIED_QUALITY))
            else "unverified"
        )
        stats["rows"] += 1
        yield (year, number, text, original, utc, clock, raw, corrected,
               safe_origin, safe_quality, verification_state)
    if columns is None:
        raise ValueError(f"Aba {year} sem cabeçalho contratado")


def resolve_cli_path(raw_path: Path, allowed_root: str) -> Path:
    base_dir = os.path.realpath(allowed_root)
    prefix = base_dir if base_dir.endswith(os.sep) else base_dir + os.sep
    resolved = os.path.realpath(raw_path)
    if resolved != base_dir and not resolved.startswith(prefix):
        raise ValueError("Caminho fora do diretório privado permitido (FLOODSIM_PRIVATE_INEA_DIR)")
    return Path(resolved)


def import_history(source, destination, station, expected_sha256, synthetic=False):
    name, flu, rain = STATIONS[station]
    if source.suffix.lower() != ".xlsx" or (not synthetic and source.name != name):
        raise ValueError("Nome do arquivo não corresponde à estação declarada")
    if destination.suffix.lower() != ".sqlite" or not re.fullmatch(
        r"[A-Za-z0-9._ -]+\.sqlite", destination.name, flags=re.IGNORECASE
    ):
        raise ValueError("Destino deve ser um arquivo .sqlite válido")
    if source.stat().st_size > 128 * 1024 * 1024:
        raise ValueError("XLSX acima do limite")
    if any((directory / ".git").exists()
           for path in (source, destination) for directory in path.resolve().parents):
        raise ValueError("Use caminho privado fora da worktree")
    dest_dir = os.path.realpath(destination.parent)
    dest_prefix = dest_dir if dest_dir.endswith(os.sep) else dest_dir + os.sep
    dest_real = os.path.realpath(os.path.join(dest_dir, destination.name))
    if not dest_real.startswith(dest_prefix):
        raise ValueError("Destino inválido fora do diretório pai")
    destination = Path(dest_real)
    if destination.exists():
        raise FileExistsError(destination)
    reports = {}
    with source.open("rb") as workbook_stream:
        digest = file_digest(workbook_stream, "sha256").hexdigest()
        if digest != expected_sha256.lower():
            raise ValueError("SHA-256 diferente do declarado")
        workbook_stream.seek(0)
        with NamedTemporaryFile(dir=dest_dir, suffix=".sqlite", delete=False) as temporary:
            scratch = Path(temporary.name)
        try:
            database = sqlite3.connect(scratch)
            try:
                database.executescript(SCHEMA)
                with database, ZipFile(workbook_stream) as book:
                    shared = []
                    if "xl/sharedStrings.xml" in book.namelist():
                        table = xml_part(book, "xl/sharedStrings.xml", 16 * 1024 * 1024)
                        shared = ["".join(node.text or "" for node in entry.iter(NS + "t")) for entry in table]
                    for year, path in sheet_paths(book):
                        database.executemany("INSERT INTO source_rows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                             read_sheet(book, path, year, station, shared, reports))
                    if not reports or not sum(row["rows"] for row in reports.values()):
                        raise ValueError("Nenhuma leitura em abas anuais")
                    database.executemany("INSERT INTO provenance VALUES (?, ?)", {
                        "station_id": station, "ana_flu_cross_reference": flu,
                        "ana_rain_cross_reference": rain, "provider": "INEA",
                        "station_binding": "external_catalog_and_verified_file_digest",
                        "gauge_reference": "unconfirmed; INEA station-specific",
                        "classification": "synthetic_fixture" if synthetic else "private_inea_archive",
                        "source_file": source.name, "source_sha256": digest,
                        "unit_original": "m", "unit_normalized": "cm",
                        "parser_version": "inea-archive-xlsx-v2",
                        "clock_guide": "INEA Orientações_Drive 2023-01-30 (<=2014 BRT/BRST, >=2015 UTC)",
                        "source_authority": "OuvERJ SEI 147848645 / 147847915",
                        "sheets": json.dumps(reports, sort_keys=True),
                    }.items())
            finally:
                database.close()
            os.link(scratch, destination)
        finally:
            scratch.unlink()


def audit(database):
    """Aggregate metadata for a private review; do not export level values."""
    coverage = database.execute("""
        SELECT clock_rule, count(*) AS rows, min(timestamp_wall) AS first_cell,
               max(timestamp_wall) AS last_cell,
               min(CASE WHEN level_raw_cm IS NOT NULL OR level_corrected_cm IS NOT NULL THEN timestamp_wall END) AS first_level,
               max(CASE WHEN level_raw_cm IS NOT NULL OR level_corrected_cm IS NOT NULL THEN timestamp_wall END) AS last_level,
               sum(level_raw_cm IS NULL AND level_corrected_cm IS NULL) AS missing_level_rows
        FROM source_rows GROUP BY clock_rule ORDER BY clock_rule
    """).fetchall()
    duplicates = database.execute("""
        SELECT count(*) AS utc_positions, sum(source_count - 1) AS duplicate_utc_rows, sum(conflict) AS conflict_positions
        FROM normalized
    """).fetchone()
    local_repeats = database.execute("""
        SELECT coalesce(sum(n - 1), 0) AS repeated_unresolved_times FROM (
            SELECT count(*) AS n FROM source_rows WHERE timestamp_utc IS NULL GROUP BY timestamp_wall
        )
    """).fetchone()
    intervals = database.execute("""
        WITH present AS (
          SELECT unixepoch(timestamp_utc) AS t,
                 lag(unixepoch(timestamp_utc)) OVER (ORDER BY timestamp_utc) AS previous
          FROM normalized WHERE level_raw_cm IS NOT NULL OR level_corrected_cm IS NOT NULL
        )
        SELECT sum(t - previous > 900) AS intervals_over_15_minutes,
               max(t - previous) AS longest_interval_seconds FROM present
    """).fetchone()
    provenance = dict(database.execute("SELECT key, value FROM provenance"))
    return {
        "station": provenance["station_id"],
        "coverage": [dict(row) for row in coverage],
        "duplicates": dict(duplicates) | dict(local_repeats),
        "intervals": dict(intervals),
        "sheets": json.loads(provenance["sheets"]),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--station", required=True, choices=STATIONS)
    parser.add_argument("--sha256", required=True)
    args = parser.parse_args()
    allowed_root = os.environ.get("FLOODSIM_PRIVATE_INEA_DIR") or os.getcwd()
    safe_input = resolve_cli_path(args.input, allowed_root)
    safe_output = resolve_cli_path(args.output, allowed_root)
    import_history(safe_input, safe_output, args.station, args.sha256)
    database = sqlite3.connect(safe_output.as_uri() + "?mode=ro", uri=True)
    try:
        database.row_factory = sqlite3.Row
        print(json.dumps(audit(database), indent=2, sort_keys=True))
    finally:
        database.close()


if __name__ == "__main__":
    main()
