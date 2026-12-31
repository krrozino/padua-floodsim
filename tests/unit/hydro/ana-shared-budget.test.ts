import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { ANA_STALE_MS, ANA_WINDOW_MS } from "../../../lib/hydro/anaContract.ts";
import {
  ANA_POSTGRES_SCHEMA_SQL,
  createPostgresAnaSharedStore,
  ensureAnaPostgresSchema,
  resolveAnaSharedPostgresConfig,
  type PgClientConnection,
  type PgPoolOrClient,
  type PgQueryResult,
} from "../../../lib/hydro/anaPostgresStore.ts";
import {
  AnaBudgetExhaustedError,
  AnaLeaseLostError,
  AnaSharedStoreUnavailableError,
  resolveAnaDailyQueryCap,
} from "../../../lib/hydro/anaScheduleCoordinator.ts";
import { runAnaSharedCollection } from "../../../lib/hydro/anaSharedCollector.ts";
import { createSqliteAnaSharedStore } from "../../../lib/hydro/anaSharedStore.ts";
import { readAnaSnapshot } from "../../../lib/hydro/anaSnapshot.ts";
import { normalizeAnaSeries } from "../../../lib/hydro/anaSeries.ts";
import { runCollectorCli } from "../../../scripts/run-ana-snapshot.ts";

const BASE_TIME = Date.parse("2026-06-01T15:06:00.000Z");

function series(items: unknown[]) {
  return { status: "OK", code: 200, items };
}

function reading(minute: string, cota: string | null, updatedMinute = minute, status = "0") {
  return {
    codigoestacao: "58790002",
    Data_Hora_Medicao: `2026-06-01 12:${minute}:00.0`,
    Data_Atualizacao: `2026-06-01 12:${updatedMinute}:00.0`,
    Cota_Adotada: cota,
    Cota_Adotada_Status: status,
  };
}

function runNode(
  scriptPath: string,
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const env: Record<string, string | undefined> = { ...process.env, ...envOverrides };
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
    }
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: resolve(process.cwd()),
      env: env as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => {
      resolvePromise({ code: code ?? -1, stdout, stderr });
    });
  });
}

test("CLI run-ana-snapshot fails closed in observed mode without store and works in shared mode with fixture", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-cli-shared-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "cli-shared.sqlite");
  const fixturePath = join(dir, "fixture.json");
  const legacyPath = join(dir, "legacy.json");
  const cliPath = resolve(process.cwd(), "scripts/run-ana-snapshot.ts");

  const nowLocal = new Date(Date.now() - 3 * 60 * 60_000 - 60_000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ") + ".0";
  await writeFile(
    fixturePath,
    JSON.stringify({
      status: "OK",
      code: 200,
      items: [
        {
          codigoestacao: "58790002",
          Data_Hora_Medicao: nowLocal,
          Data_Atualizacao: nowLocal,
          Cota_Adotada: "215",
          Cota_Adotada_Status: "0",
        },
      ],
    }),
    "utf8",
  );

  // 1. Observed mode without FLOODSIM_ANA_SHARED_STORE_PATH fails closed
  const observedNoStore = await runNode(cliPath, ["--observed", "--once"], {
    FLOODSIM_ANA_SHARED_STORE_PATH: undefined,
    FLOODSIM_ENABLE_ANA_UPDATER: "true",
    FLOODSIM_ANA_SOURCE_OFFSET: "Z",
    FLOODSIM_ANA_IDENTIFIER: "id",
    FLOODSIM_ANA_PASSWORD: "pw",
  });
  assert.notEqual(observedNoStore.code, 0);
  assert.match(observedNoStore.stderr, /FLOODSIM_ANA_SHARED_STORE_PATH/);

  // 2. Shared synthetic mode with fixture + cap saves atomically and 2nd run hits cadence
  const run1 = await runNode(cliPath, ["--synthetic", "--once"], {
    FLOODSIM_ANA_SHARED_STORE_PATH: dbPath,
    FLOODSIM_ANA_SYNTHETIC_FIXTURE: fixturePath,
    FLOODSIM_ANA_DAILY_QUERY_CAP: "2",
  });
  assert.equal(run1.code, 0, run1.stderr);
  assert.match(run1.stdout, /Snapshot ANA \(synthetic\): saved/);

  const run2 = await runNode(cliPath, ["--synthetic", "--once"], {
    FLOODSIM_ANA_SHARED_STORE_PATH: dbPath,
    FLOODSIM_ANA_SYNTHETIC_FIXTURE: fixturePath,
    FLOODSIM_ANA_DAILY_QUERY_CAP: "2",
  });
  assert.equal(run2.code, 0, run2.stderr);
  assert.match(run2.stdout, /Snapshot ANA \(synthetic\): skipped_cadence/);

  const store = createSqliteAnaSharedStore({ path: dbPath });
  try {
    const utcDate = new Date().toISOString().slice(0, 10);
    assert.equal((await store.getStatus(utcDate, 2, "synthetic")).dailyQueryCount, 1);
    assert.equal((await store.getStatus(utcDate, 2, "observed")).dailyQueryCount, 0);
    const readBack = await store.readLatestSnapshot("synthetic");
    assert.equal(readBack.status, "fresh");
    assert.equal(readBack.snapshot?.rows[0].stageM, 2.15);
  } finally {
    store.close?.();
  }

  // 3. Explicit legacy synthetic path preserved
  const legacyRun = await runNode(cliPath, ["--synthetic", "--once"], {
    FLOODSIM_ANA_SHARED_STORE_PATH: undefined,
    FLOODSIM_ANA_MODE: "synthetic",
    FLOODSIM_ANA_SYNTHETIC_SNAPSHOT: legacyPath,
  });
  assert.equal(legacyRun.code, 0, legacyRun.stderr);
  assert.match(legacyRun.stdout, /Snapshot ANA \(synthetic\): saved/);
});

