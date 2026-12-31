import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  handleHydroDiagnosticsRequest,
  handleHydroObservationsRequest,
} from "../../../lib/hydro/httpPolicy.ts";
import { ANA_STATION_ID } from "../../../lib/hydro/anaContract.ts";
import { anaSnapshotLocation } from "../../../lib/hydro/anaSnapshot.ts";
import { createAnaSyntheticSnapshot } from "../../../lib/hydro/anaSynthetic.ts";
import {
  openLocalArchive,
  resolveLocalDataDir,
} from "../../../lib/hydro/localArchive.ts";
import { createLocalSealedSessionStore } from "../../../lib/hydro/localSessionStore.ts";
import { handleLocalSeriesRequest } from "../../../lib/history/localHistoricalLoader.ts";
import { runCollectorCli } from "../../../scripts/run-ana-snapshot.ts";

const BASE_TIME = Date.parse("2026-06-05T15:06:00.000Z");

test("GET /api/hydro/observations validates params strictly (400) and returns exact default-disabled 503", async () => {
  const emptyEnv = {};

  // Unknown, duplicate, malformed params -> 400 with Cache-Control: no-store
  for (const query of [
    "provider=ana&station=58790002&refresh=1",
    "provider=ana&provider=ana&station=58790002",
    "provider=ana&station=58774000",
    "provider=inea&station=58790002",
    "provider=ana&station=58790002&range=99d",
    "provider=ana&station=58790002&from=2026-06-01T00:00:00Z",
    "provider=ana&station=58790002&range=custom&from=2026-06-02T00:00:00Z&to=2026-06-01T00:00:00Z",
    "provider=ana&station=58790002&range=custom&from=2026-05-01T00:00:00Z&to=2026-06-05T00:00:00Z",
    "provider=ana&station=58790002&range=custom&from=2026-06-01&to=2026-06-02",
    "provider=ana&station=58790002&detail=raw",
  ]) {
    const res = await handleHydroObservationsRequest(
      new URLSearchParams(query),
      emptyEnv,
      () => BASE_TIME,
    );
    assert.equal(res.status, 400, query);
    assert.equal(res.headers["Cache-Control"], "no-store", query);
  }

  // Exact backward-compatible default-disabled 503 payload
  const disabledAna = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002"),
    emptyEnv,
    () => BASE_TIME,
  );
  assert.equal(disabledAna.status, 503);
  assert.equal(disabledAna.headers["Cache-Control"], "no-store");
  assert.deepEqual(disabledAna.body, {
    classification: "observed",
    snapshot: null,
    status: "unavailable",
  });

  // Inactive stations -> 503 source_unavailable
  for (const query of [
    "provider=ana&station=58788600",
    "provider=ana&station=58770000",
    "provider=inea&station=58789000",
    "provider=inea&station=INEA-BE7176FE",
  ]) {
    const inactive = await handleHydroObservationsRequest(
      new URLSearchParams(query),
      { FLOODSIM_ANA_MODE: "demo", FLOODSIM_ENABLE_LIVE_INEA: "true" },
      () => BASE_TIME,
    );
    assert.equal(inactive.status, 503, query);
    assert.equal(inactive.headers["Cache-Control"], "no-store", query);
    assert.equal(
      (inactive.body as { observationState?: string }).observationState,
      "source_unavailable",
    );
    assert.equal(
      (inactive.body as { crosswalkValidated?: boolean }).crosswalkValidated,
      false,
    );
  }

  // Extended range (7d/30d/custom) without local archive returns 503 (never silent 24h fallback)
  const noArchive7d = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002&range=7d"),
    { FLOODSIM_ANA_MODE: "demo" },
    () => BASE_TIME,
  );
  assert.equal(noArchive7d.status, 503);
  assert.equal(noArchive7d.headers["Cache-Control"], "no-store");
});

