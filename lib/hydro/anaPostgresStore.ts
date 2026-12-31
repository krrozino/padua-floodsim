import { createHash } from "node:crypto";
import {
  ANA_ARCHIVE_VERSION, checkSummaryRange, reconcileStage, summarizeStages,
  type AnaIngestCounts, type AnaResolution, type AnaStageSummary,
} from "./anaArchive.ts";
export type { AnaStageSummary } from "./anaArchive.ts";
import { isIP } from "node:net";
import {
  ANA_POLL_MS,
  ANA_MAX_BYTES,
  ANA_UNCONFIRMED_OFFSET,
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

export interface PgQueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount?: number | null;
}

export interface PgQueryable {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<T>>;
}

export interface PgClientConnection extends PgQueryable {
  release?: () => void;
}

export interface PgPoolOrClient extends PgQueryable {
  connect?: () => Promise<PgClientConnection>;
  end?: () => Promise<void>;
}

const ALLOWED_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);
const ALLOWED_CHANNEL_BINDINGS = new Set(["require", "prefer"]);
const ALLOWED_QUERY_PARAMS = new Set(["sslmode", "channel_binding", "application_name"]);
const SAFE_APPLICATION_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export interface ResolvedAnaPostgresPoolConfig {
  host: string;
  port: number;
  database: string;
  user?: string;
  password?: string;
  ssl: {
    rejectUnauthorized: true;
    servername?: string;
  };
  connectionTimeoutMillis: number;
  max: number;
}

/**
 * Parses `FLOODSIM_ANA_SHARED_POSTGRES_URL` into explicit `pg.Pool` fields
 * without forwarding `connectionString`, so `pg-connection-string` cannot
 * override strict TLS certificate and hostname verification.
 */
export function resolveAnaSharedPostgresConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedAnaPostgresPoolConfig | null {
  const raw = env.FLOODSIM_ANA_SHARED_POSTGRES_URL?.trim();
  if (!raw) return null;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AnaSharedStoreUnavailableError("FLOODSIM_ANA_SHARED_POSTGRES_URL inválido.");
  }

  if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") || !parsed.hostname) {
    throw new AnaSharedStoreUnavailableError(
      "FLOODSIM_ANA_SHARED_POSTGRES_URL deve usar protocolo postgres:// ou postgresql:// com host válido.",
    );
  }

  if (parsed.hash) {
    throw new AnaSharedStoreUnavailableError(
      "FLOODSIM_ANA_SHARED_POSTGRES_URL não pode conter fragmento.",
    );
  }

  const rawHost = parsed.hostname;
  const host = rawHost.startsWith("[") && rawHost.endsWith("]")
    ? rawHost.slice(1, -1)
    : rawHost;
  if (!host || /[\s,%]/.test(host)) {
    throw new AnaSharedStoreUnavailableError(
      "FLOODSIM_ANA_SHARED_POSTGRES_URL com host inválido.",
    );
  }

  let port = 5432;
  if (parsed.port !== "") {
    if (!/^\d+$/.test(parsed.port)) {
      throw new AnaSharedStoreUnavailableError(
        "FLOODSIM_ANA_SHARED_POSTGRES_URL com porta inválida.",
      );
    }
    const parsedPort = Number(parsed.port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new AnaSharedStoreUnavailableError(
        "FLOODSIM_ANA_SHARED_POSTGRES_URL com porta inválida.",
      );
    }
    port = parsedPort;
  }

  const rawPath = parsed.pathname.startsWith("/") ? parsed.pathname.slice(1) : parsed.pathname;
  let database: string;
  try {
    database = decodeURIComponent(rawPath).trim();
  } catch {
    throw new AnaSharedStoreUnavailableError(
      "FLOODSIM_ANA_SHARED_POSTGRES_URL com nome de banco inválido.",
    );
  }
  if (!database || database.includes("/") || /[\r\n\0]/.test(database)) {
    throw new AnaSharedStoreUnavailableError(
      "FLOODSIM_ANA_SHARED_POSTGRES_URL deve informar um nome de banco válido.",
    );
  }

  let user: string | undefined;
  let password: string | undefined;
  try {
    if (parsed.username !== "") {
      user = decodeURIComponent(parsed.username);
    }
    if (parsed.password !== "") {
      password = decodeURIComponent(parsed.password);
    }
  } catch {
    throw new AnaSharedStoreUnavailableError(
      "FLOODSIM_ANA_SHARED_POSTGRES_URL com credenciais inválidas.",
    );
  }
  if (password !== undefined && user === undefined) {
    throw new AnaSharedStoreUnavailableError(
      "FLOODSIM_ANA_SHARED_POSTGRES_URL com credenciais incompletas.",
    );
  }

  const seenKeys = new Set<string>();
  for (const [key, value] of parsed.searchParams.entries()) {
    const normalizedKey = key.trim().toLowerCase();
    if (!ALLOWED_QUERY_PARAMS.has(normalizedKey)) {
      throw new AnaSharedStoreUnavailableError(
        "FLOODSIM_ANA_SHARED_POSTGRES_URL contém parâmetro de conexão não permitido.",
      );
    }
    if (seenKeys.has(normalizedKey)) {
      throw new AnaSharedStoreUnavailableError(
        "FLOODSIM_ANA_SHARED_POSTGRES_URL contém parâmetro de conexão duplicado.",
      );
    }
    seenKeys.add(normalizedKey);

    const normalizedValue = value.trim();
    if (normalizedKey === "sslmode") {
      if (!ALLOWED_SSL_MODES.has(normalizedValue.toLowerCase())) {
        throw new AnaSharedStoreUnavailableError(
          "FLOODSIM_ANA_SHARED_POSTGRES_URL exige sslmode válido com TLS estrito.",
        );
      }
    } else if (normalizedKey === "channel_binding") {
      if (!ALLOWED_CHANNEL_BINDINGS.has(normalizedValue.toLowerCase())) {
        throw new AnaSharedStoreUnavailableError(
          "FLOODSIM_ANA_SHARED_POSTGRES_URL com channel_binding não permitido.",
        );
      }
    } else if (normalizedKey === "application_name") {
      if (!SAFE_APPLICATION_NAME_RE.test(normalizedValue)) {
        throw new AnaSharedStoreUnavailableError(
          "FLOODSIM_ANA_SHARED_POSTGRES_URL com application_name inválido.",
        );
      }
    }
  }

  return {
    host,
    port,
    database,
    ...(user !== undefined ? { user } : {}),
    ...(password !== undefined ? { password } : {}),
    ssl: {
      rejectUnauthorized: true,
      ...(isIP(host) === 0 ? { servername: host } : {}),
    },
    connectionTimeoutMillis: 5_000,
    max: 4,
  };
}

