import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import {
  ANA_POLL_MS,
  ANA_STATION_ID,
  ANA_UNCONFIRMED_OFFSET,
  type AnaSnapshot,
} from "../../../lib/hydro/anaContract.ts";
import { normalizeAnaSeries } from "../../../lib/hydro/anaSeries.ts";
import {
  ANA_LOCAL_CADENCE_MS,
  computeAnaStaleConsultationMs,
  createAnaUpdater,
  readAnaSnapshot,
} from "../../../lib/hydro/anaSnapshot.ts";
import { createAnaSyntheticSnapshot } from "../../../lib/hydro/anaSynthetic.ts";
import { handleHydroObservationsRequest } from "../../../lib/hydro/httpPolicy.ts";
import {
  ANA_MAX_DAILY_QUERIES,
  openLocalArchive,
  queryLocalArchiveWindow,
  readLocalArchiveStatus,
} from "../../../lib/hydro/localArchive.ts";
import { createLocalSealedSessionStore } from "../../../lib/hydro/localSessionStore.ts";
import {
  createAnaAdapter,
  redactAnaSecrets,
  type AnaSession,
  type AnaSessionStore,
} from "../../../lib/hydro/providers/anaAdapter.ts";
import { runCollectorCli } from "../../../scripts/run-ana-snapshot.ts";
import { createSqliteAnaSharedStore } from "../../../lib/hydro/anaSharedStore.ts";

const BASE_TIME = Date.parse("2026-06-01T15:06:00.000Z");

function samplePayload(stageCm = "150.25") {
  return {
    status: "OK",
    code: 200,
    items: [
      {
        codigoestacao: ANA_STATION_ID,
        Data_Hora_Medicao: "2026-06-01 12:00:00.0",
        Data_Atualizacao: "2026-06-01 12:05:00.0",
        Cota_Adotada: stageCm,
        Cota_Adotada_Status: "0",
      },
    ],
  };
}