test("GET /api/hydro/observations serves demo sub-windows and authorized SQLite archive ranges", async (t) => {
  // Demo mode supports 6h / 12h / 24h and attaches enriched metadata
  const demo6h = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002&range=6h&detail=full"),
    { FLOODSIM_ANA_MODE: "demo" },
    () => BASE_TIME,
  );
  assert.equal(demo6h.status, 200);
  const demoBody = demo6h.body as {
    status: string;
    observationState: string;
    timezoneConfirmed: boolean;
    unitOriginal: string;
    crosswalkValidated: boolean;
    availableRanges: string[];
    publishedAt: string | null;
    snapshot: { rows: unknown[] };
  };
  assert.equal(demoBody.status, "fresh");
  assert.equal(demoBody.observationState, "recent_measurement");
  assert.equal(demoBody.timezoneConfirmed, false === false);
  assert.equal(demoBody.unitOriginal, "cm");
  assert.equal(demoBody.crosswalkValidated, false);
  assert.equal(demoBody.publishedAt, null);
  assert.deepEqual(demoBody.availableRanges, ["6h", "12h", "24h"]);
  assert.ok(demoBody.snapshot.rows.length <= 24);

  // Authorized SQLite archive supports 7d and custom ranges
  const dir = await mkdtemp(join(tmpdir(), "ana-api-archive-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const archive = openLocalArchive(dir);
  const day1 = createAnaSyntheticSnapshot(new Date(BASE_TIME - 3 * 86_400_000));
  const day2 = createAnaSyntheticSnapshot(new Date(BASE_TIME));
  archive.upsertSnapshotObservations(day1, "sha-day1");
  archive.upsertSnapshotObservations(day2, "sha-day2");
  archive.close();

  const envWithArchive = {
    FLOODSIM_ANA_MODE: "synthetic",
    FLOODSIM_LOCAL_DATA_DIR: dir,
  };
  const res7d = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002&range=7d"),
    envWithArchive,
    () => BASE_TIME,
  );
  assert.equal(res7d.status, 200);
  const body7d = res7d.body as {
    snapshot: { rows: unknown[] };
    availableRanges: string[];
    crosswalkValidated: boolean;
  };
  assert.equal(body7d.snapshot.rows.length, 192);
  assert.equal(body7d.crosswalkValidated, false);
  assert.ok(body7d.availableRanges.includes("7d"));

  const customFrom = new Date(BASE_TIME - 4 * 86_400_000).toISOString();
  const customTo = new Date(BASE_TIME - 2 * 86_400_000).toISOString();
  const resCustom = await handleHydroObservationsRequest(
    new URLSearchParams(
      `provider=ana&station=${ANA_STATION_ID}&range=custom&from=${encodeURIComponent(customFrom)}&to=${encodeURIComponent(customTo)}`,
    ),
    envWithArchive,
    () => BASE_TIME,
  );
  assert.equal(resCustom.status, 200);
  const bodyCustom = resCustom.body as {
    status: string;
    observationState: string;
    snapshot: { rows: unknown[] };
  };
  assert.equal(bodyCustom.status, "stale");
  assert.equal(bodyCustom.observationState, "delayed_data");
  assert.equal(bodyCustom.snapshot.rows.length, 96);
});

test("GET /api/hydro/diagnostics rejects params and returns sanitized status with zero secrets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-diag-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const badQuery = await handleHydroDiagnosticsRequest(
    new URLSearchParams("foo=bar"),
    {},
  );
  assert.equal(badQuery.status, 400);
  assert.equal(badQuery.headers["Cache-Control"], "no-store");

  const archive = openLocalArchive(dir);
  archive.incrementDailyQueryCount("2026-06-05", ANA_STATION_ID);
  archive.recordRun({
    runId: "run-1",
    stationId: ANA_STATION_ID,
    startedAtUtc: "2026-06-05T15:00:00.000Z",
    finishedAtUtc: "2026-06-05T15:00:02.000Z",
    mode: "observed",
    status: "saved",
    httpStatus: 200,
    rowCount: 95,
    errorCode: null,
  });
  archive.close();

  const secretEnv = {
    FLOODSIM_ANA_PILOT_APPROVED: "true",
    FLOODSIM_ANA_MODE: "observed",
    FLOODSIM_LOCAL_DATA_DIR: dir,
    FLOODSIM_ANA_IDENTIFIER: "secret-cpf-12345678901",
    FLOODSIM_ANA_PASSWORD: "secret-password-xyz",
    FLOODSIM_ANA_SESSION_SECRET: "secret-session-key-1234567890",
  };

  const diag = await handleHydroDiagnosticsRequest(
    new URLSearchParams(""),
    secretEnv,
    () => BASE_TIME,
  );
  assert.equal(diag.status, 200);
  assert.equal(diag.headers["Cache-Control"], "no-store");

  const serialized = JSON.stringify(diag.body);
  assert.equal(serialized.includes("secret-cpf-12345678901"), false);
  assert.equal(serialized.includes("secret-password-xyz"), false);
  assert.equal(serialized.includes("secret-session-key-1234567890"), false);
  assert.equal(serialized.includes(dir), false);

  const body = diag.body as {
    mode: string;
    collectionEnabledByDefault: boolean;
    activeStations: string[];
    inactiveStations: string[];
    crosswalkValidated: boolean;
    collectorStatus: string;
    dailyQueryCount: number;
    dailyQueryCap: number;
    officialLinks: Record<string, string>;
  };
  assert.equal(body.mode, "observed");
  assert.equal(body.collectionEnabledByDefault, false);
  assert.deepEqual(body.activeStations, ["58790002"]);
  assert.deepEqual(body.inactiveStations, [
    "58788600",
    "58770000",
    "213042120",
    "58789000",
  ]);
  assert.equal(body.crosswalkValidated, false);
  assert.equal(body.collectorStatus, "ok");
  assert.equal(body.dailyQueryCount, 1);
  assert.equal(body.dailyQueryCap, 96);
  assert.ok(body.officialLinks.anaSwagger.startsWith("https://"));
});

