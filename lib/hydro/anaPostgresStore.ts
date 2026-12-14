import {
  ANA_POLL_MS,
  ANA_SOURCE,
  ANA_STALE_MS,
  ANA_STATION_ID,
  ANA_WINDOW_MS,
  isAnaSnapshot,
  type AnaMode,
  type AnaReading,
  type AnaSnapshot,
  type AnaStage,
} from "./anaContract.ts";
import {
  ANA_MAX_DAILY_QUERIES,
  AnaSharedStoreUnavailableError,
  type AnaScheduleCoordinatorStatus,
  type AnaSharedMeasurementStore,
} from "./anaScheduleCoordinator.ts";

export interface PgQueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount?: number | null;
}

export interface PgQueryable {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<T>>;
}

export const ANA_POSTGRES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ana_budget_daily (
  utc_date TEXT PRIMARY KEY,
  query_count INTEGER NOT NULL,
  updated_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ana_executions (
  execution_id TEXT PRIMARY KEY,
  utc_date TEXT NOT NULL,
  status TEXT NOT NULL,
  error_code TEXT,
  started_at_utc TEXT NOT NULL,
  finished_at_utc TEXT
);

CREATE TABLE IF NOT EXISTS ana_observations (
  provider TEXT NOT NULL,
  station_id TEXT NOT NULL,
  measured_at_utc TEXT NOT NULL,
  updated_at_utc TEXT,
  stage_m DOUBLE PRECISION,
  source_offset TEXT NOT NULL,
  classification TEXT NOT NULL,
  retrieved_at_utc TEXT NOT NULL,
  PRIMARY KEY (provider, station_id, measured_at_utc)
);

CREATE TABLE IF NOT EXISTS ana_collector_meta (
  meta_key TEXT PRIMARY KEY,
  meta_value TEXT NOT NULL
);
`;

export function createPostgresAnaSharedStore(options: {
  client: PgQueryable;
  now?: () => number;
}): AnaSharedMeasurementStore {
  const { client } = options;
  const now = options.now ?? Date.now;

  async function queryOrThrow<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<PgQueryResult<T>> {
    try {
      return await client.query<T>(text, values);
    } catch (error) {
      throw new AnaSharedStoreUnavailableError(
        error instanceof Error ? error.message : "PostgreSQL ANA store unavailable",
      );
    }
  }

  return {
    isAtomicBackend: true,

    async claimExecution(executionId: string, utcDate: string) {
      if (!executionId || typeof executionId !== "string") {
        throw new Error("ANA schedule executionId missing");
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(utcDate)) {
        throw new Error("ANA schedule utcDate invalid");
      }
      const timestamp = new Date(now()).toISOString();
      const inserted = await queryOrThrow<{ status: string }>(
        `INSERT INTO ana_executions (execution_id, utc_date, status, error_code, started_at_utc, finished_at_utc)
         VALUES ($1, $2, 'in_progress', NULL, $3, NULL)
         ON CONFLICT (execution_id) DO NOTHING
         RETURNING status`,
        [executionId, utcDate, timestamp],
      );
      if (inserted.rows.length > 0) {
        await queryOrThrow(
          `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_run_at_utc', $1)
           ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          [timestamp],
        );
        await queryOrThrow(
          `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_execution_id', $1)
           ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          [executionId],
        );
        return "claimed";
      }
      const existing = await queryOrThrow<{ status: string }>(
        `SELECT status FROM ana_executions WHERE execution_id = $1`,
        [executionId],
      );
      return existing.rows[0]?.status === "in_progress" ? "in_progress" : "duplicate";
    },

    async releaseExecution(
      executionId: string,
      outcome: "ok" | "error" | "budget_exhausted",
      errorCode?: string | null,
    ) {
      const timestamp = new Date(now()).toISOString();
      const code = outcome === "ok" ? null : (errorCode ?? outcome);
      await queryOrThrow(
        `UPDATE ana_executions SET status = $1, error_code = $2, finished_at_utc = $3 WHERE execution_id = $4`,
        [outcome, code, timestamp, executionId],
      );
      await queryOrThrow(
        `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('collector_status', $1)
         ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
        [outcome],
      );
      if (outcome === "ok") {
        await queryOrThrow(
          `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_success_at_utc', $1)
           ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          [timestamp],
        );
        await queryOrThrow(
          `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_error_code', '')
           ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
        );
      } else {
        await queryOrThrow(
          `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_failure_at_utc', $1)
           ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          [timestamp],
        );
        await queryOrThrow(
          `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_error_code', $1)
           ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          [code ?? outcome],
        );
      }
    },

    async reserveDataQuery(utcDate: string, cap: number) {
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(utcDate) ||
        !Number.isSafeInteger(cap) ||
        cap < 1 ||
        cap > ANA_MAX_DAILY_QUERIES
      ) {
        throw new Error("ANA budget reservation parameters invalid");
      }
      const timestamp = new Date(now()).toISOString();
      const res = await queryOrThrow<{ query_count: number }>(
        `INSERT INTO ana_budget_daily (utc_date, query_count, updated_at_utc)
         VALUES ($1, 1, $3)
         ON CONFLICT (utc_date) DO UPDATE
           SET query_count = ana_budget_daily.query_count + 1,
               updated_at_utc = EXCLUDED.updated_at_utc
           WHERE ana_budget_daily.query_count < $2
         RETURNING query_count`,
        [utcDate, cap, timestamp],
      );
      if (res.rows.length > 0) {
        return { allowed: true, count: Number(res.rows[0].query_count), cap };
      }
      const current = await queryOrThrow<{ query_count: number }>(
        `SELECT query_count FROM ana_budget_daily WHERE utc_date = $1`,
        [utcDate],
      );
      return {
        allowed: false,
        count: Number(current.rows[0]?.query_count ?? cap),
        cap,
      };
    },

    async getStatus(utcDate: string, cap: number): Promise<AnaScheduleCoordinatorStatus> {
      const budget = await queryOrThrow<{ query_count: number }>(
        `SELECT query_count FROM ana_budget_daily WHERE utc_date = $1`,
        [utcDate],
      );
      const metaRows = await queryOrThrow<{ meta_key: string; meta_value: string }>(
        `SELECT meta_key, meta_value FROM ana_collector_meta`,
      );
      const meta = new Map(metaRows.rows.map((r) => [r.meta_key, r.meta_value]));
      const rawStatus = meta.get("collector_status");
      const collectorStatus: AnaScheduleCoordinatorStatus["collectorStatus"] =
        rawStatus === "ok" || rawStatus === "error" || rawStatus === "budget_exhausted"
          ? rawStatus
          : "idle";
      const lastErrorCode = meta.get("last_error_code");
      return {
        utcDate,
        dailyQueryCount: Number(budget.rows[0]?.query_count ?? 0),
        dailyQueryCap: cap,
        collectorStatus,
        lastRunAtUtc: meta.get("last_run_at_utc") ?? null,
        lastSuccessAtUtc: meta.get("last_success_at_utc") ?? null,
        lastFailureAtUtc: meta.get("last_failure_at_utc") ?? null,
        lastErrorCode: lastErrorCode && lastErrorCode.length > 0 ? lastErrorCode : null,
        lastExecutionId: meta.get("last_execution_id") ?? null,
        atomicBackendConfigured: true,
      };
    },

    async saveSnapshot(snapshot: AnaSnapshot) {
      if (!isAnaSnapshot(snapshot)) {
        throw new Error("ANA snapshot rejected");
      }
      const retrievedMs = Date.parse(snapshot.retrievedAt);
      const minEligibleMs = retrievedMs - ANA_WINDOW_MS;
      const hasEligible = snapshot.rows.some(
        (row) => row.stageM !== null && Date.parse(row.measuredAt) > minEligibleMs,
      );
      const metaKey = `last_retrieved_at_utc:${snapshot.classification}`;
      if (!hasEligible) {
        const minWindowIso = new Date(minEligibleMs).toISOString();
        const priorValid = await queryOrThrow<{ found: number }>(
          `SELECT 1 AS found FROM ana_observations
           WHERE provider = $1 AND station_id = $2 AND classification = $3
             AND stage_m IS NOT NULL AND measured_at_utc > $4
           LIMIT 1`,
          [ANA_SOURCE, snapshot.stationId, snapshot.classification, minWindowIso],
        );
        const priorMeta = await queryOrThrow<{ meta_value: string }>(
          `SELECT meta_value FROM ana_collector_meta WHERE meta_key = $1`,
          [metaKey],
        );
        const priorRetrieved = priorMeta.rows[0]?.meta_value;
        const priorAge = priorRetrieved ? retrievedMs - Date.parse(priorRetrieved) : Infinity;
        if (priorValid.rows.length > 0 && priorAge >= 0 && priorAge < ANA_WINDOW_MS) {
          return { savedRows: 0, skippedEmpty: true };
        }
      }

      let savedRows = 0;
      for (const row of snapshot.rows) {
        const res = await queryOrThrow(
          `INSERT INTO ana_observations (
             provider, station_id, measured_at_utc, updated_at_utc,
             stage_m, source_offset, classification, retrieved_at_utc
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (provider, station_id, measured_at_utc) DO UPDATE SET
             updated_at_utc = EXCLUDED.updated_at_utc,
             stage_m = EXCLUDED.stage_m,
             source_offset = EXCLUDED.source_offset,
             classification = EXCLUDED.classification,
             retrieved_at_utc = EXCLUDED.retrieved_at_utc
           WHERE COALESCE(EXCLUDED.updated_at_utc, '') >= COALESCE(ana_observations.updated_at_utc, '')`,
          [
            ANA_SOURCE,
            snapshot.stationId,
            row.measuredAt,
            row.updatedAt,
            row.stageM,
            snapshot.sourceOffset,
            snapshot.classification,
            snapshot.retrievedAt,
          ],
        );
        if ((res.rowCount ?? 0) > 0) savedRows += 1;
      }

      await queryOrThrow(
        `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ($1, $2)
         ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
        [metaKey, snapshot.retrievedAt],
      );
      await queryOrThrow(
        `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ($1, $2)
         ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
        [`source_offset:${snapshot.classification}`, snapshot.sourceOffset],
      );
      return { savedRows, skippedEmpty: false };
    },

    async readLatestSnapshot(classification: AnaMode, clock: () => number = now): Promise<AnaReading> {
      const timestamp = clock();
      const metaRows = await queryOrThrow<{ meta_key: string; meta_value: string }>(
        `SELECT meta_key, meta_value FROM ana_collector_meta WHERE meta_key IN ($1, $2)`,
        [`last_retrieved_at_utc:${classification}`, `source_offset:${classification}`],
      );
      const meta = new Map(metaRows.rows.map((r) => [r.meta_key, r.meta_value]));
      const retrievedAt = meta.get(`last_retrieved_at_utc:${classification}`);
      const sourceOffset = meta.get(`source_offset:${classification}`);
      if (!retrievedAt || !sourceOffset) {
        return { classification, status: "unavailable", snapshot: null };
      }
      const consultationAge = timestamp - Date.parse(retrievedAt);
      if (consultationAge < 0 || consultationAge >= ANA_WINDOW_MS) {
        return { classification, status: "unavailable", snapshot: null };
      }

      const minMeasuredIso = new Date(timestamp - ANA_WINDOW_MS).toISOString();
      const dbRows = await queryOrThrow<{
        measured_at_utc: string;
        updated_at_utc: string | null;
        stage_m: number | null;
      }>(
        `SELECT measured_at_utc, updated_at_utc, stage_m
         FROM ana_observations
         WHERE provider = $1 AND station_id = $2 AND classification = $3
           AND measured_at_utc > $4
         ORDER BY measured_at_utc DESC
         LIMIT 300`,
        [ANA_SOURCE, ANA_STATION_ID, classification, minMeasuredIso],
      );

      const rows: AnaStage[] = dbRows.rows.map((row) => ({
        measuredAt: row.measured_at_utc,
        updatedAt: row.updated_at_utc,
        stageM: row.stage_m,
      }));
      const latest = rows.find((row) => row.stageM !== null);
      const age = latest ? timestamp - Date.parse(latest.measuredAt) : Infinity;
      const status = age >= ANA_WINDOW_MS
        ? "unavailable"
        : age >= ANA_STALE_MS || consultationAge >= 2 * ANA_POLL_MS
          ? "stale"
          : "fresh";

      return {
        classification,
        status,
        snapshot: {
          classification,
          stationId: ANA_STATION_ID,
          sourceOffset,
          retrievedAt,
          rows,
        },
      };
    },
  };
}