test("ANA adapter covers all 9 auth-cache scenarios without external network calls", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-auth-scenarios-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  let tick = BASE_TIME;
  const now = () => tick;
  let authCalls = 0;
  let dataCalls = 0;
  let forceData401 = false;
  const secretToken = "ana-secret-token-value-999";

  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/OAUth/v1")) {
      authCalls += 1;
      return Response.json({
        status: "OK",
        code: 200,
        items: { tokenautenticacao: `${secretToken}-${authCalls}` },
      });
    }
    dataCalls += 1;
    const auth = new Headers(init?.headers).get("Authorization");
    assert.ok(auth?.startsWith("Bearer "));
    if (forceData401) {
      return new Response(JSON.stringify({ message: "unauthorized" }), {
        status: 401,
      });
    }
    return Response.json(samplePayload());
  };

  // Scenario 1: Readable & writable local sealed store (auth once -> reuse within 55 min)
  const localStoreDir = join(dir, "scenario1");
  const sealedStore = createLocalSealedSessionStore(localStoreDir, {
    secret: "test-local-ana-secret-at-least-16-chars",
    now,
  });
  const adapter1 = createAnaAdapter({
    identifier: "user-id",
    password: "user-pass",
    fetcher,
    now,
    sessionStore: sealedStore,
    reauthOn401: true,
    sleep: async () => {},
  });
  await adapter1();
  assert.equal(authCalls, 1);
  assert.equal(dataCalls, 1);
  const sealedBytes = await readFile(
    join(localStoreDir, "ana-session.sealed.json"),
    "utf8",
  );
  assert.equal(sealedBytes.includes(secretToken), false);

  tick += 15 * 60_000;
  await adapter1();
  assert.equal(authCalls, 1);
  assert.equal(dataCalls, 2);

  // Scenario 2: Cache unavailable (load() throws -> fail closed, 0 OAuth calls)
  const unavailableStore: AnaSessionStore = {
    async load() {
      throw new Error("Session store unavailable");
    },
    async save() {},
    async clear() {},
  };
  const adapter2 = createAnaAdapter({
    identifier: "user-id",
    password: "user-pass",
    fetcher,
    now,
    sessionStore: unavailableStore,
  });
  await assert.rejects(adapter2(), /Session store unavailable/);
  assert.equal(authCalls, 1);

  // Scenario 3: Read-only / write-rejecting cache (ensureWritable rejects -> 0 OAuth calls)
  const readOnlyStore: AnaSessionStore = {
    async load() {
      return null;
    },
    async ensureWritable() {
      throw new Error("Read-only session cache");
    },
    async save() {},
    async clear() {},
  };
  const adapter3 = createAnaAdapter({
    identifier: "user-id",
    password: "user-pass",
    fetcher,
    now,
    sessionStore: readOnlyStore,
  });
  await assert.rejects(adapter3(), /Read-only session cache/);
  assert.equal(authCalls, 1);

  // Scenario 4: Silently discarded writes caught by probe -> 0 OAuth calls
  const droppedStore: AnaSessionStore = {
    async load() {
      return null;
    },
    async ensureWritable() {
      throw new Error("ANA session cache is not writable");
    },
    async save() {},
    async clear() {},
  };
  const adapter4 = createAnaAdapter({
    identifier: "user-id",
    password: "user-pass",
    fetcher,
    now,
    sessionStore: droppedStore,
  });
  await assert.rejects(adapter4(), /not writable/);
  assert.equal(authCalls, 1);

  // Scenario 5 & 6 & 8: Check-to-persist race, consecutive cold invocations blocked, then recovery
  let raceMode: "fail-on-save" | "reject-probe" | "ok" = "fail-on-save";
  let savedSession: AnaSession | null = null;
  const flakyStore: AnaSessionStore = {
    async load() {
      return savedSession;
    },
    async ensureWritable() {
      if (raceMode === "reject-probe") {
        throw new Error("Cache write rejected");
      }
    },
    async save(session) {
      if (raceMode === "fail-on-save") {
        throw new Error("Save failed after probe");
      }
      savedSession = session;
    },
    async clear() {
      savedSession = null;
    },
  };
  const adapter5 = createAnaAdapter({
    identifier: "user-id",
    password: "user-pass",
    fetcher,
    now,
    sessionStore: flakyStore,
    reauthOn401: true,
  });
  // Scenario 5: 1 auth in race window
  await assert.rejects(adapter5(), /Save failed after probe/);
  assert.equal(authCalls, 2);

  // Scenario 6: consecutive cold invocations under persistent failure -> 0 additional OAuth calls
  raceMode = "reject-probe";
  await assert.rejects(adapter5(), /Cache write rejected/);
  await assert.rejects(adapter5(), /Cache write rejected/);
  assert.equal(authCalls, 2);

  // Scenario 8: recovery after outage
  raceMode = "ok";
  await adapter5();
  assert.equal(authCalls, 3);
  await adapter5(); // reuses cached session
  assert.equal(authCalls, 3);

  // Scenario 7: Expired token at 55m AND bounded 1x 401 re-auth (fail closed on 2nd 401)
  tick += 55 * 60_000;
  await adapter5(); // expired -> re-auth once
  assert.equal(authCalls, 4);

  let dataCallsBefore401 = dataCalls;
  let authCallsBefore401 = authCalls;
  let remaining401 = 1;
  const recoveryFetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/OAUth/v1")) {
      authCalls += 1;
      return Response.json({
        status: "OK",
        code: 200,
        items: { tokenautenticacao: `recovered-${authCalls}` },
      });
    }
    dataCalls += 1;
    if (remaining401 > 0) {
      remaining401 -= 1;
      return new Response(JSON.stringify({ message: "expired" }), { status: 401 });
    }
    assert.equal(
      new Headers(init?.headers).get("Authorization"),
      `Bearer recovered-${authCalls}`,
    );
    return Response.json(samplePayload("165"));
  };
  const adapter7Recover = createAnaAdapter({
    identifier: "user-id",
    password: "user-pass",
    fetcher: recoveryFetcher,
    now,
    sessionStore: flakyStore,
    reauthOn401: true,
  });
  const recoveredPayload = (await adapter7Recover()) as { items: Array<{ Cota_Adotada: string }> };
  assert.equal(recoveredPayload.items[0].Cota_Adotada, "165");
  assert.equal(authCalls, authCallsBefore401 + 1);
  assert.equal(dataCalls, dataCallsBefore401 + 2);

  // 2nd consecutive 401 fails closed without loop
  forceData401 = true;
  const authBeforeDouble401 = authCalls;
  await assert.rejects(adapter5(), /ANA unauthorized/);
  assert.equal(authCalls, authBeforeDouble401 + 1); // at most 1 re-auth retry
  assert.equal(savedSession, null);
  forceData401 = false;

  // Scenario 9: Concurrent cold callers coalesce to 1 OAuth call and 1 save(session)
  let concurrentAuthCalls = 0;
  let concurrentSaveCalls = 0;
  let concurrentDataCalls = 0;
  let storedConcurrent: AnaSession | null = null;
  let releaseAuth: () => void = () => {};
  const authGate = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });

  const concurrentStore: AnaSessionStore = {
    async load() {
      return storedConcurrent;
    },
    async ensureWritable() {},
    async save(session) {
      concurrentSaveCalls += 1;
      storedConcurrent = session;
    },
    async clear() {
      storedConcurrent = null;
    },
  };

  const concurrentAdapter = createAnaAdapter({
    identifier: "user-id",
    password: "user-pass",
    sessionStore: concurrentStore,
    now,
    fetcher: async (input) => {
      const url = String(input);
      if (url.includes("/OAUth/v1")) {
        concurrentAuthCalls += 1;
        await authGate;
        return Response.json({
          status: "OK",
          code: 200,
          items: { tokenautenticacao: "single-flight-tok" },
        });
      }
      concurrentDataCalls += 1;
      return Response.json(samplePayload("175"));
    },
  });

  const parallel = Promise.all(
    Array.from({ length: 6 }, () => concurrentAdapter()),
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(concurrentAuthCalls, 1);
  releaseAuth();
  const results = await parallel;
  assert.equal(results.length, 6);
  assert.equal(concurrentAuthCalls, 1);
  assert.equal(concurrentSaveCalls, 1);
  assert.equal(concurrentDataCalls, 6);
});

