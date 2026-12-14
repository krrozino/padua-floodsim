import { isIP } from "node:net";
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

function sanitizePostgresErrorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : fallback;
  if (!raw) return fallback;
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[redacted-postgres-url]")
    .replace(/(password\s*=\s*)([^\s'"]+)/gi, "$1[redacted]");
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
`;

export function createPostgresAnaSharedStore(options: {
  client: PgPoolOrClient;
  now?: () => number;
  staleConsultationMs?: number;
}): AnaSharedMeasurementStore {
  const { client } = options;
  const now = options.now ?? Date.now;
  const staleConsultationMs = options.staleConsultationMs ?? 2 * ANA_POLL_MS;
  const queryOn = queryOnPinned;
  const withTransaction = <T>(fn: (conn: PgQueryable) => Promise<T>): Promise<T> =>
    withPinnedTransaction(client, fn);

  return {
    isAtomicBackend: true,

    async acquireLease({ channelKey, executionId, ttlMs, cadenceMs }) {
      if (!channelKey || !executionId || !Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new Error("ANA lease parameters invalid");
      }
      return withTransaction(async (conn) => {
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
          if (elapsed >= 0 && elapsed < cadenceMs) {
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

    async releaseLease({ channelKey, executionId, outcome, errorCode }) {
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

    async reserveDataQuery(utcDate: string, cap: number, classification: AnaMode = "observed") {
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(utcDate) ||
        !Number.isSafeInteger(cap) ||
        cap < 1 ||
        cap > ANA_MAX_DAILY_QUERIES
      ) {
        throw new Error("ANA budget reservation parameters invalid");
      }
      return withTransaction(async (conn) => {
        const timestamp = new Date(now()).toISOString();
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
          return { allowed: true, count: Number(res.rows[0].query_count), cap };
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
      const metaRows = await queryOn<{ meta_key: string; meta_value: string }>(
        client,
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

    async saveSnapshot(snapshot: AnaSnapshot, fencing?: { channelKey: string; executionId: string }) {
      if (!isAnaSnapshot(snapshot)) {
        throw new Error("ANA snapshot rejected");
      }
      const retrievedMs = Date.parse(snapshot.retrievedAt);
      const minEligibleMs = retrievedMs - ANA_WINDOW_MS;
      const hasEligible = snapshot.rows.some(
        (row) => row.stageM !== null && Date.parse(row.measuredAt) > minEligibleMs,
      );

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

        const metaKey = `last_retrieved_at_utc:${snapshot.classification}`;
        if (!hasEligible) {
          const minWindowIso = new Date(minEligibleMs).toISOString();
          const priorValid = await queryOn<{ found: number }>(
            conn,
            `SELECT 1 AS found FROM ana_observations
             WHERE provider = $1 AND station_id = $2 AND classification = $3
               AND stage_m IS NOT NULL AND measured_at_utc > $4
             LIMIT 1`,
            [ANA_SOURCE, snapshot.stationId, snapshot.classification, minWindowIso],
          );
          const priorMeta = await queryOn<{ meta_value: string }>(
            conn,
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
          const res = await queryOn(
            conn,
            `INSERT INTO ana_observations (
               provider, station_id, measured_at_utc, updated_at_utc,
               stage_m, source_offset, classification, retrieved_at_utc
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (provider, station_id, classification, measured_at_utc) DO UPDATE SET
               updated_at_utc = EXCLUDED.updated_at_utc,
               stage_m = EXCLUDED.stage_m,
               source_offset = EXCLUDED.source_offset,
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
      const timestamp = clock();
      const metaRows = await queryOn<{ meta_key: string; meta_value: string }>(
        client,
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
      const dbRows = await queryOn<{
        measured_at_utc: string;
        updated_at_utc: string | null;
        stage_m: number | null;
      }>(
        client,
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
        : age >= ANA_STALE_MS || consultationAge >= staleConsultationMs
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

    close() {
      void client.end?.().catch(() => undefined);
    },
  };
}
