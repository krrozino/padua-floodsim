import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ANA_STALE_MS, ANA_WINDOW_MS } from "../../../lib/hydro/anaContract.ts";
import {
  ANA_POSTGRES_SCHEMA_SQL,
  createPostgresAnaSharedStore,
  type PgQueryable,
  type PgQueryResult,
} from "../../../lib/hydro/anaPostgresStore.ts";
import {
  AnaBudgetExhaustedError,
  AnaSharedStoreUnavailableError,
  resolveAnaDailyQueryCap,
} from "../../../lib/hydro/anaScheduleCoordinator.ts";
import { runAnaSharedCollection } from "../../../lib/hydro/anaSharedCollector.ts";
import { createSqliteAnaSharedStore } from "../../../lib/hydro/anaSharedStore.ts";
import { readAnaSnapshot } from "../../../lib/hydro/anaSnapshot.ts";
import { normalizeAnaSeries } from "../../../lib/hydro/anaSeries.ts";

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

function runWorker(scriptPath: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: resolve(process.cwd()),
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

test("two concurrent OS processes enforce global atomic budget, deduplication, empty-window retention and restart recovery", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-shared-2proc-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "shared.sqlite");
  const workerPath = join(dir, "worker.mjs");
  const collectorUrl = new URL("../../../lib/hydro/anaSharedCollector.ts", import.meta.url).href;
  const storeUrl = new URL("../../../lib/hydro/anaSharedStore.ts", import.meta.url).href;
  const seriesUrl = new URL("../../../lib/hydro/anaSeries.ts", import.meta.url).href;

  const workerCode = `
    import { runAnaSharedCollection } from ${JSON.stringify(collectorUrl)};
    import { createSqliteAnaSharedStore } from ${JSON.stringify(storeUrl)};
    import { normalizeAnaSeries } from ${JSON.stringify(seriesUrl)};

    const [dbPath, workerId, capStr, attemptsStr] = process.argv.slice(2);
    const cap = Number(capStr);
    const attempts = Number(attemptsStr);
    const baseMs = ${BASE_TIME};
    const store = createSqliteAnaSharedStore({ path: dbPath, now: () => baseMs });
    const results = [];
    try {
      for (let i = 0; i < attempts; i++) {
        const execId = workerId + "-" + i;
        try {
          const res = await runAnaSharedCollection({
            executionId: execId,
            classification: "synthetic",
            store,
            dailyQueryCap: cap,
            officialCadenceMs: 0,
            now: () => baseMs,
            collectSnapshot: async () => {
              const items = workerId === "p1"
                ? [
                    { codigoestacao: "58790002", Data_Hora_Medicao: "2026-06-01 12:00:00.0", Data_Atualizacao: "2026-06-01 12:01:00.0", Cota_Adotada: "140", Cota_Adotada_Status: "0" },
                    { codigoestacao: "58790002", Data_Hora_Medicao: "2026-06-01 12:05:00.0", Data_Atualizacao: "2026-06-01 12:05:00.0", Cota_Adotada: "145", Cota_Adotada_Status: "0" },
                  ]
                : [
                    { codigoestacao: "58790002", Data_Hora_Medicao: "2026-06-01 12:00:00.0", Data_Atualizacao: "2026-06-01 12:02:00.0", Cota_Adotada: "152", Cota_Adotada_Status: "0" },
                    { codigoestacao: "58790002", Data_Hora_Medicao: "2026-06-01 12:05:00.0", Data_Atualizacao: "2026-06-01 12:03:00.0", Cota_Adotada: "110", Cota_Adotada_Status: "0" },
                  ];
              return normalizeAnaSeries({ status: "OK", code: 200, items }, new Date(baseMs), "-03:00", "synthetic");
            },
          });
          results.push({ execId, ok: true, status: res.status });
        } catch (err) {
          results.push({ execId, ok: false, name: err?.name ?? "Error" });
        }
      }
      console.log(JSON.stringify(results));
    } finally {
      store.close?.();
    }
  `;
  await writeFile(workerPath, workerCode, "utf8");

  // Run two independent Node processes concurrently racing for a shared cap of 3 (6 total attempts)
  const [r1, r2] = await Promise.all([
    runWorker(workerPath, [dbPath, "p1", "3", "3"]),
    runWorker(workerPath, [dbPath, "p2", "3", "3"]),
  ]);
  assert.equal(r1.code, 0, r1.stderr);
  assert.equal(r2.code, 0, r2.stderr);

  const all = [...JSON.parse(r1.stdout), ...JSON.parse(r2.stdout)] as Array<{ ok: boolean; name?: string; status?: string }>;
  const succeeded = all.filter((item) => item.ok);
  const exhausted = all.filter((item) => !item.ok && item.name === "AnaBudgetExhaustedError");
  assert.equal(succeeded.length, 3);
  assert.equal(exhausted.length, 3);

  // Simulate full restart: open a fresh 3rd store instance and verify persisted state + deduplication
  let clock = BASE_TIME;
  const restarted = createSqliteAnaSharedStore({ path: dbPath, now: () => clock });
  try {
    const status = await restarted.getStatus("2026-06-01", 3);
    assert.equal(status.dailyQueryCount, 3);
    assert.equal(status.atomicBackendConfigured, true);

    const readingAfterRestart = await restarted.readLatestSnapshot("synthetic", () => clock);
    assert.equal(readingAfterRestart.status, "fresh");
    assert.equal(readingAfterRestart.snapshot?.rows.length, 2);
    // 12:05 kept 1.45 (older 12:03 revision from p2 did NOT overwrite); 12:00 updated to 1.52 (newer 12:02 revision from p2 won)
    assert.deepEqual(
      readingAfterRestart.snapshot?.rows.map((r) => r.stageM),
      [1.45, 1.52],
    );

    // UI/cache reads via readAnaSnapshot do not consume official budget or trigger upstream
    const uiEnv = {
      FLOODSIM_ANA_MODE: "synthetic",
      FLOODSIM_ANA_SHARED_STORE_PATH: dbPath,
    };
    const uiRead = await readAnaSnapshot({ classification: "synthetic", path: null }, () => clock, uiEnv);
    assert.equal(uiRead.status, "fresh");
    assert.equal(uiRead.snapshot?.rows.length, 2);
    assert.equal((await restarted.getStatus("2026-06-01", 3)).dailyQueryCount, 3);

    // Official cadence blocks duplicate collection within 5 minutes
    const cadenceSkip = await runAnaSharedCollection({
      executionId: "cadence-check",
      classification: "synthetic",
      store: restarted,
      dailyQueryCap: 10,
      now: () => clock + 60_000,
      collectSnapshot: async () => {
        throw new Error("should not call upstream within cadence");
      },
    });
    assert.equal(cadenceSkip.status, "skipped_cadence");

    // Empty window preserves last valid observation and natural staleness after 45 min
    clock = BASE_TIME + ANA_STALE_MS;
    const emptyRes = await runAnaSharedCollection({
      executionId: "empty-window-check",
      classification: "synthetic",
      store: restarted,
      dailyQueryCap: 10,
      now: () => clock,
      collectSnapshot: async () => normalizeAnaSeries(series([]), new Date(clock), "-03:00", "synthetic"),
    });
    assert.equal(emptyRes.status, "skipped_empty");
    const staleReading = await restarted.readLatestSnapshot("synthetic", () => clock);
    assert.equal(staleReading.status, "stale");
    assert.equal(staleReading.snapshot?.rows[0].stageM, 1.45);

    // After 24h window expires, reading becomes unavailable
    clock = BASE_TIME + ANA_WINDOW_MS;
    const expiredReading = await restarted.readLatestSnapshot("synthetic", () => clock);
    assert.equal(expiredReading.status, "unavailable");
  } finally {
    restarted.close?.();
  }
});