test("ANA adapter supports 403 fail-closed, 429/5xx bounded backoff, Detalhada/2023-01-08, and secret redaction", async () => {
  const sleeps: number[] = [];

  // 403 fail closed immediately (0 retries)
  let calls403 = 0;
  const adapter403 = createAnaAdapter({
    identifier: "12345678901",
    password: "super-secret-password",
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetcher: async (input) => {
      calls403 += 1;
      if (String(input).includes("/OAUth/v1")) {
        return Response.json({
          code: 200,
          items: { tokenautenticacao: "tok-403-secret" },
        });
      }
      return new Response("Forbidden", { status: 403 });
    },
  });
  await assert.rejects(adapter403(), /ANA forbidden/);
  assert.equal(calls403, 2); // 1 auth + 1 series (no retry on 403)
  assert.equal(sleeps.length, 0);

  // 429 respecting the full Retry-After + 503 backoff with maxRetries = 2
  let seriesAttempts = 0;
  const backoffSleeps: number[] = [];
  const adapterBackoff = createAnaAdapter({
    identifier: "12345678901",
    password: "super-secret-password",
    maxRetries: 2,
    retryBaseMs: 500,
    retryMaxMs: 4000,
    retryAfterCapMs: 5000,
    random: () => 0,
    sleep: async (ms) => {
      backoffSleeps.push(ms);
    },
    fetcher: async (input) => {
      if (String(input).includes("/OAUth/v1")) {
        return Response.json({
          code: 200,
          items: { tokenautenticacao: "tok-retry" },
        });
      }
      seriesAttempts += 1;
      if (seriesAttempts === 1) {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "retry-after": "5" },
        });
      }
      if (seriesAttempts === 2) {
        return new Response("Service Unavailable", { status: 503 });
      }
      return Response.json(samplePayload("188.5"));
    },
  });
  const okPayload = (await adapterBackoff()) as { items: unknown[] };
  assert.equal(okPayload.items.length, 1);
  assert.equal(seriesAttempts, 3); // 1 initial + 2 retries
  assert.deepEqual(backoffSleeps, [5000, 1000]);

  // Detalhada endpoint + historical 2023-01-08 searchDate + DIAS_7 range
  let capturedUrl: URL | undefined;
  const getCapturedUrl = (): URL | undefined => capturedUrl;
  const detalhadaAdapter = createAnaAdapter({
    identifier: "my-id",
    password: "my-pw",
    endpointKind: "detalhada",
    stationId: "58790002",
    searchDate: "2023-01-08",
    range: "DIAS_7",
    fetcher: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/OAUth/v1")) {
        return Response.json({
          code: 200,
          items: { tokenautenticacao: "tok-detalhada" },
        });
      }
      capturedUrl = url;
      return Response.json(samplePayload("428"));
    },
  });
  const res = await detalhadaAdapter.fetchWithMetadata();
  const recordedUrl = getCapturedUrl();
  assert.ok(recordedUrl);
  assert.match(
    recordedUrl.pathname,
    /\/HidroinfoanaSerieTelemetricaDetalhada\/v1$/,
  );
  assert.equal(
    recordedUrl.searchParams.get("Data de Busca (yyyy-MM-dd)"),
    "2023-01-08",
  );
  assert.equal(
    recordedUrl.searchParams.get("Range Intervalo de busca"),
    "DIAS_7",
  );
  assert.equal(res.metadata.endpointKind, "detalhada");
  assert.equal(res.metadata.searchDate, "2023-01-08");

  assert.throws(
    () =>
      createAnaAdapter({
        identifier: "a",
        password: "b",
        searchDate: "2023-02-30",
      }),
    /searchDate invalid/,
  );

  // Secret redaction
  const redacted = redactAnaSecrets(
    'Identificador=12345678901 Senha=my-pw Authorization="Bearer secret123" tokenautenticacao=abc.def CPF 123.456.789-01',
    ["my-pw"],
  );
  assert.equal(redacted.includes("12345678901"), false);
  assert.equal(redacted.includes("my-pw"), false);
  assert.equal(redacted.includes("secret123"), false);
  assert.equal(redacted.includes("abc.def"), false);
  assert.equal(redacted.includes("123.456.789-01"), false);
});

