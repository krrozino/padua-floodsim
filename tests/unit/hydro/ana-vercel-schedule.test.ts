import assert from "node:assert/strict";
import test from "node:test";
import type { RuntimeCache } from "@vercel/functions";
import {
  ANA_POLL_MS,
  ANA_RUNTIME_CACHE_TTL_S,
  ANA_SCHEDULE_STALE_MS,
  ANA_UNCONFIRMED_OFFSET,
  ANA_WINDOW_MS,
} from "../../../lib/hydro/anaContract.ts";
import {
  anaRuntimeCacheClassification,
  buildAnaRuntimeCacheNamespace,
  readAnaRuntimeCache,
  refreshAnaRuntimeCache,
} from "../../../lib/hydro/anaRuntimeCache.ts";
import { normalizeAnaSeries } from "../../../lib/hydro/anaSeries.ts";
import { createAnaSchedulePostHandler, DEFAULT_ANA_SCHEDULE_NAME, runAnaScheduledCollection } from "../../../lib/hydro/anaScheduleCollector.ts";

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

function anaPayload(minute: string, stageCm: string | null) {
  return {
    status: "OK",
    code: 200,
    items: [
      {
        codigoestacao: "58790002",
        Data_Hora_Medicao: `2026-12-07 15:${minute}:00.0`,
        Data_Atualizacao: `2026-12-07 15:${minute}:00.0`,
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
    return normalizeAnaSeries(anaPayload("00", "125"), new Date(BASE_TIME), ANA_UNCONFIRMED_OFFSET, "observed");
  });
  await assert.rejects(refreshAnaRuntimeCache({ classification: "observed", collect, env, cache, now }),
    /Runtime cache unavailable/);
  assert.equal(collect.mock.callCount(), 0);
});