test("two concurrent OS processes with distinct executionIds enforce atomic channel lease, budget, crash recovery and fencing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-lease-2proc-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "lease.sqlite");
  const workerPath = join(dir, "lease-worker.mjs");
  const collectorUrl = new URL("../../../lib/hydro/anaSharedCollector.ts", import.meta.url).href;
  const storeUrl = new URL("../../../lib/hydro/anaSharedStore.ts", import.meta.url).href;
  const seriesUrl = new URL("../../../lib/hydro/anaSeries.ts", import.meta.url).href;

  const workerCode = `
    import { runAnaSharedCollection } from ${JSON.stringify(collectorUrl)};
    import { createSqliteAnaSharedStore } from ${JSON.stringify(storeUrl)};
    import { normalizeAnaSeries } from ${JSON.stringify(seriesUrl)};

    const [dbPath, execId] = process.argv.slice(2);
    const baseMs = ${BASE_TIME};
    const store = createSqliteAnaSharedStore({ path: dbPath, now: () => baseMs });
    try {
      const res = await runAnaSharedCollection({
        executionId: execId,
        classification: "synthetic",
        store,
        dailyQueryCap: 5,
        officialCadenceMs: 60_000,
        leaseTtlMs: 30_000,
        now: () => baseMs,
        collectSnapshot: async () => {
          await new Promise((r) => setTimeout(r, 80));
          return normalizeAnaSeries({
            status: "OK",
            code: 200,
            items: [{
              codigoestacao: "58790002",
              Data_Hora_Medicao: "2026-06-01 12:05:00.0",
              Data_Atualizacao: "2026-06-01 12:05:00.0",
              Cota_Adotada: execId === "exec-a" ? "160" : "170",
              Cota_Adotada_Status: "0",
            }],
          }, new Date(baseMs), "-03:00", "synthetic");
        },
      });
      console.log(JSON.stringify(res));
    } finally {
      store.close?.();
    }
  `;
  await writeFile(workerPath, workerCode, "utf8");

  // Two processes with DIFFERENT executionIds race for the same channel/station
  const [r1, r2] = await Promise.all([
    runNode(workerPath, [dbPath, "exec-a"]),
    runNode(workerPath, [dbPath, "exec-b"]),
  ]);
  assert.equal(r1.code, 0, r1.stderr);
  assert.equal(r2.code, 0, r2.stderr);
  const statuses = [JSON.parse(r1.stdout).status, JSON.parse(r2.stdout).status].sort();
  assert.equal(statuses.filter((s) => s === "saved").length, 1);
  assert.equal(statuses.filter((s) => s === "skipped_lease" || s === "skipped_cadence").length, 1);

  // Crash recovery, lease expiry, stale-owner fencing, and budget preservation on failure
  let clock = BASE_TIME + 120_000;
  const store = createSqliteAnaSharedStore({ path: dbPath, now: () => clock });
  try {
    assert.equal((await store.getStatus("2026-06-01", 5, "synthetic")).dailyQueryCount, 1);

    // Owner 1 acquires lease and "crashes" (does not release)
    const acq1 = await store.acquireLease({
      channelKey: "synthetic:58790002",
      executionId: "crashed-owner",
      ttlMs: 1000,
      cadenceMs: 0,
    });
    assert.deepEqual(acq1, { acquired: true });

    // Before expiry, another owner is blocked
    clock += 500;
    const acqBlocked = await store.acquireLease({
      channelKey: "synthetic:58790002",
      executionId: "new-owner",
      ttlMs: 5000,
      cadenceMs: 0,
    });
    assert.deepEqual(acqBlocked, { acquired: false, reason: "lease_held", owner: "crashed-owner" });

    // After expiry, new owner takes over
    clock += 1000;
    const acq2 = await store.acquireLease({
      channelKey: "synthetic:58790002",
      executionId: "new-owner",
      ttlMs: 5000,
      cadenceMs: 0,
    });
    assert.deepEqual(acq2, { acquired: true });

    // Stale previous owner is rejected on BOTH saveSnapshot and releaseLease
    const staleSnap = normalizeAnaSeries(series([reading("05", "999")]), new Date(clock), "-03:00", "synthetic");
    await assert.rejects(
      store.saveSnapshot(staleSnap, { channelKey: "synthetic:58790002", executionId: "crashed-owner" }),
      AnaLeaseLostError,
    );
    await assert.rejects(
      store.releaseLease({ channelKey: "synthetic:58790002", executionId: "crashed-owner", outcome: "ok" }),
      AnaLeaseLostError,
    );

    // New owner saves and releases cleanly
    const validSnap = normalizeAnaSeries(series([reading("05", "185")]), new Date(clock), "-03:00", "synthetic");
    await store.saveSnapshot(validSnap, { channelKey: "synthetic:58790002", executionId: "new-owner" });
    await store.releaseLease({ channelKey: "synthetic:58790002", executionId: "new-owner", outcome: "ok" });

    // Failure after budget reservation preserves already-reserved budget without duplicating
    clock += 60_000;
    await assert.rejects(
      runAnaSharedCollection({
        executionId: "fail-after-reserve",
        classification: "synthetic",
        store,
        dailyQueryCap: 5,
        officialCadenceMs: 0,
        now: () => clock,
        collectSnapshot: async () => {
          throw new Error("upstream 500");
        },
      }),
      /upstream 500/,
    );
    assert.equal((await store.getStatus("2026-06-01", 5, "synthetic")).dailyQueryCount, 2);
    // Observed namespace remains completely isolated
    assert.equal((await store.getStatus("2026-06-01", 5, "observed")).dailyQueryCount, 0);
  } finally {
    store.close?.();
  }
});

