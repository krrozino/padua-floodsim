// Opt-in only. Requires a fresh, disposable PostgreSQL cluster on loopback
// with TLS, NODE_EXTRA_CA_CERTS, PGPASSWORD and FLOODSIM_TEST_PG_PORT.
// Never reads production DSNs, schedules tasks or contacts the ANA service.
import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";
import { maintainAnaPostgres } from "../../scripts/maintain-ana-postgres.ts";
import { type AnaSnapshot, ANA_SOURCE, ANA_STATION_ID, ANA_WINDOW_MS } from "../../lib/hydro/anaContract.ts";
import {
  createPostgresAnaSharedStore, ensureAnaPostgresSchema, type PgPoolOrClient, type PgQueryResult,
} from "../../lib/hydro/anaPostgresStore.ts";
import { AnaLeaseLostError, AnaSharedStoreUnavailableError } from "../../lib/hydro/anaScheduleCoordinator.ts";
import { runAnaSharedCollection } from "../../lib/hydro/anaSharedCollector.ts";

const base = Date.parse("2026-12-31T23:45:00.000Z");
const iso = (value: number) => new Date(value).toISOString();
const minute = 60_000;
const day = "2026-12-31";
const mode = "synthetic";
const channelKey = mode + ":" + ANA_STATION_ID;

function newClient() {
  const port = Number(process.env.FLOODSIM_TEST_PG_PORT);
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  assert.ok(process.env.PGPASSWORD && process.env.NODE_EXTRA_CA_CERTS);
  return new Pool({
    host: "127.0.0.1", port, user: "floodsim_test", database: "floodsim_hydro_test",
    password: process.env.PGPASSWORD, max: 3, connectionTimeoutMillis: 5000,
    ssl: { rejectUnauthorized: true, servername: "localhost" },
  });
}

function fault(pool: Pool, when: "write" | "ambiguous" | "rollup"): PgPoolOrClient {
  return {
    query: pool.query.bind(pool),
    async connect() {
      const client = await pool.connect();
      let reserved = false;
      return {
        release: () => client.release(),
        async query<T>(text: string, values?: unknown[]): Promise<PgQueryResult<T>> {
          if (when === "rollup" && text.includes("INSERT INTO ana_stage_hourly")) {
            throw new Error("simulated rollup failure after expiry");
          }
          if (when === "write" && text.includes("INSERT INTO ana_collector_meta") &&
              values?.[0] === "last_retrieved_at_utc:synthetic") throw new Error("simulated write failure");
          if (text.includes("INSERT INTO ana_budget_daily")) reserved = true;
          const result = await client.query(text, values);
          if (when === "ambiguous" && reserved && text === "COMMIT") throw new Error("lost acknowledgement");
          return result as PgQueryResult<T>;
        },
      };
    },
  };
}

