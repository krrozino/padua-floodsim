import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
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
  AnaLeaseLostError,
  AnaSharedStoreUnavailableError,
  type AnaScheduleCoordinatorStatus,
  type AnaSharedMeasurementStore,
} from "./anaScheduleCoordinator.ts";

const require = createRequire(import.meta.url);

function openSqliteDatabase(path: string): DatabaseSync {
  if (!path || !isAbsolute(path)) {
    throw new AnaSharedStoreUnavailableError("ANA shared SQLite store path must be absolute");
  }
  try {
    mkdirSync(dirname(path), { recursive: true });
    const { DatabaseSync: SqliteDatabase } = require("node:sqlite") as typeof import("node:sqlite");
    const db = new SqliteDatabase(path);
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS ana_budget_daily (
        utc_date TEXT NOT NULL,
        classification TEXT NOT NULL,
        query_count INTEGER NOT NULL,
        updated_at_utc TEXT NOT NULL,
        PRIMARY KEY (utc_date, classification)
      );

      CREATE TABLE IF NOT EXISTS ana_executions (
        execution_id TEXT PRIMARY KEY,
        utc_date TEXT NOT NULL,
        status TEXT NOT NULL,
        error_code TEXT,
        started_at_utc TEXT NOT NULL,
        finished_at_utc TEXT
      );

      CREATE TABLE IF NOT EXISTS ana_leases (
        channel_key TEXT PRIMARY KEY,
        owner_execution_id TEXT NOT NULL,
        acquired_at_utc TEXT NOT NULL,
        expires_at_utc TEXT NOT NULL,
        last_success_at_utc TEXT,
        collector_status TEXT NOT NULL,
        last_error_code TEXT
      );

      CREATE TABLE IF NOT EXISTS ana_observations (
        provider TEXT NOT NULL,
        station_id TEXT NOT NULL,
        measured_at_utc TEXT NOT NULL,
        updated_at_utc TEXT,
        stage_m REAL,
        source_offset TEXT NOT NULL,
        classification TEXT NOT NULL,
        retrieved_at_utc TEXT NOT NULL,
        PRIMARY KEY (provider, station_id, classification, measured_at_utc)
      );

      CREATE INDEX IF NOT EXISTS idx_ana_observations_lookup
        ON ana_observations (provider, station_id, classification, measured_at_utc DESC);

      CREATE TABLE IF NOT EXISTS ana_collector_meta (
        meta_key TEXT PRIMARY KEY,
        meta_value TEXT NOT NULL
      );
    `);
    return db;
  } catch (error) {
    if (error instanceof AnaSharedStoreUnavailableError) throw error;
    throw new AnaSharedStoreUnavailableError(
      error instanceof Error ? error.message : "Failed to initialize ANA SQLite store",
    );
  }
}

function runImmediate<T>(db: DatabaseSync, fn: () => T): T {
  try {
    db.exec("BEGIN IMMEDIATE");
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if transaction was not active
    }
    if (error instanceof AnaSharedStoreUnavailableError || error instanceof AnaLeaseLostError) {
      throw error;
    }
    throw new AnaSharedStoreUnavailableError(
      error instanceof Error ? error.message : "ANA SQLite transaction failed",
    );
  }
}

function getMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare("SELECT meta_value FROM ana_collector_meta WHERE meta_key = ?").get(key) as
    | { meta_value?: string }
    | undefined;
  return typeof row?.meta_value === "string" ? row.meta_value : null;
}

function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(`
    INSERT INTO ana_collector_meta (meta_key, meta_value)
    VALUES (?, ?)
    ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value
  `).run(key, value);
}

export function resolveAnaSharedStorePath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const raw = env.FLOODSIM_ANA_SHARED_STORE_PATH?.trim();
  return raw && isAbsolute(raw) ? raw : null;
}

export function createSqliteAnaSharedStore(options: {
  path: string;
  now?: () => number;
}): AnaSharedMeasurementStore {
  const now = options.now ?? Date.now;
  const db = openSqliteDatabase(options.path);

  return {
    isAtomicBackend: true,

    async acquireLease({ channelKey, executionId, ttlMs, cadenceMs }) {
      if (!channelKey || !executionId || !Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new Error("ANA lease parameters invalid");
      }
      return runImmediate(db, () => {
        const currentMs = now();
        const currentIso = new Date(currentMs).toISOString();
        const expiresIso = new Date(currentMs + ttlMs).toISOString();
        const existing = db
          .prepare(
            "SELECT owner_execution_id, expires_at_utc, last_success_at_utc FROM ana_leases WHERE channel_key = ?",
          )
          .get(channelKey) as
          | {
              owner_execution_id?: string;
              expires_at_utc?: string;
              last_success_at_utc?: string | null;
            }
          | undefined;

        if (existing?.last_success_at_utc && cadenceMs > 0) {
          const elapsed = currentMs - Date.parse(existing.last_success_at_utc);
          if (elapsed >= 0 && elapsed < cadenceMs) {
            return { acquired: false, reason: "cadence" as const };
          }
        }

        if (
          existing?.owner_execution_id &&
          existing.owner_execution_id !== "" &&
          existing.expires_at_utc &&
          Date.parse(existing.expires_at_utc) > currentMs
        ) {
          return {
            acquired: false,
            reason: "lease_held" as const,
            owner: existing.owner_execution_id,
          };
        }

        db.prepare(`
          INSERT INTO ana_leases (
            channel_key, owner_execution_id, acquired_at_utc, expires_at_utc,
            last_success_at_utc, collector_status, last_error_code
          ) VALUES (?, ?, ?, ?, NULL, 'running', NULL)
          ON CONFLICT(channel_key) DO UPDATE SET
            owner_execution_id = excluded.owner_execution_id,
            acquired_at_utc = excluded.acquired_at_utc,
            expires_at_utc = excluded.expires_at_utc,
            collector_status = 'running'
        `).run(channelKey, executionId, currentIso, expiresIso);

        setMeta(db, "last_run_at_utc", currentIso);
        setMeta(db, "last_execution_id", executionId);
        return { acquired: true as const };
      });
    },

    async releaseLease({ channelKey, executionId, outcome, errorCode }) {
      runImmediate(db, () => {
        const currentIso = new Date(now()).toISOString();
        const existing = db
          .prepare("SELECT owner_execution_id FROM ana_leases WHERE channel_key = ?")
          .get(channelKey) as { owner_execution_id?: string } | undefined;

        if (!existing || existing.owner_execution_id !== executionId) {
          throw new AnaLeaseLostError();
        }

        const code = outcome === "ok" ? null : (errorCode ?? outcome);
        db.prepare(`
          UPDATE ana_leases
          SET owner_execution_id = '',
              expires_at_utc = ?,
              last_success_at_utc = CASE WHEN ? = 'ok' THEN ? ELSE last_success_at_utc END,
              collector_status = ?,
              last_error_code = ?
          WHERE channel_key = ? AND owner_execution_id = ?
        `).run(currentIso, outcome, currentIso, outcome, code, channelKey, executionId);

        setMeta(db, "collector_status", outcome);
        if (outcome === "ok") {
          setMeta(db, "last_success_at_utc", currentIso);
          setMeta(db, "last_error_code", "");
        } else {
          setMeta(db, "last_failure_at_utc", currentIso);
          setMeta(db, "last_error_code", code ?? outcome);
        }
      });
    },

    async claimExecution(executionId: string, utcDate: string) {
      if (!executionId || typeof executionId !== "string") {
        throw new Error("ANA schedule executionId missing");
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(utcDate)) {
        throw new Error("ANA schedule utcDate invalid");
      }
      return runImmediate(db, () => {
        const existing = db
          .prepare("SELECT status FROM ana_executions WHERE execution_id = ?")
          .get(executionId) as { status?: string } | undefined;
        if (existing?.status === "in_progress") return "in_progress";
        if (existing?.status) return "duplicate";

        const timestamp = new Date(now()).toISOString();
        db.prepare(`
          INSERT INTO ana_executions (execution_id, utc_date, status, error_code, started_at_utc, finished_at_utc)
          VALUES (?, ?, 'in_progress', NULL, ?, NULL)
        `).run(executionId, utcDate, timestamp);
        setMeta(db, "last_run_at_utc", timestamp);
        setMeta(db, "last_execution_id", executionId);
        return "claimed";
      });
    },

    async releaseExecution(
      executionId: string,
      outcome: "ok" | "error" | "budget_exhausted",
      errorCode?: string | null,
    ) {
      runImmediate(db, () => {
        const timestamp = new Date(now()).toISOString();
        const code = outcome === "ok" ? null : (errorCode ?? outcome);
        db.prepare(`
          UPDATE ana_executions
          SET status = ?, error_code = ?, finished_at_utc = ?
          WHERE execution_id = ?
        `).run(outcome, code, timestamp, executionId);
        setMeta(db, "collector_status", outcome);
        if (outcome === "ok") {
          setMeta(db, "last_success_at_utc", timestamp);
          setMeta(db, "last_error_code", "");
        } else {
          setMeta(db, "last_failure_at_utc", timestamp);
          setMeta(db, "last_error_code", code ?? outcome);
        }
      });
    },

    async reserveDataQuery(utcDate: string, cap: number, classification: AnaMode = "observed") {
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(utcDate) ||
        !Number.isSafeInteger(cap) ||
        cap < 1 ||
        cap > ANA_MAX_DAILY_QUERIES
      ) {
        throw new Error("ANA budget reservation parameters invalid");
      }
      return runImmediate(db, () => {
        const row = db
          .prepare("SELECT query_count FROM ana_budget_daily WHERE utc_date = ? AND classification = ?")
          .get(utcDate, classification) as { query_count?: number } | undefined;
        const current = typeof row?.query_count === "number" ? row.query_count : 0;
        if (current >= cap) {
          return { allowed: false, count: current, cap };
        }
        const next = current + 1;
        const timestamp = new Date(now()).toISOString();
        db.prepare(`
          INSERT INTO ana_budget_daily (utc_date, classification, query_count, updated_at_utc)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(utc_date, classification) DO UPDATE SET
            query_count = excluded.query_count,
            updated_at_utc = excluded.updated_at_utc
        `).run(utcDate, classification, next, timestamp);
        return { allowed: true, count: next, cap };
      });
    },

    async getStatus(
      utcDate: string,
      cap: number,
      classification: AnaMode = "observed",
    ): Promise<AnaScheduleCoordinatorStatus> {
      try {
        const row = db
          .prepare("SELECT query_count FROM ana_budget_daily WHERE utc_date = ? AND classification = ?")
          .get(utcDate, classification) as { query_count?: number } | undefined;
        const rawStatus = getMeta(db, "collector_status");
        const collectorStatus: AnaScheduleCoordinatorStatus["collectorStatus"] =
          rawStatus === "ok" || rawStatus === "error" || rawStatus === "budget_exhausted"
            ? rawStatus
            : "idle";
        const lastErrorCode = getMeta(db, "last_error_code");
        return {
          utcDate,
          dailyQueryCount: typeof row?.query_count === "number" ? row.query_count : 0,
          dailyQueryCap: cap,
          collectorStatus,
          lastRunAtUtc: getMeta(db, "last_run_at_utc"),
          lastSuccessAtUtc: getMeta(db, "last_success_at_utc"),
          lastFailureAtUtc: getMeta(db, "last_failure_at_utc"),
          lastErrorCode: lastErrorCode && lastErrorCode.length > 0 ? lastErrorCode : null,
          lastExecutionId: getMeta(db, "last_execution_id"),
          atomicBackendConfigured: true,
        };
      } catch (error) {
        throw new AnaSharedStoreUnavailableError(
          error instanceof Error ? error.message : "Failed to read ANA SQLite status",
        );
      }
    },

    async saveSnapshot(snapshot: AnaSnapshot, fencing?: { channelKey: string; executionId: string }) {
      if (!isAnaSnapshot(snapshot)) {
        throw new Error("ANA snapshot rejected");
      }
      const retrievedMs = Date.parse(snapshot.retrievedAt);
      const minEligibleMs = retrievedMs - ANA_WINDOW_MS;
      const hasEligible = snapshot.rows.some(
        (row) => row.stageM !== null && Date.parse(row.measuredAt) > minEligibleMs,
      );

      return runImmediate(db, () => {
        if (fencing) {
          const lease = db
            .prepare("SELECT owner_execution_id, expires_at_utc FROM ana_leases WHERE channel_key = ?")
            .get(fencing.channelKey) as
            | { owner_execution_id?: string; expires_at_utc?: string }
            | undefined;
          if (
            !lease ||
            lease.owner_execution_id !== fencing.executionId ||
            !lease.expires_at_utc ||
            Date.parse(lease.expires_at_utc) <= now()
          ) {
            throw new AnaLeaseLostError();
          }
        }

        const metaKey = `last_retrieved_at_utc:${snapshot.classification}`;
        if (!hasEligible) {
          const minWindowIso = new Date(minEligibleMs).toISOString();
          const priorValid = db
            .prepare(`
              SELECT 1 AS found
              FROM ana_observations
              WHERE provider = ? AND station_id = ? AND classification = ?
                AND stage_m IS NOT NULL AND measured_at_utc > ?
              LIMIT 1
            `)
            .get(ANA_SOURCE, snapshot.stationId, snapshot.classification, minWindowIso) as
            | { found?: number }
            | undefined;
          const priorRetrieved = getMeta(db, metaKey);
          const priorAge = priorRetrieved ? retrievedMs - Date.parse(priorRetrieved) : Infinity;
          if (priorValid?.found === 1 && priorAge >= 0 && priorAge < ANA_WINDOW_MS) {
            return { savedRows: 0, skippedEmpty: true };
          }
        }

        const upsert = db.prepare(`
          INSERT INTO ana_observations (
            provider, station_id, measured_at_utc, updated_at_utc,
            stage_m, source_offset, classification, retrieved_at_utc
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(provider, station_id, classification, measured_at_utc) DO UPDATE SET
            updated_at_utc = excluded.updated_at_utc,
            stage_m = excluded.stage_m,
            source_offset = excluded.source_offset,
            retrieved_at_utc = excluded.retrieved_at_utc
          WHERE COALESCE(excluded.updated_at_utc, '') >= COALESCE(ana_observations.updated_at_utc, '')
        `);

        let savedRows = 0;
        for (const row of snapshot.rows) {
          const result = upsert.run(
            ANA_SOURCE,
            snapshot.stationId,
            row.measuredAt,
            row.updatedAt,
            row.stageM,
            snapshot.sourceOffset,
            snapshot.classification,
            snapshot.retrievedAt,
          );
          if (result.changes > 0) savedRows += 1;
        }

        setMeta(db, metaKey, snapshot.retrievedAt);
        setMeta(db, `source_offset:${snapshot.classification}`, snapshot.sourceOffset);
        return { savedRows, skippedEmpty: false };
      });
    },

    async readLatestSnapshot(classification: AnaMode, clock: () => number = now): Promise<AnaReading> {
      try {
        const timestamp = clock();
        const retrievedAt = getMeta(db, `last_retrieved_at_utc:${classification}`);
        const sourceOffset = getMeta(db, `source_offset:${classification}`);
        if (!retrievedAt || !sourceOffset) {
          return { classification, status: "unavailable", snapshot: null };
        }
        const consultationAge = timestamp - Date.parse(retrievedAt);
        if (consultationAge < 0 || consultationAge >= ANA_WINDOW_MS) {
          return { classification, status: "unavailable", snapshot: null };
        }

        const minMeasuredIso = new Date(timestamp - ANA_WINDOW_MS).toISOString();
        const dbRows = db
          .prepare(`
            SELECT measured_at_utc, updated_at_utc, stage_m
            FROM ana_observations
            WHERE provider = ? AND station_id = ? AND classification = ?
              AND measured_at_utc > ?
            ORDER BY measured_at_utc DESC
            LIMIT 300
          `)
          .all(ANA_SOURCE, ANA_STATION_ID, classification, minMeasuredIso) as Array<{
            measured_at_utc: string;
            updated_at_utc: string | null;
            stage_m: number | null;
          }>;

        const rows: AnaStage[] = dbRows.map((row) => ({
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
      } catch (error) {
        throw new AnaSharedStoreUnavailableError(
          error instanceof Error ? error.message : "Failed to read ANA SQLite observations",
        );
      }
    },

    close() {
      db.close();
    },
  };
}
