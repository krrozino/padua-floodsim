import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  exportHydrographSeries,
  type ExportProvenanceInput,
} from "../../../lib/history/exportFormats.ts";
import { prepareHydrograph, prepareSyntheticAnaHydrograph } from "../../../lib/history/hydrographCore.ts";
import {
  handleLocalSeriesRequest,
  loadLocalHistoricalSeries,
} from "../../../lib/history/localHistoricalLoader.ts";

const SYNTHETIC_PROVENANCE: ExportProvenanceInput = {
  datasetId: "SYNTH-TEST-01",
  title: "Série sintética de validação",
  stationId: "RHN-58790002",
  stationName: "Santo Antônio de Pádua II",
  source: "Fixture sintética local",
  classification: "synthetic",
  authorizationStatus: "synthetic",
  unit: "cm",
  timezone: "UTC",
  sourceOffset: "UTC",
  crosswalkValidated: false,
  datumContinuityVerified: false,
  referenceUrls: ["https://example.invalid/ref-b", "https://example.invalid/ref-a"],
};

describe("Authorized hydrograph exports (Markdown, CSV, JSON, Metadata)", () => {
  it("exports all 4 formats deterministically across shuffled input order and embeds provenance & conflicts", () => {
    const raw = [
      { timestampUtc: "2023-01-08T10:00:00Z", stageCm: 380, rainMm: 1.5, qualityFlag: "valid" as const },
      { timestampUtc: "2023-01-08T10:15:00Z", stageCm: 390, rainMm: 0.5, qualityFlag: "valid" as const },
      { timestampUtc: "2023-01-08T10:15:00Z", stageCm: 405, rainMm: 0.5, qualityFlag: "valid" as const },
      { timestampUtc: "2023-01-08T10:30:00Z", stageCm: 410, rainMm: 0, qualityFlag: "adjusted" as const },
    ];
    const forward = prepareSyntheticAnaHydrograph(raw);
    const reversed = prepareSyntheticAnaHydrograph([...raw].reverse());

    for (const format of ["markdown", "csv", "json", "metadata"] as const) {
      const outA = exportHydrographSeries(forward, SYNTHETIC_PROVENANCE, format);
      const outB = exportHydrographSeries(reversed, SYNTHETIC_PROVENANCE, format);
      assert.equal(outA.status, "ready");
      assert.equal(outB.status, "ready");
      assert.equal(outA.content, outB.content, `Non-deterministic ${format} bytes`);
      assert.equal(outA.filename, outB.filename);

      assert.match(outA.content, /RHN-58790002/);
      assert.match(outA.content, /Fixture sintética local/);
      assert.match(outA.content, /synthetic/);
      assert.match(outA.content, /cm/);
      assert.match(outA.content, /UTC/);
      assert.match(outA.content, /crosswalkValidated.*false/i);
      assert.match(outA.content, /conflicts.*1|Conflitos.*1/i);
      assert.match(outA.content, /300–550 cm/);
    }

    const csvOut = exportHydrographSeries(forward, SYNTHETIC_PROVENANCE, "csv");
    assert.equal(csvOut.status, "ready");
    assert.equal(csvOut.filename, "synth-test-01-rhn-58790002.csv");
    assert.match(csvOut.content, /2023-01-08T10:00:00Z,380,3\.8,1\.5,valid,false/);
    assert.doesNotMatch(csvOut.content, /2023-01-08T10:15:00Z,390/);

    const jsonOut = exportHydrographSeries(forward, SYNTHETIC_PROVENANCE, "json");
    assert.equal(jsonOut.status, "ready");
    const parsedJson = JSON.parse(jsonOut.content);
    assert.equal(parsedJson.provenance.crosswalkValidated, false);
    assert.equal(parsedJson.summary.conflicts, 1);
    assert.equal(parsedJson.conflicts.length, 1);
    assert.equal(parsedJson.points.length, 2);

    const metaOut = exportHydrographSeries(forward, SYNTHETIC_PROVENANCE, "metadata");
    assert.equal(metaOut.status, "ready");
    assert.equal(metaOut.filename, "synth-test-01-rhn-58790002.metadata.json");
    const parsedMeta = JSON.parse(metaOut.content);
    assert.equal(parsedMeta.qualitySummary.conflicts, 1);
    assert.equal("points" in parsedMeta, false);
  });

  it("blocks unauthorized raw datasets across all export formats", () => {
    const ready = prepareHydrograph(
      [
        { timestampUtc: "2023-01-08T10:00:00Z", stageCm: 380 },
        { timestampUtc: "2023-01-08T10:15:00Z", stageCm: 385 },
      ],
      {
        stationId: "INEA-213042120",
        stationName: "INEA Pádua",
        nativeStageUnit: "m",
        nominalCadenceMinutes: 15,
        retrospectiveThresholds: [],
      },
    );

    const blockedAuth: ExportProvenanceInput = {
      ...SYNTHETIC_PROVENANCE,
      stationId: "INEA-213042120",
      classification: "observed",
      authorizationStatus: "blocked_authorization",
    };
    const missingAuthFlag: ExportProvenanceInput = {
      ...SYNTHETIC_PROVENANCE,
      classification: "observed",
      authorizationStatus: "synthetic",
    };

    for (const prov of [blockedAuth, missingAuthFlag]) {
      for (const format of ["markdown", "csv", "json", "metadata"] as const) {
        const res = exportHydrographSeries(ready, prov, format);
        assert.equal(res.status, "blocked");
        assert.equal(res.reasonCode, "blocked_authorization");
      }
    }
  });
});