test("PostgreSQL store uses pinned connection transactions and rolls back on intermediate failure", async () => {
  assert.match(ANA_POSTGRES_SCHEMA_SQL, /CREATE TABLE IF NOT EXISTS ana_leases/);

  type SnapshotState = {
    budget: Map<string, number>;
    leases: Map<string, { owner_execution_id: string; expires_at_utc: string; last_success_at_utc: string | null }>;
    observations: Map<string, {
      measured_at_utc: string;
      updated_at_utc: string | null;
      stage_m: number | null;
      source_offset: string;
      classification: string;
      retrieved_at_utc: string;
    }>;
    meta: Map<string, string>;
  };

  let committed: SnapshotState = {
    budget: new Map(),
    leases: new Map(),
    observations: new Map(),
    meta: new Map(),
  };
  let working: SnapshotState | null = null;
  let releasedCount = 0;
  let failOnMetaWrite = false;
  const txLog: string[] = [];

  const pinnedConn: PgClientConnection = {
    async query<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<PgQueryResult<T>> {
      const trimmed = text.trim();
      if (trimmed === "BEGIN") {
        txLog.push("BEGIN");
        working = {
          budget: new Map(committed.budget),
          leases: new Map([...committed.leases.entries()].map(([k, v]) => [k, { ...v }])),
          observations: new Map([...committed.observations.entries()].map(([k, v]) => [k, { ...v }])),
          meta: new Map(committed.meta),
        };
        return { rows: [], rowCount: 0 };
      }
      if (trimmed === "COMMIT") {
        txLog.push("COMMIT");
        if (working) committed = working;
        working = null;
        return { rows: [], rowCount: 0 };
      }
      if (trimmed === "ROLLBACK") {
        txLog.push("ROLLBACK");
        working = null;
        return { rows: [], rowCount: 0 };
      }
      const state = working ?? committed;
      if (trimmed.startsWith("SELECT meta_value FROM ana_collector_meta") && values[0] === "maintenance_scope_v2") {
        return {rows:[{meta_value:"ana:58790002:synthetic"} as T]};
      }
      if (text.includes("SELECT owner_execution_id, expires_at_utc") && text.includes("FROM ana_leases")) {
        const row = state.leases.get(String(values[0]));
        return { rows: row ? [row as T] : [], rowCount: row ? 1 : 0 };
      }
      if (text.includes("INSERT INTO ana_leases")) {
        const [channelKey, execId, , expiresIso] = values as [string, string, string, string];
        const prev = state.leases.get(channelKey);
        state.leases.set(channelKey, {
          owner_execution_id: execId,
          expires_at_utc: expiresIso,
          last_success_at_utc: prev?.last_success_at_utc ?? null,
        });
        return { rows: [], rowCount: 1 };
      }
      if (text.includes("UPDATE ana_leases")) {
        const [currentIso, outcome, , channelKey] = values as [string, string, unknown, string];
        const prev = state.leases.get(channelKey)!;
        state.leases.set(channelKey, {
          owner_execution_id: "",
          expires_at_utc: currentIso,
          last_success_at_utc: outcome === "ok" ? currentIso : prev.last_success_at_utc,
        });
        return { rows: [], rowCount: 1 };
      }
      if (text.includes("INSERT INTO ana_budget_daily")) {
        const [utcDate, classification, cap] = values as [string, string, number];
        const key = `${utcDate}:${classification}`;
        const current = state.budget.get(key) ?? 0;
        if (current >= cap) return { rows: [], rowCount: 0 };
        const next = current + 1;
        state.budget.set(key, next);
        return { rows: [{ query_count: next } as T], rowCount: 1 };
      }
      if (text.includes("INSERT INTO ana_collector_meta")) {
        if (failOnMetaWrite && text.includes("VALUES ($1, $2)")) {
          throw new Error("simulated mid-transaction failure");
        }
        if (text.includes("'last_run_at_utc'")) state.meta.set("last_run_at_utc", String(values[0]));
        else if (text.includes("'last_execution_id'")) state.meta.set("last_execution_id", String(values[0]));
        else if (text.includes("'collector_status'")) state.meta.set("collector_status", String(values[0]));
        else if (text.includes("'last_success_at_utc'")) state.meta.set("last_success_at_utc", String(values[0]));
        else if (text.includes("'last_error_code', ''")) state.meta.set("last_error_code", "");
        else state.meta.set(String(values[0]), String(values[1]));
        return { rows: [], rowCount: 1 };
      }
      if (text.includes("INSERT INTO ana_observations")) {
        const [provider, stationId, measuredAt, updatedAt, stageM, sourceOffset, classification, retrievedAt] = values as [
          string, string, string, string | null, number | null, string, string, string,
        ];
        state.observations.set(`${provider}:${stationId}:${classification}:${measuredAt}`, {
          measured_at_utc: measuredAt,
          updated_at_utc: updatedAt,
          stage_m: stageM,
          source_offset: sourceOffset,
          classification,
          retrieved_at_utc: retrievedAt,
        });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {
      releasedCount += 1;
    },
  };

  const pool: PgPoolOrClient = {
    async connect() {
      return pinnedConn;
    },
    async query() {
      throw new Error("pool.query must not be used for multi-statement transactions");
    },
  };

  let clock = BASE_TIME;
  const pgStore = createPostgresAnaSharedStore({ client: pool, now: () => clock });

  // Normal transaction commits on pinned connection and releases it
  const acq = await pgStore.acquireLease({
    channelKey: "synthetic:58790002",
    executionId: "pg-exec-1",
    ttlMs: 30_000,
    cadenceMs: 0,
  });
  assert.deepEqual(acq, { acquired: true });
  assert.ok(txLog.includes("BEGIN") && txLog.includes("COMMIT"));
  assert.equal(releasedCount, 1);

  // Intermediate failure inside saveSnapshot rolls back ana_observations insert!
  failOnMetaWrite = true;
  const snap = normalizeAnaSeries(series([reading("05", "220")]), new Date(clock), "-03:00", "synthetic");
  await assert.rejects(
    pgStore.saveSnapshot(snap, { channelKey: "synthetic:58790002", executionId: "pg-exec-1" }),
    AnaSharedStoreUnavailableError,
  );
  assert.equal(txLog[txLog.length - 1], "ROLLBACK");
  assert.equal(committed.observations.size, 0);
  assert.equal(releasedCount, 2);
});


test("CLI run-ana-snapshot blocks --observed --start without store, rejects relative store path, rejects --observed --ignore-cadence, and exits once on --run-once", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-cli-guards-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "guards.sqlite");
  const cliPath = resolve(process.cwd(), "scripts/run-ana-snapshot.ts");

  const startNoStore = await runNode(cliPath, ["--observed", "--start"], {
    FLOODSIM_ANA_SHARED_STORE_PATH: undefined,
    FLOODSIM_ANA_OBSERVED_SNAPSHOT: join(dir, "legacy.json"),
    FLOODSIM_ENABLE_ANA_UPDATER: "true",
    FLOODSIM_ANA_SOURCE_OFFSET: "Z",
    FLOODSIM_ANA_IDENTIFIER: "id",
    FLOODSIM_ANA_PASSWORD: "pw",
  });
  assert.notEqual(startNoStore.code, 0);
  assert.match(startNoStore.stderr, /FLOODSIM_ANA_SHARED_STORE_PATH/);

  const relativeStore = await runNode(cliPath, ["--synthetic", "--once"], {
    FLOODSIM_ANA_SHARED_STORE_PATH: "relative-store.sqlite",
  });
  assert.notEqual(relativeStore.code, 0);
  assert.match(relativeStore.stderr, /caminho absoluto/);

  const obsIgnoreCadence = await runNode(cliPath, ["--observed", "--run-once", "--ignore-cadence"], {
    FLOODSIM_ANA_SHARED_STORE_PATH: dbPath,
    FLOODSIM_ENABLE_ANA_UPDATER: "true",
    FLOODSIM_ANA_SOURCE_OFFSET: "Z",
    FLOODSIM_ANA_IDENTIFIER: "id",
    FLOODSIM_ANA_PASSWORD: "pw",
  });
  assert.notEqual(obsIgnoreCadence.code, 0);
  assert.match(obsIgnoreCadence.stderr, /--ignore-cadence é exclusivo do modo sintético/);

  const synRunOnce = await runNode(cliPath, ["--synthetic", "--run-once"], {
    FLOODSIM_ANA_SHARED_STORE_PATH: dbPath,
  });
  assert.equal(synRunOnce.code, 0, synRunOnce.stderr);
  assert.match(synRunOnce.stdout, /Snapshot ANA \(synthetic\): saved/);

  const daemonDataDir = join(dir, "shared-daemon-data");
  const child = spawn(
    process.execPath,
    [cliPath, "--synthetic", "--start", "--cadence-ms", "30000", "--data-dir", daemonDataDir],
    {
      cwd: process.cwd(),
      env: { ...process.env, FLOODSIM_ANA_SHARED_STORE_PATH: dbPath },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const pidPath = join(daemonDataDir, "collector.pid");
  const deadline = Date.now() + 5_000;
  let pidReady = false;
  while (Date.now() < deadline) {
    try {
      await readFile(pidPath, "utf8");
      pidReady = true;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  assert.equal(pidReady, true, "Shared-store --start did not create collector.pid in time");

  const statusRes = await runNode(cliPath, ["--status", "--data-dir", daemonDataDir], {
    FLOODSIM_ANA_SHARED_STORE_PATH: dbPath,
  });
  assert.equal(statusRes.code, 0, statusRes.stderr);
  assert.match(statusRes.stdout, /"running": true/);

  const stopRes = await runNode(cliPath, ["--stop", "--stop-timeout-ms", "4000", "--data-dir", daemonDataDir], {
    FLOODSIM_ANA_SHARED_STORE_PATH: dbPath,
  });
  assert.equal(stopRes.code, 0, stopRes.stderr);
  const childExit = await new Promise<number | null>((resolveExit) => {
    if (child.exitCode !== null) return resolveExit(child.exitCode);
    child.once("exit", (code) => resolveExit(code));
  });
  assert.equal(childExit, 0);
});

test("CLI run-ana-snapshot PostgreSQL mode fails closed on ambiguity, insecure TLS, detalhada, and connection error before egress", async () => {
  let fetchCalls = 0;
  const inertFetcher: typeof fetch = async () => {
    fetchCalls += 1;
    throw new Error("inert fetcher should not be called");
  };

  // 1. Ambiguous configuration (both SQLite and PostgreSQL set) fails closed before egress
  await assert.rejects(
    runCollectorCli(
      ["--synthetic", "--once"],
      {
        FLOODSIM_ANA_SHARED_STORE_PATH: resolve(process.cwd(), "unused.sqlite"),
        FLOODSIM_ANA_SHARED_POSTGRES_URL: "postgresql://u:p@127.0.0.1:5432/db?sslmode=require",
      },
      { fetcher: inertFetcher },
    ),
    /Configuração ambígua/,
  );

  // 2. Insecure TLS (sslmode=disable / no-verify) fails closed before egress without echoing values
  await assert.rejects(
    runCollectorCli(
      ["--synthetic", "--once"],
      { FLOODSIM_ANA_SHARED_POSTGRES_URL: "postgresql://u:secret_pw@127.0.0.1:5432/db?sslmode=disable" },
      { fetcher: inertFetcher },
    ),
    (err: unknown) => {
      assert.ok(err instanceof AnaSharedStoreUnavailableError);
      assert.doesNotMatch(err.message, /disable|secret_pw|127\.0\.0\.1/);
      return true;
    },
  );

  // 3. Observed --endpoint detalhada remains blocked even with PostgreSQL configured
  await assert.rejects(
    runCollectorCli(
      ["--observed", "--once", "--endpoint", "detalhada"],
      {
        FLOODSIM_ANA_SHARED_POSTGRES_URL: "postgresql://u:p@127.0.0.1:5432/db?sslmode=require",
        FLOODSIM_ENABLE_ANA_UPDATER: "true",
        FLOODSIM_ANA_SOURCE_OFFSET: "Z",
        FLOODSIM_ANA_IDENTIFIER: "id",
        FLOODSIM_ANA_PASSWORD: "pw",
      },
      { fetcher: inertFetcher },
    ),
    /detalhada/,
  );

  // 4. Real pg.Pool connection failure to closed loopback port fails closed before egress (no SQLite fallback)
  await assert.rejects(
    runCollectorCli(
      ["--synthetic", "--once"],
      { FLOODSIM_ANA_SHARED_POSTGRES_URL: "postgresql://u:p@127.0.0.1:59999/db?sslmode=require" },
      { fetcher: inertFetcher },
    ),
    AnaSharedStoreUnavailableError,
  );
  assert.equal(fetchCalls, 0);
});

test("CLI run-ana-snapshot wires two concurrent instances in PostgreSQL mode with mutual exclusion and zero fallback", async () => {
  let leaseOwner = "";
  let leaseExpires = "";
  let lastSuccess: string | null = null;
  let budgetCount = 0;
  let observations = 0;
  let schemaStatements = 0;
  let txLock: Promise<void> = Promise.resolve();

  const runQuery = async <T = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<PgQueryResult<T>> => {
    const sql = text.trim();
    if (sql.startsWith("SELECT meta_value FROM ana_collector_meta") && values[0] === "maintenance_scope_v2") {
      return { rows: [{meta_value:"ana:58790002:synthetic"} as T] };
    }
    if (sql.startsWith("CREATE TABLE")) {
      schemaStatements += 1;
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("FROM ana_leases WHERE channel_key = $1 FOR UPDATE")) {
      if (!leaseOwner && !lastSuccess) return { rows: [] };
      return {
        rows: [{
          owner_execution_id: leaseOwner,
          expires_at_utc: leaseExpires,
          last_success_at_utc: lastSuccess,
        } as T],
      };
    }
    if (sql.startsWith("INSERT INTO ana_leases") && sql.includes("DO NOTHING")) {
      if (!leaseOwner && !lastSuccess && !leaseExpires) {
        leaseOwner = "";
        leaseExpires = String(values[2]);
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("INSERT INTO ana_leases")) {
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
    if (sql.startsWith("INSERT INTO ana_observations")) {
      observations += 1;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO ana_executions")) {
      return { rows: [{ status: "in_progress" } as T], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  const sharedPg: PgPoolOrClient = {
    query: runQuery,
    async connect(): Promise<PgClientConnection> {
      let releaseTx!: () => void;
      const prev = txLock;
      txLock = new Promise<void>((r) => { releaseTx = r; });
      await prev;
      return {
        query: runQuery,
        release: () => releaseTx(),
      };
    },
  };

  let fetchCalls = 0;
  const inertFetcher: typeof fetch = async () => {
    fetchCalls += 1;
    throw new Error("inert fetcher should not be called in synthetic mode");
  };

  const env = {
    FLOODSIM_ANA_SHARED_POSTGRES_URL: "postgresql://u:p@ep-synthetic.example.test/floodsim_synthetic?sslmode=require",
    FLOODSIM_ANA_DAILY_QUERY_CAP: "2",
  };
  const fixedNow = () => BASE_TIME;

  const [exitA, exitB] = await Promise.all([
    runCollectorCli(["--synthetic", "--once"], env, {
      now: fixedNow,
      fetcher: inertFetcher,
      postgresClient: sharedPg,
    }),
    runCollectorCli(["--synthetic", "--once"], env, {
      now: fixedNow,
      fetcher: inertFetcher,
      postgresClient: sharedPg,
    }),
  ]);

  assert.equal(exitA, 0);
  assert.equal(exitB, 0);
  assert.equal(schemaStatements, 0, "the collector must never migrate a database");
  assert.equal(budgetCount, 1);
  assert.ok(observations > 0);
  assert.equal(fetchCalls, 0);
});

test("resolveAnaSharedPostgresConfig materializes explicit pg.Pool fields without connectionString and enforces strict TLS", async () => {
  const config = resolveAnaSharedPostgresConfig({
    FLOODSIM_ANA_SHARED_POSTGRES_URL:
      "postgresql://app_user:s3cr3t%21@ep-synthetic.example.test:5433/floodsim_synthetic?sslmode=require&channel_binding=require&application_name=floodsim_cli",
  });
  assert.ok(config);
  assert.equal("connectionString" in config, false);
  assert.deepEqual(config, {
    host: "ep-synthetic.example.test",
    port: 5433,
    database: "floodsim_synthetic",
    user: "app_user",
    password: "s3cr3t!",
    ssl: {
      rejectUnauthorized: true,
      servername: "ep-synthetic.example.test",
    },
    connectionTimeoutMillis: 5_000,
    max: 4,
  });

  // Verify pg.Pool receives explicit fields and strict TLS (not downgraded by connectionString parser)
  const pool = new Pool(config);
  try {
    assert.equal(pool.options.connectionString, undefined);
    assert.equal(pool.options.host, "ep-synthetic.example.test");
    assert.equal(pool.options.port, 5433);
    assert.equal(pool.options.database, "floodsim_synthetic");
    assert.deepEqual(pool.options.ssl, {
      rejectUnauthorized: true,
      servername: "ep-synthetic.example.test",
    });
  } finally {
    await pool.end();
  }

  // IPv4 host keeps rejectUnauthorized: true without SNI servername (RFC 6066)
  const ipConfig = resolveAnaSharedPostgresConfig({
    FLOODSIM_ANA_SHARED_POSTGRES_URL: "postgres://u:p@127.0.0.1/floodsim_synthetic?sslmode=verify-full",
  });
  assert.ok(ipConfig);
  assert.equal(ipConfig.port, 5432);
  assert.deepEqual(ipConfig.ssl, { rejectUnauthorized: true });
});

test("resolveAnaSharedPostgresConfig enforces parameter allowlist and rejects invalid settings without leaking secrets", async () => {
  const invalidUrls = [
    "postgresql://u:secret_pw@ep-synthetic.example.test/db?sslmode=disable",
    "postgresql://u:secret_pw@ep-synthetic.example.test/db?sslmode=prefer",
    "postgresql://u:secret_pw@ep-synthetic.example.test/db?sslmode=no-verify",
    "postgresql://u:secret_pw@ep-synthetic.example.test/db?options=-c%20statement_timeout%3D0",
    "postgresql://u:secret_pw@ep-synthetic.example.test/db?sslrootcert=/tmp/fake.pem",
    "postgresql://u:secret_pw@ep-synthetic.example.test/db?unknown_param=leak_value",
    "postgresql://u:secret_pw@ep-synthetic.example.test/db?sslmode=verify-full&sslmode=disable",
    "postgresql://u:secret_pw@ep-synthetic.example.test/db?channel_binding=disable",
    "postgresql://u:secret_pw@ep-synthetic.example.test/db?application_name=bad%20name!",
    "postgresql://u:secret_pw@ep-synthetic.example.test/db#fragment_leak",
    "postgresql://u:secret_pw@ep-synthetic.example.test:70000/db",
    "postgresql://u:secret_pw@ep-synthetic.example.test/",
    "postgresql://u:secret_pw@ep-synthetic.example.test/db/extra",
    "http://u:secret_pw@ep-synthetic.example.test/db",
  ];

  for (const url of invalidUrls) {
    assert.throws(
      () => resolveAnaSharedPostgresConfig({ FLOODSIM_ANA_SHARED_POSTGRES_URL: url }),
      (err: unknown) => {
        assert.ok(err instanceof AnaSharedStoreUnavailableError);
        assert.doesNotMatch(
          err.message,
          /secret_pw|ep-synthetic|leak_value|fragment_leak|70000|unknown_param|sslrootcert|disable|prefer|no-verify/,
        );
        return true;
      },
    );
  }
});

test("ensureAnaPostgresSchema uses pinned advisory-locked transaction and sanitizes errors", async () => {
  const ops: string[] = [];
  let released = false;
  const pinnedPool: PgPoolOrClient = {
    async query() {
      throw new Error("pool.query must not be used directly for schema init");
    },
    async connect(): Promise<PgClientConnection> {
      return {
        async query<T = Record<string, unknown>>(text: string): Promise<PgQueryResult<T>> {
          ops.push(text.trim().split("\n")[0]);
          return { rows: [], rowCount: 0 };
        },
        release: () => {
          released = true;
        },
      };
    },
  };

  await ensureAnaPostgresSchema(pinnedPool);
  assert.equal(released, true);
  assert.equal(ops[0], "BEGIN");
  assert.match(ops[1] ?? "", /^SELECT pg_advisory_xact_lock\(\d+\)$/);
  assert.equal(ops[ops.length - 1], "COMMIT");
  assert.ok(ops.some((s) => s.startsWith("CREATE TABLE IF NOT EXISTS ana_leases")));

  let rolledBack = false;
  const failingPool: PgPoolOrClient = {
    async query() {
      throw new Error("unused");
    },
    async connect(): Promise<PgClientConnection> {
      return {
        async query<T = Record<string, unknown>>(text: string): Promise<PgQueryResult<T>> {
          const sql = text.trim();
          if (sql === "ROLLBACK") {
            rolledBack = true;
            return { rows: [], rowCount: 0 };
          }
          if (sql.startsWith("CREATE TABLE")) {
            throw new Error("boom postgresql://u:secret_pw@host/db password=secret_pw");
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      };
    },
  };

  await assert.rejects(
    ensureAnaPostgresSchema(failingPool),
    (err: unknown) => {
      assert.ok(err instanceof AnaSharedStoreUnavailableError);
      assert.doesNotMatch(err.message, /secret_pw|postgresql:\/\//);
      return true;
    },
  );
  assert.equal(rolledBack, true);
});

test("acquireLease seeds missing channel_key atomically before FOR UPDATE so concurrent first callers serialize", async () => {
  let rowPresent = false;
  let owner = "";
  let expires = "";
  let txLock: Promise<void> = Promise.resolve();
  const observedOrder: string[] = [];

  const runQuery = async <T = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
  ): Promise<PgQueryResult<T>> => {
    const sql = text.trim();
    if (sql.startsWith("SELECT meta_value FROM ana_collector_meta") && values[0] === "maintenance_scope_v2") {
      return {rows:[{meta_value:"ana:58790002:synthetic"} as T]};
    }
    if (sql.startsWith("INSERT INTO ana_leases") && sql.includes("DO NOTHING")) {
      observedOrder.push("seed");
      if (!rowPresent) {
        rowPresent = true;
        owner = "";
        expires = String(values[1]);
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("FROM ana_leases WHERE channel_key = $1 FOR UPDATE")) {
      observedOrder.push("for_update");
      return {
        rows: rowPresent
          ? [{ owner_execution_id: owner, expires_at_utc: expires, last_success_at_utc: null } as T]
          : [],
      };
    }
    if (sql.startsWith("INSERT INTO ana_leases")) {
      observedOrder.push("upsert");
      owner = String(values[1]);
      expires = String(values[3]);
      return { rows: [], rowCount: 1 };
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

  const store = createPostgresAnaSharedStore({ client: pool, now: () => BASE_TIME });
  const [resA, resB] = await Promise.all([
    store.acquireLease({ channelKey: "synthetic:58790002", executionId: "exec-1", ttlMs: 60_000, cadenceMs: 300_000 }),
    store.acquireLease({ channelKey: "synthetic:58790002", executionId: "exec-2", ttlMs: 60_000, cadenceMs: 300_000 }),
  ]);

  const acquired = [resA, resB].filter((r) => r.acquired);
  const held = [resA, resB].filter((r) => !r.acquired && r.reason === "lease_held");
  assert.equal(acquired.length, 1);
  assert.equal(held.length, 1);
  assert.deepEqual(observedOrder, ["seed", "for_update", "upsert", "seed", "for_update"]);
});
