from hashlib import sha256
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile

from scripts.research.hydrology.import_inea_history import NS, REL_ID, import_history


def make_fixture(path, early_clock, early_sheet):
    namespace = NS[1:-1]
    relation = REL_ID.split("}")[0][1:]
    years = [early_sheet, "2026"]
    relations = "<Relationships>" + "".join(
        f'<Relationship Id="r{i}" Type="{relation}/worksheet" Target="worksheets/sheet{i}.xml"/>'
        for i in range(2)
    ) + "</Relationships>"
    sheets = "".join(f'<sheet name="{year}" r:id="r{i}"/>' for i, year in enumerate(years))

    def worksheet(rows):
        # Reordered columns exercise the layout rather than Excel positions.
        data = []
        for number, row in enumerate(rows, start=1):
            cells = "".join(
                f'<c r="{col}{number}" t="inlineStr"><is><t>{value}</t></is></c>'
                for col, value in zip("ABCDE", row) if value is not None
            )
            data.append(f'<row r="{number}">{cells}</row>')
        return f'<worksheet xmlns="{namespace}"><sheetData>{"".join(data)}</sheetData></worksheet>'

    with ZipFile(path, "w") as book:
        book.writestr("xl/workbook.xml", f'<workbook xmlns="{namespace}" xmlns:r="{relation}"><sheets>{sheets}</sheets></workbook>')
        book.writestr("xl/_rels/workbook.xml.rels", relations)
        book.writestr("xl/worksheets/sheet0.xml", worksheet([
            ("NÍVEL (m)", early_clock, "Classificação"),
            ("1.10", f"{early_sheet}-07-10T12:00:00", "Consolidado"),
            ("1.25", f"{early_sheet}-12-10T12:00:00", "Bruto"),
            ("0", "2014-02-15T23:45:00" if early_sheet == "2014" else "2013-02-16T23:45:00", "Bruto"),
        ]))
        book.writestr("xl/worksheets/sheet1.xml", worksheet([
            ("Tripa Final",),
            ("NÍVEL (m)", "Data e Hora (GMT)", "Correção Nível", "Classificação", "Origem Nível"),
            ("0", "46023", None, "Bruto", "Bruto"),
            ("0", "46023", None, "Bruto", "Bruto"),
            ("SD", "46023.010416666664", "1,23", "Ajustado", "Bruto"),
            ("1.7", "46023.020833333336", None, "Suspeito", None),
            ("1.8", "46023.020833333336", None, "Suspeito", None),
        ]))


class IneaHistoryImportTest(unittest.TestCase):
    def test_private_station_layout_clock_duplicates_and_missing(self):
        with TemporaryDirectory() as directory:
            source = Path(directory) / "padua.xlsx"
            destination = Path(directory) / "padua.sqlite"
            make_fixture(source, "DATA E HORA", "2013")
            digest = sha256(source.read_bytes()).hexdigest()
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                import_history(source, destination, "INEA-213042120", "0" * 64, synthetic=True)
            self.assertFalse(destination.exists())
            import_history(source, destination, "INEA-213042120", digest, synthetic=True)
            database = sqlite3.connect(destination)
            try:
                early_rows = database.execute(
                    "SELECT timestamp_wall, timestamp_utc, clock_rule, verification_state FROM source_rows WHERE sheet='2013' ORDER BY row_number"
                ).fetchall()
                self.assertEqual(early_rows, [
                    ("2013-07-10T12:00:00", "2013-07-10T15:00:00Z", "local_brt_to_utc", "verified"),
                    ("2013-12-10T12:00:00", "2013-12-10T14:00:00Z", "local_brst_to_utc", "unverified"),
                    ("2013-02-16T23:45:00", None, "local_dst_ambiguous", "unverified"),
                ])
                self.assertEqual(database.execute(
                    """SELECT timestamp_utc, level_raw_cm, level_corrected_cm, verification_state, source_count, conflict
                       FROM normalized WHERE sheet='2026' ORDER BY timestamp_utc"""
                ).fetchall(), [
                    ("2026-01-01T00:00:00Z", 0, None, "unverified", 2, 0),
                    ("2026-01-01T00:15:00Z", None, 123, "verified", 1, 0),
                    ("2026-01-01T00:30:00Z", None, None, "unverified", 2, 1),
                ])
                metadata = dict(database.execute("SELECT * FROM provenance"))
                self.assertEqual(metadata["station_id"], "INEA-213042120")
                self.assertEqual(metadata["classification"], "synthetic_fixture")
                self.assertEqual(metadata["parser_version"], "inea-archive-xlsx-v2")
            finally:
                database.close()
            with self.assertRaises(FileExistsError):
                import_history(source, destination, "INEA-213042120", digest, synthetic=True)

        with TemporaryDirectory() as directory:
            source = Path(directory) / "ponte.xlsx"
            destination = Path(directory) / "ponte.sqlite"
            make_fixture(source, "DATA E HORA UTC", "2014")
            digest = sha256(source.read_bytes()).hexdigest()
            import_history(source, destination, "INEA-BE7176FE", digest, synthetic=True)
            database = sqlite3.connect(destination)
            try:
                rules = database.execute(
                    "SELECT DISTINCT timestamp_utc, clock_rule FROM source_rows WHERE sheet='2014'"
                ).fetchall()
                self.assertEqual(rules, [(None, "unresolved_header_conflict")])
            finally:
                database.close()
