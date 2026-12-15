import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handleLocalSeriesRequest } from "../../../lib/history/localHistoricalLoader.ts";
import { queryPrivateIneaArchive, VERIFIED_INEA_STATIONS } from "../../../lib/history/privateIneaArchive.ts";
import { normalizeAnaSeries } from "../../../lib/hydro/anaSeries.ts";
import { runAnaSharedCollection } from "../../../lib/hydro/anaSharedCollector.ts";
import { createSqliteAnaSharedStore } from "../../../lib/hydro/anaSharedStore.ts";
import {
  handleHydroObservationsRequest,
  isLiveIneaMonitoringEnabled,
} from "../../../lib/hydro/httpPolicy.ts";

const BASE_TIME = Date.parse("2026-06-01T15:06:00.000Z");

test("DEMO composition integrates Rio Agora shared store + empty-window retention with isolated Private INEA history", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "padua-demo-composition-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "demo-shared.sqlite");

  const env: Record<string, string | undefined> = {
    FLOODSIM_ANA_MODE: "synthetic",
    FLOODSIM_ANA_SHARED_STORE_PATH: dbPath,
    FLOODSIM_ENABLE_LIVE_INEA: "false",
  };

  assert.equal(isLiveIneaMonitoringEnabled(env), false);

  // 1. Before any collection, HTTP endpoint fails closed with 503 unavailable
  let nowMs = BASE_TIME;
  const emptyRes = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002"),
    env,
    () => nowMs,
  );
  assert.equal(emptyRes.status, 503);
  assert.equal((emptyRes.body as { status: string }).status, "unavailable");

  // 2. Shared collector saves valid reading, then empty window preserves last valid reading
  const store = createSqliteAnaSharedStore({ path: dbPath, now: () => nowMs });
  try {
    const first = await runAnaSharedCollection({
      executionId: "demo-1",
      classification: "synthetic",
      store,
      dailyQueryCap: 96,
      now: () => nowMs,
      collectSnapshot: async () =>
        normalizeAnaSeries(
          {
            status: "OK",
            code: 200,
            items: [
              {
                codigoestacao: "58790002",
                Data_Hora_Medicao: "2026-06-01 12:00:00.0",
                Data_Atualizacao: "2026-06-01 12:04:00.0",
                Cota_Adotada: "245",
                Cota_Adotada_Status: "0",
              },
            ],
          },
          new Date(nowMs),
          "-03:00",
          "synthetic",
        ),
    });
    assert.equal(first.status, "saved");

    nowMs += 6 * 60_000;
    const emptyFollowup = await runAnaSharedCollection({
      executionId: "demo-2",
      classification: "synthetic",
      store,
      dailyQueryCap: 96,
      now: () => nowMs,
      collectSnapshot: async () =>
        normalizeAnaSeries({ status: "OK", code: 200, items: [] }, new Date(nowMs), "-03:00", "synthetic"),
    });
    assert.equal(emptyFollowup.status, "skipped_empty");
  } finally {
    store.close?.();
  }

  const liveRes = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002"),
    env,
    () => nowMs,
  );
  assert.equal(liveRes.status, 200);
  const reading = liveRes.body as { status: string; classification: string; snapshot: { stationId: string; rows: Array<{ stageM: number }> } };
  assert.equal(reading.status, "fresh");
  assert.equal(reading.classification, "synthetic");
  assert.equal(reading.snapshot.stationId, "58790002");
  assert.equal(reading.snapshot.rows[0].stageM, 2.45);

  // 3. Private INEA history remains separated from ANA 58790002 and local raw route stays blocked
  const paduaSpec = VERIFIED_INEA_STATIONS["INEA-213042120"];
  assert.equal(paduaSpec.stationId, "INEA-213042120");
  assert.notEqual(paduaSpec.stationId, "58790002");
  const ineaRes = queryPrivateIneaArchive(new Map(), new URLSearchParams("station=INEA-213042120"));
  assert.equal(ineaRes.status, 503);

  const localSeriesResult = await handleLocalSeriesRequest(
    new URLSearchParams("eventId=HIST-2023-01-08&stationId=RHN-58790002"),
    {},
  );
  assert.equal(localSeriesResult.status, 503);
  assert.equal((localSeriesResult.body as { reasonCode?: string }).reasonCode, "blocked_local_data");
});