test("shared collector fails closed when atomic store is missing or invalid without calling ANA", async () => {
  let upstreamCalls = 0;
  await assert.rejects(
    runAnaSharedCollection({
      executionId: "no-store",
      classification: "synthetic",
      store: null,
      collectSnapshot: async () => {
        upstreamCalls += 1;
        return normalizeAnaSeries(series([]), new Date(BASE_TIME), "-03:00", "synthetic");
      },
    }),
    AnaSharedStoreUnavailableError,
  );
  assert.throws(
    () => createSqliteAnaSharedStore({ path: "relative/path.sqlite" }),
    AnaSharedStoreUnavailableError,
  );
  assert.throws(() => resolveAnaDailyQueryCap({ FLOODSIM_ANA_DAILY_QUERY_CAP: "97" }), /invalid/);
  assert.equal(upstreamCalls, 0);
});

test("PostgreSQL shared store contract enforces atomic cap, deduplication, empty retention and fail-safe", async () => {
  assert.match(ANA_POSTGRES_SCHEMA_SQL, /CREATE TABLE IF NOT EXISTS ana_budget_daily/);
  assert.match(ANA_POSTGRES_SCHEMA_SQL, /PRIMARY KEY \(provider, station_id, measured_at_utc\)/);

  const budget = new Map<string, number>();
  const executions = new Map<string, { status: string }>();
  const observations = new Map<string, {
    measured_at_utc: string;
    updated_at_utc: string | null;
    stage_m: number | null;
    source_offset: string;
    classification: string;
    retrieved_at_utc: string;
  }>();
  const meta = new Map<string, string>();
  let failDb = false;

  const fakePg: PgQueryable = {
    async query<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<PgQueryResult<T>> {
      if (failDb) throw new Error("connection refused");
      if (text.includes("INSERT INTO ana_budget_daily")) {
        const [utcDate, cap] = values as [string, number];
        const current = budget.get(utcDate) ?? 0;
        if (current >= cap) return { rows: [], rowCount: 0 };
        const next = current + 1;
        budget.set(utcDate, next);
        return { rows: [{ query_count: next } as T], rowCount: 1 };
      }
      if (text.includes("SELECT query_count FROM ana_budget_daily")) {
        const [utcDate] = values as [string];
        const count = budget.get(utcDate);
        return { rows: count !== undefined ? [{ query_count: count } as T] : [], rowCount: count !== undefined ? 1 : 0 };
      }
      if (text.includes("INSERT INTO ana_executions")) {
        const [execId] = values as [string];
        if (executions.has(execId)) return { rows: [], rowCount: 0 };
        executions.set(execId, { status: "in_progress" });
        return { rows: [{ status: "in_progress" } as T], rowCount: 1 };
      }
      if (text.includes("SELECT status FROM ana_executions")) {
        const [execId] = values as [string];
        const row = executions.get(execId);
        return { rows: row ? [row as T] : [], rowCount: row ? 1 : 0 };
      }
      if (text.includes("UPDATE ana_executions")) {
        const [status, , , execId] = values as [string, unknown, unknown, string];
        executions.set(execId, { status });
        return { rows: [], rowCount: 1 };
      }
      if (text.includes("INSERT INTO ana_collector_meta")) {
        if (text.includes("'last_run_at_utc'")) meta.set("last_run_at_utc", String(values[0]));
        else if (text.includes("'last_execution_id'")) meta.set("last_execution_id", String(values[0]));
        else if (text.includes("'collector_status'")) meta.set("collector_status", String(values[0]));
        else if (text.includes("'last_success_at_utc'")) meta.set("last_success_at_utc", String(values[0]));
        else if (text.includes("'last_error_code', ''")) meta.set("last_error_code", "");
        else if (text.includes("'last_failure_at_utc'")) meta.set("last_failure_at_utc", String(values[0]));
        else if (text.includes("'last_error_code'")) meta.set("last_error_code", String(values[0]));
        else meta.set(String(values[0]), String(values[1]));
        return { rows: [], rowCount: 1 };
      }
      if (text.includes("SELECT meta_key, meta_value FROM ana_collector_meta")) {
        return {
          rows: [...meta.entries()].map(([meta_key, meta_value]) => ({ meta_key, meta_value } as T)),
          rowCount: meta.size,
        };
      }
      if (text.includes("SELECT meta_value FROM ana_collector_meta")) {
        const val = meta.get(String(values[0]));
        return { rows: val !== undefined ? [{ meta_value: val } as T] : [], rowCount: val !== undefined ? 1 : 0 };
      }
      if (text.includes("SELECT 1 AS found FROM ana_observations")) {
        const hasValid = [...observations.values()].some((o) => o.stage_m !== null);
        return { rows: hasValid ? [{ found: 1 } as T] : [], rowCount: hasValid ? 1 : 0 };
      }
      if (text.includes("INSERT INTO ana_observations")) {
        const [provider, stationId, measuredAt, updatedAt, stageM, sourceOffset, classification, retrievedAt] = values as [
          string, string, string, string | null, number | null, string, string, string,
        ];
        const key = `${provider}:${stationId}:${measuredAt}`;
        const existing = observations.get(key);
        if (!existing || (updatedAt ?? "") >= (existing.updated_at_utc ?? "")) {
          observations.set(key, {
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
      }
      if (text.includes("SELECT measured_at_utc, updated_at_utc, stage_m")) {
        const rows = [...observations.values()]
          .sort((a, b) => b.measured_at_utc.localeCompare(a.measured_at_utc))
          .map((o) => ({ measured_at_utc: o.measured_at_utc, updated_at_utc: o.updated_at_utc, stage_m: o.stage_m } as T));
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  let clock = BASE_TIME;
  const pgStore = createPostgresAnaSharedStore({ client: fakePg, now: () => clock });
  const r1 = await runAnaSharedCollection({
    executionId: "pg-1",
    classification: "synthetic",
    store: pgStore,
    dailyQueryCap: 1,
    now: () => clock,
    collectSnapshot: async () => normalizeAnaSeries(series([reading("05", "180")]), new Date(clock), "-03:00", "synthetic"),
  });
  assert.equal(r1.status, "saved");
  assert.equal(r1.dailyCount, 1);

  clock += 6 * 60_000;
  await assert.rejects(
    runAnaSharedCollection({
      executionId: "pg-2",
      classification: "synthetic",
      store: pgStore,
      dailyQueryCap: 1,
      now: () => clock,
      collectSnapshot: async () => normalizeAnaSeries(series([reading("05", "200")]), new Date(clock), "-03:00", "synthetic"),
    }),
    AnaBudgetExhaustedError,
  );

  const pgRead = await pgStore.readLatestSnapshot("synthetic", () => clock);
  assert.equal(pgRead.status, "fresh");
  assert.equal(pgRead.snapshot?.rows[0].stageM, 1.8);

  failDb = true;
  await assert.rejects(pgStore.reserveDataQuery("2026-06-01", 1), AnaSharedStoreUnavailableError);
});