describe("Local historical loader, gated API route, and academic-test isolation", () => {
  it("returns 400 on invalid params and 503 blocked_local_data when FLOODSIM_LOCAL_HYDRO_DATA_DIR is unset", async () => {
    const badRes = await handleLocalSeriesRequest(
      new URLSearchParams("eventId=INVALID&stationId=RHN-58790002"),
      {},
    );
    assert.equal(badRes.status, 400);
    assert.equal(badRes.headers["Cache-Control"], "no-store");

    const extraParamRes = await handleLocalSeriesRequest(
      new URLSearchParams("eventId=HIST-2023-01-08&stationId=RHN-58790002&refresh=1"),
      {},
    );
    assert.equal(extraParamRes.status, 400);
    assert.equal(extraParamRes.headers["Cache-Control"], "no-store");

    const blockedRes = await handleLocalSeriesRequest(
      new URLSearchParams("eventId=HIST-2023-01-08&stationId=RHN-58790002"),
      {},
    );
    assert.equal(blockedRes.status, 503);
    assert.equal(blockedRes.headers["Cache-Control"], "no-store");
    const blockedJson = blockedRes.body as {
      status: string;
      reasonCode: string;
      crosswalkValidated: boolean;
    };
    assert.equal(blockedJson.status, "unavailable");
    assert.equal(blockedJson.reasonCode, "blocked_local_data");
    assert.equal(blockedJson.crosswalkValidated, false);
  });

  it("verifies run_manifest integrity, blocks unauthorized INEA, and loads authorized local CSV window", async (t) => {
    const tmpDir = await mkdtemp(path.join(tmpdir(), "floodsim-local-hist-"));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const csvDir = path.join(tmpDir, "processed", "hydrology");
    await mkdir(csvDir, { recursive: true });
    const csvContent = [
      "classification,provider,station_id,station_name,variable,timestamp_original,timestamp_local_iso,timestamp_utc_iso,retrieved_at,value_original,unit_original,value_normalized,unit_normalized,gauge_reference_id,gauge_zero_m,vertical_datum,source_url,quality_flags,revision_status,parser_version,source_hash_sha256",
      "observed,ANA_RHN_SOAP,58790002,Santo Antônio de Pádua II,stage_cm,2023-01-08 09:30:00,2023-01-08T09:30:00-03:00,2023-01-08T12:30:00Z,2026-11-25T03:13:24Z,426,cm,426,cm,RHN-58790002,79.709,hgeoHNOR_IMBITUBA,https://example.invalid,extreme_high_preserved,telemetric_raw,1.0.0,abc",
      "observed,ANA_RHN_SOAP,58790002,Santo Antônio de Pádua II,stage_cm,2023-01-08 09:45:00,2023-01-08T09:45:00-03:00,2023-01-08T12:45:00Z,2026-11-25T03:13:24Z,428,cm,428,cm,RHN-58790002,79.709,hgeoHNOR_IMBITUBA,https://example.invalid,extreme_high_preserved,telemetric_raw,1.0.0,abc",
      "observed,ANA_RHN_SOAP,58790002,Santo Antônio de Pádua II,rainfall_mm,2023-01-08 09:45:00,2023-01-08T09:45:00-03:00,2023-01-08T12:45:00Z,2026-11-25T03:13:24Z,1.4,mm,1.4,mm,RHN-58790002,79.709,hgeoHNOR_IMBITUBA,https://example.invalid,none,telemetric_raw,1.0.0,abc",
    ].join("\n") + "\n";
    const csvPath = path.join(csvDir, "58790002_normalized.csv");
    await writeFile(csvPath, csvContent, "utf8");
    const sha256 = createHash("sha256").update(csvContent).digest("hex");
    const bytes = Buffer.byteLength(csvContent, "utf8");

    const manifestPath = path.join(tmpDir, "run_manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        processed_outputs: [
          {
            relative_path: "data/processed/hydrology/58790002_normalized.csv",
            record_count: 3,
            bytes,
            sha256,
          },
        ],
      }),
      "utf8",
    );

    const ready = await loadLocalHistoricalSeries({
      eventId: "HIST-2023-01-08",
      stationId: "RHN-58790002",
      localDataDir: tmpDir,
      manifestPath,
    });
    assert.equal(ready.status, "ready");
    assert.equal(ready.crosswalkValidated, false);
    assert.equal(ready.datumContinuityVerified, false);
    assert.equal(ready.hydrograph.points.length, 2);
    assert.equal(ready.hydrograph.maxPoint.stageCm, 428);
    const env = { FLOODSIM_LOCAL_HYDRO_DATA_DIR: tmpDir };
    const request = (stationId: string) => handleLocalSeriesRequest(
      new URLSearchParams({eventId:"HIST-2023-01-08",stationId}), env, {manifestPath},
    );
    const projected = await request("RHN-58790002");
    assert.equal(projected.status, 200);
    assert.doesNotMatch(JSON.stringify(projected.body), /"rainMm":1\.4/);
    for (const other of ["RHN-58788600", "RHN-58770000", "INEA-213042120"]) {
      assert.equal((await request(other)).status, 403);
    }

    const ineaBlocked = await loadLocalHistoricalSeries({
      eventId: "HIST-2026-02-25",
      stationId: "INEA-213042120",
      localDataDir: tmpDir,
      manifestPath,
    });
    assert.equal(ineaBlocked.status, "unavailable");
    assert.equal(ineaBlocked.reasonCode, "blocked_authorization");

    // Tamper check
    await writeFile(csvPath, `${csvContent}tamper\n`, "utf8");
    const tampered = await loadLocalHistoricalSeries({
      eventId: "HIST-2023-01-08",
      stationId: "RHN-58790002",
      localDataDir: tmpDir,
      manifestPath,
    });
    assert.equal(tampered.status, "unavailable");
    assert.equal(tampered.reasonCode, "manifest_integrity_failed");
  });

  it("reads the real local worktree 58790002 window when .worktrees/historical-hydro/data exists", async () => {
    const worktreeDataDir = path.resolve(
      process.cwd(),
      ".worktrees/historical-hydro/data",
    );
    if (!existsSync(worktreeDataDir)) return;

    const res = await handleLocalSeriesRequest(
      new URLSearchParams("eventId=HIST-2023-01-08&stationId=RHN-58790002"),
      { FLOODSIM_LOCAL_HYDRO_DATA_DIR: worktreeDataDir },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    const json = res.body as {
      status: string;
      crosswalkValidated: boolean;
      hydrograph: { maxPoint: { stageCm: number }; points: unknown[] };
    };
    assert.equal(json.status, "ready");
    assert.equal(json.crosswalkValidated, false);
    assert.equal(json.hydrograph.maxPoint.stageCm, 428);
    assert.ok(json.hydrograph.points.length > 100);
  });

  it("keeps all academic-test shared M3 modules free of forbidden tokens and server-only archive imports", async () => {
    const forbidden =
      /ARCHIVE_SENTINEL|HIST-\d{4}-\d{2}-\d{2}|historicalCatalog|candidate_events|projectPublicHistory|hydroMonitoringService|readAnaSnapshot|data\/metadata\/hydrology|drive\.google\.com|rigeo\.sgb\.gov\.br|alertadecheias\.inea\.rj\.gov\.br|\b428 cm|\b431 cm|periodAggregateNote|sourceArchiveSha256|localHistoricalLoader/i;

    for (const relPath of [
      "lib/hydro/anaSeries.ts",
      "lib/history/hydrographCore.ts",
      "lib/history/exportFormats.ts",
      "lib/history/publicHistory.ts",
      "lib/history/publicHistoryDownload.ts",
      "components/history/FloodHistorySection.tsx",
      "components/history/EventComparisonPanel.tsx",
      "components/history/EventDetailPanel.tsx",
      "components/history/HistoricalHydrographViewer.tsx",
    ]) {
      const content = await readFile(path.resolve(process.cwd(), relPath), "utf8");
      assert.doesNotMatch(content, forbidden, relPath);
    }
  });
});