test("Local sealed store supports ephemeral key fallback, rejects short secret, and SQLite archive enforces 96/day budget", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-local-archive-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  assert.throws(
    () => createLocalSealedSessionStore(dir, { secret: "too-short" }),
    /too short/,
  );

  // Ephemeral 0600 key file fallback
  const ephStore = createLocalSealedSessionStore(dir, {
    now: () => BASE_TIME,
  });
  await ephStore.ensureWritable?.();
  await ephStore.save({
    token: "ephemeral-secret-token",
    expiresAt: BASE_TIME + 3_600_000,
  });
  const loaded = await ephStore.load();
  assert.equal(loaded?.token, "ephemeral-secret-token");

  // Tamper check
  const sealedPath = join(dir, "ana-session.sealed.json");
  const sealedJson = JSON.parse(await readFile(sealedPath, "utf8")) as {
    ciphertext: string;
  };
  sealedJson.ciphertext = "AAAA";
  await writeFile(sealedPath, JSON.stringify(sealedJson));
  assert.equal(await ephStore.load(), null);

  // SQLite archive upsert, query window, and 96/day cap
  const archive = openLocalArchive(dir);
  const snap = createAnaSyntheticSnapshot(new Date(BASE_TIME), {
    cadenceMs: 900_000,
  });
  const inserted = archive.upsertSnapshotObservations(snap, "sha-test-1");
  assert.equal(inserted, 96);

  const queried = archive.queryStageWindow({
    stationId: ANA_STATION_ID,
    fromIso: new Date(BASE_TIME - 48 * 3600_000).toISOString(),
    toIso: new Date(BASE_TIME).toISOString(),
    classification: "synthetic",
  });
  assert.ok(queried);
  assert.equal(queried.snapshot.rows.length, 96);

  for (let i = 0; i < ANA_MAX_DAILY_QUERIES; i += 1) {
    const res = archive.incrementDailyQueryCount("2026-06-01", ANA_STATION_ID);
    assert.equal(res.allowed, true);
  }
  const blocked = archive.incrementDailyQueryCount("2026-06-01", ANA_STATION_ID);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.count, ANA_MAX_DAILY_QUERIES);
  archive.close();

  const status = readLocalArchiveStatus(dir, "2026-06-01", ANA_STATION_ID);
  assert.equal(status.dailyQueryCount, 96);
  assert.equal(status.dailyQueryCap, 96);
  assert.equal(status.totalStoredObservations, 96);
});