function sanitizePostgresErrorMessage(_error: unknown, fallback: string): string {
  // Driver and server messages can include hosts, roles, query text and values.
  return fallback;
}

async function queryOnPinned<T = Record<string, unknown>>(
  conn: PgQueryable,
  text: string,
  values?: unknown[],
): Promise<PgQueryResult<T>> {
  try {
    return await conn.query<T>(text, values);
  } catch (error) {
    throw new AnaSharedStoreUnavailableError(
      sanitizePostgresErrorMessage(error, "PostgreSQL ANA store unavailable"),
    );
  }
}

/**
 * Acquires a pinned connection when `connect()` is available (e.g., pg.Pool)
 * and executes BEGIN / COMMIT / ROLLBACK on that exact connection.
 */
async function withPinnedTransaction<T>(
  client: PgPoolOrClient,
  fn: (conn: PgQueryable) => Promise<T>,
): Promise<T> {
  let conn: PgClientConnection;
  let shouldRelease = false;
  try {
    if (typeof client.connect === "function") {
      conn = await client.connect();
      shouldRelease = true;
    } else {
      conn = client;
    }
  } catch (error) {
    throw new AnaSharedStoreUnavailableError(
      sanitizePostgresErrorMessage(error, "Failed to acquire pinned PostgreSQL connection"),
    );
  }

  try {
    await queryOnPinned(conn, "BEGIN");
    const result = await fn(conn);
    await queryOnPinned(conn, "COMMIT");
    return result;
  } catch (error) {
    try {
      await conn.query("ROLLBACK");
    } catch {
      // Ignore rollback failure if connection dropped
    }
    if (error instanceof AnaSharedStoreUnavailableError || error instanceof AnaLeaseLostError) {
      throw error;
    }
    throw new AnaSharedStoreUnavailableError(
      sanitizePostgresErrorMessage(error, "PostgreSQL transaction failed"),
    );
  } finally {
    if (shouldRelease) {
      conn.release?.();
    }
  }
}

// v2 is additive. Deploy separately using the schema owner. Runtime readers
// never run DDL and only consume the managed UTC observations.
export const ANA_ARCHIVE_MIGRATION_V2 = `
ALTER TABLE ana_observations ADD COLUMN IF NOT EXISTS record_json JSONB;
ALTER TABLE ana_observations ADD COLUMN IF NOT EXISTS record_hash TEXT;
ALTER TABLE ana_executions ADD COLUMN IF NOT EXISTS channel_key TEXT;
ALTER TABLE ana_executions ADD COLUMN IF NOT EXISTS auth_attempts INTEGER;
ALTER TABLE ana_executions ADD COLUMN IF NOT EXISTS ingest_counts JSONB;
CREATE INDEX IF NOT EXISTS ana_executions_channel_time
  ON ana_executions(channel_key, started_at_utc DESC);
CREATE TABLE IF NOT EXISTS ana_stage_revisions (
  station_id TEXT NOT NULL CHECK (station_id = '58790002'),
  classification TEXT NOT NULL CHECK (classification IN ('observed','synthetic')),
  measured_at_utc TEXT NOT NULL,
  retrieved_at_utc TEXT NOT NULL,
  record_hash TEXT NOT NULL,
  record_json JSONB NOT NULL,
  PRIMARY KEY (station_id, classification, measured_at_utc, record_hash)
);
CREATE TABLE IF NOT EXISTS ana_stage_hourly (
  station_id TEXT NOT NULL CHECK (station_id = '58790002'),
  classification TEXT NOT NULL CHECK (classification IN ('observed','synthetic')),
  start_utc TEXT NOT NULL,
  summary JSONB NOT NULL,
  PRIMARY KEY (station_id, classification, start_utc)
);
CREATE TABLE IF NOT EXISTS ana_attempts (
  utc_date TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (classification IN ('observed','synthetic')),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 96),
  execution_id TEXT NOT NULL,
  reserved_at_utc TEXT NOT NULL,
  PRIMARY KEY (utc_date, classification, ordinal),
  FOREIGN KEY (utc_date, classification) REFERENCES ana_budget_daily(utc_date, classification)
);
`;