test("ANA PostgreSQL TLS — disposable cluster, no network source", async t => {
  const a = newClient(), b = newClient();
  t.after(async () => { await Promise.all([a.end(), b.end()]); });
  const safety = await a.query("SELECT ssl, to_regclass('ana_observations') AS existing FROM pg_stat_ssl WHERE pid=pg_backend_pid()");
  assert.deepEqual(safety.rows, [{ ssl: true, existing: null }], "Requires empty, dedicated TLS test database");
  const maintenance = (action: "retain" | "migrate", clock: () => number, selected = "synthetic") => {
    const target = "127.0.0.1:" + process.env.FLOODSIM_TEST_PG_PORT + "/floodsim_hydro_test";
    return maintainAnaPostgres(["--" + action], {
      FLOODSIM_ANA_MODE: selected, FLOODSIM_ANA_MAINTENANCE_TARGET: target,
      FLOODSIM_ANA_MAINTENANCE_ACTION: action,
      FLOODSIM_ANA_SHARED_POSTGRES_URL: "postgresql://floodsim_test:" +
        encodeURIComponent(process.env.PGPASSWORD!) + "@" + target + "?sslmode=verify-full",
    }, clock);
  };
  await t.test("maintenance rejects uninitialized DB, conflicting mode and unrelated table", async () => {
    const clock = () => base;
    await assert.rejects(maintenance("retain", clock), /não confirmada/);
    assert.equal((await maintenance("migrate", clock)).status, "ok");
    assert.equal((await maintenance("migrate", clock)).status, "ok");
    await assert.rejects(maintenance("migrate", clock, "observed"), /não confirmada/);
    await assert.rejects(maintenance("retain", clock, "observed"), /não confirmada/);
    await a.query("CREATE TABLE unrelated_hydro_test(id int)");
    try {
      await assert.rejects(maintenance("retain", clock), /não confirmada/);
    } finally {
      await a.query("DROP TABLE unrelated_hydro_test");
    }
  });
  await t.test("migration blocks legacy observations outside v2 retention without altering them", async () => {
    const timestamp = iso(base - 2 * ANA_WINDOW_MS);
    const params = [ANA_SOURCE, ANA_STATION_ID, mode, timestamp];
    await a.query(`INSERT INTO ana_observations
      (provider,station_id,classification,measured_at_utc,retrieved_at_utc,source_offset,stage_m)
      VALUES ($1,$2,$3,$4,$4,'Z',1.5)`, params);
    try {
      await assert.rejects(maintenance("migrate", () => base), /não confirmada/);
      await assert.rejects(maintenance("retain", () => base), /não confirmada/);
      assert.equal((await a.query("SELECT 1 FROM ana_observations WHERE record_json IS NULL")).rowCount, 1);
    } finally {
      await a.query(`DELETE FROM ana_observations WHERE provider=$1 AND station_id=$2
        AND classification=$3 AND measured_at_utc=$4 AND record_json IS NULL`, params);
    }
  });
  await Promise.all([ensureAnaPostgresSchema(a), ensureAnaPostgresSchema(b)]);
  let tick = base;
  const now = () => tick;
  const store = (client: PgPoolOrClient) => createPostgresAnaSharedStore({ client, now });
  const snapshot = (): AnaSnapshot => ({
    retrievedAt: iso(tick), sourceOffset: "Z", classification: mode, stationId: ANA_STATION_ID,
    rows: [0, 15, 30, 45].map((delta, i) => ({
      measuredAt: iso(base - delta * minute), updatedAt: iso(base), stageM: [0, 2.6, 1.2, 0.8][i],
      unitOriginal: "cm", rawStageCm: [0, 260, 120, 80][i], qcStatus: "0",
    })),
  });
  const first = store(a), second = store(b);
  await t.test("synthetic maintenance binding rejects observed collection before a source attempt", async () => {
    let attempted = false;
    await assert.rejects(runAnaSharedCollection({
      executionId: "wrong-target", store: first, classification: "observed", now,
      env: { FLOODSIM_ENABLE_ANA_UPDATER: "true", FLOODSIM_ANA_PILOT_APPROVED: "true" },
      collectSnapshot: async () => { attempted = true; return { ...snapshot(), classification: "observed" }; },
    }), AnaSharedStoreUnavailableError);
    assert.equal(attempted, false);
    assert.equal((await a.query("SELECT 1 FROM ana_attempts")).rowCount, 0);
    assert.equal((await a.query("SELECT 1 FROM ana_executions")).rowCount, 0);
  });
  let calls = 0;
  const collect = (executionId: string, db = first) => runAnaSharedCollection({
    executionId, store: db, classification: mode, now, officialCadenceMs: 0,
    collectSnapshot: async () => { calls++; return snapshot(); },
  });
  await t.test("same scheduled ID, two pools, one reservation, new reader after reconnect", async () => {
    const result = await Promise.all([collect("same"), collect("same", second)]);
    assert.equal(result.filter(x => x.status === "saved").length, 1);
    assert.equal(calls, 1);
    const c = newClient();
    try {
      const third = store(c);
      const read = await third.readLatestSnapshot(mode);
      assert.equal(read.status, "fresh");
      assert.equal(read.snapshot?.rows.length, 4);
      assert.equal(read.snapshot?.rows[0].stageM, 0);
      assert.equal((await third.readLatestSnapshot("observed")).snapshot, null);
      const status = await third.getStatus(day, 96, mode);
      assert.equal(status.dailyQueryCount, 1);
      assert.equal(status.lastIngest?.inserted, 4);
      assert.equal((await collect("same", third)).status, "skipped_cadence");
      assert.equal(calls, 1);
    } finally { await c.end(); }
  });
  await t.test("failed and ambiguous transactions fail closed without charging twice", async () => {
    tick += minute;
    await assert.rejects(collect("lost", store(fault(a, "ambiguous"))), AnaSharedStoreUnavailableError);
    assert.equal(calls, 1);
    assert.equal((await first.getStatus(day, 96, mode)).dailyQueryCount, 2);
    assert.equal((await collect("lost")).status, "skipped_cadence");
    const changed = snapshot();
    changed.rows[0].stageM = 9;
    changed.rows[0].updatedAt = iso(tick);
    await assert.rejects(store(fault(a, "write")).saveSnapshot(changed), AnaSharedStoreUnavailableError);
    assert.equal((await first.readLatestSnapshot(mode)).snapshot?.rows[0].stageM, 0);
    assert.equal((await a.query("SELECT * FROM ana_stage_revisions")).rowCount, 0);
    assert.equal((await collect("recovered")).savedRows, 0);
    assert.equal((await first.getStatus(day, 96, mode)).dailyQueryCount, 3);
  });
  await t.test("overlap, newer revision, old replay, conflict and empty response", async () => {
    tick += minute;
    const revised = snapshot();
    revised.rows[1] = { ...revised.rows[1], updatedAt: iso(tick), stageM: 3.4, rawStageCm: 340 };
    assert.equal((await first.saveSnapshot(revised)).savedRows, 1);
    assert.equal((await first.saveSnapshot(snapshot())).savedRows, 0);
    assert.equal((await first.saveSnapshot(revised)).savedRows, 0);
    assert.equal((await a.query("SELECT * FROM ana_stage_revisions")).rowCount, 1);
    const other = snapshot();
    other.rows[2].stageM = 1.4;
    other.rows[2].rawStageCm = 140;
    assert.equal((await second.saveSnapshot(other)).savedRows, 1);
    const active = await first.readLatestSnapshot(mode);
    assert.equal(active.snapshot?.rows[1].stageM, 3.4);
    assert.equal(active.snapshot?.rows[2].stageM, null);
    assert.equal(active.snapshot?.rows[2].conflict, true);
    tick += minute;
    assert.ok((await second.saveSnapshot({ ...snapshot(), rows: [] })).skippedEmpty);
    assert.deepEqual(await first.readLatestSnapshot(mode), active);
    assert.equal((await a.query("SELECT * FROM ana_observations")).rowCount, 4);
  });
  await t.test("lease fencing survives expiry and supersession", async () => {
    const lock = { channelKey, cadenceMs: 0, ttlMs: 100 };
    assert.ok((await first.acquireLease({ ...lock, executionId: "expired" })).acquired);
    tick += 101;
    assert.ok((await second.acquireLease({ ...lock, executionId: "new" })).acquired);
    const stale = { channelKey, executionId: "expired" };
    await assert.rejects(first.reserveDataQuery(day, 96, mode, stale), AnaLeaseLostError);
    await assert.rejects(first.saveSnapshot(snapshot(), stale), AnaLeaseLostError);
    await second.releaseLease({ channelKey, executionId: "new", outcome: "ok" });
  });
  await t.test("98 concurrent reservations, 96 grants, separate UTC date and mode", async () => {
    tick = base + 15 * minute;
    const next = "2027-01-01";
    const results = await Promise.all(Array.from({ length: 98 }, (_, i) =>
      (i % 2 ? first : second).reserveDataQuery(next, 96, mode)));
    assert.equal(results.filter(x => x.allowed).length, 96);
    assert.equal((await second.getStatus(next, 96, mode)).remaining, 0);
    assert.equal((await first.getStatus(next, 96, "observed")).dailyQueryCount, 0);
    assert.equal((await first.getStatus(day, 96, mode)).dailyQueryCount, 3);
    assert.equal((await a.query("SELECT ordinal FROM ana_attempts WHERE utc_date=$1", [next])).rowCount, 96);
    await assert.rejects(collect("exhausted"), /budget exhausted/);
    assert.equal(calls, 2);
  });
  await t.test("24 h expiry, partial hour and full rollup preserve extrema and missingness", async () => {
    const from = "2026-12-31T23:00:00.000Z", to = "2027-01-01T00:00:00.000Z";
    const live = await first.readSummaries(mode, from, to, "hour");
    assert.equal(live[0].maxM, 3.4);
    assert.equal(live[0].peakAt, iso(base - 15 * minute));
    assert.equal(live[0].minM, 0);
    assert.equal(live[0].valid, 3);
    assert.equal(live[0].count, 4);
    assert.equal(live[0].conflicts, 1);
    assert.equal(live[0].maxGapMs, 30 * minute);
    tick = base + ANA_WINDOW_MS - 29 * minute;
    assert.equal((await maintenance("retain", now)).status, "ok");
    assert.equal((await a.query("SELECT * FROM ana_observations")).rowCount, 2);
    assert.deepEqual(await second.readSummaries(mode, from, to, "hour"), live);
    tick = base + ANA_WINDOW_MS;
    await Promise.all([first.applyRetention(mode), maintenance("retain", now)]);
    assert.equal((await a.query("SELECT * FROM ana_stage_revisions")).rowCount, 0);
    assert.equal((await a.query("SELECT * FROM ana_observations")).rowCount, 0);
    assert.deepEqual(await first.readSummaries(mode, from, to, "hour"), live);
    assert.equal((await first.readSummaries(mode, day + "T00:00:00.000Z", to, "day"))[0].valid, 3);
    assert.deepEqual(await first.readSummaries("observed", from, to, "hour"), []);
    assert.equal((await first.readLatestSnapshot(mode)).status, "unavailable");
  });
  await t.test("a conflict-only correction invalidates its old peak without deleting unrelated rows", async () => {
    tick += 15 * minute;
    const row = { measuredAt: iso(tick), updatedAt: iso(tick), stageM: 3 };
    const recent = { ...snapshot(), rows: [row,
      { ...row, measuredAt: iso(tick - 15 * minute), stageM: 0 }] };
    await first.saveSnapshot(recent);
    tick += minute;
    await second.saveSnapshot({ ...recent, retrievedAt: iso(tick),
      rows: [{ ...row, stageM: null, conflict: true }] });
    const read = await first.readLatestSnapshot(mode);
    assert.equal(read.snapshot?.rows[0].conflict, true);
    assert.equal(read.snapshot?.rows[0].stageM, null);
    assert.equal(read.snapshot?.rows[1].stageM, 0);
  });
  await t.test("source outages keep valid records until expiry and preserve summaries on recovery", async () => {
    const from = "2027-01-01T00:00:00.000Z", to = "2027-01-03T00:00:00.000Z";
    const hourly = () => second.readSummaries(mode, from, to, "hour");
    const daily = () => second.readSummaries(mode, from, to, "day");
    const before = await hourly(), days = await daily();
    assert.equal(before.length, 2);
    const unavailable = (executionId: string) => runAnaSharedCollection({
      executionId, store: first, classification: mode, now, officialCadenceMs: 0,
      collectSnapshot: async () => { throw new Error("synthetic source unavailable"); },
    });
    const previous = await first.readLatestSnapshot(mode);
    tick += 60 * minute;
    await assert.rejects(unavailable("brief-outage"), /source unavailable/);
    const after = await second.readLatestSnapshot(mode);
    assert.deepEqual(after.snapshot, previous.snapshot);
    assert.equal(after.status, "stale");
    tick += 3 * ANA_WINDOW_MS;
    await assert.rejects(store(fault(a, "rollup")).applyRetention(mode), AnaSharedStoreUnavailableError);
    assert.equal((await a.query("SELECT 1 FROM ana_observations")).rowCount, 2);
    assert.equal((await second.readLatestSnapshot(mode)).snapshot, null);
    assert.deepEqual(await daily(), days);
    await assert.rejects(unavailable("extended-outage"), /source unavailable/);
    assert.equal((await a.query("SELECT 1 FROM ana_observations")).rowCount, 0);
    assert.equal((await a.query("SELECT 1 FROM ana_stage_revisions")).rowCount, 0);
    assert.equal((await first.readLatestSnapshot(mode)).snapshot, null);
    await Promise.all([first.applyRetention(mode), maintenance("retain", now)]);
    assert.deepEqual(await hourly(), before);
    assert.deepEqual(await daily(), days);
    tick += 15 * minute;
    await first.saveSnapshot({ ...snapshot(), rows: [{ measuredAt: iso(tick), updatedAt: null, stageM: 0 }] });
    assert.equal((await first.readLatestSnapshot(mode)).status, "fresh");
    assert.deepEqual(await hourly(), before);
    assert.deepEqual(await daily(), days);
  });
});