test("Cadence-aware stale threshold preserves 10m default and uses 35m for 15m collector", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-cadence-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const snapPath = join(dir, "atual.json");
  const location = { path: snapPath, classification: "observed" as const };

  assert.equal(computeAnaStaleConsultationMs(null), 2 * ANA_POLL_MS);
  assert.equal(
    computeAnaStaleConsultationMs({ cadenceMs: 900_000 }),
    2 * 900_000 + 5 * 60_000,
  );

  const snapshot15m: AnaSnapshot = {
    classification: "observed",
    stationId: ANA_STATION_ID,
    sourceOffset: ANA_UNCONFIRMED_OFFSET,
    retrievedAt: new Date(BASE_TIME).toISOString(),
    cadenceMs: 900_000,
    endpointKind: "adotada",
    rows: [
      {
        measuredAt: "2026-06-01T12:00:00.000",
        updatedAt: null,
        stageM: 1.5,
      },
    ],
  };
  await writeFile(snapPath, JSON.stringify(snapshot15m));

  // At +20m: > 10m default, < 35m cadence-aware threshold -> still fresh!
  const at20m = await readAnaSnapshot(location, () => BASE_TIME + 20 * 60_000);
  assert.equal(at20m.status, "fresh");
  assert.equal(at20m.snapshot?.cadenceMs, 900_000);

  // At +35m -> stale!
  const at35m = await readAnaSnapshot(location, () => BASE_TIME + 35 * 60_000);
  assert.equal(at35m.status, "stale");

  // Stale-PID lock recovery: write a lock with a definitively dead PID
  const deadLockPath = `${snapPath}.lock`;
  await writeFile(
    deadLockPath,
    JSON.stringify({ pid: 999999999, startedAt: new Date(BASE_TIME).toISOString() }),
  );
  const updater = createAnaUpdater({
    path: snapPath,
    classification: "observed",
    cadenceMs: 900_000,
    now: () => BASE_TIME + 20 * 60_000,
    collect: async () => ({
      ...snapshot15m,
      retrievedAt: new Date(BASE_TIME + 20 * 60_000).toISOString(),
    }),
  });
  assert.equal(await updater.refresh(), "saved");
});

