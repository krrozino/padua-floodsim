import assert from "node:assert/strict";
import test from "node:test";
import type { RuntimeCache } from "@vercel/functions";
import {
  ANA_POLL_MS,
  ANA_RUNTIME_CACHE_TTL_S,
  ANA_SCHEDULE_CADENCE_MS,
  ANA_SCHEDULE_STALE_MS,
  ANA_STALE_MS,
  ANA_UNCONFIRMED_OFFSET,
  ANA_WINDOW_MS,
  type AnaStage,
} from "../../../lib/hydro/anaContract.ts";
import {
  createPostgresAnaSharedStore,
  type PgClientConnection,
  type PgPoolOrClient,
  type PgQueryResult,
} from "../../../lib/hydro/anaPostgresStore.ts";
import {
  anaRuntimeCacheClassification,
  buildAnaRuntimeCacheNamespace,
  readAnaRuntimeCache,
  refreshAnaRuntimeCache,
} from "../../../lib/hydro/anaRuntimeCache.ts";
import { normalizeAnaSeries } from "../../../lib/hydro/anaSeries.ts";
import { createAnaSchedulePostHandler, DEFAULT_ANA_SCHEDULE_NAME, runAnaScheduledCollection } from "../../../lib/hydro/anaScheduleCollector.ts";
import { handleHydroObservationsRequest } from "../../../lib/hydro/httpPolicy.ts";

const BASE_TIME = Date.parse("2026-12-07T18:00:00.000Z");

