import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, rm, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import {
  ANA_POLL_MS,
  ANA_SCHEDULE_CADENCE_MS,
  ANA_STATION_ID,
  type AnaEndpointKind,
  type AnaMode,
  type AnaSnapshot,
} from "../lib/hydro/anaContract.ts";
import {
  createPostgresAnaSharedStore,
  ANA_MAINTENANCE_SCOPE,
  resolveAnaSharedPostgresConfig,
  type PgPoolOrClient,
} from "../lib/hydro/anaPostgresStore.ts";
import { AnaBudgetExhaustedError, AnaSharedStoreUnavailableError, resolveAnaDailyQueryCap } from "../lib/hydro/anaScheduleCoordinator.ts";
import { assertAnaCollectionApproved } from "../lib/hydro/hydroRights.ts";
import { normalizeAnaSeries, resolveAnaTelemetryOffset } from "../lib/hydro/anaSeries.ts";
import { runAnaSharedCollection } from "../lib/hydro/anaSharedCollector.ts";
import { createSqliteAnaSharedStore, resolveAnaSharedStorePath } from "../lib/hydro/anaSharedStore.ts";
import {
  ANA_LOCAL_CADENCE_MS,
  anaSnapshotLocation,
  createAnaUpdater,
  isProcessAlive,
  readAnaSnapshot,
} from "../lib/hydro/anaSnapshot.ts";
import { createAnaSyntheticSnapshot } from "../lib/hydro/anaSynthetic.ts";
import {
  ANA_MAX_DAILY_QUERIES,
  openLocalArchive,
  readLocalArchiveStatus,
  resolveLocalDataDir,
  utcDateKey,
  type LocalHydroArchive,
} from "../lib/hydro/localArchive.ts";
import { createLocalSealedSessionStore } from "../lib/hydro/localSessionStore.ts";
import {
  AnaHttpError,
  redactAnaSecrets,
} from "../lib/hydro/providers/anaAdapter.ts";

export const COLLECTOR_PID_FILENAME = "collector.pid";
export const COLLECTOR_STOP_FILENAME = "collector.stop";

export interface CollectorCliOptions {
  synthetic: boolean;
  observed: boolean;
  once: boolean;
  ignoreCadence: boolean;
  runOnce: boolean;
  start: boolean;
  status: boolean;
  stop: boolean;
  stale: boolean;
  empty: boolean;
  failure: boolean;
  dataDir: string | null;
  cadenceMs: number;
  maxCycles: number | null;
  stopTimeoutMs: number;
  endpointKind: AnaEndpointKind;
  searchDate?: string;
}

export function parseCollectorArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): CollectorCliOptions {
  let synthetic = false;
  let observed = false;
  let once = false;
  let ignoreCadence = false;
  let runOnce = false;
  let start = false;
  let status = false;
  let stop = false;
  let stale = false;
  let empty = false;
  let failure = false;
  let dataDir = resolveLocalDataDir(env);
  let cadenceMs = ANA_LOCAL_CADENCE_MS;
  let maxCycles: number | null = null;
  let stopTimeoutMs = 5_000;
  let endpointKind: AnaEndpointKind =
    env.FLOODSIM_ANA_ENDPOINT === "detalhada" ? "detalhada" : "adotada";
  let searchDate: string | undefined;

  const envCadence = Number(env.FLOODSIM_ANA_LOCAL_CADENCE_MS);
  if (Number.isFinite(envCadence) && envCadence >= 10) {
    cadenceMs = Math.floor(envCadence);
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--synthetic":
        synthetic = true;
        break;
      case "--observed":
        observed = true;
        break;
      case "--once":
        once = true;
        break;
      case "--ignore-cadence":
        ignoreCadence = true;
        break;
      case "--run-once":
        runOnce = true;
        break;
      case "--start":
        start = true;
        break;
      case "--status":
        status = true;
        break;
      case "--stop":
        stop = true;
        break;
      case "--stale":
        stale = true;
        break;
      case "--empty":
        empty = true;
        break;
      case "--failure":
        failure = true;
        break;
      case "--data-dir": {
        const val = argv[i + 1];
        if (!val || !isAbsolute(val)) {
          throw new Error("--data-dir exige um caminho absoluto.");
        }
        dataDir = val;
        i += 1;
        break;
      }
      case "--cadence-ms": {
        const val = Number(argv[i + 1]);
        if (!Number.isFinite(val) || val < 10) {
          throw new Error("--cadence-ms inválido.");
        }
        cadenceMs = Math.floor(val);
        i += 1;
        break;
      }
      case "--max-cycles": {
        const val = Number(argv[i + 1]);
        if (!Number.isInteger(val) || val < 1) {
          throw new Error("--max-cycles inválido.");
        }
        maxCycles = val;
        i += 1;
        break;
      }
      case "--stop-timeout-ms": {
        const val = Number(argv[i + 1]);
        if (!Number.isFinite(val) || val < 50) {
          throw new Error("--stop-timeout-ms inválido.");
        }
        stopTimeoutMs = Math.floor(val);
        i += 1;
        break;
      }
      case "--endpoint": {
        const val = argv[i + 1];
        if (val !== "adotada" && val !== "detalhada") {
          throw new Error("--endpoint deve ser adotada ou detalhada.");
        }
        endpointKind = val;
        i += 1;
        break;
      }
      case "--search-date": {
        searchDate = argv[i + 1];
        if (!searchDate) {
          throw new Error("--search-date inválido.");
        }
        i += 1;
        break;
      }
      default:
        throw new Error(`Argumento não reconhecido: ${arg}`);
    }
  }

  if (ignoreCadence && !synthetic) {
    throw new Error("--ignore-cadence é exclusivo do modo sintético (--synthetic).");
  }

  return {
    synthetic,
    observed,
    once,
    ignoreCadence,
    runOnce,
    start,
    status,
    stop,
    stale,
    empty,
    failure,
    dataDir,
    cadenceMs,
    maxCycles,
    stopTimeoutMs,
    endpointKind,
    searchDate,
  };
}