test("Local collector CLI preserves snapshot dir purity and supports --run-once, 96/day cap, and Windows-safe --start/--status/--stop", async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), "ana-cli-"));
  t.after(async () => rm(rootDir, { recursive: true, force: true }));

  const snapshotDir = join(rootDir, "snapshots");
  const localDataDir = join(rootDir, "local-data");
  const snapshotPath = join(snapshotDir, "atual.json");
  await (await import("node:fs/promises")).mkdir(snapshotDir, { recursive: true });

  // 1. --run-once with localDataDir keeps snapshotDir strictly [atual.json]
  const envRunOnce = {
    ...process.env,
    FLOODSIM_ANA_MODE: "synthetic",
    FLOODSIM_ANA_SYNTHETIC_SNAPSHOT: snapshotPath,
    FLOODSIM_LOCAL_DATA_DIR: localDataDir,
  };
  const exitCode = await runCollectorCli(["--synthetic", "--run-once"], envRunOnce);
  assert.equal(exitCode, 0);
  assert.deepEqual(await readdir(dirname(snapshotPath)), [basename(snapshotPath)]);
  const dataFiles = await readdir(localDataDir);
  assert.ok(dataFiles.includes("collector_archive.sqlite"));

  // 2. Observed mode blocks SQLite (no automatic retention) before upstream access
  const obsSharedPath = join(rootDir, "obs-shared.sqlite");
  const obsSharedStore = createSqliteAnaSharedStore({ path: obsSharedPath, now: () => BASE_TIME });
  const today = new Date(BASE_TIME).toISOString().slice(0, 10);
  for (let i = 0; i < ANA_MAX_DAILY_QUERIES; i += 1) {
    await obsSharedStore.reserveDataQuery(today, ANA_MAX_DAILY_QUERIES, "observed");
  }
  obsSharedStore.close?.();

  let upstreamCalled = 0;
  await assert.rejects(runCollectorCli(
    ["--observed", "--run-once"],
    {
      ...process.env,
      FLOODSIM_ANA_MODE: "observed",
      FLOODSIM_ANA_SHARED_STORE_PATH: obsSharedPath,
      FLOODSIM_ANA_PILOT_APPROVED: "true",
      FLOODSIM_ANA_SOURCE_OFFSET: "Z",
      FLOODSIM_ENABLE_ANA_UPDATER: "true",
      FLOODSIM_ANA_IDENTIFIER: "id",
      FLOODSIM_ANA_PASSWORD: "pw",
    },
    {
      now: () => BASE_TIME,
      fetcher: async () => {
        upstreamCalled += 1;
        return Response.json(samplePayload());
      },
    },
  ), /PostgreSQL/);
  assert.equal(upstreamCalled, 0);

  // 3. Real child process --start, --status, and Windows-safe --stop sentinel
  const daemonSnap = join(snapshotDir, "daemon.json");
  const daemonData = join(rootDir, "daemon-data");
  const childEnv = {
    ...process.env,
    FLOODSIM_ANA_MODE: "synthetic",
    FLOODSIM_ANA_SYNTHETIC_SNAPSHOT: daemonSnap,
    FLOODSIM_LOCAL_DATA_DIR: daemonData,
  };

  const child = spawn(
    process.execPath,
    [
      "scripts/run-ana-snapshot.ts",
      "--synthetic",
      "--start",
      "--cadence-ms",
      "30000",
    ],
    {
      cwd: process.cwd(),
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  // Wait until collector.pid exists and first snapshot is written
  const pidPath = join(daemonData, "collector.pid");
  const deadline = Date.now() + 10_000;
  let started = false;
  while (Date.now() < deadline) {
    try {
      await readFile(pidPath, "utf8");
      await readFile(daemonSnap, "utf8");
      started = true;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  assert.equal(started, true, "Daemon collector did not write pid + snapshot in time");

  const statusExit = await runCollectorCli(["--status"], childEnv);
  assert.equal(statusExit, 0);

  const stopExit = await runCollectorCli(
    ["--stop", "--stop-timeout-ms", "4000"],
    childEnv,
  );
  assert.equal(stopExit, 0);

  const childExitCode = await new Promise<number | null>((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once("exit", (code) => resolve(code));
  });
  assert.equal(childExitCode, 0);

  // Snapshot directory remains pure; pid and stop files are cleaned up
  assert.deepEqual(
    (await readdir(snapshotDir)).filter((f) => f.startsWith("daemon.json")),
    ["daemon.json"],
  );
  const remainingDataFiles = await readdir(daemonData);
  assert.equal(remainingDataFiles.includes("collector.pid"), false);
  assert.equal(remainingDataFiles.includes("collector.stop"), false);
  assert.equal(remainingDataFiles.includes("collector_archive.sqlite"), true);
});

test("Collector CLI detalhada pipeline extracts Cota_Sensor/Nivel, rejects conflicting_rainfall, and fails closed on unmapped schema", async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), "ana-detalhada-cli-"));
  t.after(async () => rm(rootDir, { recursive: true, force: true }));

  const snapshotPath = join(rootDir, "atual.json");
  const localDataDir = join(rootDir, "local-data");
  let tick = BASE_TIME;
  const now = () => tick;

  const makeFetcher = (items: unknown[]): typeof fetch => {
    return async (input) => {
      const url = String(input);
      if (url.includes("/OAUth/v1")) {
        return Response.json({
          status: "OK",
          code: 200,
          items: { tokenautenticacao: "tok-detalhada-cli" },
        });
      }
      assert.match(url, /HidroinfoanaSerieTelemetricaDetalhada\/v1/);
      return Response.json({
        status: "OK",
        code: 200,
        items,
      });
    };
  };

  const baseEnv = {
    ...process.env,
    FLOODSIM_ANA_MODE: "observed",
    FLOODSIM_ANA_OBSERVED_SNAPSHOT: snapshotPath,
    FLOODSIM_LOCAL_DATA_DIR: localDataDir,
    FLOODSIM_ENABLE_ANA_UPDATER: "true",
    FLOODSIM_ANA_IDENTIFIER: "id",
    FLOODSIM_ANA_PASSWORD: "pw",
  };

  // 1-3. Observed --endpoint detalhada is explicitly blocked in shared-coordination composition before any fetch
  let detalhadaFetcherCalls = 0;
  const detalhadaSharedPath = join(rootDir, "detalhada-shared.sqlite");
  await assert.rejects(
    runCollectorCli(
      ["--observed", "--run-once", "--endpoint", "detalhada"],
      {
        ...baseEnv,
        FLOODSIM_ANA_SHARED_STORE_PATH: detalhadaSharedPath,
        FLOODSIM_ANA_SOURCE_OFFSET: "Z",
      },
      {
        now,
        fetcher: async () => {
          detalhadaFetcherCalls += 1;
          return Response.json({ status: "OK", code: 200, items: [] });
        },
      },
    ),
    /detalhada.*bloqueado/,
  );
  assert.equal(detalhadaFetcherCalls, 0);

  // 3b. Preserve detalhada normalization coverage (Cota_Sensor, Nivel, unmapped schema)
  const normNow = new Date(Date.parse("2026-06-01T15:50:00.000Z"));
  const normSensor = normalizeAnaSeries(
    {
      status: "OK",
      code: 200,
      items: [
        {
          codigoestacao: ANA_STATION_ID,
          Data_Hora_Medicao: "2026-06-01 12:00:00.0",
          Data_Atualizacao: "2026-06-01 12:05:00.0",
          Cota_Sensor: "245.5",
          Cota_Status: "0",
        },
      ],
    },
    normNow,
    "-03:00",
    "observed",
    { endpointKind: "detalhada" },
  );
  assert.equal(normSensor.rows[0].rawStageCm, 245.5);
  assert.equal(normSensor.rows[0].stageM, 2.455);

  const normNivel = normalizeAnaSeries(
    {
      status: "OK",
      code: 200,
      items: [
        {
          codigoestacao: ANA_STATION_ID,
          Data_Hora_Medicao: "2026-06-01 12:20:00.0",
          Data_Atualizacao: "2026-06-01 12:25:00.0",
          Nivel: "251",
          Nivel_Status: "0",
        },
      ],
    },
    normNow,
    "-03:00",
    "observed",
    { endpointKind: "detalhada" },
  );
  assert.equal(normNivel.rows[0].rawStageCm, 251);
  assert.equal(normNivel.rows[0].stageM, 2.51);

  assert.throws(
    () =>
      normalizeAnaSeries(
        {
          status: "OK",
          code: 200,
          items: [
            {
              codigoestacao: ANA_STATION_ID,
              Data_Hora_Medicao: "2026-06-01 12:40:00.0",
              Data_Atualizacao: "2026-06-01 12:45:00.0",
              CampoDesconhecido: "300",
            },
          ],
        },
        normNow,
        "-03:00",
        "observed",
        { endpointKind: "detalhada" },
      ),
    /ANA detailed contract invalid/,
  );

  // 4. normalizeAnaSeries Detalhada Chuva_Adotada valid vs conflicting_rainfall rejection
  const validRain = normalizeAnaSeries(
    {
      status: "OK",
      code: 200,
      items: [
        {
          codigoestacao: ANA_STATION_ID,
          Data_Hora_Medicao: "2026-06-01 12:00:00.0",
          Data_Atualizacao: "2026-06-01 12:05:00.0",
          Cota_Sensor: "200",
          Cota_Status: "0",
          Chuva_Adotada: "12.4",
          Chuva_Adotada_Status: "0",
          Chuva_Janela_Minutos: 60,
          Chuva_Cobertura_Conhecida: true,
        },
      ],
    },
    new Date(BASE_TIME),
    "-03:00",
    "observed",
    { endpointKind: "detalhada", stationId: ANA_STATION_ID },
  );
  assert.equal(validRain.rainfall?.rainMm, 12.4);
  assert.equal(validRain.rainfall?.coverageKnown, true);

  const rejectedRain = normalizeAnaSeries(
    {
      status: "OK",
      code: 200,
      items: [
        {
          codigoestacao: ANA_STATION_ID,
          Data_Hora_Medicao: "2026-06-01 12:00:00.0",
          Data_Atualizacao: "2026-06-01 12:05:00.0",
          Cota_Sensor: "200",
          Cota_Status: "0",
          Chuva_Adotada: "12.4",
          Chuva_Adotada_Status: "0",
          Chuva_Janela_Minutos: 60,
          Chuva_Cobertura_Conhecida: true,
          Chuva_Qualidade: "conflicting_rainfall",
        },
      ],
    },
    new Date(BASE_TIME),
    "-03:00",
    "observed",
    { endpointKind: "detalhada", stationId: ANA_STATION_ID },
  );
  assert.equal(rejectedRain.rainfall?.rainMm, null);
  assert.ok(rejectedRain.rainfall?.qualityFlags?.includes("conflicting_rainfall"));
});