test("schedule collector writes 24h TTL, respects Vercel jitter stale window, and preserves last valid copy on failure", async () => {
  let tick = BASE_TIME;
  const now = () => tick;
  const cache = new FakeRuntimeCache(now);
  const env = {
    VERCEL_PROJECT_ID: "prj_floodsim",
    VERCEL_ENV: "preview",
    FLOODSIM_ANA_CACHE_NAMESPACE: "test-preview-01",
    FLOODSIM_ANA_MODE: "observed",
    FLOODSIM_ANA_RUNTIME_CACHE: "true",
    FLOODSIM_ENABLE_ANA_UPDATER: "true",
  };

  assert.equal((await readAnaRuntimeCache({ env, cache, now })).status, "unavailable");

  let shouldFail = false;
  let stageCm: string | null = "125";
  const handler = createAnaSchedulePostHandler({
    env,
    cache,
    now,
    collectObserved: async () => {
      if (shouldFail) throw new Error("ANA upstream 503");
      return normalizeAnaSeries(anaPayload("00", stageCm), new Date(tick), ANA_UNCONFIRMED_OFFSET, "observed");
    },
  });

  const first = await handler(makeScheduleRequest());
  assert.equal(first.status, 200);
  const stored = [...cache.store.values()][0];
  assert.equal(stored.ttl, ANA_RUNTIME_CACHE_TTL_S);

  // Within Vercel Schedules 15m cadence + 15m jitter (20m > 2*ANA_POLL_MS local, still fresh on Vercel)
  tick = BASE_TIME + 20 * 60_000;
  assert.ok(tick - BASE_TIME > 2 * ANA_POLL_MS);
  const withinJitter = await readAnaRuntimeCache({ env, cache, now });
  assert.equal(withinJitter.status, "fresh");
  assert.equal(withinJitter.snapshot?.sourceOffset, ANA_UNCONFIRMED_OFFSET);
  assert.equal(withinJitter.snapshot?.rows[0].stageM, 1.25);

  // Failure must preserve the last valid copy
  shouldFail = true;
  await assert.rejects(handler(makeScheduleRequest()), /ANA upstream 503/);
  const preserved = await readAnaRuntimeCache({ env, cache, now });
  assert.equal(preserved.status, "fresh");
  assert.equal(preserved.snapshot?.rows[0].stageM, 1.25);

  // Beyond cadence + jitter + margin (35m) becomes stale
  tick = BASE_TIME + ANA_SCHEDULE_STALE_MS;
  const stale = await readAnaRuntimeCache({ env, cache, now });
  assert.equal(stale.status, "stale");
  assert.equal(stale.snapshot?.rows[0].stageM, 1.25);

  // Recovery updates cache back to fresh
  shouldFail = false;
  stageCm = "0";
  const recovered = await handler(makeScheduleRequest());
  assert.equal(recovered.status, 200);
  const freshAgain = await readAnaRuntimeCache({ env, cache, now });
  assert.equal(freshAgain.status, "fresh");
  assert.equal(freshAgain.snapshot?.rows[0].stageM, 0);

  // Rejecting invalid/empty update preserves previous valid copy
  await assert.rejects(
    refreshAnaRuntimeCache({
      classification: "observed",
      env,
      cache,
      now,
      collect: async () => normalizeAnaSeries(anaPayload("00", "900"), new Date(tick), "-03:00", "observed"),
    }),
    /clock mismatch/,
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
  const env = {
    VERCEL_PROJECT_ID: "prj_floodsim",
    VERCEL_ENV: "preview",
    FLOODSIM_ANA_CACHE_NAMESPACE: "test-session-01",
    FLOODSIM_ANA_MODE: "observed",
    FLOODSIM_ANA_RUNTIME_CACHE: "true",
    FLOODSIM_ENABLE_ANA_UPDATER: "true",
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
  assert.equal(await runAnaScheduledCollection(metadata, { env, cache, now, fetcher }), "saved");
  assert.equal(authCalls, 1);
  assert.equal(dataCalls, 1);
  const serializedCache = JSON.stringify([...cache.store.entries()]);
  assert.equal(serializedCache.includes(secretToken), false);

  // Cold invocation 2 at +15m: reuses sealed session without calling /OAUth/v1
  tick = BASE_TIME + 15 * 60_000;
  assert.equal(await runAnaScheduledCollection(metadata, { env, cache, now, fetcher }), "saved");
  assert.equal(authCalls, 1);
  assert.equal(dataCalls, 2);

  // Cold invocation 3 at +55m (before 60m expiry): renews session with margin
  tick = BASE_TIME + 55 * 60_000;
  assert.equal(await runAnaScheduledCollection(metadata, { env, cache, now, fetcher }), "saved");
  assert.equal(authCalls, 2);
  assert.equal(dataCalls, 3);

  // 401 on data endpoint clears cached session and fails without renewal loop
  tick = BASE_TIME + 70 * 60_000;
  forceData401 = true;
  await assert.rejects(
    runAnaScheduledCollection(metadata, { env, cache, now, fetcher }),
    /ANA request unsuccessful/,
  );
  assert.equal(authCalls, 2);
  assert.equal(dataCalls, 4);

  // Next invocation after 401 authorizes a clean single renewal
  forceData401 = false;
  tick = BASE_TIME + 85 * 60_000;
  assert.equal(await runAnaScheduledCollection(metadata, { env, cache, now, fetcher }), "saved");
  assert.equal(authCalls, 3);
  assert.equal(dataCalls, 5);

  // Storage failure must fail closed before calling /OAUth/v1 (no login loop)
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
    runAnaScheduledCollection(metadata, { env, cache: brokenCache, now, fetcher }),
    /Runtime cache unavailable/,
  );
  assert.equal(authCalls, 3);

  // Missing session secret fails closed before calling /OAUth/v1
  await assert.rejects(
    runAnaScheduledCollection(metadata, {
      env: { ...env, FLOODSIM_ANA_SESSION_SECRET: undefined },
      cache,
      now,
      fetcher,
    }),
    /session secret/,
  );
  assert.equal(authCalls, 3);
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

  const env = {
    VERCEL_PROJECT_ID: "prj_floodsim",
    VERCEL_ENV: "preview",
    FLOODSIM_ANA_CACHE_NAMESPACE: "test-write-refused-01",
    FLOODSIM_ANA_MODE: "observed",
    FLOODSIM_ANA_RUNTIME_CACHE: "true",
    FLOODSIM_ENABLE_ANA_UPDATER: "true",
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
      runAnaScheduledCollection(metadata, { env, cache: flakyCache, now, fetcher }),
      /Cache write rejected/,
    );
    tick += 15 * 60_000;
  }
  assert.equal(authCalls, 0);
  assert.equal(dataCalls, 0);

  // 2. Readable cache silently dropping writes: probe catches it with 0 OAuth calls
  writeMode = "drop";
  await assert.rejects(
    runAnaScheduledCollection(metadata, { env, cache: flakyCache, now, fetcher }),
    /not writable/,
  );
  assert.equal(authCalls, 0);

  // 3. Write unavailability begins right after a successful probe
  writeMode = "fail-after-probe";
  await assert.rejects(
    runAnaScheduledCollection(metadata, { env, cache: flakyCache, now, fetcher }),
    /Cache write failed after probe/,
  );
  assert.equal(probeWrites, 1);
  assert.equal(authCalls, 1);

  // Subsequent cold invocations while writes remain unavailable must not re-authenticate
  writeMode = "reject";
  tick += 15 * 60_000;
  await assert.rejects(
    runAnaScheduledCollection(metadata, { env, cache: flakyCache, now, fetcher }),
    /Cache write rejected/,
  );
  tick += 15 * 60_000;
  await assert.rejects(
    runAnaScheduledCollection(metadata, { env, cache: flakyCache, now, fetcher }),
    /Cache write rejected/,
  );
  assert.equal(authCalls, 1);

  // 4. Recovery: writes succeed, authenticates once, and next cold invocation reuses sealed session
  writeMode = "ok";
  tick += 15 * 60_000;
  assert.equal(await runAnaScheduledCollection(metadata, { env, cache: flakyCache, now, fetcher }), "saved");
  assert.equal(authCalls, 2);

  tick += 15 * 60_000;
  assert.equal(await runAnaScheduledCollection(metadata, { env, cache: flakyCache, now, fetcher }), "saved");
  assert.equal(authCalls, 2);
});