test("Vercel serverless environment (VERCEL/VERCEL_ENV) isolates and disables local SQLite, JSON snapshots, session store, local history, and CLI collector", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-vercel-guard-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const snapshotPath = join(dir, "atual.json");
  const snapshot = createAnaSyntheticSnapshot(new Date(BASE_TIME));
  const observedSnapshot = {
    ...snapshot,
    classification: "observed",
  };
  await writeFile(snapshotPath, JSON.stringify(observedSnapshot), "utf8");

  const archive = openLocalArchive(dir);
  archive.incrementDailyQueryCount("2026-06-05", ANA_STATION_ID);
  archive.upsertSnapshotObservations(
    { ...observedSnapshot, classification: "observed" },
    "sha-vercel-guard",
  );
  archive.close();

  const vercelEnv: Record<string, string | undefined> = {
    VERCEL: "1",
    VERCEL_ENV: "preview",
    FLOODSIM_ANA_MODE: "observed",
    FLOODSIM_LOCAL_DATA_DIR: dir,
    FLOODSIM_ANA_OBSERVED_SNAPSHOT: snapshotPath,
    FLOODSIM_LOCAL_HYDRO_DATA_DIR: dir,
  };

  assert.equal(resolveLocalDataDir(vercelEnv), null);
  assert.equal(anaSnapshotLocation(vercelEnv).path, null);
  assert.throws(
    () => createLocalSealedSessionStore(dir, { env: vercelEnv }),
    /disabled on Vercel serverless runtime/,
  );

  const obs24h = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002"),
    vercelEnv,
    () => BASE_TIME,
  );
  assert.equal(obs24h.status, 403);
  assert.equal(obs24h.headers["Cache-Control"], "no-store");
  assert.deepEqual(obs24h.body, {
    error:"restricted",
    classification: "observed",
    snapshot: null,
    status: "unavailable",
  });

  const obs7d = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002&range=7d"),
    vercelEnv,
    () => BASE_TIME,
  );
  assert.equal(obs7d.status, 403);
  assert.equal(obs7d.headers["Cache-Control"], "no-store");

  const diag = await handleHydroDiagnosticsRequest(
    new URLSearchParams(""),
    vercelEnv,
    () => BASE_TIME,
  );
  assert.equal(diag.status, 200);
  const diagBody = diag.body as {
    localDataDirConfigured: boolean;
    dailyQueryCount: number;
    totalStoredObservations: number;
  };
  assert.equal(diagBody.localDataDirConfigured, false);
  assert.equal(diagBody.dailyQueryCount, 0);
  assert.equal(diagBody.totalStoredObservations, 0);

  const localHist = await handleLocalSeriesRequest(
    new URLSearchParams("eventId=HIST-2026-02-25&stationId=RHN-58790002"),
    vercelEnv,
  );
  assert.equal(localHist.status, 503);
  assert.equal(localHist.headers["Cache-Control"], "no-store");
  assert.equal(
    (localHist.body as { reasonCode?: string }).reasonCode,
    "blocked_local_data",
  );

  await assert.rejects(
    () =>
      runCollectorCli(["--synthetic", "--run-once"], {
        ...vercelEnv,
        FLOODSIM_ANA_MODE: "synthetic",
        FLOODSIM_ANA_SYNTHETIC_SNAPSHOT: snapshotPath,
      }),
    /desativado no ambiente serverless da Vercel/,
  );
});