test("queryLocalArchiveWindow attaches cadenceMs and deterministic dominant metadata so 7d treats 20m snapshot as fresh, and empty 6h/12h sub-window returns 503 no_measurements", async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), "ana-archive-cadence-"));
  t.after(async () => rm(rootDir, { recursive: true, force: true }));

  const archiveDir = join(rootDir, "archive");
  const retrievedIso = new Date(BASE_TIME).toISOString();
  const archive = openLocalArchive(archiveDir);

  // Older retrieved_at with unconfirmed offset & higher measuredAt string so SQL row order puts it first
  archive.upsertSnapshotObservations(
    {
      classification: "synthetic",
      stationId: ANA_STATION_ID,
      sourceOffset: ANA_UNCONFIRMED_OFFSET,
      retrievedAt: new Date(BASE_TIME - 3_600_000).toISOString(),
      rows: [
        {
          measuredAt: "2026-06-01T19:00:00.000",
          updatedAt: null,
          stageM: 1.4,
        },
      ],
    },
    "sha-old-unconfirmed",
  );

  // Newer retrieved_at with confirmed -03:00 offset (20 min before query time)
  archive.upsertSnapshotObservations(
    {
      classification: "synthetic",
      stationId: ANA_STATION_ID,
      sourceOffset: "-03:00",
      retrievedAt: retrievedIso,
      rows: [
        {
          measuredAt: new Date(BASE_TIME - 5 * 60_000).toISOString(),
          updatedAt: retrievedIso,
          stageM: 1.65,
        },
      ],
    },
    "sha-new-confirmed",
  );
  archive.close();

  const queried = queryLocalArchiveWindow(archiveDir, {
    stationId: ANA_STATION_ID,
    fromIso: new Date(BASE_TIME - 7 * 86_400_000).toISOString(),
    toIso: new Date(BASE_TIME + 86_400_000).toISOString(),
    classification: "synthetic",
  });
  assert.ok(queried);
  assert.equal(queried.snapshot.cadenceMs, ANA_LOCAL_CADENCE_MS);
  assert.equal(queried.snapshot.sourceOffset, "-03:00");
  assert.equal(queried.snapshot.retrievedAt, retrievedIso);
  assert.equal(queried.snapshot.rows.length, 1);
  assert.equal(queried.snapshot.rows[0].stageM, 1.65);

  const forbidden = await handleHydroObservationsRequest(
    new URLSearchParams(`provider=ana&station=${ANA_STATION_ID}&range=7d`),
    { FLOODSIM_ANA_MODE: "observed", FLOODSIM_ANA_PILOT_APPROVED: "true", FLOODSIM_LOCAL_DATA_DIR: archiveDir },
    () => BASE_TIME + 20 * 60_000,
  );
  assert.equal(forbidden.status, 403);
  // At +20m: > 10m default threshold, < 35m cadence-aware threshold -> range=7d must return fresh!
  const res7d = await handleHydroObservationsRequest(
    new URLSearchParams(`provider=ana&station=${ANA_STATION_ID}&range=7d`),
    {
      FLOODSIM_ANA_MODE: "synthetic",
      FLOODSIM_LOCAL_DATA_DIR: archiveDir,
    },
    () => BASE_TIME + 20 * 60_000,
  );
  assert.equal(res7d.status, 200);
  const body7d = res7d.body as {
    status: string;
    observationState: string;
    snapshot: AnaSnapshot;
  };
  assert.equal(body7d.status, "fresh");
  assert.equal(body7d.observationState, "recent_measurement");
  assert.equal(body7d.snapshot.cadenceMs, ANA_LOCAL_CADENCE_MS);

  // Empty 6h sub-window (e.g. only measurements > 6h ago) -> 503 unavailable + no_measurements
  const snapPath = join(rootDir, "atual.json");
  const prevSnapEnv = process.env.FLOODSIM_ANA_SYNTHETIC_SNAPSHOT;
  const prevModeEnv = process.env.FLOODSIM_ANA_MODE;
  t.after(() => {
    if (prevSnapEnv === undefined) {
      delete process.env.FLOODSIM_ANA_SYNTHETIC_SNAPSHOT;
    } else {
      process.env.FLOODSIM_ANA_SYNTHETIC_SNAPSHOT = prevSnapEnv;
    }
    if (prevModeEnv === undefined) {
      delete process.env.FLOODSIM_ANA_MODE;
    } else {
      process.env.FLOODSIM_ANA_MODE = prevModeEnv;
    }
  });

  const oldSnapshot: AnaSnapshot = {
    classification: "synthetic",
    stationId: ANA_STATION_ID,
    sourceOffset: "-03:00",
    retrievedAt: new Date(BASE_TIME).toISOString(),
    rows: [
      {
        measuredAt: new Date(BASE_TIME - 8 * 3600_000).toISOString(),
        updatedAt: new Date(BASE_TIME).toISOString(),
        stageM: 1.5,
      },
    ],
  };
  await writeFile(snapPath, JSON.stringify(oldSnapshot));
  process.env.FLOODSIM_ANA_MODE = "synthetic";
  process.env.FLOODSIM_ANA_SYNTHETIC_SNAPSHOT = snapPath;

  const res6h = await handleHydroObservationsRequest(
    new URLSearchParams(`provider=ana&station=${ANA_STATION_ID}&range=6h`),
    {
      FLOODSIM_ANA_MODE: "synthetic",
      FLOODSIM_ANA_SYNTHETIC_SNAPSHOT: snapPath,
    },
    () => BASE_TIME,
  );
  assert.equal(res6h.status, 503);
  assert.equal(res6h.headers["Cache-Control"], "no-store");
  const body6h = res6h.body as { status: string; observationState: string };
  assert.equal(body6h.status, "unavailable");
  assert.equal(body6h.observationState, "no_measurements");
});
