import assert from "node:assert/strict";
import test from "node:test";
import { maintainAnaPostgres } from "../../../scripts/maintain-ana-postgres.ts";
import { createInMemoryAnaScheduleCoordinator, type AnaSharedMeasurementStore } from "../../../lib/hydro/anaScheduleCoordinator.ts";
import { createPostgresAnaSharedStore } from "../../../lib/hydro/anaPostgresStore.ts";
import { runAnaSharedCollection } from "../../../lib/hydro/anaSharedCollector.ts";
import { ANA_STATION_ID, type AnaSnapshot } from "../../../lib/hydro/anaContract.ts";

test("maintenance rejects missing approval, extra arguments and wrong target before connecting", async () => {
  const target = "127.0.0.1:59999/hydro_test";
  const env = {
    FLOODSIM_ANA_MODE: "synthetic",
    FLOODSIM_ANA_MAINTENANCE_ACTION: "retain",
    FLOODSIM_ANA_SHARED_POSTGRES_URL: "postgresql://local:fixture@" + target,
    FLOODSIM_ANA_MAINTENANCE_TARGET: target,
  };
  await assert.rejects(maintainAnaPostgres([], env), /Use --migrate/);
  await assert.rejects(maintainAnaPostgres(["--retain", "--all"], env), /Use --migrate/);
  await assert.rejects(maintainAnaPostgres(["--migrate"], env), /autorização/);
  for (const override of [
    { FLOODSIM_ANA_MAINTENANCE_ACTION: undefined },
    { FLOODSIM_ANA_MODE: "demo" }, { FLOODSIM_ANA_SHARED_STORE_PATH: "database.sqlite" },
    { VERCEL_ENV: "preview" }, { NODE_ENV: "production" },
    { FLOODSIM_ENABLE_ANA_UPDATER: "true" }, { FLOODSIM_ANA_IDENTIFIER: "inert" },
  ]) {
    await assert.rejects(maintainAnaPostgres(["--retain"], { ...env, ...override }), /autorização/);
  }
  await assert.rejects(maintainAnaPostgres(["--retain"], {
    ...env, FLOODSIM_ANA_MAINTENANCE_TARGET: "127.0.0.1:59999/other",
  }), /não confirmado/);
});

test("ANA observed projection removes rain before storage and direct writes reject it", async () => {
  const stamp = "2027-01-01T00:00:00.000Z";
  const now = () => Date.parse(stamp);
  const snapshot: AnaSnapshot = {
    classification: "observed", stationId: ANA_STATION_ID, retrievedAt: stamp, sourceOffset: "Z",
    rows: [{ measuredAt: stamp, updatedAt: null, stageM: 0 }],
    rainfall: { unitOriginal: "mm", rainMm: 7, windowMinutes: 60, coverageKnown: true, measuredAt: stamp },
  };
  const saved: AnaSnapshot[] = [];
  const store: AnaSharedMeasurementStore = {
    ...createInMemoryAnaScheduleCoordinator({ now }),
    async acquireLease() { return { acquired: true }; },
    async releaseLease() {},
    async applyRetention() {},
    async readLatestSnapshot() { throw new Error("not expected"); },
    async saveSnapshot(record) {
      saved.push(record);
      return { savedRows: record.rows.length, skippedEmpty: false };
    },
  };
  await runAnaSharedCollection({
    executionId: "test-only", classification: "observed", store, now,
    env: { FLOODSIM_ANA_PILOT_APPROVED: "true", FLOODSIM_ENABLE_ANA_UPDATER: "true" },
    collectSnapshot: async () => snapshot,
  });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].rows[0].stageM, 0);
  assert.equal(Object.hasOwn(saved[0], "rainfall"), false);
  assert.equal(snapshot.rainfall?.rainMm, 7);
  const db = createPostgresAnaSharedStore({ now, client: {
    async query() { throw new Error("no DB writes allowed"); },
  } });
  await assert.rejects(db.saveSnapshot(snapshot), /snapshot rejected/);
});

test("observed lease requires positive v2 binding before any writes", async () => {
  for (const binding of [undefined, "ana:58790002:synthetic", "ana:other:observed"]) {
    let writes = 0;
    const db = createPostgresAnaSharedStore({ client: {
      async query<T>(sql: string) {
        if (/^\s*(INSERT|DELETE|UPDATE)/.test(sql)) writes++;
        return { rows: (sql.includes("SELECT meta_value") && binding ?
          [{ meta_value: binding }] : []) as T[] };
      },
    } });
    await assert.rejects(db.acquireLease({
      channelKey: "observed:58790002", executionId: "wrong-boundary", ttlMs: 30_000, cadenceMs: 0,
    }));
    assert.equal(writes, 0);
  }
});
