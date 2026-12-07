import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  ANA_STATION_ID,
  ANA_UNCONFIRMED_OFFSET,
  type AnaMode,
  type AnaSnapshot,
  type AnaStage,
} from "./anaContract.ts";
import { ANA_LOCAL_CADENCE_MS } from "./anaSnapshot.ts";

export const COLLECTOR_ARCHIVE_FILENAME = "collector_archive.sqlite";
export const ANA_MAX_DAILY_QUERIES = 96;
export const ANA_ARCHIVE_MAX_RETURN_ROWS = 4000;

export interface CollectorRunRecord {
  runId: string;
  stationId: string;
  startedAtUtc: string;
  finishedAtUtc: string;
  mode: AnaMode;
  status: "saved" | "skipped" | "failed" | "budget_exhausted";
  httpStatus: number | null;
  rowCount: number;
  errorCode: string | null;
}

export interface SanitizedCollectorArchiveStatus {
  collectorStatus: "idle" | "ok" | "error" | "budget_exhausted" | "uninitialized";
  dailyQueryCount: number;
  dailyQueryCap: number;
  lastRunAtUtc: string | null;
  lastSuccessAtUtc: string | null;
  lastFailureAtUtc: string | null;
  lastErrorCode: string | null;
  totalStoredObservations: number;
}

export interface ArchiveStageQueryResult {
  snapshot: AnaSnapshot;
  totalMatched: number;
}

export function isHostedServerlessRuntime(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return Boolean(env.VERCEL?.trim() || env.VERCEL_ENV?.trim());
}

export function resolveLocalDataDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  if (isHostedServerlessRuntime(env)) return null;
  const raw = env.FLOODSIM_LOCAL_DATA_DIR?.trim();
  if (!raw || !isAbsolute(raw)) return null;
  return raw;
}

export function utcDateKey(dateMs: number = Date.now()): string {
  return new Date(dateMs).toISOString().slice(0, 10);
}