interface PidRecord {
  pid: number;
  startedAt: string;
  mode: string;
  cadenceMs: number;
}

function readPidRecord(pidFilePath: string): PidRecord | null {
  try {
    if (!existsSync(pidFilePath)) return null;
    const raw = readFileSync(pidFilePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PidRecord>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return {
        pid: parsed.pid,
        startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
        mode: typeof parsed.mode === "string" ? parsed.mode : "unknown",
        cadenceMs:
          typeof parsed.cadenceMs === "number"
            ? parsed.cadenceMs
            : ANA_LOCAL_CADENCE_MS,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function classifyErrorCode(error: unknown): { code: string; httpStatus: number | null } {
  if (error instanceof AnaHttpError) {
    if (error.status === 401) return { code: "UNAUTHORIZED_401", httpStatus: 401 };
    if (error.status === 403) return { code: "FORBIDDEN_403", httpStatus: 403 };
    if (error.status === 429) return { code: "RATE_LIMIT_429", httpStatus: 429 };
    return { code: `HTTP_${error.status}`, httpStatus: error.status };
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.includes("snapshot rejected")) return { code: "SNAPSHOT_REJECTED", httpStatus: null };
  if (msg.includes("clock mismatch")) return { code: "CLOCK_MISMATCH", httpStatus: null };
  if (msg.includes("mode mismatch")) return { code: "MODE_MISMATCH", httpStatus: null };
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return { code: "UPSTREAM_TIMEOUT", httpStatus: null };
  }
  return { code: "COLLECTION_ERROR", httpStatus: null };
}

export async function runStatusCommand(
  opts: CollectorCliOptions,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Record<string, unknown>> {
  if (!opts.dataDir) {
    throw new Error("Configure FLOODSIM_LOCAL_DATA_DIR ou --data-dir para usar --status.");
  }
  const pidPath = join(opts.dataDir, COLLECTOR_PID_FILENAME);
  const pidRecord = readPidRecord(pidPath);
  const running = pidRecord !== null && isProcessAlive(pidRecord.pid);
  const archiveStatus = readLocalArchiveStatus(
    opts.dataDir,
    utcDateKey(),
    ANA_STATION_ID,
    ANA_MAX_DAILY_QUERIES,
  );
  const location = anaSnapshotLocation(env);
  const reading = location.path ? await readAnaSnapshot(location) : null;
  const latestRow = reading?.snapshot?.rows.find((r) => r.stageM !== null) ?? null;

  return {
    collectorStatus: running ? "running" : archiveStatus.collectorStatus,
    running,
    pid: running && pidRecord ? pidRecord.pid : null,
    mode: env.FLOODSIM_ANA_MODE ?? "disabled",
    cadenceMs: pidRecord?.cadenceMs ?? opts.cadenceMs,
    dailyQueryCount: archiveStatus.dailyQueryCount,
    dailyQueryCap: archiveStatus.dailyQueryCap,
    lastRunAtUtc: archiveStatus.lastRunAtUtc,
    lastSuccessAtUtc: archiveStatus.lastSuccessAtUtc,
    lastFailureAtUtc: archiveStatus.lastFailureAtUtc,
    lastErrorCode: archiveStatus.lastErrorCode,
    totalStoredObservations: archiveStatus.totalStoredObservations,
    snapshotConfigured: location.path !== null,
    lastRetrievedAt: reading?.snapshot?.retrievedAt ?? null,
    lastMeasuredAt: latestRow?.measuredAt ?? null,
    sourceOffset: reading?.snapshot?.sourceOffset ?? null,
  };
}

export async function runStopCommand(
  opts: CollectorCliOptions,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ stopped: boolean; wasRunning: boolean; graceful: boolean }> {
  if (!opts.dataDir) {
    throw new Error("Configure FLOODSIM_LOCAL_DATA_DIR ou --data-dir para usar --stop.");
  }
  mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
  const pidPath = join(opts.dataDir, COLLECTOR_PID_FILENAME);
  const stopPath = join(opts.dataDir, COLLECTOR_STOP_FILENAME);
  const snapshotLocation = anaSnapshotLocation(env);
  const lockPath = snapshotLocation.path ? `${snapshotLocation.path}.lock` : null;

  const pidRecord = readPidRecord(pidPath);
  if (!pidRecord || !isProcessAlive(pidRecord.pid)) {
    await unlink(pidPath).catch(() => undefined);
    await unlink(stopPath).catch(() => undefined);
    return { stopped: true, wasRunning: false, graceful: true };
  }

  await writeFile(stopPath, `${new Date().toISOString()}\n`, { mode: 0o600 });

  const deadline = Date.now() + opts.stopTimeoutMs;
  let graceful = false;
  try {
    while (Date.now() < deadline) {
      const stillAlive = isProcessAlive(pidRecord.pid);
      const pidExists = existsSync(pidPath);
      const lockExists = lockPath ? existsSync(lockPath) : false;
      if (!stillAlive && !pidExists && !lockExists) {
        graceful = true;
        break;
      }
      await delay(50);
    }

    if (!graceful && process.platform !== "win32" && isProcessAlive(pidRecord.pid)) {
      try {
        process.kill(pidRecord.pid, "SIGTERM");
      } catch {
        // ignore if exited concurrently
      }
      const posixDeadline = Date.now() + 2_000;
      while (Date.now() < posixDeadline) {
        if (!isProcessAlive(pidRecord.pid) && !existsSync(pidPath)) {
          graceful = true;
          break;
        }
        await delay(50);
      }
    }
  } finally {
    await unlink(stopPath).catch(() => undefined);
  }

  const stillRunning = isProcessAlive(pidRecord.pid);
  if (!stillRunning) {
    await unlink(pidPath).catch(() => undefined);
  }
  return {
    stopped: !stillRunning,
    wasRunning: true,
    graceful: graceful || !stillRunning,
  };
}

export async function runCollectorCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides?: {
    fetcher?: typeof fetch;
    now?: () => number;
    postgresClient?: PgPoolOrClient;
  },
): Promise<number> {
  if (Boolean(env.VERCEL?.trim() || env.VERCEL_ENV?.trim())) {
    throw new Error(
      "O coletor CLI local (run-ana-snapshot) é exclusivo para execução local e está desativado no ambiente serverless da Vercel.",
    );
  }
  const opts = parseCollectorArgs(argv, env);
  const now = overrides?.now ?? Date.now;

  const sharedStorePath = resolveAnaSharedStorePath(env);
  if (env.FLOODSIM_ANA_SHARED_STORE_PATH?.trim() && !sharedStorePath) {
    throw new Error("FLOODSIM_ANA_SHARED_STORE_PATH inválido: informe um caminho absoluto.");
  }
  const sharedPostgresConfig = resolveAnaSharedPostgresConfig(env);
  if (sharedStorePath && sharedPostgresConfig) {
    throw new Error(
      "Configuração ambígua: informe apenas FLOODSIM_ANA_SHARED_STORE_PATH ou FLOODSIM_ANA_SHARED_POSTGRES_URL, nunca ambos.",
    );
  }
  const hasSharedStore = Boolean(sharedStorePath || sharedPostgresConfig);

  if (!opts.status && !opts.stop && opts.observed) {
    if (!hasSharedStore) {
      throw new Error(
        "Modo observado exige FLOODSIM_ANA_SHARED_STORE_PATH absoluto ou FLOODSIM_ANA_SHARED_POSTGRES_URL para coordenação atômica.",
      );
    }
    if (opts.endpointKind === "detalhada") {
      throw new Error("Modo observado com --endpoint detalhada ainda não possui coordenação compartilhada segura nesta composição e está bloqueado.");
    }
  }
  if (
    hasSharedStore &&
    !opts.stop &&
    !opts.status &&
    (opts.synthetic || opts.observed)
  ) {
    if (opts.synthetic === opts.observed) {
      throw new Error("Selecione exatamente um modo (--synthetic ou --observed).");
    }
    const singleRun = opts.once || opts.runOnce;
    if (!singleRun && opts.start && !opts.dataDir) {
      throw new Error("Configure FLOODSIM_LOCAL_DATA_DIR ou --data-dir para usar --start.");
    }
    if (opts.observed) {
      assertAnaCollectionApproved(env);
      resolveAnaTelemetryOffset(env.FLOODSIM_ANA_SOURCE_OFFSET);
      if (!sharedPostgresConfig || !opts.dataDir || !env.FLOODSIM_ANA_SESSION_SECRET?.trim()) {
        throw new Error("Modo observado exige PostgreSQL, FLOODSIM_LOCAL_DATA_DIR e sessão selada.");
      }
      if (opts.searchDate) throw new Error("Consulta histórica bloqueada no coletor de 24 horas.");
      const identifier = env.FLOODSIM_ANA_IDENTIFIER;
      const password = env.FLOODSIM_ANA_PASSWORD;
      if (!identifier || !password || env.FLOODSIM_ENABLE_ANA_UPDATER !== "true") {
        throw new Error("Atualizador ANA desativado ou sem configuração operacional verificada.");
      }
    } else {
      const fixturePath = env.FLOODSIM_ANA_SYNTHETIC_FIXTURE?.trim();
      if (fixturePath && !isAbsolute(fixturePath)) {
        throw new Error("FLOODSIM_ANA_SYNTHETIC_FIXTURE deve ser caminho absoluto.");
      }
    }

    let ownedPool: Pool | null = null;
    let store: ReturnType<typeof createSqliteAnaSharedStore>;
    try {
      if (sharedPostgresConfig) {
        const pgClient: PgPoolOrClient =
          overrides?.postgresClient ??
          (ownedPool = new Pool(sharedPostgresConfig));
        ownedPool?.on("error", () => {
          // Pool idle errors are surfaced on active queries as AnaSharedStoreUnavailableError.
        });
        // Fail before creating a PID or entering a loop. Only the maintenance
        // command can migrate a database, including a synthetic test database.
        const binding = await pgClient.query<{meta_value:string}>(
          "SELECT meta_value FROM ana_collector_meta WHERE meta_key = $1", [ANA_MAINTENANCE_SCOPE],
        ).catch(() => { throw new AnaSharedStoreUnavailableError(); });
        const expected = `ana:${ANA_STATION_ID}:${opts.observed ? "observed" : "synthetic"}`;
        if (binding.rows.length !== 1 || binding.rows[0].meta_value !== expected) {
          throw new AnaSharedStoreUnavailableError("ANA archive scope not confirmed");
        }
        store = createPostgresAnaSharedStore({ client: pgClient, now });
      } else {
        store = createSqliteAnaSharedStore({ path: sharedStorePath!, now });
      }
    } catch (error) {
      await ownedPool?.end().catch(() => undefined);
      throw error;
    }
    const cap = resolveAnaDailyQueryCap(env);
    const fixturePath = env.FLOODSIM_ANA_SYNTHETIC_FIXTURE?.trim();
    const sleepTotal = opts.observed ? Math.max(ANA_SCHEDULE_CADENCE_MS, opts.cadenceMs)
      : opts.start ? opts.cadenceMs : ANA_POLL_MS;
    const sessionStore = opts.observed && opts.dataDir ?
      createLocalSealedSessionStore(opts.dataDir, { env, now }) : undefined;
    let pidFilePath: string | null = null;
    let stopFilePath: string | null = null;
    let stopRequested = false;
    const onSignal = () => {
      stopRequested = true;
    };

    try {
      if (!singleRun && opts.start && opts.dataDir) {
        mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
        pidFilePath = join(opts.dataDir, COLLECTOR_PID_FILENAME);
        stopFilePath = join(opts.dataDir, COLLECTOR_STOP_FILENAME);

        const existingPid = readPidRecord(pidFilePath);
        if (existingPid && isProcessAlive(existingPid.pid) && existingPid.pid !== process.pid) {
          throw new Error(`Coletor local já está ativo (PID ${existingPid.pid}).`);
        }

        rmSync(stopFilePath, { force: true });
        writeFileSync(
          pidFilePath,
          JSON.stringify({
            pid: process.pid,
            startedAt: new Date(now()).toISOString(),
            mode: opts.observed ? "observed" : "synthetic",
            cadenceMs: sleepTotal,
          } satisfies PidRecord),
          { mode: 0o600 },
        );
        process.on("SIGINT", onSignal);
        process.on("SIGTERM", onSignal);
      }

      let cycles = 0;
      while (!stopRequested) {
        if (stopFilePath && existsSync(stopFilePath)) {
          break;
        }
        try {
          if (opts.observed) {
            const result = await runAnaSharedCollection({
              executionId: randomUUID(),
              classification: "observed",
              sessionStore,
              officialCadenceMs: sleepTotal,
              store,
              env,
              now,
              fetcher: overrides?.fetcher,
              dailyQueryCap: cap,
            });
            console.log(`Snapshot ANA (observed): ${result.status}`);
          } else {
            const result = await runAnaSharedCollection({
              executionId: randomUUID(),
              classification: "synthetic",
              store,
              env,
              now,
              dailyQueryCap: cap,
              officialCadenceMs: opts.ignoreCadence ? 0 : ANA_POLL_MS,
              collectSnapshot: async () => {
                if (opts.failure) throw new Error("Falha sintética");
                if (fixturePath) {
                  const raw = JSON.parse(await readFile(fixturePath, "utf8")) as unknown;
                  return normalizeAnaSeries(raw, new Date(now()), "-03:00", "synthetic");
                }
                return createAnaSyntheticSnapshot(new Date(now()), {
                  delayMinutes: opts.stale ? 90 : 0,
                  empty: opts.empty,
                });
              },
            });
            console.log(`Snapshot ANA (synthetic): ${result.status}`);
          }
        } catch (error) {
          if (error instanceof AnaBudgetExhaustedError) {
            console.warn(
              opts.observed
                ? "Orçamento diário ANA esgotado; consulta à origem bloqueada."
                : "Orçamento diário ANA esgotado; consulta sintética bloqueada.",
            );
            if (singleRun) return 0;
          } else {
            console.error("Falha ao atualizar snapshot ANA. O último snapshot válido foi preservado.");
            if (singleRun) return 1;
          }
        }
        cycles += 1;
        if (singleRun) break;
        if (opts.maxCycles !== null && cycles >= opts.maxCycles) break;

        const chunkMs = Math.min(1_000, Math.max(20, Math.floor(sleepTotal / 5)));
        const sleepUntil = Date.now() + sleepTotal;
        while (Date.now() < sleepUntil && !stopRequested) {
          if (stopFilePath && existsSync(stopFilePath)) {
            stopRequested = true;
            break;
          }
          const remaining = sleepUntil - Date.now();
          if (remaining <= 0) break;
          await delay(Math.min(chunkMs, remaining));
        }
      }
      return 0;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      if (pidFilePath) {
        await rm(pidFilePath, { force: true }).catch(() => undefined);
      }
      if (stopFilePath) {
        await rm(stopFilePath, { force: true }).catch(() => undefined);
      }
      store.close?.();
      await ownedPool?.end().catch(() => undefined);
    }
  }

  if (opts.status && sharedPostgresConfig) {
    const mode = opts.synthetic ? "synthetic" : opts.observed ? "observed" : env.FLOODSIM_ANA_MODE;
    if ((mode !== "observed" && mode !== "synthetic") || (opts.synthetic && opts.observed)) {
      throw new Error("Informe um único modo para o diagnóstico PostgreSQL.");
    }
    if (mode === "observed") assertAnaCollectionApproved(env);
    const pool = overrides?.postgresClient ? null : new Pool(sharedPostgresConfig);
    pool?.on("error", () => {});
    try {
      const db = createPostgresAnaSharedStore({ client: overrides?.postgresClient ?? pool!, now });
      const status = await db.getStatus(utcDateKey(now()), resolveAnaDailyQueryCap(env), mode);
      const reading = await db.readLatestSnapshot(mode);
      const lastMeasuredAt = reading.snapshot?.rows.find(row => row.stageM !== null)?.measuredAt;
      const retrieved = reading.snapshot?.retrievedAt;
      // Never print raw observations, execution IDs, connection details or provider messages.
      console.log(JSON.stringify({
        stationId: ANA_STATION_ID, mode, persistence: "postgresql", utcDate: status.utcDate,
        collectorStatus: status.collectorStatus, lastRunAtUtc: status.lastRunAtUtc,
        lastSuccessAtUtc: status.lastSuccessAtUtc, lastFailureAtUtc: status.lastFailureAtUtc,
        lastErrorCode: status.lastErrorCode && /^(?:http_[0-9]{3}|budget_exhausted|lease_lost|storage_unavailable|timeout|collection_failed)$/.test(status.lastErrorCode)
          ? status.lastErrorCode : null,
        durationMs: status.durationMs, dailyQueryCap: status.dailyQueryCap,
        dailyQueryCount: status.dailyQueryCount, remaining: status.remaining,
        authAttempts: status.authAttempts, lastIngest: status.lastIngest,
        snapshotStatus: reading.status, lastRetrievedAt: retrieved ?? null,
        lastMeasuredAt: lastMeasuredAt ?? null, snapshotAgeMs: retrieved ? now() - Date.parse(retrieved) : null,
        rowsInWindow: reading.snapshot?.rows.length ?? 0,
      }, null, 2));
      return 0;
    } finally {
      await pool?.end().catch(() => undefined);
    }
  }

  if (opts.status) {
    const statusObj = await runStatusCommand(opts, env);
    console.log(JSON.stringify(statusObj, null, 2));
    return 0;
  }

  if (opts.stop) {
    const stopRes = await runStopCommand(opts, env);
    console.log(JSON.stringify(stopRes));
    return stopRes.stopped ? 0 : 1;
  }

  const location = anaSnapshotLocation(env);
  const { classification, path } = location;
  if (
    !path ||
    opts.synthetic === opts.observed ||
    (classification === "synthetic") !== opts.synthetic
  ) {
    throw new Error(
      "Selecione um modo explícito e configure o caminho absoluto do snapshot.",
    );
  }

  if (opts.start && !opts.dataDir) {
    throw new Error("Configure FLOODSIM_LOCAL_DATA_DIR ou --data-dir para usar --start.");
  }

  const useArchive = Boolean(opts.dataDir);
  const archive: LocalHydroArchive | null = useArchive && opts.dataDir
    ? openLocalArchive(opts.dataDir)
    : null;

  const isLocalCadenceMode = opts.start || opts.runOnce || useArchive;
  const effectiveCadenceMs = isLocalCadenceMode ? opts.cadenceMs : ANA_POLL_MS;

  const cycleState: {
    payloadJson: string | null;
    snapshot: AnaSnapshot | null;
  } = {
    payloadJson: null,
    snapshot: null,
  };

  // Observed samples must never reach the legacy unbounded local archive.
  if (!opts.synthetic || classification !== "synthetic") throw new Error("Synthetic mode required");
  const collect = async () => {
    if (opts.failure) throw new Error("Falha sintética");
    const snapshot = createAnaSyntheticSnapshot(new Date(now()), {
      delayMinutes: opts.stale ? 90 : 0,
      empty: opts.empty,
      cadenceMs: isLocalCadenceMode ? effectiveCadenceMs : undefined,
    });
    cycleState.payloadJson = JSON.stringify(snapshot);
    cycleState.snapshot = snapshot;
    return snapshot;
  };

  const updater = createAnaUpdater({
    path,
    classification,
    collect,
    now,
    cadenceMs: isLocalCadenceMode ? effectiveCadenceMs : ANA_POLL_MS,
  });

  const getCycleSnapshot = (): AnaSnapshot | null => cycleState.snapshot;

  async function executeSingleCycle(): Promise<{ ok: boolean; exitCode: number }> {
    const startedAtUtc = new Date(now()).toISOString();
    cycleState.payloadJson = null;
    cycleState.snapshot = null;

    try {
      const result = await updater.refresh();
      const finishedAtUtc = new Date(now()).toISOString();
      const savedSnapshot = getCycleSnapshot();

      if (archive && result === "saved" && savedSnapshot) {
        const payloadSha = createHash("sha256")
          .update(cycleState.payloadJson ?? JSON.stringify(savedSnapshot), "utf8")
          .digest("hex");
        archive.upsertSnapshotObservations(savedSnapshot, payloadSha);
      }

      archive?.recordRun({
        runId: randomUUID(),
        stationId: ANA_STATION_ID,
        startedAtUtc,
        finishedAtUtc,
        mode: classification as AnaMode,
        status: result,
        httpStatus: result === "saved" ? 200 : null,
        rowCount: savedSnapshot?.rows.length ?? 0,
        errorCode: null,
      });

      console.log(`Snapshot ANA (${classification}): ${result}`);
      return { ok: true, exitCode: 0 };
    } catch (error) {
      const finishedAtUtc = new Date(now()).toISOString();
      const { code, httpStatus } = classifyErrorCode(error);
      archive?.recordRun({
        runId: randomUUID(),
        stationId: ANA_STATION_ID,
        startedAtUtc,
        finishedAtUtc,
        mode: classification as AnaMode,
        status: "failed",
        httpStatus,
        rowCount: 0,
        errorCode: code,
      });

      const safeErrMsg = redactAnaSecrets(
        error instanceof Error ? error.message : String(error),
      );
      console.error(
        `Falha ao atualizar snapshot ANA (${code}: ${safeErrMsg}). O último snapshot válido foi preservado.`,
      );
      return { ok: false, exitCode: 1 };
    }
  }

  let pidFilePath: string | null = null;
  let stopFilePath: string | null = null;
  let stopRequested = false;

  const onSignal = () => {
    stopRequested = true;
  };

  try {
    if (opts.once || opts.runOnce) {
      const res = await executeSingleCycle();
      return res.exitCode;
    }

    if (opts.start && opts.dataDir) {
      mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
      pidFilePath = join(opts.dataDir, COLLECTOR_PID_FILENAME);
      stopFilePath = join(opts.dataDir, COLLECTOR_STOP_FILENAME);

      const existingPid = readPidRecord(pidFilePath);
      if (existingPid && isProcessAlive(existingPid.pid) && existingPid.pid !== process.pid) {
        throw new Error(`Coletor local já está ativo (PID ${existingPid.pid}).`);
      }

      // Clean up any stale stop sentinel before entering daemon loop.
      rmSync(stopFilePath, { force: true });
      writeFileSync(
        pidFilePath,
        JSON.stringify({
          pid: process.pid,
          startedAt: new Date(now()).toISOString(),
          mode: classification,
          cadenceMs: effectiveCadenceMs,
        } satisfies PidRecord),
        { mode: 0o600 },
      );
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
    }

    let cycles = 0;
    while (!stopRequested) {
      if (stopFilePath && existsSync(stopFilePath)) {
        break;
      }

      await executeSingleCycle();
      cycles += 1;

      if (opts.maxCycles !== null && cycles >= opts.maxCycles) {
        break;
      }

      const sleepTotal = opts.start ? effectiveCadenceMs : ANA_POLL_MS;
      const chunkMs = Math.min(1_000, Math.max(20, Math.floor(sleepTotal / 5)));
      const sleepUntil = Date.now() + sleepTotal;

      while (Date.now() < sleepUntil && !stopRequested) {
        if (stopFilePath && existsSync(stopFilePath)) {
          stopRequested = true;
          break;
        }
        const remaining = sleepUntil - Date.now();
        if (remaining <= 0) break;
        await delay(Math.min(chunkMs, remaining));
      }
    }
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (pidFilePath) {
      await rm(pidFilePath, { force: true }).catch(() => undefined);
    }
    if (stopFilePath) {
      await rm(stopFilePath, { force: true }).catch(() => undefined);
    }
    archive?.close();
  }
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runCollectorCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exitCode = code;
    })
    .catch((error) => {
      console.error(
        redactAnaSecrets(error instanceof Error ? error.message : String(error)),
      );
      process.exitCode = 1;
    });
}
