import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  openPrivateIneaArchiveSet,
  queryPrivateIneaArchive,
} from "../../../lib/history/privateIneaArchive.ts";
import { prepareHydrograph } from "../../../lib/history/hydrographCore.ts";
import { exportHydrographSeries } from "../../../lib/history/exportFormats.ts";

const REPO_ROOT = process.cwd();

function buildSyntheticIneaPair(tempDir: string) {
  const script = `
import hashlib, pathlib, sys
from tests.research.test_inea_history_import import make_fixture
from scripts.research.hydrology.import_inea_history import import_history

out = pathlib.Path(sys.argv[1])
padua_xlsx = out / "padua.xlsx"
padua_db = out / "padua.sqlite"
make_fixture(padua_xlsx, "DATA E HORA", "2013")
padua_sha = hashlib.sha256(padua_xlsx.read_bytes()).hexdigest()
import_history(padua_xlsx, padua_db, "INEA-213042120", padua_sha, synthetic=True)

ponte_xlsx = out / "ponte.xlsx"
ponte_db = out / "ponte.sqlite"
make_fixture(ponte_xlsx, "DATA E HORA", "2014")
ponte_sha = hashlib.sha256(ponte_xlsx.read_bytes()).hexdigest()
import_history(ponte_xlsx, ponte_db, "INEA-BE7176FE", ponte_sha, synthetic=True)
`;
  const result = spawnSync("python", ["-c", script, tempDir], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const paduaDb = path.join(tempDir, "padua.sqlite");
  const ponteDb = path.join(tempDir, "ponte.sqlite");
  return {
    paduaDb,
    paduaSha: createHash("sha256").update(readFileSync(paduaDb)).digest("hex"),
    ponteDb,
    ponteSha: createHash("sha256").update(readFileSync(ponteDb)).digest("hex"),
  };
}

test("Private INEA archive loader enforces synthetic opt-in, guide clock rules, verification filters, and hydrograph integration", async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "floodsim-inea-private-"));
  try {
    const { paduaDb, paduaSha, ponteDb, ponteSha } = buildSyntheticIneaPair(tempDir);

    await assert.rejects(
      () =>
        openPrivateIneaArchiveSet({
          pairs: [{ databasePath: paduaDb, expectedSha256: paduaSha }],
          allowSyntheticFixture: false,
        }),
      /incompatível/i,
    );

    const stations = await openPrivateIneaArchiveSet({
      pairs: [
        { databasePath: paduaDb, expectedSha256: paduaSha },
        { databasePath: ponteDb, expectedSha256: ponteSha },
      ],
      allowSyntheticFixture: true,
    });

    try {
      // Pre-2015 BRT date (2013-07-10) for Pádua (INEA-213042120 / ANA 58774000)
      const pre2015 = queryPrivateIneaArchive(
        stations,
        new URLSearchParams({
          station: "INEA-213042120",
          date: "2013-07-10",
        }),
      );
      assert.equal(pre2015.status, 200);
      assert.ok("rows" in pre2015.body);
      assert.equal(pre2015.body.classification, "synthetic_fixture");
      assert.equal(pre2015.body.authorizationStatus, "synthetic");
      assert.equal(pre2015.body.crosswalkValidated, false);
      assert.equal(pre2015.body.anaFluCrossReference, "58774000");
      assert.equal(pre2015.body.unresolvedCount, 1); // 2013-02-16T23:45:00 local_dst_ambiguous
      assert.equal(pre2015.body.yearMismatchCount, 0);
      assert.equal(pre2015.body.rows.length, 1);
      assert.equal(pre2015.body.rows[0].time, "2013-07-10T15:00:00Z");
      assert.equal(pre2015.body.rows[0].clockRule, "local_brt_to_utc");
      assert.equal(pre2015.body.rows[0].verificationState, "verified");

      // 2026 UTC day with verification filter and Ponte Paraoquena (INEA-BE7176FE / ANA 58789000)
      const ponteAll = queryPrivateIneaArchive(
        stations,
        new URLSearchParams({
          station: "INEA-BE7176FE",
          date: "2026-01-01",
          verification: "all",
        }),
      );
      assert.equal(ponteAll.status, 200);
      assert.ok("rows" in ponteAll.body);
      assert.equal(ponteAll.body.anaFluCrossReference, "58789000");
      assert.equal(ponteAll.body.summary.totalRows, 3);
      assert.equal(ponteAll.body.summary.verifiedRows, 1);
      assert.equal(ponteAll.body.summary.unverifiedRows, 2);
      assert.equal(ponteAll.body.summary.conflictRows, 1);

      const ponteVerified = queryPrivateIneaArchive(
        stations,
        new URLSearchParams({
          station: "INEA-BE7176FE",
          date: "2026-01-01",
          verification: "verified",
        }),
      );
      assert.equal(ponteVerified.status, 200);
      assert.ok("rows" in ponteVerified.body);
      assert.equal(ponteVerified.body.rows.length, 1);
      assert.equal(ponteVerified.body.rows[0].corrected, 123);

      // Hydrograph + export integration (only when >= 2 valid points exist; blocked_authorization blocks raw export)
      const hydro = prepareHydrograph(
        ponteAll.body.rows.map((r) => ({
          timestampUtc: r.time,
          stageCm: r.conflict > 0 ? null : (r.corrected ?? r.raw),
          qualityFlag:
            r.conflict > 0
              ? "suspect"
              : r.verificationState === "verified"
                ? "adjusted"
                : "valid",
        })),
        {
          stationId: "INEA-58789000",
          stationName: "Ponte Paraoquena (INEA-BE7176FE)",
          nativeStageUnit: "cm",
          nominalCadenceMinutes: 15,
          retrospectiveThresholds: [],
        },
      );
      assert.equal(hydro.status, "ready");
      if (hydro.status === "ready") {
        const blockedExport = exportHydrographSeries(
          hydro,
          {
            datasetId: "private-inea-test",
            title: "Ponte Paraoquena",
            stationId: "INEA-BE7176FE",
            stationName: "Ponte Paraoquena",
            source: "INEA",
            classification: "processed",
            authorizationStatus: "blocked_authorization",
            unit: "cm",
            timezone: "UTC",
            sourceOffset: "UTC",
            crosswalkValidated: false,
            datumContinuityVerified: false,
          },
          "csv",
        );
        assert.equal(blockedExport.status, "blocked");
      }

      // Invalid query / verification filter fails closed
      const badQuery = queryPrivateIneaArchive(
        stations,
        new URLSearchParams({ verification: "invalid" }),
      );
      assert.equal(badQuery.status, 400);
    } finally {
      for (const entry of stations.values()) {
        entry.db.close();
      }
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