function sanitizeErrorCode(code: string | null | undefined): string | null {
  if (!code) return null;
  const cleaned = code
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_:-]+/g, "_")
    .slice(0, 64);
  return cleaned || "ERROR";
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS collector_runs (
      run_id TEXT PRIMARY KEY,
      station_id TEXT NOT NULL,
      started_at_utc TEXT NOT NULL,
      finished_at_utc TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      http_status INTEGER,
      row_count INTEGER NOT NULL DEFAULT 0,
      error_code TEXT
    );

    CREATE TABLE IF NOT EXISTS daily_query_budget (
      utc_date TEXT NOT NULL,
      station_id TEXT NOT NULL,
      query_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (utc_date, station_id)
    );

    CREATE TABLE IF NOT EXISTS stage_observations (
      station_id TEXT NOT NULL,
      measured_at TEXT NOT NULL,
      source_updated_at TEXT NOT NULL,
      retrieved_at TEXT NOT NULL,
      published_at TEXT,
      stage_cm REAL,
      qc_status TEXT,
      source_offset TEXT NOT NULL,
      classification TEXT NOT NULL,
      conflict_flag INTEGER NOT NULL DEFAULT 0,
      raw_payload_sha256 TEXT NOT NULL,
      PRIMARY KEY (station_id, measured_at, source_updated_at)
    );

    CREATE INDEX IF NOT EXISTS idx_stage_observations_station_measured
      ON stage_observations (station_id, measured_at DESC);
  `);
}

export interface LocalHydroArchive {
  readonly dbPath: string;
  getDailyQueryCount(utcDate: string, stationId?: string): number;
  canConsumeDailyQuery(utcDate: string, stationId?: string, cap?: number): boolean;
  incrementDailyQueryCount(
    utcDate: string,
    stationId?: string,
    cap?: number,
  ): { allowed: boolean; count: number };
  recordRun(run: CollectorRunRecord): void;
  upsertSnapshotObservations(snapshot: AnaSnapshot, rawPayloadSha256: string): number;
  queryStageWindow(options: {
    stationId: string;
    fromIso: string;
    toIso: string;
    classification?: AnaMode;
    maxRows?: number;
  }): ArchiveStageQueryResult | null;
  getSanitizedStatus(
    utcDate?: string,
    stationId?: string,
    cap?: number,
  ): SanitizedCollectorArchiveStatus;
  close(): void;
}

function createArchiveWrapper(db: DatabaseSync, dbPath: string): LocalHydroArchive {
  const selectBudgetStmt = db.prepare(
    "SELECT query_count FROM daily_query_budget WHERE utc_date = ? AND station_id = ?",
  );
  const upsertBudgetStmt = db.prepare(`
    INSERT INTO daily_query_budget (utc_date, station_id, query_count)
    VALUES (?, ?, 1)
    ON CONFLICT (utc_date, station_id)
    DO UPDATE SET query_count = query_count + 1
  `);
  const insertRunStmt = db.prepare(`
    INSERT OR REPLACE INTO collector_runs
      (run_id, station_id, started_at_utc, finished_at_utc, mode, status, http_status, row_count, error_code)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const upsertStageStmt = db.prepare(`
    INSERT INTO stage_observations (
      station_id, measured_at, source_updated_at, retrieved_at, published_at,
      stage_cm, qc_status, source_offset, classification, conflict_flag, raw_payload_sha256
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (station_id, measured_at, source_updated_at)
    DO UPDATE SET
      retrieved_at = excluded.retrieved_at,
      published_at = excluded.published_at,
      stage_cm = excluded.stage_cm,
      qc_status = excluded.qc_status,
      source_offset = excluded.source_offset,
      classification = excluded.classification,
      conflict_flag = excluded.conflict_flag,
      raw_payload_sha256 = excluded.raw_payload_sha256
  `);

  let closed = false;

  return {
    dbPath,

    getDailyQueryCount(utcDate: string, stationId: string = ANA_STATION_ID): number {
      const row = selectBudgetStmt.get(utcDate, stationId) as
        | { query_count?: number }
        | undefined;
      return typeof row?.query_count === "number" ? row.query_count : 0;
    },

    canConsumeDailyQuery(
      utcDate: string,
      stationId: string = ANA_STATION_ID,
      cap: number = ANA_MAX_DAILY_QUERIES,
    ): boolean {
      return this.getDailyQueryCount(utcDate, stationId) < cap;
    },

    incrementDailyQueryCount(
      utcDate: string,
      stationId: string = ANA_STATION_ID,
      cap: number = ANA_MAX_DAILY_QUERIES,
    ): { allowed: boolean; count: number } {
      db.exec("BEGIN IMMEDIATE");
      try {
        const current = this.getDailyQueryCount(utcDate, stationId);
        if (current >= cap) {
          db.exec("COMMIT");
          return { allowed: false, count: current };
        }
        upsertBudgetStmt.run(utcDate, stationId);
        db.exec("COMMIT");
        return { allowed: true, count: current + 1 };
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore rollback error
        }
        throw error;
      }
    },

    recordRun(run: CollectorRunRecord): void {
      insertRunStmt.run(
        run.runId,
        run.stationId,
        run.startedAtUtc,
        run.finishedAtUtc,
        run.mode,
        run.status,
        run.httpStatus,
        run.rowCount,
        sanitizeErrorCode(run.errorCode),
      );
    },

    upsertSnapshotObservations(
      snapshot: AnaSnapshot,
      rawPayloadSha256: string,
    ): number {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const row of snapshot.rows) {
          const stageCm =
            row.rawStageCm !== undefined
              ? row.rawStageCm
              : row.stageM === null
                ? null
                : Math.round(row.stageM * 10000) / 100;
          upsertStageStmt.run(
            snapshot.stationId,
            row.measuredAt,
            row.updatedAt ?? "",
            snapshot.retrievedAt,
            row.publishedAt ?? snapshot.publishedAt ?? null,
            stageCm,
            row.qcStatus ?? null,
            snapshot.sourceOffset,
            snapshot.classification,
            row.conflict ? 1 : 0,
            rawPayloadSha256,
          );
        }
        db.exec("COMMIT");
        return snapshot.rows.length;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore rollback error
        }
        throw error;
      }
    },

    queryStageWindow(options: {
      stationId: string;
      fromIso: string;
      toIso: string;
      classification?: AnaMode;
      maxRows?: number;
    }): ArchiveStageQueryResult | null {
      const maxRows = Math.min(
        ANA_ARCHIVE_MAX_RETURN_ROWS,
        Math.max(1, options.maxRows ?? ANA_ARCHIVE_MAX_RETURN_ROWS),
      );
      const rows = db
        .prepare(
          `
          SELECT
            station_id,
            measured_at,
            source_updated_at,
            retrieved_at,
            published_at,
            stage_cm,
            qc_status,
            source_offset,
            classification,
            conflict_flag
          FROM stage_observations
          WHERE station_id = ?
            AND (? IS NULL OR classification = ?)
            AND (
              (source_offset != ? AND measured_at >= ? AND measured_at <= ?)
              OR (source_offset = ? AND retrieved_at >= ? AND retrieved_at <= ?)
            )
          ORDER BY measured_at DESC, source_updated_at DESC
          `,
        )
        .all(
          options.stationId,
          options.classification ?? null,
          options.classification ?? null,
          ANA_UNCONFIRMED_OFFSET,
          options.fromIso,
          options.toIso,
          ANA_UNCONFIRMED_OFFSET,
          options.fromIso,
          options.toIso,
        ) as Array<{
        station_id: string;
        measured_at: string;
        source_updated_at: string;
        retrieved_at: string;
        published_at: string | null;
        stage_cm: number | null;
        qc_status: string | null;
        source_offset: string;
        classification: string;
        conflict_flag: number;
      }>;

      if (rows.length === 0) return null;

      // Determine dominant metadata deterministically from the newest retrieved_at
      // (tie-broken by measured_at DESC, source_updated_at DESC) before collapsing rows.
      let newestRow = rows[0];
      for (let i = 1; i < rows.length; i += 1) {
        const candidate = rows[i];
        if (
          candidate.retrieved_at > newestRow.retrieved_at ||
          (candidate.retrieved_at === newestRow.retrieved_at &&
            (candidate.measured_at > newestRow.measured_at ||
              (candidate.measured_at === newestRow.measured_at &&
                candidate.source_updated_at > newestRow.source_updated_at)))
        ) {
          newestRow = candidate;
        }
      }
      const latestRetrievedAt = newestRow.retrieved_at;
      const dominantOffset = newestRow.source_offset;
      const dominantClassification =
        newestRow.classification === "synthetic" ? "synthetic" : "observed";

      // Collapse multiple revisions for the same measured_at by selecting max source_updated_at.
      const collapsed = new Map<string, AnaStage>();

      for (const rec of rows) {
        const recClassification =
          rec.classification === "synthetic" ? "synthetic" : "observed";
        if (
          rec.source_offset !== dominantOffset ||
          recClassification !== dominantClassification
        ) {
          continue;
        }
        if (collapsed.has(rec.measured_at)) {
          continue;
        }
        const conflict = rec.conflict_flag === 1;
        const stageM =
          conflict || rec.stage_cm === null
            ? null
            : Math.round((rec.stage_cm / 100) * 10000) / 10000;
        const stage: AnaStage = {
          measuredAt: rec.measured_at,
          updatedAt: rec.source_updated_at || null,
          stageM,
          ...(rec.published_at !== null ? { publishedAt: rec.published_at } : {}),
          ...(rec.stage_cm !== null ? { rawStageCm: rec.stage_cm } : {}),
          unitOriginal: "cm",
          ...(rec.qc_status !== null ? { qcStatus: rec.qc_status } : {}),
          ...(conflict ? { conflict: true } : {}),
        };
        collapsed.set(rec.measured_at, stage);
      }

      const stageRows = Array.from(collapsed.values())
        .sort((a, b) => b.measuredAt.localeCompare(a.measuredAt))
        .slice(0, maxRows);

      if (stageRows.length === 0) return null;

      return {
        snapshot: {
          classification: dominantClassification,
          stationId: ANA_STATION_ID,
          sourceOffset: dominantOffset,
          retrievedAt: latestRetrievedAt,
          cadenceMs: ANA_LOCAL_CADENCE_MS,
          rows: stageRows,
        },
        totalMatched: collapsed.size,
      };
    },

    getSanitizedStatus(
      utcDate: string = utcDateKey(),
      stationId: string = ANA_STATION_ID,
      cap: number = ANA_MAX_DAILY_QUERIES,
    ): SanitizedCollectorArchiveStatus {
      const dailyQueryCount = this.getDailyQueryCount(utcDate, stationId);
      const lastRun = db
        .prepare(
          `
          SELECT finished_at_utc, status, error_code
          FROM collector_runs
          WHERE station_id = ?
          ORDER BY finished_at_utc DESC
          LIMIT 1
          `,
        )
        .get(stationId) as
        | { finished_at_utc?: string; status?: string; error_code?: string | null }
        | undefined;

      const lastSuccess = db
        .prepare(
          `
          SELECT finished_at_utc
          FROM collector_runs
          WHERE station_id = ? AND status = 'saved'
          ORDER BY finished_at_utc DESC
          LIMIT 1
          `,
        )
        .get(stationId) as { finished_at_utc?: string } | undefined;

      const lastFailure = db
        .prepare(
          `
          SELECT finished_at_utc, error_code
          FROM collector_runs
          WHERE station_id = ? AND status IN ('failed', 'budget_exhausted')
          ORDER BY finished_at_utc DESC
          LIMIT 1
          `,
        )
        .get(stationId) as { finished_at_utc?: string; error_code?: string | null } | undefined;

      const totalRow = db
        .prepare("SELECT COUNT(*) AS cnt FROM stage_observations WHERE station_id = ?")
        .get(stationId) as { cnt?: number } | undefined;

      let collectorStatus: SanitizedCollectorArchiveStatus["collectorStatus"] = "idle";
      if (lastRun?.status === "saved" || lastRun?.status === "skipped") {
        collectorStatus = "ok";
      } else if (lastRun?.status === "budget_exhausted") {
        collectorStatus = "budget_exhausted";
      } else if (lastRun?.status === "failed") {
        collectorStatus = "error";
      }

      return {
        collectorStatus,
        dailyQueryCount,
        dailyQueryCap: cap,
        lastRunAtUtc: lastRun?.finished_at_utc ?? null,
        lastSuccessAtUtc: lastSuccess?.finished_at_utc ?? null,
        lastFailureAtUtc: lastFailure?.finished_at_utc ?? null,
        lastErrorCode: lastRun?.error_code ?? lastFailure?.error_code ?? null,
        totalStoredObservations: typeof totalRow?.cnt === "number" ? totalRow.cnt : 0,
      };
    },

    close(): void {
      if (!closed) {
        closed = true;
        db.close();
      }
    },
  };
}