const ANA_SCHEMA_ADVISORY_LOCK_KEY = 58790002;

export async function ensureAnaPostgresSchema(client: PgPoolOrClient): Promise<void> {
  const statements = ANA_POSTGRES_SCHEMA_SQL.split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  await withPinnedTransaction(client, async (conn) => {
    await queryOnPinned(conn, `SELECT pg_advisory_xact_lock(${ANA_SCHEMA_ADVISORY_LOCK_KEY})`);
    for (const stmt of statements) {
      await queryOnPinned(conn, stmt);
    }
  });
}

export const ANA_POSTGRES_SCHEMA_SQL = `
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
  stage_m DOUBLE PRECISION,
  source_offset TEXT NOT NULL,
  classification TEXT NOT NULL,
  retrieved_at_utc TEXT NOT NULL,
  PRIMARY KEY (provider, station_id, classification, measured_at_utc)
);

CREATE TABLE IF NOT EXISTS ana_collector_meta (
  meta_key TEXT PRIMARY KEY,
  meta_value TEXT NOT NULL
);
${ANA_ARCHIVE_MIGRATION_V2}
`;

type StoredRecord = {
  stage: AnaStage;
  sourceOffset: string;
  processing: string;
  endpoint: string;
  candidates?: AnaSnapshot["conflicts"];
  rainfall?: AnaSnapshot["rainfall"];
};
type CurrentRow = {
  measured_at_utc: string;
  updated_at_utc: string | null;
  stage_m: number | null;
  record_json?: StoredRecord;
  retrieved_at_utc: string;
  record_hash: string;
};

async function sealedHours(
  conn: PgQueryable, mode: AnaMode, fromUtc: string, toUtc: string,
): Promise<AnaStageSummary[]> {
  const result = await queryOnPinned<{ summary: AnaStageSummary }>(conn,
    `SELECT summary FROM ana_stage_hourly WHERE station_id = $1 AND classification = $2
       AND start_utc >= $3 AND start_utc < $4 ORDER BY start_utc ASC`,
    [ANA_STATION_ID, mode, fromUtc, toUtc]);
  return result.rows.map(row => row.summary);
}

export const ANA_MAINTENANCE_SCOPE = "maintenance_scope_v2";

async function requireArchiveScope(conn: PgQueryable, mode: AnaMode) {
  const scope = await queryOnPinned<{meta_value: string}>(conn,
    "SELECT meta_value FROM ana_collector_meta WHERE meta_key = $1", [ANA_MAINTENANCE_SCOPE]);
  if (scope.rows.length !== 1 || scope.rows[0].meta_value !== `ana:${ANA_STATION_ID}:${mode}`) {
    throw new AnaSharedStoreUnavailableError("ANA archive scope not confirmed");
  }
}

async function lockArchive(conn: PgQueryable, mode: AnaMode) {
  await requireArchiveScope(conn, mode);
  await queryOnPinned(conn, "SELECT pg_advisory_xact_lock($1, $2)",
    [ANA_SCHEMA_ADVISORY_LOCK_KEY, mode === "observed" ? 1 : 2]);
}

// Freeze only the expiring prefix, retaining editable records for the full
// rolling window. Deletion, aggregation and expiry of revisions commit together.
async function compactArchive(conn: PgQueryable, mode: AnaMode, cutoff: string) {
  const expired = await queryOnPinned<{ record_json: StoredRecord }>(conn,
    `DELETE FROM ana_observations WHERE provider = $1 AND station_id = $2
       AND classification = $3 AND measured_at_utc <= $4 AND record_json IS NOT NULL
       RETURNING record_json`, [ANA_SOURCE, ANA_STATION_ID, mode, cutoff]);
  await queryOnPinned(conn,
    `DELETE FROM ana_stage_revisions WHERE station_id = $1 AND classification = $2
       AND measured_at_utc <= $3`, [ANA_STATION_ID, mode, cutoff]);
  if (expired.rows.length === 0) return;
  const rows = expired.rows.map(row => row.record_json.stage)
    .sort((a, b) => a.measuredAt.localeCompare(b.measuredAt));
  const start = rows[0].measuredAt.slice(0, 13) + ":00:00.000Z";
  const prefix = await sealedHours(conn, mode, start, cutoff);
  const summaries = summarizeStages(mode, "hour", prefix, rows);
  await queryOnPinned(conn,
    `INSERT INTO ana_stage_hourly (station_id, classification, start_utc, summary)
       SELECT $1, $2, item->>'startUtc', item FROM jsonb_array_elements($3::jsonb) item
       ON CONFLICT (station_id, classification, start_utc) DO UPDATE SET summary = EXCLUDED.summary`,
    [ANA_STATION_ID, mode, JSON.stringify(summaries)]);
}