class FakeRuntimeCache implements RuntimeCache {
  readonly store = new Map<string, { value: unknown; ttl?: number; tags?: string[]; expiresAt: number }>();
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  async get(key: string): Promise<unknown | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (this.now() >= entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: unknown, options?: { name?: string; tags?: string[]; ttl?: number }): Promise<void> {
    const ttlMs = (options?.ttl ?? 3600) * 1000;
    this.store.set(key, {
      value,
      ttl: options?.ttl,
      tags: options?.tags,
      expiresAt: this.now() + ttlMs,
    });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async expireTag(tag: string | string[]): Promise<void> {
    const tags = new Set(Array.isArray(tag) ? tag : [tag]);
    for (const [key, entry] of this.store.entries()) {
      if (entry.tags?.some((item) => tags.has(item))) {
        this.store.delete(key);
      }
    }
  }
}

function makeScheduleRequest(overrides: Record<string, string> = {}): Request {
  const headers = new Headers({
    "ce-specversion": "1.0",
    "ce-type": "com.vercel.schedule.v1beta",
    "ce-source": "/vercel/schedules",
    "ce-id": "exec-001",
    "ce-vssscheduledat": new Date(BASE_TIME).toISOString(),
    "ce-vssscheduleid": "sched-001",
    "ce-vssschedulename": DEFAULT_ANA_SCHEDULE_NAME,
    "ce-vssnamespace": "default",
    "ce-vssschedulesource": "static",
    "ce-vssexpression": "*/15 * * * *",
    ...overrides,
  });
  return new Request("https://preview.example.vercel.app/api/internal/ana-collect", {
    method: "POST",
    headers,
  });
}

function createFakePgPool() {
  let leaseOwner = "";
  let leaseExpires = "";
  let lastSuccess: string | null = null;
  let leasePresent = false;
  let budgetCount = 0;
  const meta = new Map<string, string>([["maintenance_scope_v2", "ana:58790002:observed"]]);
  const observations = new Map<string, AnaStage>();
  let txLock: Promise<void> = Promise.resolve();

  const runQuery = async <T = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<PgQueryResult<T>> => {
    const sql = text.trim();
    if (sql.startsWith("INSERT INTO ana_leases") && sql.includes("DO NOTHING")) {
      if (!leasePresent) {
        leasePresent = true;
        leaseOwner = "";
        leaseExpires = String(values[1]);
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("FROM ana_leases WHERE channel_key = $1 FOR UPDATE")) {
      if (!leasePresent) return { rows: [] };
      return {
        rows: [
          {
            owner_execution_id: leaseOwner,
            expires_at_utc: leaseExpires,
            last_success_at_utc: lastSuccess,
          } as T,
        ],
      };
    }
    if (sql.startsWith("INSERT INTO ana_leases")) {
      leasePresent = true;
      leaseOwner = String(values[1]);
      leaseExpires = String(values[3]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE ana_leases")) {
      leaseOwner = "";
      leaseExpires = String(values[0]);
      if (values[1] === "ok") lastSuccess = String(values[0]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO ana_budget_daily")) {
      const cap = Number(values[2]);
      if (budgetCount < cap) {
        budgetCount += 1;
        return { rows: [{ query_count: budgetCount } as T], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("SELECT query_count FROM ana_budget_daily")) {
      return { rows: [{ query_count: budgetCount } as T] };
    }
    if (sql.startsWith("SELECT 1 AS found FROM ana_observations")) {
      return { rows: observations.size > 0 ? [{ found: 1 } as T] : [] };
    }
    if (sql.startsWith("INSERT INTO ana_observations")) {
      const measuredAt = String(values[2]);
      observations.set(measuredAt, {
        measuredAt,
        updatedAt: values[3] ? String(values[3]) : null,
        stageM: values[4] === null ? null : Number(values[4]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT measured_at_utc, updated_at_utc, stage_m")) {
      const minMeasured = String(values[3]);
      const rows = [...observations.values()]
        .filter((row) => row.measuredAt > minMeasured)
        .sort((a, b) => b.measuredAt.localeCompare(a.measuredAt))
        .map((row) => ({
          measured_at_utc: row.measuredAt,
          updated_at_utc: row.updatedAt,
          stage_m: row.stageM,
        }));
      return { rows: rows as T[] };
    }
    if (sql.startsWith("INSERT INTO ana_collector_meta")) {
      if (values.length === 2) {
        meta.set(String(values[0]), String(values[1]));
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT meta_key, meta_value FROM ana_collector_meta WHERE meta_key IN")) {
      const k1 = String(values[0]);
      const k2 = String(values[1]);
      const rows: Array<{ meta_key: string; meta_value: string }> = [];
      if (meta.has(k1)) rows.push({ meta_key: k1, meta_value: meta.get(k1)! });
      if (meta.has(k2)) rows.push({ meta_key: k2, meta_value: meta.get(k2)! });
      return { rows: rows as T[] };
    }
    if (sql.startsWith("SELECT meta_value FROM ana_collector_meta WHERE meta_key = $1")) {
      const k = String(values[0]);
      return { rows: meta.has(k) ? [{ meta_value: meta.get(k)! } as T] : [] };
    }
    return { rows: [], rowCount: 0 };
  };

  const pool: PgPoolOrClient = {
    query: runQuery,
    async connect(): Promise<PgClientConnection> {
      let releaseTx!: () => void;
      const prev = txLock;
      txLock = new Promise<void>((r) => {
        releaseTx = r;
      });
      await prev;
      return { query: runQuery, release: () => releaseTx() };
    },
  };
  return { pool, getBudgetCount: () => budgetCount, getObservationCount: () => observations.size };
}

function anaPayload(minute: string, stageCm: string | null) {
  return {
    status: "OK",
    code: 200,
    items: [
      {
        codigoestacao: "58790002",
        Data_Hora_Medicao: `2026-12-07 18:${minute}:00.0`,
        Data_Atualizacao: `2026-12-07 18:${minute}:00.0`,
        Cota_Adotada: stageCm,
        Cota_Adotada_Status: "0",
      },
    ],
  };
}

test("runtime cache namespace segregates project, environment and candidate", () => {
  const previewA = buildAnaRuntimeCacheNamespace({
    VERCEL_PROJECT_ID: "prj_floodsim",
    VERCEL_ENV: "preview",
    VERCEL_GIT_COMMIT_SHA: "8aa3de0fca9f4acd266df8d45d825fae2c893e25",
  });
  const previewB = buildAnaRuntimeCacheNamespace({
    VERCEL_PROJECT_ID: "prj_floodsim",
    VERCEL_ENV: "preview",
    VERCEL_GIT_COMMIT_SHA: "deadbeef1234567890",
  });
  const prod = buildAnaRuntimeCacheNamespace({
    VERCEL_PROJECT_ID: "prj_floodsim",
    VERCEL_ENV: "production",
    VERCEL_GIT_COMMIT_SHA: "8aa3de0fca9f4acd266df8d45d825fae2c893e25",
  });

  assert.notEqual(previewA, previewB);
  assert.notEqual(previewA, prod);
  assert.equal(previewA, "floodsim-ana:prj_floodsim:preview:8aa3de0fca9f");
  assert.equal(anaRuntimeCacheClassification({ FLOODSIM_ANA_MODE: "observed" }), null);
  assert.equal(anaRuntimeCacheClassification({ FLOODSIM_ANA_MODE: "demo", FLOODSIM_ANA_RUNTIME_CACHE: "true" }), null);
  assert.equal(anaRuntimeCacheClassification({ FLOODSIM_ANA_MODE: "observed", FLOODSIM_ANA_RUNTIME_CACHE: "true" }), "observed");
});

test("schedule handler rejects missing or invalid CloudEvents and production", async () => {
  let tick = BASE_TIME;
  const cache = new FakeRuntimeCache(() => tick);
  const env = {
    VERCEL_ENV: "preview",
    FLOODSIM_ANA_MODE: "synthetic",
    FLOODSIM_ANA_RUNTIME_CACHE: "true",
  };
  const handler = createAnaSchedulePostHandler({ env, cache, now: () => tick });

  const missingEvent = await handler(
    new Request("https://preview.example.vercel.app/api/internal/ana-collect", { method: "POST" }),
  );
  assert.equal(missingEvent.status, 400);

  const wrongType = await handler(makeScheduleRequest({ "ce-type": "com.example.other" }));
  assert.equal(wrongType.status, 400);

  const prodHandler = createAnaSchedulePostHandler({
    env: { ...env, VERCEL_ENV: "production" },
    cache,
    now: () => tick,
  });
  await assert.rejects(prodHandler(makeScheduleRequest()), /disabled in production/);
  assert.equal(cache.store.size, 0);

  const disabledHandler = createAnaSchedulePostHandler({
    env: { VERCEL_ENV: "preview", FLOODSIM_ANA_MODE: "observed" },
    cache,
    now: () => tick,
  });
  await assert.rejects(disabledHandler(makeScheduleRequest()), /not enabled/);

  const wrongNameHandler = createAnaSchedulePostHandler({ env, cache, now: () => tick });
  await assert.rejects(wrongNameHandler(makeScheduleRequest({ "ce-vssschedulename": "other-job" })), /Unexpected schedule name/);
});

test("runtime cache failure returns an unavailable reading and prevents collection", async () => {
  const now = () => BASE_TIME;
  const cache = new FakeRuntimeCache(now);
  cache.get = async () => { throw new Error("Runtime cache unavailable"); };
  const env = {
    VERCEL_ENV: "preview",
    FLOODSIM_ANA_MODE: "observed",
    FLOODSIM_ANA_RUNTIME_CACHE: "true",
  };

  assert.deepEqual(await readAnaRuntimeCache({ env, cache, now }), {
    classification: "observed",
    status: "unavailable",
    snapshot: null,
  });

  const collect = test.mock.fn(async () => {
    return normalizeAnaSeries(anaPayload("00", "125"), new Date(BASE_TIME), "Z", "observed");
  });
  await assert.rejects(refreshAnaRuntimeCache({ classification: "observed", collect, env, cache, now }),
    /Runtime cache unavailable/);
  assert.equal(collect.mock.callCount(), 0);
});

test("schedule collector writes 24h TTL, respects Vercel jitter stale window, and preserves last valid copy on failure", async () => {
  let tick = BASE_TIME;
  const now = () => tick;
  const cache = new FakeRuntimeCache(now);
  const fakePg = createFakePgPool();
  const env = {
    VERCEL_PROJECT_ID: "prj_floodsim",
    VERCEL_ENV: "preview",
    FLOODSIM_ANA_CACHE_NAMESPACE: "test-preview-01",
    FLOODSIM_ANA_MODE: "observed",
    FLOODSIM_ANA_RUNTIME_CACHE: "true",
    FLOODSIM_ENABLE_ANA_UPDATER: "true",
    FLOODSIM_ANA_PILOT_APPROVED: "true",
    FLOODSIM_PROTECTED_PREVIEW: "true",
    FLOODSIM_ANA_SOURCE_OFFSET: "Z",
  };

  assert.equal((await readAnaRuntimeCache({ env, cache, now })).status, "unavailable");

  let shouldFail = false;
  let stageCm: string | null = "125";
  const handler = createAnaSchedulePostHandler({
    env,
    cache,
    now,
    postgresClient: fakePg.pool,
    collectObserved: async () => {
      if (shouldFail) throw new Error("ANA upstream 503");
      return normalizeAnaSeries(anaPayload("00", stageCm), new Date(tick), "Z", "observed");
    },
  });

  const first = await handler(makeScheduleRequest());
  assert.equal(first.status, 200);
  assert.equal(fakePg.getBudgetCount(), 1);
  assert.equal(fakePg.getObservationCount(), 1);

  // Within Vercel Schedules 15m cadence + 15m jitter: persisted PostgreSQL reading stays available
  tick = BASE_TIME + 20 * 60_000;
  const afterJitter = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002"),
    { FLOODSIM_ANA_MODE: "observed", FLOODSIM_ANA_PILOT_APPROVED: "true" },
    now,
    { postgresClient: fakePg.pool },
  );
  assert.equal(afterJitter.status, 200);
  const afterJitterBody = afterJitter.body as {
    classification: string;
    snapshot: { sourceOffset: string; rows: AnaStage[] };
  };
  assert.equal(afterJitterBody.classification, "observed");
  assert.equal(afterJitterBody.snapshot.sourceOffset, "Z");
  assert.equal(afterJitterBody.snapshot.rows[0].stageM, 1.25);

  // Failure must preserve the last valid persisted snapshot
  shouldFail = true;
  await assert.rejects(handler(makeScheduleRequest({ "ce-id": "exec-002" })), /ANA upstream 503/);
  const preserved = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002"),
    { FLOODSIM_ANA_MODE: "observed", FLOODSIM_ANA_PILOT_APPROVED: "true" },
    now,
    { postgresClient: fakePg.pool },
  );
  assert.equal(preserved.status, 200);
  assert.equal((preserved.body as { snapshot: { rows: AnaStage[] } }).snapshot.rows[0].stageM, 1.25);

  // Beyond ANA_STALE_MS becomes stale but remains readable
  tick = BASE_TIME + ANA_STALE_MS + 60_000;
  const stale = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002"),
    { FLOODSIM_ANA_MODE: "observed", FLOODSIM_ANA_PILOT_APPROVED: "true" },
    now,
    { postgresClient: fakePg.pool },
  );
  assert.equal(stale.status, 200);
  assert.equal((stale.body as { status: string }).status, "stale");

  // Recovery updates persisted snapshot back to fresh (including valid 0 m)
  shouldFail = false;
  stageCm = "0";
  const recovered = await handler(makeScheduleRequest({ "ce-id": "exec-003" }));
  assert.equal(recovered.status, 200);
  const freshAgain = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002"),
    { FLOODSIM_ANA_MODE: "observed", FLOODSIM_ANA_PILOT_APPROVED: "true" },
    now,
    { postgresClient: fakePg.pool },
  );
  assert.equal(freshAgain.status, 200);
  assert.equal((freshAgain.body as { snapshot: { rows: AnaStage[] } }).snapshot.rows[0].stageM, 0);

  // Rejecting invalid/empty update in Runtime Cache preserves previous valid copy
  await refreshAnaRuntimeCache({
    classification: "observed",
    env,
    cache,
    now,
    collect: async () => normalizeAnaSeries(anaPayload("00", "0"), new Date(tick), "Z", "observed"),
  });
  await assert.rejects(
    refreshAnaRuntimeCache({
      classification: "observed",
      env,
      cache,
      now,
      collect: async () => ({ ...normalizeAnaSeries(anaPayload("00", "900"), new Date(tick), "Z", "observed"),
        sourceOffset: ANA_UNCONFIRMED_OFFSET, rows: [] }),
    }),
    /ANA snapshot rejected/,
  );
  assert.equal((await readAnaRuntimeCache({ env, cache, now })).snapshot?.rows[0].stageM, 0);

  // After 24h moving window expires, cache returns unavailable
  tick += ANA_WINDOW_MS;
  assert.equal((await readAnaRuntimeCache({ env, cache, now })).status, "unavailable");
});

test("cold observed schedule invocations reuse sealed session, renew before 60m, and avoid login loops on 401 or cache failure", async () => {
  let tick = BASE_TIME;
  const now = () => tick;
  const cache = new FakeRuntimeCache(now);
  const fakePg = createFakePgPool();
  const env = {
    VERCEL_PROJECT_ID: "prj_floodsim",
    VERCEL_ENV: "preview",
    FLOODSIM_ANA_CACHE_NAMESPACE: "test-session-01",
    FLOODSIM_ANA_MODE: "observed",
    FLOODSIM_ENABLE_ANA_UPDATER: "true",
    FLOODSIM_ANA_PILOT_APPROVED: "true",
    FLOODSIM_PROTECTED_PREVIEW: "true",
    FLOODSIM_ANA_SOURCE_OFFSET: "Z",
    FLOODSIM_ANA_IDENTIFIER: "academic-user",
    FLOODSIM_ANA_PASSWORD: "academic-password",
    FLOODSIM_ANA_SESSION_SECRET: "server-only-session-secret-32bytes",
  };
  const metadata = {
    scheduleId: "sched-001",
    executionId: "exec-001",
    name: DEFAULT_ANA_SCHEDULE_NAME,
    namespace: "default",
    scheduledAt: new Date(BASE_TIME),
    source: "static" as const,
    expression: "*/15 * * * *",
  };

  let authCalls = 0;
  let dataCalls = 0;
  let forceData401 = false;
  const secretToken = "ana-bearer-token-secret-xyz";
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/OAUth/v1")) {
      authCalls += 1;
      return new Response(
        JSON.stringify({ status: "OK", code: 200, items: { tokenautenticacao: `${secretToken}-${authCalls}` } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    dataCalls += 1;
    const authHeader = new Headers(init?.headers).get("Authorization");
    assert.ok(authHeader?.startsWith("Bearer "));
    if (forceData401) {
      return new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 });
    }
    return new Response(JSON.stringify(anaPayload("00", "140")), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  // Cold invocation 1: authenticates once and seals token in cache (never plaintext)
  assert.equal(
    await runAnaScheduledCollection(metadata, { env, cache, now, fetcher, postgresClient: fakePg.pool }),
    "saved",
  );
  assert.equal(authCalls, 1);
  assert.equal(dataCalls, 1);
  const serializedCache = JSON.stringify([...cache.store.entries()]);
  assert.equal(serializedCache.includes(secretToken), false);

  // Cold invocation 2 at +15m: reuses sealed session without calling /OAUth/v1
  tick = BASE_TIME + 15 * 60_000;
  assert.equal(
    await runAnaScheduledCollection(
      { ...metadata, executionId: "exec-002" },
      { env, cache, now, fetcher, postgresClient: fakePg.pool },
    ),
    "saved",
  );
  assert.equal(authCalls, 1);
  assert.equal(dataCalls, 2);

  // Cold invocation 3 at +55m (before 60m expiry): renews session with margin
  tick = BASE_TIME + 55 * 60_000;
  assert.equal(
    await runAnaScheduledCollection(
      { ...metadata, executionId: "exec-003" },
      { env, cache, now, fetcher, postgresClient: fakePg.pool },
    ),
    "saved",
  );
  assert.equal(authCalls, 2);
  assert.equal(dataCalls, 3);

  // 401 on data endpoint clears cached session and fails without renewal loop
  tick = BASE_TIME + 70 * 60_000;
  forceData401 = true;
  await assert.rejects(
    runAnaScheduledCollection(
      { ...metadata, executionId: "exec-004" },
      { env, cache, now, fetcher, postgresClient: fakePg.pool },
    ),
    /ANA request unsuccessful/,
  );
  assert.equal(authCalls, 3);
  assert.equal(dataCalls, 5);

  // Next invocation after 401 authorizes a clean single renewal
  forceData401 = false;
  tick = BASE_TIME + 85 * 60_000;
  assert.equal(
    await runAnaScheduledCollection(
      { ...metadata, executionId: "exec-005" },
      { env, cache, now, fetcher, postgresClient: fakePg.pool },
    ),
    "saved",
  );
  assert.equal(authCalls, 4);
  assert.equal(dataCalls, 6);

  // Storage failure must fail closed before calling /OAUth/v1 (no login loop)
  tick = BASE_TIME + 100 * 60_000;
  const brokenCache: RuntimeCache = {
    async get() {
      throw new Error("Runtime cache unavailable");
    },
    async set() {
      throw new Error("Runtime cache unavailable");
    },
    async delete() {},
    async expireTag() {},
  };
  await assert.rejects(
    runAnaScheduledCollection(
      { ...metadata, executionId: "exec-006" },
      { env, cache: brokenCache, now, fetcher, postgresClient: fakePg.pool },
    ),
    /Runtime cache unavailable/,
  );
  assert.equal(authCalls, 4);

  // A PostgreSQL-only deployment still requires the sealed session before connecting or fetching.
  tick = BASE_TIME + 115 * 60_000;
  await assert.rejects(
    runAnaScheduledCollection(
      { ...metadata, executionId: "exec-007" },
      {
        env: {
          ...env,
          FLOODSIM_ANA_SESSION_SECRET: undefined,
          FLOODSIM_ANA_SHARED_POSTGRES_URL: "postgresql://u:p@127.0.0.1:59999/db?sslmode=require",
        },
        cache,
        now,
        fetcher,
      },
    ),
    /session secret/,
  );
  assert.equal(authCalls, 4);
  assert.equal(dataCalls, 6);
});

test("readable cache refusing writes prevents repeated ANA logins, including failure after successful probe, and recovers", async () => {
  let tick = BASE_TIME;
  const now = () => tick;
  const backing = new FakeRuntimeCache(now);
  let writeMode: "reject" | "drop" | "fail-after-probe" | "ok" = "reject";
  let probeWrites = 0;

  const flakyCache: RuntimeCache = {
    get: (key) => backing.get(key),
    delete: (key) => backing.delete(key),
    expireTag: (tag) => backing.expireTag(tag),
    async set(key, value, options) {
      if (writeMode === "reject") {
        throw new Error("Cache write rejected");
      }
      if (writeMode === "drop") {
        return;
      }
      if (writeMode === "fail-after-probe") {
        if (key.includes("ana-session-probe-")) {
          probeWrites += 1;
          return backing.set(key, value, options);
        }
        throw new Error("Cache write failed after probe");
      }
      return backing.set(key, value, options);
    },
  };

  const fakePg = createFakePgPool();
  const env = {
    VERCEL_PROJECT_ID: "prj_floodsim",
    VERCEL_ENV: "preview",
    FLOODSIM_ANA_CACHE_NAMESPACE: "test-write-refused-01",
    FLOODSIM_ANA_MODE: "observed",
    FLOODSIM_ANA_RUNTIME_CACHE: "true",
    FLOODSIM_ENABLE_ANA_UPDATER: "true",
    FLOODSIM_ANA_PILOT_APPROVED: "true",
    FLOODSIM_PROTECTED_PREVIEW: "true",
    FLOODSIM_ANA_SOURCE_OFFSET: "Z",
    FLOODSIM_ANA_IDENTIFIER: "academic-user",
    FLOODSIM_ANA_PASSWORD: "academic-password",
    FLOODSIM_ANA_SESSION_SECRET: "server-only-session-secret-32bytes",
  };
  const metadata = {
    scheduleId: "sched-001",
    executionId: "exec-001",
    name: DEFAULT_ANA_SCHEDULE_NAME,
    namespace: "default",
    scheduledAt: new Date(BASE_TIME),
    source: "static" as const,
    expression: "*/15 * * * *",
  };

  let authCalls = 0;
  let dataCalls = 0;
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/OAUth/v1")) {
      authCalls += 1;
      return new Response(
        JSON.stringify({ status: "OK", code: 200, items: { tokenautenticacao: `tok-${authCalls}` } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    dataCalls += 1;
    return new Response(JSON.stringify(anaPayload("00", "150")), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  // 1. Readable cache rejecting writes: 3 successive cold invocations must make 0 OAuth calls
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(
      runAnaScheduledCollection(
        { ...metadata, executionId: `exec-rej-${i}` },
        { env, cache: flakyCache, now, fetcher, postgresClient: fakePg.pool },
      ),
      /Cache write rejected/,
    );
    tick += 15 * 60_000;
  }
  assert.equal(authCalls, 0);
  assert.equal(dataCalls, 0);

  // 2. Readable cache silently dropping writes: probe catches it with 0 OAuth calls
  writeMode = "drop";
  await assert.rejects(
    runAnaScheduledCollection(
      { ...metadata, executionId: "exec-drop" },
      { env, cache: flakyCache, now, fetcher, postgresClient: fakePg.pool },
    ),
    /not writable/,
  );
  assert.equal(authCalls, 0);

  // 3. Write unavailability begins right after a successful probe
  writeMode = "fail-after-probe";
  await assert.rejects(
    runAnaScheduledCollection(
      { ...metadata, executionId: "exec-fail-after" },
      { env, cache: flakyCache, now, fetcher, postgresClient: fakePg.pool },
    ),
    /Cache write failed after probe/,
  );
  assert.equal(probeWrites, 1);
  assert.equal(authCalls, 1);

  // Subsequent cold invocations while writes remain unavailable must not re-authenticate
  writeMode = "reject";
  tick += 15 * 60_000;
  await assert.rejects(
    runAnaScheduledCollection(
      { ...metadata, executionId: "exec-rej-a" },
      { env, cache: flakyCache, now, fetcher, postgresClient: fakePg.pool },
    ),
    /Cache write rejected/,
  );
  tick += 15 * 60_000;
  await assert.rejects(
    runAnaScheduledCollection(
      { ...metadata, executionId: "exec-rej-b" },
      { env, cache: flakyCache, now, fetcher, postgresClient: fakePg.pool },
    ),
    /Cache write rejected/,
  );
  assert.equal(authCalls, 1);

  // 4. Recovery: writes succeed, authenticates once, and next cold invocation reuses sealed session
  writeMode = "ok";
  tick += 15 * 60_000;
  assert.equal(
    await runAnaScheduledCollection(
      { ...metadata, executionId: "exec-rec-1" },
      { env, cache: flakyCache, now, fetcher, postgresClient: fakePg.pool },
    ),
    "saved",
  );
  assert.equal(authCalls, 2);

  tick += 15 * 60_000;
  assert.equal(
    await runAnaScheduledCollection(
      { ...metadata, executionId: "exec-rec-2" },
      { env, cache: flakyCache, now, fetcher, postgresClient: fakePg.pool },
    ),
    "saved",
  );
  assert.equal(authCalls, 2);
});

test("observed scheduled collection fails closed before egress without PostgreSQL, confirmed offset, or valid cadence", async () => {
  let fetchCalls = 0;
  const inertFetcher: typeof fetch = async () => {
    fetchCalls += 1;
    throw new Error("inertFetcher must not be called");
  };
  const metadata = {
    scheduleId: "sched-001",
    executionId: "exec-fail-01",
    name: DEFAULT_ANA_SCHEDULE_NAME,
    namespace: "default",
    scheduledAt: new Date(BASE_TIME),
    source: "static" as const,
    expression: "*/15 * * * *",
  };
  const baseEnv = {
    VERCEL_ENV: "preview",
    FLOODSIM_ANA_MODE: "observed",
    FLOODSIM_ANA_RUNTIME_CACHE: "true",
    FLOODSIM_ENABLE_ANA_UPDATER: "true",
    FLOODSIM_ANA_PILOT_APPROVED: "true",
    FLOODSIM_PROTECTED_PREVIEW: "true",
    FLOODSIM_ANA_SOURCE_OFFSET: "Z",
    FLOODSIM_ANA_IDENTIFIER: "academic-user",
    FLOODSIM_ANA_PASSWORD: "academic-password",
  };

  // 1. Missing PostgreSQL backend
  await assert.rejects(
    runAnaScheduledCollection(metadata, { env: baseEnv, fetcher: inertFetcher }),
    /FLOODSIM_ANA_SHARED_POSTGRES_URL/,
  );

  // 2. Explicitly unconfirmed source offset
  const fakePg = createFakePgPool();
  await assert.rejects(
    runAnaScheduledCollection(metadata, {
      env: { ...baseEnv, FLOODSIM_ANA_SOURCE_OFFSET: ANA_UNCONFIRMED_OFFSET },
      fetcher: inertFetcher,
      postgresClient: fakePg.pool,
    }),
    /offset/,
  );

  // 3. Invalid cadence (< ANA_POLL_MS)
  await assert.rejects(
    runAnaScheduledCollection(metadata, {
      env: { ...baseEnv, FLOODSIM_ANA_SCHEDULE_CADENCE_MS: "1000" },
      fetcher: inertFetcher,
      postgresClient: fakePg.pool,
    }),
    /cadence/,
  );

  // 4. Updater disabled
  await assert.rejects(
    runAnaScheduledCollection(metadata, {
      env: { ...baseEnv, FLOODSIM_ENABLE_ANA_UPDATER: "false" },
      fetcher: inertFetcher,
      postgresClient: fakePg.pool,
    }),
    /disabled/,
  );

  assert.equal(fetchCalls, 0);
});

test("concurrent observed schedule invocations enforce mutual exclusion and post-restart reader uses persisted PostgreSQL snapshot", async () => {
  const fakePg = createFakePgPool();
  let tick = BASE_TIME;
  const now = () => tick;
  let fetchCalls = 0;

  const collectorEnv = {
    VERCEL_ENV: "preview",
    FLOODSIM_ANA_MODE: "observed",
    FLOODSIM_ENABLE_ANA_UPDATER: "true",
    FLOODSIM_ANA_PILOT_APPROVED: "true",
    FLOODSIM_PROTECTED_PREVIEW: "true",
    FLOODSIM_ANA_SOURCE_OFFSET: "Z",
    FLOODSIM_ANA_DAILY_QUERY_CAP: "2",
    FLOODSIM_ANA_IDENTIFIER: "academic-user",
    FLOODSIM_ANA_PASSWORD: "academic-password",
  };

  const metadataA = {
    scheduleId: "sched-001",
    executionId: "exec-conc-A",
    name: DEFAULT_ANA_SCHEDULE_NAME,
    namespace: "default",
    scheduledAt: new Date(BASE_TIME),
    source: "static" as const,
    expression: "*/15 * * * *",
  };
  const metadataB = { ...metadataA, executionId: "exec-conc-B" };

  const [resA, resB] = await Promise.all([
    runAnaScheduledCollection(metadataA, {
      env: collectorEnv,
      now,
      postgresClient: fakePg.pool,
      collectObserved: async () => {
        fetchCalls += 1;
        return normalizeAnaSeries(anaPayload("00", "215"), new Date(BASE_TIME), "Z", "observed");
      },
    }),
    runAnaScheduledCollection(metadataB, {
      env: collectorEnv,
      now,
      postgresClient: fakePg.pool,
      collectObserved: async () => {
        fetchCalls += 1;
        return normalizeAnaSeries(anaPayload("00", "215"), new Date(BASE_TIME), "Z", "observed");
      },
    }),
  ]);

  assert.deepEqual([resA, resB].sort(), ["saved", "skipped"]);
  assert.equal(fetchCalls, 1);
  assert.equal(fakePg.getBudgetCount(), 1);

  // Simulate post-restart reader: no Runtime Cache, no local snapshot file, fresh env with PostgreSQL opt-in
  const readerRes = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002&detail=full"),
    { FLOODSIM_ANA_MODE: "observed", FLOODSIM_ANA_PILOT_APPROVED: "true" },
    now,
    { postgresClient: fakePg.pool },
  );
  assert.equal(readerRes.status, 200);
  const body = readerRes.body as {
    classification: string;
    status: string;
    crosswalkValidated: boolean;
    unitOriginal: string;
    snapshot: { stationId: string; sourceOffset: string; retrievedAt: string; rows: AnaStage[] };
  };
  assert.equal(body.classification, "observed");
  assert.equal(body.status, "fresh");
  assert.equal(body.crosswalkValidated, false);
  assert.equal(body.unitOriginal, "cm");
  assert.equal(body.snapshot.stationId, "58790002");
  assert.equal(body.snapshot.sourceOffset, "Z");
  assert.equal(body.snapshot.rows[0].stageM, 2.15);
  assert.ok(body.snapshot.rows[0].measuredAt.endsWith("Z"));

  const localStore = createPostgresAnaSharedStore({ client: fakePg.pool, now });
  tick = BASE_TIME + 2 * ANA_POLL_MS - 1;
  assert.equal((await localStore.readLatestSnapshot("observed")).status, "fresh");
  tick += 1;
  assert.equal((await localStore.readLatestSnapshot("observed")).status, "stale");

  const readAt = async (ageMs: number, cadenceMs?: number) => {
    tick = BASE_TIME + ageMs;
    const response = await handleHydroObservationsRequest(
      new URLSearchParams("provider=ana&station=58790002"),
      {
        FLOODSIM_ANA_MODE: "observed",
        FLOODSIM_ANA_PILOT_APPROVED: "true",
        FLOODSIM_ANA_SCHEDULE_CADENCE_MS: cadenceMs?.toString(),
      },
      now,
      { postgresClient: fakePg.pool },
    );
    return { httpStatus: response.status, readingStatus: (response.body as { status: string }).status };
  };
  assert.deepEqual(await readAt(ANA_SCHEDULE_CADENCE_MS), { httpStatus: 200, readingStatus: "fresh" });
  assert.equal((await readAt(ANA_SCHEDULE_STALE_MS - 1)).readingStatus, "fresh");
  assert.equal((await readAt(ANA_SCHEDULE_STALE_MS)).readingStatus, "stale");
  const longerCadence = 20 * 60_000;
  const longerGrace = 40 * 60_000;
  assert.equal((await readAt(longerGrace - 1, longerCadence)).readingStatus, "fresh");
  assert.equal((await readAt(longerGrace, longerCadence)).readingStatus, "stale");
  const hourlyCadence = 60 * 60_000;
  assert.equal((await readAt(ANA_STALE_MS - 1, hourlyCadence)).readingStatus, "fresh");
  assert.equal((await readAt(ANA_STALE_MS, hourlyCadence)).readingStatus, "stale");
  assert.deepEqual(await readAt(ANA_WINDOW_MS, hourlyCadence), { httpStatus: 503, readingStatus: "unavailable" });

  tick = BASE_TIME + ANA_SCHEDULE_CADENCE_MS;
  assert.equal(await runAnaScheduledCollection(
    { ...metadataA, executionId: "exec-repeat-measurement" },
    {
      env: collectorEnv,
      now,
      postgresClient: fakePg.pool,
      collectObserved: async () => normalizeAnaSeries(anaPayload("00", "215"), new Date(tick), "Z", "observed"),
    },
  ), "saved");
  const recentConsultationCadence = ANA_WINDOW_MS;
  assert.equal((await readAt(ANA_WINDOW_MS - 1, recentConsultationCadence)).readingStatus, "stale");
  assert.deepEqual(await readAt(ANA_WINDOW_MS, recentConsultationCadence), {
    httpStatus: 503,
    readingStatus: "unavailable",
  });

  // Unavailable PostgreSQL fails closed (503) without falling back to synthetic
  const brokenRes = await handleHydroObservationsRequest(
    new URLSearchParams("provider=ana&station=58790002"),
    { FLOODSIM_ANA_MODE: "observed", FLOODSIM_ANA_PILOT_APPROVED: "true", FLOODSIM_ANA_SHARED_POSTGRES_URL: "postgresql://u:p@127.0.0.1:59999/db?sslmode=require" },
    now,
  );
  assert.equal(brokenRes.status, 503);
  assert.equal((brokenRes.body as { classification: string; status: string }).classification, "observed");
  assert.equal((brokenRes.body as { status: string }).status, "unavailable");
});

test("scheduled pilot counts every data request and refuses 401 renewal once budget is exhausted", async () => {
  const env = {
    VERCEL_PROJECT_ID: "prj_floodsim", VERCEL_ENV: "preview",
    FLOODSIM_ANA_CACHE_NAMESPACE: "budget-guard",
    FLOODSIM_ANA_MODE: "observed", FLOODSIM_ENABLE_ANA_UPDATER: "true",
    FLOODSIM_ANA_PILOT_APPROVED: "true", FLOODSIM_PROTECTED_PREVIEW: "true",
    FLOODSIM_ANA_IDENTIFIER: "academic-user", FLOODSIM_ANA_PASSWORD: "academic-password",
    FLOODSIM_ANA_SESSION_SECRET: "server-only-session-secret-32bytes", FLOODSIM_ANA_DAILY_QUERY_CAP: "1",
  };
  const metadata = {
    scheduleId: "sched-cap", executionId: "exec-cap", name: DEFAULT_ANA_SCHEDULE_NAME,
    namespace: "default", scheduledAt: new Date(BASE_TIME),
    source: "static" as const, expression: "*/15 * * * *",
  };
  const pg = createFakePgPool();
  const now = () => BASE_TIME;
  const cache = new FakeRuntimeCache(now);
  let auth = 0, attempts = 0;
  const fetcher: typeof fetch = async input => {
    if (String(input).endsWith("/OAUth/v1")) {
      auth++;
      return Response.json({ code: 200, items: { tokenautenticacao: "inert" } });
    }
    attempts++;
    return new Response(null, { status: 401 });
  };
  const options = { env, cache, now, fetcher, postgresClient: pg.pool };
  await assert.rejects(runAnaScheduledCollection(metadata, {
    ...options, env: { ...env, FLOODSIM_PROTECTED_PREVIEW: "false" },
  }), /approval/);
  assert.deepEqual([auth, attempts], [0, 0]);
  await assert.rejects(runAnaScheduledCollection(metadata, options), /budget exhausted/);
  await assert.rejects(runAnaScheduledCollection({ ...metadata, executionId: "second" }, options), /budget exhausted/);
  assert.deepEqual([auth, attempts, pg.getBudgetCount()], [1, 1, 1]);
});