export function openLocalArchive(localDataDir: string): LocalHydroArchive {
  if (isHostedServerlessRuntime(process.env)) {
    throw new Error("Local SQLite archive is disabled on Vercel serverless runtime");
  }
  if (!localDataDir || !isAbsolute(localDataDir)) {
    throw new Error("FLOODSIM_LOCAL_DATA_DIR must be an absolute path");
  }
  mkdirSync(localDataDir, { recursive: true, mode: 0o700 });
  const dbPath = join(localDataDir, COLLECTOR_ARCHIVE_FILENAME);
  const require = createRequire(import.meta.url);
  const { DatabaseSync: SqliteDatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const db = new SqliteDatabaseSync(dbPath);
  initSchema(db);
  return createArchiveWrapper(db, dbPath);
}

export function readLocalArchiveStatus(
  localDataDir: string,
  utcDate: string = utcDateKey(),
  stationId: string = ANA_STATION_ID,
  cap: number = ANA_MAX_DAILY_QUERIES,
): SanitizedCollectorArchiveStatus {
  if (!localDataDir || !isAbsolute(localDataDir)) {
    return {
      collectorStatus: "uninitialized",
      dailyQueryCount: 0,
      dailyQueryCap: cap,
      lastRunAtUtc: null,
      lastSuccessAtUtc: null,
      lastFailureAtUtc: null,
      lastErrorCode: null,
      totalStoredObservations: 0,
    };
  }
  const dbPath = join(localDataDir, COLLECTOR_ARCHIVE_FILENAME);
  if (!existsSync(dbPath)) {
    return {
      collectorStatus: "uninitialized",
      dailyQueryCount: 0,
      dailyQueryCap: cap,
      lastRunAtUtc: null,
      lastSuccessAtUtc: null,
      lastFailureAtUtc: null,
      lastErrorCode: null,
      totalStoredObservations: 0,
    };
  }
  const archive = openLocalArchive(localDataDir);
  try {
    return archive.getSanitizedStatus(utcDate, stationId, cap);
  } finally {
    archive.close();
  }
}

export function queryLocalArchiveWindow(
  localDataDir: string,
  options: {
    stationId: string;
    fromIso: string;
    toIso: string;
    classification?: AnaMode;
    maxRows?: number;
  },
): ArchiveStageQueryResult | null {
  if (!localDataDir || !isAbsolute(localDataDir)) return null;
  const dbPath = join(localDataDir, COLLECTOR_ARCHIVE_FILENAME);
  if (!existsSync(dbPath)) return null;
  const archive = openLocalArchive(localDataDir);
  try {
    return archive.queryStageWindow(options);
  } finally {
    archive.close();
  }
}
