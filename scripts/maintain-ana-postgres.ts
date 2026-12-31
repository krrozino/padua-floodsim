import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import {
  ANA_MAINTENANCE_SCOPE, createPostgresAnaSharedStore, ensureAnaPostgresSchema, resolveAnaSharedPostgresConfig,
  type PgPoolOrClient, type ResolvedAnaPostgresPoolConfig,
} from "../lib/hydro/anaPostgresStore.ts";
import { ANA_SOURCE, ANA_STATION_ID, type AnaMode } from "../lib/hydro/anaContract.ts";

type Env = Readonly<Record<string, string | undefined>>;
type Action = "migrate" | "retain";
const scopeKey = ANA_MAINTENANCE_SCOPE;
const tables = [
  "ana_budget_daily", "ana_executions", "ana_leases", "ana_observations",
  "ana_collector_meta", "ana_attempts", "ana_stage_revisions", "ana_stage_hourly",
];

function validate(
  args: readonly string[], env: Env,
): { config: ResolvedAnaPostgresPoolConfig; mode: AnaMode; action: Action } {
  if (args.length !== 1 || (args[0] !== "--migrate" && args[0] !== "--retain")) {
    throw new Error("Use --migrate ou --retain, sem outros argumentos.");
  }
  const action = args[0] === "--migrate" ? "migrate" : "retain";
  const mode = env.FLOODSIM_ANA_MODE;
  if ((mode !== "synthetic" && mode !== "observed") ||
      env.FLOODSIM_ANA_MAINTENANCE_ACTION !== action ||
      env.FLOODSIM_ANA_SHARED_STORE_PATH || env.VERCEL || env.VERCEL_ENV ||
      env.VERCEL_TARGET_ENV || env.NODE_ENV === "production" ||
      env.FLOODSIM_ENABLE_ANA_UPDATER === "true" || env.FLOODSIM_ANA_IDENTIFIER ||
      env.FLOODSIM_ANA_PASSWORD || env.FLOODSIM_ANA_SESSION_SECRET) {
    throw new Error("Manutenção exige autorização local isolada e sem credenciais da fonte.");
  }
  // Retention must remain possible after collection credentials are withdrawn.
  const config = resolveAnaSharedPostgresConfig(env);
  if (!config || !config.user || !config.password ||
      env.FLOODSIM_ANA_MAINTENANCE_TARGET !== `${config.host}:${config.port}/${config.database}`) {
    throw new Error("Banco dedicado não confirmado.");
  }
  return { config, mode, action };
}

/** Run locally with one explicitly selected role per operation. Never schedules or contacts a provider. */
export async function maintainAnaPostgres(
  args: readonly string[], env: Env = process.env,
  now: () => number = Date.now,
) {
  const { config, mode, action } = validate(args, env);
  const pool = new Pool({ ...config, max: 1 });
  pool.on("error", () => {});
  try {
    const connection = await pool.connect();
    try {
      // Bind verification and the transaction to the same TLS session. The
      // operator's database must be dedicated to a single source and mode.
      const db: PgPoolOrClient = { query: connection.query.bind(connection) };
      const checks = await db.query<{ verified: boolean; existing: string[] }>(
        `SELECT current_database()::text = $1 AND current_schema() = 'public'
           AND EXISTS (SELECT 1 FROM pg_catalog.pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl)
           AS verified,
           ARRAY(SELECT CASE WHEN n.nspname = 'public' AND c.relkind = 'r' THEN c.relname::text ELSE '' END
             FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r','p','f','m','v') AND n.nspname NOT IN ('information_schema','pg_catalog')
               AND n.nspname !~ '^pg_') AS existing`,
        [config.database],
      );
      const result = checks.rows[0];
      if (!result?.verified || !Array.isArray(result.existing) ||
          result.existing.some(name => !tables.includes(name))) throw new Error("Destino incompatível.");
      const expected = `ana:${ANA_STATION_ID}:${mode}`;
      if (result.existing.includes("ana_collector_meta")) {
        const previous = await db.query<{ meta_value: string }>(
          "SELECT meta_value FROM ana_collector_meta WHERE meta_key = $1", [scopeKey]);
        if (previous.rows.length && previous.rows[0].meta_value !== expected) throw new Error("Modo divergente.");
        if (action === "retain" && !previous.rows.length) throw new Error("Migração pendente.");
      }
      if (result.existing.includes("ana_observations")) {
        // A populated v1 has no record_json. Do not certify retention, invent
        // provenance or delete these records while awaiting separate review.
        const incompatible = await db.query(
          `SELECT 1 FROM ana_observations AS a
            WHERE provider <> $1 OR station_id <> $2 OR classification <> $3
               OR (to_jsonb(a)->>'record_json') IS NULL LIMIT 1`,
          [ANA_SOURCE, ANA_STATION_ID, mode]);
        if (incompatible.rows.length) throw new Error("Acervo incompatível.");
      }
      if (action === "migrate") {
        await ensureAnaPostgresSchema(db);
        const bound = await db.query(
          `INSERT INTO ana_collector_meta AS target (meta_key, meta_value) VALUES ($1, $2)
            ON CONFLICT (meta_key) DO UPDATE SET meta_value = target.meta_value
            WHERE target.meta_value = EXCLUDED.meta_value RETURNING meta_key`, [scopeKey, expected]);
        if (bound.rows.length !== 1) throw new Error("Sem confirmação de escopo.");
      } else {
        if (tables.some(name => !result.existing.includes(name))) throw new Error("Migração pendente.");
        await createPostgresAnaSharedStore({ client: db, now }).applyRetention(mode);
      }
      return { action, mode, stationId: ANA_STATION_ID, status: "ok" };
    } finally {
      connection.release?.();
    }
  } catch {
    // Never relay driver messages, object names, infrastructure IDs or connection strings.
    throw new Error("Manutenção PostgreSQL não confirmada. Confira destino, escopo, TLS, migração e permissões.");
  } finally {
    await pool.end().catch(() => undefined);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  maintainAnaPostgres(process.argv.slice(2))
    .then(result => console.log(JSON.stringify(result)))
    .catch(() => {
      console.error("Manutenção ANA não confirmada. Use um alvo dedicado e uma operação autorizada.");
      process.exitCode = 1;
    });
}