interface AnaArchiveStore extends AnaSharedMeasurementStore {
  applyRetention(mode: AnaMode): Promise<void>;
  readSummaries(mode: AnaMode, fromUtc: string, toUtc: string, resolution: AnaResolution): Promise<AnaStageSummary[]>;
}

export function createPostgresAnaSharedStore(options: {
  client: PgPoolOrClient;
  now?: () => number;
  staleConsultationMs?: number;
}): AnaArchiveStore {
  const { client } = options;
  const now = options.now ?? Date.now;
  const staleConsultationMs = options.staleConsultationMs ?? 2 * ANA_POLL_MS;
  const queryOn = queryOnPinned;
  const withTransaction = <T>(fn: (conn: PgQueryable) => Promise<T>): Promise<T> =>
    withPinnedTransaction(client, fn);

  return {
    isAtomicBackend: true,

    async applyRetention(mode) {
      return withTransaction(async conn => {
        await lockArchive(conn, mode);
        await compactArchive(conn, mode, new Date(now() - ANA_WINDOW_MS).toISOString());
      });
    },

    async readSummaries(mode, fromUtc, toUtc, resolution) {
      checkSummaryRange(fromUtc, toUtc, resolution);
      return withTransaction(async conn => {
        await queryOn(conn, "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const sealed = await sealedHours(conn, mode, fromUtc, toUtc);
        const rows = await queryOn<{ record_json: StoredRecord }>(conn,
          `SELECT record_json FROM ana_observations WHERE provider = $1 AND station_id = $2
             AND classification = $3 AND measured_at_utc >= $4 AND measured_at_utc < $5
             AND record_json IS NOT NULL ORDER BY measured_at_utc ASC`,
          [ANA_SOURCE, ANA_STATION_ID, mode, fromUtc, toUtc]);
        return summarizeStages(mode, resolution, sealed, rows.rows.map(row => row.record_json.stage));
      });
    },

    async acquireLease({ channelKey, executionId, ttlMs, cadenceMs }) {
      if (!channelKey || !executionId || !Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new Error("ANA lease parameters invalid");
      }
      return withTransaction(async (conn) => {
        const mode = channelKey === `observed:${ANA_STATION_ID}` ? "observed" :
          channelKey === `synthetic:${ANA_STATION_ID}` ? "synthetic" : null;
        if (!mode) throw new AnaSharedStoreUnavailableError("Invalid ANA channel");
        await requireArchiveScope(conn, mode);
        const currentMs = now();
        const currentIso = new Date(currentMs).toISOString();
        const expiresIso = new Date(currentMs + ttlMs).toISOString();
        // Seed missing channel row atomically so concurrent callers serialize on FOR UPDATE.
        await queryOn(
          conn,
          `INSERT INTO ana_leases (
             channel_key, owner_execution_id, acquired_at_utc, expires_at_utc,
             last_success_at_utc, collector_status, last_error_code
           ) VALUES ($1, '', $2, $2, NULL, 'idle', NULL)
           ON CONFLICT (channel_key) DO NOTHING`,
          [channelKey, currentIso],
        );
        const existing = await queryOn<{
          owner_execution_id: string;
          expires_at_utc: string;
          last_success_at_utc: string | null;
        }>(
          conn,
          `SELECT owner_execution_id, expires_at_utc, last_success_at_utc
           FROM ana_leases WHERE channel_key = $1 FOR UPDATE`,
          [channelKey],
        );
        const row = existing.rows[0];
        if (row?.last_success_at_utc && cadenceMs > 0) {
          const elapsed = currentMs - Date.parse(row.last_success_at_utc);
          if (!Number.isFinite(elapsed) || elapsed < cadenceMs) {
            return { acquired: false, reason: "cadence" as const };
          }
        }
        if (
          row?.owner_execution_id &&
          row.owner_execution_id !== "" &&
          row.expires_at_utc &&
          Date.parse(row.expires_at_utc) > currentMs
        ) {
          return { acquired: false, reason: "lease_held" as const, owner: row.owner_execution_id };
        }

        const previous = await queryOn(conn,
          "SELECT status FROM ana_executions WHERE execution_id = $1", [executionId]);
        if (previous.rows.length) return { acquired: false, reason: "cadence" as const };
        await queryOn(conn, `INSERT INTO ana_executions
            (execution_id, utc_date, status, started_at_utc, channel_key)
          VALUES ($1, $2, 'in_progress', $3, $4)`,
          [executionId, currentIso.slice(0, 10), currentIso, channelKey]);

        await queryOn(
          conn,
          `INSERT INTO ana_leases (
             channel_key, owner_execution_id, acquired_at_utc, expires_at_utc,
             last_success_at_utc, collector_status, last_error_code
           ) VALUES ($1, $2, $3, $4, NULL, 'running', NULL)
           ON CONFLICT (channel_key) DO UPDATE SET
             owner_execution_id = EXCLUDED.owner_execution_id,
             acquired_at_utc = EXCLUDED.acquired_at_utc,
             expires_at_utc = EXCLUDED.expires_at_utc,
             collector_status = 'running'`,
          [channelKey, executionId, currentIso, expiresIso],
        );
        await queryOn(
          conn,
          `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_run_at_utc', $1)
           ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          [currentIso],
        );
        await queryOn(
          conn,
          `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_execution_id', $1)
           ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          [executionId],
        );
        return { acquired: true as const };
      });
    },

    async releaseLease({ channelKey, executionId, outcome, errorCode, authAttempts }) {
      await withTransaction(async (conn) => {
        const currentIso = new Date(now()).toISOString();
        const existing = await queryOn<{ owner_execution_id: string }>(
          conn,
          `SELECT owner_execution_id FROM ana_leases WHERE channel_key = $1 FOR UPDATE`,
          [channelKey],
        );
        if (!existing.rows[0] || existing.rows[0].owner_execution_id !== executionId) {
          throw new AnaLeaseLostError();
        }
        const code = outcome === "ok" ? null : (errorCode ?? outcome);
        await queryOn(conn,
          `UPDATE ana_executions SET status = $1, error_code = $2, finished_at_utc = $3,
             auth_attempts = $4 WHERE execution_id = $5 AND channel_key = $6`,
          [outcome, code, currentIso, authAttempts ?? null, executionId, channelKey]);
        await queryOn(
          conn,
          `UPDATE ana_leases
           SET owner_execution_id = '',
               expires_at_utc = $1,
               last_success_at_utc = CASE WHEN $2 = 'ok' THEN $1 ELSE last_success_at_utc END,
               collector_status = $2,
               last_error_code = $3
           WHERE channel_key = $4 AND owner_execution_id = $5`,
          [currentIso, outcome, code, channelKey, executionId],
        );
        await queryOn(
          conn,
          `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('collector_status', $1)
           ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          [outcome],
        );
        if (outcome === "ok") {
          await queryOn(
            conn,
            `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_success_at_utc', $1)
             ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
            [currentIso],
          );
          await queryOn(
            conn,
            `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_error_code', '')
             ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          );
        } else {
          await queryOn(
            conn,
            `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_failure_at_utc', $1)
             ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
            [currentIso],
          );
          await queryOn(
            conn,
            `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_error_code', $1)
             ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
            [code ?? outcome],
          );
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
      return withTransaction(async (conn) => {
        const timestamp = new Date(now()).toISOString();
        const inserted = await queryOn<{ status: string }>(
          conn,
          `INSERT INTO ana_executions (execution_id, utc_date, status, error_code, started_at_utc, finished_at_utc)
           VALUES ($1, $2, 'in_progress', NULL, $3, NULL)
           ON CONFLICT (execution_id) DO NOTHING
           RETURNING status`,
          [executionId, utcDate, timestamp],
        );
        if (inserted.rows.length > 0) {
          await queryOn(
            conn,
            `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_run_at_utc', $1)
             ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
            [timestamp],
          );
          await queryOn(
            conn,
            `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_execution_id', $1)
             ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
            [executionId],
          );
          return "claimed" as const;
        }
        const existing = await queryOn<{ status: string }>(
          conn,
          `SELECT status FROM ana_executions WHERE execution_id = $1`,
          [executionId],
        );
        return existing.rows[0]?.status === "in_progress" ? ("in_progress" as const) : ("duplicate" as const);
      });
    },

    async releaseExecution(
      executionId: string,
      outcome: "ok" | "error" | "budget_exhausted",
      errorCode?: string | null,
    ) {
      await withTransaction(async (conn) => {
        const timestamp = new Date(now()).toISOString();
        const code = outcome === "ok" ? null : (errorCode ?? outcome);
        await queryOn(
          conn,
          `UPDATE ana_executions SET status = $1, error_code = $2, finished_at_utc = $3 WHERE execution_id = $4`,
          [outcome, code, timestamp, executionId],
        );
        await queryOn(
          conn,
          `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('collector_status', $1)
           ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          [outcome],
        );
        if (outcome === "ok") {
          await queryOn(
            conn,
            `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_success_at_utc', $1)
             ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
            [timestamp],
          );
          await queryOn(
            conn,
            `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_error_code', '')
             ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          );
        } else {
          await queryOn(
            conn,
            `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_failure_at_utc', $1)
             ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
            [timestamp],
          );
          await queryOn(
            conn,
            `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ('last_error_code', $1)
             ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
            [code ?? outcome],
          );
        }
      });
    },

    async reserveDataQuery(utcDate: string, cap: number, classification: AnaMode = "observed", fencing) {
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(utcDate) ||
        !Number.isSafeInteger(cap) ||
        cap < 1 ||
        cap > ANA_MAX_DAILY_QUERIES
      ) {
        throw new Error("ANA budget reservation parameters invalid");
      }
      return withTransaction(async (conn) => {
        await requireArchiveScope(conn, classification);
        const timestamp = new Date(now()).toISOString();
        if (fencing) {
          const lease = await queryOn<{ owner_execution_id: string; expires_at_utc: string }>(
            conn, "SELECT owner_execution_id, expires_at_utc FROM ana_leases WHERE channel_key = $1 FOR UPDATE",
            [fencing.channelKey],
          );
          const row = lease.rows[0];
          if (fencing.channelKey !== `${classification}:${ANA_STATION_ID}` || !row ||
              row.owner_execution_id !== fencing.executionId || !(Date.parse(row.expires_at_utc) > now()) ||
              utcDate !== new Date(now()).toISOString().slice(0, 10)) throw new AnaLeaseLostError();
        }
        const res = await queryOn<{ query_count: number }>(
          conn,
          `INSERT INTO ana_budget_daily (utc_date, classification, query_count, updated_at_utc)
           VALUES ($1, $2, 1, $4)
           ON CONFLICT (utc_date, classification) DO UPDATE
             SET query_count = ana_budget_daily.query_count + 1,
                 updated_at_utc = EXCLUDED.updated_at_utc
             WHERE ana_budget_daily.query_count < $3
           RETURNING query_count`,
          [utcDate, classification, cap, timestamp],
        );
        if (res.rows.length > 0) {
          const count = Number(res.rows[0].query_count);
          await queryOn(conn, `INSERT INTO ana_attempts
              (utc_date, classification, ordinal, execution_id, reserved_at_utc)
              VALUES ($1, $2, $3, $4, $5)`, [utcDate, classification, count,
                fencing?.executionId ?? "direct", timestamp]);
          return { allowed: true, count, cap };
        }
        const current = await queryOn<{ query_count: number }>(
          conn,
          `SELECT query_count FROM ana_budget_daily WHERE utc_date = $1 AND classification = $2`,
          [utcDate, classification],
        );
        return {
          allowed: false,
          count: Number(current.rows[0]?.query_count ?? cap),
          cap,
        };
      });
    },

    async getStatus(
      utcDate: string,
      cap: number,
      classification: AnaMode = "observed",
    ): Promise<AnaScheduleCoordinatorStatus> {
      const budget = await queryOn<{ query_count: number }>(
        client,
        `SELECT query_count FROM ana_budget_daily WHERE utc_date = $1 AND classification = $2`,
        [utcDate, classification],
      );
      const result = await queryOn<{
        execution_id: string; status: string; error_code: string | null;
        started_at_utc: string; finished_at_utc: string | null;
        auth_attempts: number | null; ingest_counts: AnaIngestCounts | null;
        last_success_at_utc: string | null; last_failure_at_utc: string | null;
      }>(client, `SELECT execution_id, status, error_code, started_at_utc, finished_at_utc,
          auth_attempts, ingest_counts,
          (SELECT max(finished_at_utc) FROM ana_executions WHERE channel_key = $1 AND status = 'ok') AS last_success_at_utc,
          (SELECT max(finished_at_utc) FROM ana_executions WHERE channel_key = $1 AND status IN ('error','budget_exhausted')) AS last_failure_at_utc
        FROM ana_executions WHERE channel_key = $1 ORDER BY started_at_utc DESC, execution_id DESC LIMIT 1`,
        [`${classification}:${ANA_STATION_ID}`]);
      const run = result.rows[0];
      const count = Number(budget.rows[0]?.query_count ?? 0);
      return {
        utcDate, dailyQueryCount: count, dailyQueryCap: cap, remaining: Math.max(0, cap - count),
        collectorStatus: run?.status === "ok" || run?.status === "error" ||
          run?.status === "budget_exhausted" ? run.status : "idle",
        lastRunAtUtc: run?.started_at_utc ?? null,
        lastSuccessAtUtc: run?.last_success_at_utc ?? null,
        lastFailureAtUtc: run?.last_failure_at_utc ?? null,
        lastErrorCode: run?.error_code ?? null,
        lastExecutionId: run?.execution_id ?? null,
        lastIngest: run?.ingest_counts ?? null, authAttempts: run?.auth_attempts ?? null,
        durationMs: run?.finished_at_utc ? Date.parse(run.finished_at_utc) - Date.parse(run.started_at_utc) : null,
        atomicBackendConfigured: true,
      };
    },

    async saveSnapshot(snapshot: AnaSnapshot, fencing?: { channelKey: string; executionId: string }) {
      if (!isAnaSnapshot(snapshot) || snapshot.sourceOffset === ANA_UNCONFIRMED_OFFSET ||
          (snapshot.classification === "observed" && (snapshot.sourceOffset !== "Z" ||
            snapshot.endpointKind === "detalhada" || snapshot.rainfall != null)) ||
          (fencing && fencing.channelKey !== `${snapshot.classification}:${ANA_STATION_ID}`) ||
          Date.parse(snapshot.retrievedAt) > now() || Buffer.byteLength(JSON.stringify(snapshot)) > ANA_MAX_BYTES * 2) {
        throw new Error("ANA snapshot rejected");
      }

      return withTransaction(async (conn) => {
        if (fencing) {
          const lease = await queryOn<{ owner_execution_id: string; expires_at_utc: string }>(
            conn,
            `SELECT owner_execution_id, expires_at_utc FROM ana_leases WHERE channel_key = $1 FOR UPDATE`,
            [fencing.channelKey],
          );
          const row = lease.rows[0];
          if (
            !row ||
            row.owner_execution_id !== fencing.executionId ||
            !row.expires_at_utc ||
            Date.parse(row.expires_at_utc) <= now()
          ) {
            throw new AnaLeaseLostError();
          }
        }

        const mode = snapshot.classification;
        await lockArchive(conn, mode);
        const cutoff = new Date(now() - ANA_WINDOW_MS).toISOString();
        await compactArchive(conn, mode, cutoff);
        const metaKey = `last_retrieved_at_utc:${mode}`;
        const latest = await queryOn<{ meta_value: string }>(
          conn, "SELECT meta_value FROM ana_collector_meta WHERE meta_key = $1", [metaKey]);
        if (latest.rows[0]?.meta_value > snapshot.retrievedAt) throw new Error("Out of order ANA retrieval");
        const rows = snapshot.rows.filter(row => row.measuredAt > cutoff);
        // A conflict is evidence that an earlier measurement must no longer be used.
        // An empty response or a window of absent readings alone is not a correction.
        if (!rows.some(row => row.stageM !== null || row.conflict)) {
          return { savedRows: 0, skippedEmpty: true };
        }
        const prior = await queryOn<CurrentRow>(conn,
          `SELECT record_json, record_hash, measured_at_utc, retrieved_at_utc
             FROM ana_observations WHERE provider = $1 AND station_id = $2 AND classification = $3
             AND measured_at_utc = ANY($4::text[]) FOR UPDATE`,
          [ANA_SOURCE, snapshot.stationId, mode, rows.map(row => row.measuredAt)]);
        const byInstant = new Map(prior.rows.map(r => [r.measured_at_utc, r]));
        const counts: AnaIngestCounts = { inserted: 0, duplicated: 0, revised: 0, conflicts: 0, superseded: 0 };
        const revisions: Array<{ instant: string; retrieved: string; digest: string; record: StoredRecord }> = [];
        const placeholders: string[] = [];
        const values: unknown[] = [];
        for (const row of rows) {
          const previous = byInstant.get(row.measuredAt);
          if (previous && previous.record_json?.sourceOffset !== snapshot.sourceOffset) {
            throw new Error("Legacy or incompatible ANA record");
          }
          const stage = reconcileStage(previous?.record_json?.stage, row, counts);
          const record: StoredRecord = {
            stage: row, sourceOffset: snapshot.sourceOffset,
            processing: snapshot.parserVersion ?? ANA_ARCHIVE_VERSION,
            endpoint: snapshot.endpointKind ?? "adotada",
            candidates: snapshot.conflicts?.filter(item => item.measuredAt === row.measuredAt),
            rainfall: snapshot.rainfall?.measuredAt === row.measuredAt ? snapshot.rainfall : undefined,
          };
          const hash = createHash("sha256").update(JSON.stringify(record)).digest("hex");
          if (previous?.record_hash === hash) continue;
          // Keep evidence even for superseded, out-of-order or conflicting arrivals.
          if (!stage || stage !== row) {
            revisions.push({ instant: row.measuredAt, retrieved: snapshot.retrievedAt, digest: hash, record });
          }
          if (!stage) continue;
          if (previous?.record_json) {
            revisions.push({ instant: row.measuredAt, retrieved: previous.retrieved_at_utc,
              digest: previous.record_hash, record: previous.record_json });
          }
          const canonical = stage === row ? record : { ...record, stage };
          const canonicalJson = JSON.stringify(canonical);
          const digest = stage === row ? hash : createHash("sha256").update(canonicalJson).digest("hex");
          const fields = [ANA_SOURCE, snapshot.stationId, stage.measuredAt, stage.updatedAt,
            stage.stageM, snapshot.sourceOffset, mode, snapshot.retrievedAt, canonicalJson, digest];
          placeholders.push("(" + fields.map((_, i) => "$" + (values.length + 1 + i)).join(",") + ")");
          values.push(...fields);
        }
        if (revisions.length) {
          await queryOn(conn,
            `INSERT INTO ana_stage_revisions
              (station_id, classification, measured_at_utc, retrieved_at_utc, record_hash, record_json)
              SELECT $1, $2, r->>'instant', r->>'retrieved', r->>'digest', r->'record'
              FROM jsonb_array_elements($3::jsonb) r ON CONFLICT DO NOTHING`,
            [ANA_STATION_ID, mode, JSON.stringify(revisions)]);
        }
        if (placeholders.length) {
          await queryOn(conn,
            `INSERT INTO ana_observations (provider, station_id, measured_at_utc, updated_at_utc,
                stage_m, source_offset, classification, retrieved_at_utc, record_json, record_hash)
              VALUES ${placeholders.join(",")}
              ON CONFLICT (provider, station_id, classification, measured_at_utc) DO UPDATE SET
                updated_at_utc = EXCLUDED.updated_at_utc, stage_m = EXCLUDED.stage_m,
                retrieved_at_utc = EXCLUDED.retrieved_at_utc, record_json = EXCLUDED.record_json,
                record_hash = EXCLUDED.record_hash`, values);
        }
        if (fencing) {
          await queryOn(conn,
            "UPDATE ana_executions SET ingest_counts = $1 WHERE execution_id = $2 AND channel_key = $3",
            [JSON.stringify(counts), fencing.executionId, fencing.channelKey]);
        }
        const savedRows = placeholders.length;
        await queryOn(conn, `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ($1, $2)
          ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          [`snapshot_info:${mode}`, JSON.stringify({ parserVersion: snapshot.parserVersion,
            quality: snapshot.quality, cadenceMs: snapshot.cadenceMs, endpointKind: snapshot.endpointKind })]);

        await queryOn(
          conn,
          `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ($1, $2)
           ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          [metaKey, snapshot.retrievedAt],
        );
        await queryOn(
          conn,
          `INSERT INTO ana_collector_meta (meta_key, meta_value) VALUES ($1, $2)
           ON CONFLICT (meta_key) DO UPDATE SET meta_value = EXCLUDED.meta_value`,
          [`source_offset:${snapshot.classification}`, snapshot.sourceOffset],
        );
        return { savedRows, skippedEmpty: false };
      });
    },

    async readLatestSnapshot(classification: AnaMode, clock: () => number = now): Promise<AnaReading> {
      return withTransaction(async conn => {
        await queryOn(conn, "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const timestamp = clock();
        const metaRows = await queryOn<{ meta_key: string; meta_value: string }>(
          conn,
          `SELECT meta_key, meta_value FROM ana_collector_meta WHERE meta_key IN ($1, $2, $3)`,
          [`last_retrieved_at_utc:${classification}`, `source_offset:${classification}`, `snapshot_info:${classification}`],
        );
        const meta = new Map(metaRows.rows.map((r) => [r.meta_key, r.meta_value]));
        const retrievedAt = meta.get(`last_retrieved_at_utc:${classification}`);
        const info = JSON.parse(meta.get(`snapshot_info:${classification}`) ?? "{}") as AnaSnapshot;
        const sourceOffset = meta.get(`source_offset:${classification}`);
        if (!retrievedAt || !sourceOffset || (classification === "observed" && sourceOffset !== "Z")) {
          return { classification, status: "unavailable", snapshot: null };
        }
        const consultationAge = timestamp - Date.parse(retrievedAt);
        if (consultationAge < 0 || consultationAge >= ANA_WINDOW_MS) {
          return { classification, status: "unavailable", snapshot: null };
        }

        const minMeasuredIso = new Date(timestamp - ANA_WINDOW_MS).toISOString();
        const dbRows = await queryOn<{
          measured_at_utc: string;
          updated_at_utc: string | null;
          stage_m: number | null;
          record_json?: StoredRecord;
        }>(
          conn,
          `SELECT measured_at_utc, updated_at_utc, stage_m, record_json
           FROM ana_observations
           WHERE provider = $1 AND station_id = $2 AND classification = $3
             AND measured_at_utc > $4 AND record_json IS NOT NULL AND source_offset = $5
           ORDER BY measured_at_utc DESC
           LIMIT 300`,
          [ANA_SOURCE, ANA_STATION_ID, classification, minMeasuredIso, sourceOffset],
        );

        const rows: AnaStage[] = dbRows.rows.map((row) => row.record_json?.stage ?? ({
          measuredAt: row.measured_at_utc,
          updatedAt: row.updated_at_utc,
          stageM: row.stage_m,
        }));
        const rainfall = dbRows.rows.find(row => row.record_json?.rainfall)?.record_json?.rainfall;
        const conflicts = dbRows.rows.flatMap(row => row.record_json?.candidates ?? []);
        const latest = rows.find((row) => row.stageM !== null);
        const age = latest ? timestamp - Date.parse(latest.measuredAt) : Infinity;
        const status = age >= ANA_WINDOW_MS
          ? "unavailable"
          : age >= ANA_STALE_MS || consultationAge >= staleConsultationMs
            ? "stale"
            : "fresh";

        return {
          classification,
          status,
          snapshot: {
            parserVersion: info.parserVersion, quality: info.quality, cadenceMs: info.cadenceMs,
            endpointKind: info.endpointKind, rainfall, conflicts,
            classification,
            stationId: ANA_STATION_ID,
            sourceOffset,
            retrievedAt,
            rows,
          },
        };
      });
    },

    close() {
      void client.end?.().catch(() => undefined);
    },
  };
}
