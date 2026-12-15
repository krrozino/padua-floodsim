import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import {
  ANA_DEMO_MODE,
  ANA_SCHEDULE_MARGIN_MS,
  ANA_STALE_MS,
  ANA_STATION_ID,
  ANA_UNCONFIRMED_OFFSET,
  resolveAnaScheduleCadenceMs,
  type AnaReading,
  type AnaSnapshot,
} from "./anaContract.ts";
import {
  createPostgresAnaSharedStore,
  resolveAnaSharedPostgresConfig,
  type PgPoolOrClient,
} from "./anaPostgresStore.ts";
import {
  anaRuntimeCacheClassification,
  readAnaRuntimeCache,
} from "./anaRuntimeCache.ts";
import {
  anaSnapshotLocation,
  computeAnaStaleConsultationMs,
  enrichAnaReading,
  readAnaSnapshot,
} from "./anaSnapshot.ts";
import { createAnaSyntheticSnapshot } from "./anaSynthetic.ts";
import {
  validateHydroMonitoringResponse,
  type HydroMonitoringResponse,
} from "./contract.ts";
import { INEA_PADUA_STATION_ID } from "./ineaParser.ts";
import {
  ANA_MAX_DAILY_QUERIES,
  COLLECTOR_ARCHIVE_FILENAME,
  queryLocalArchiveWindow,
  readLocalArchiveStatus,
  resolveLocalDataDir,
  utcDateKey,
} from "./localArchive.ts";
import { hydroMonitoringService } from "./service.ts";
import {
  findStationEntry,
  getActiveStationIds,
  getInactiveStationIds,
  resolveCanonicalStationId,
  type OperationalStationProvider,
} from "./stationRegistry.ts";
import { isProcessAlive } from "./anaSnapshot.ts";

export const ALLOWED_HYDRO_QUERY_PARAMS = new Set([
  "provider",
  "station",
  "range",
  "from",
  "to",
  "detail",
]);
export const LIVE_INEA_FEATURE_FLAG = "FLOODSIM_ENABLE_LIVE_INEA";
export const MAX_CUSTOM_RANGE_MS = 30 * 24 * 60 * 60_000;

export type ObservationRangeKey = "6h" | "12h" | "24h" | "7d" | "30d" | "custom";

const ALLOWED_RANGES = new Set<ObservationRangeKey>([
  "6h",
  "12h",
  "24h",
  "7d",
  "30d",
  "custom",
]);

/**
 * Server-side opt-in gate for live INEA collection (disabled by default, no secret required).
 * Prevents involuntary public activation before operational homologation and institutional
 * confirmation of automated consumption terms.
 */
export function isLiveIneaMonitoringEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    env.FLOODSIM_ANA_MODE !== ANA_DEMO_MODE &&
    env.FLOODSIM_ANA_MODE !== "synthetic" &&
    env[LIVE_INEA_FEATURE_FLAG]?.trim().toLowerCase() === "true"
  );
}

export type HydroQueryValidationErrorCode =
  | "unsupported_query_parameter"
  | "unsupported_provider"
  | "unsupported_station";

export type HydroQueryValidationResult =
  | { ok: true }
  | {
      ok: false;
      status: 400;
      error: HydroQueryValidationErrorCode;
      message: string;
    };

export type ParsedHydroQuery =
  | {
      ok: true;
      provider: OperationalStationProvider;
      stationId: string;
      range: ObservationRangeKey | null;
      fromIso: string | null;
      toIso: string | null;
      detail: "full" | null;
    }
  | {
      ok: false;
      status: 400;
      error: HydroQueryValidationErrorCode;
      message: string;
    };

function parseStrictUtcIso(value: string): { iso: string; epochMs: number } | null {
  const trimmed = value.trim();
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(trimmed)) {
    return null;
  }
  const epochMs = Date.parse(trimmed);
  if (!Number.isFinite(epochMs)) return null;
  return { iso: new Date(epochMs).toISOString(), epochMs };
}

export function parseHydroQueryParams(
  searchParams: URLSearchParams,
): ParsedHydroQuery {
  const seenKeys = new Set<string>();
  for (const key of searchParams.keys()) {
    if (!ALLOWED_HYDRO_QUERY_PARAMS.has(key)) {
      return {
        ok: false,
        status: 400,
        error: "unsupported_query_parameter",
        message:
          "Parâmetro de consulta não suportado. Apenas provider, station, range, from, to e detail são aceitos.",
      };
    }
    if (seenKeys.has(key) || searchParams.getAll(key).length > 1) {
      return {
        ok: false,
        status: 400,
        error: "unsupported_query_parameter",
        message: `Parâmetro duplicado não permitido: ${key}.`,
      };
    }
    seenKeys.add(key);
  }

  const providerParam = searchParams.get("provider");
  if (
    providerParam !== null &&
    providerParam !== "inea" &&
    providerParam !== "ana"
  ) {
    return {
      ok: false,
      status: 400,
      error: "unsupported_provider",
      message: "Provedor hidrológico não suportado. Utilize provider=ana ou provider=inea.",
    };
  }
  const provider: OperationalStationProvider = providerParam ?? "inea";

  const stationParam = searchParams.get("station");
  let stationId: string;
  if (stationParam === null) {
    stationId = provider === "ana" ? "58790002" : INEA_PADUA_STATION_ID;
  } else {
    const resolved = resolveCanonicalStationId(stationParam, provider);
    if (!resolved) {
      return {
        ok: false,
        status: 400,
        error: "unsupported_station",
        message: `Estação hidrológica não suportada para ${provider}.`,
      };
    }
    stationId = resolved;
  }

  const rangeParam = searchParams.get("range");
  let range: ObservationRangeKey | null = null;
  if (rangeParam !== null) {
    if (!ALLOWED_RANGES.has(rangeParam as ObservationRangeKey)) {
      return {
        ok: false,
        status: 400,
        error: "unsupported_query_parameter",
        message: "Parâmetro range inválido.",
      };
    }
    range = rangeParam as ObservationRangeKey;
  }

  const fromParam = searchParams.get("from");
  const toParam = searchParams.get("to");
  let fromIso: string | null = null;
  let toIso: string | null = null;

  if (range !== "custom" && (fromParam !== null || toParam !== null)) {
    return {
      ok: false,
      status: 400,
      error: "unsupported_query_parameter",
      message: "Os parâmetros from e to só são aceitos com range=custom.",
    };
  }

  if (range === "custom") {
    if (fromParam === null || toParam === null) {
      return {
        ok: false,
        status: 400,
        error: "unsupported_query_parameter",
        message: "range=custom exige parâmetros válidos from e to em UTC ISO-8601.",
      };
    }
    const parsedFrom = parseStrictUtcIso(fromParam);
    const parsedTo = parseStrictUtcIso(toParam);
    if (
      !parsedFrom ||
      !parsedTo ||
      parsedTo.epochMs <= parsedFrom.epochMs ||
      parsedTo.epochMs - parsedFrom.epochMs > MAX_CUSTOM_RANGE_MS
    ) {
      return {
        ok: false,
        status: 400,
        error: "unsupported_query_parameter",
        message: "Intervalo customizado inválido (to > from, máximo de 30 dias em UTC).",
      };
    }
    fromIso = parsedFrom.iso;
    toIso = parsedTo.iso;
  }

  const detailParam = searchParams.get("detail");
  let detail: "full" | null = null;
  if (detailParam !== null) {
    if (detailParam !== "full") {
      return {
        ok: false,
        status: 400,
        error: "unsupported_query_parameter",
        message: "Parâmetro detail inválido. Apenas detail=full é aceito.",
      };
    }
    detail = "full";
  }

  return {
    ok: true,
    provider,
    stationId,
    range,
    fromIso,
    toIso,
    detail,
  };
}

/**
 * Strictly validates `/api/hydro/observations` query parameters.
 * Rejects unknown/duplicate parameters so external callers cannot force upstream
 * requests or fragment shared CDN cache keys.
 */
export function validateHydroQueryParams(
  searchParams: URLSearchParams,
): HydroQueryValidationResult {
  const parsed = parseHydroQueryParams(searchParams);
  if (!parsed.ok) {
    return {
      ok: false,
      status: parsed.status,
      error: parsed.error,
      message: parsed.message,
    };
  }
  return { ok: true };
}

/**
 * Computes an HTTP shared-cache (`s-maxage`) policy compatible with Vercel Edge CDN
 * without introducing external infrastructure (Redis/DB).
 */
export function buildHydroCacheControlHeader(
  observation: HydroMonitoringResponse,
  nowMs: number = Date.now(),
): string {
  if (observation.status === "unavailable" || observation.status === "invalid") {
    return "no-store";
  }

  const cacheTtlSeconds = observation.freshnessPolicy.cacheTtlSeconds;
  const retrievedMs = Date.parse(observation.retrievedAt);
  if (!Number.isFinite(retrievedMs)) {
    return "no-store";
  }

  const secondsUntilRefresh = Math.floor(
    (retrievedMs + cacheTtlSeconds * 1000 - nowMs) / 1000,
  );
  let sharedMaxAge = Math.min(cacheTtlSeconds, secondsUntilRefresh);

  if (observation.status === "fresh") {
    const measuredMs = observation.measuredAt
      ? Date.parse(observation.measuredAt)
      : Number.NaN;
    if (!Number.isFinite(measuredMs)) {
      return "no-store";
    }
    const staleDeadlineMs =
      measuredMs + observation.freshnessPolicy.staleAfterMinutes * 60_000;
    const secondsUntilStale = Math.floor((staleDeadlineMs - nowMs) / 1000);
    sharedMaxAge = Math.min(sharedMaxAge, secondsUntilStale);
  }

  if (sharedMaxAge <= 0) {
    return "no-store";
  }

  return `public, max-age=0, s-maxage=${sharedMaxAge}`;
}

function filterSnapshotSubWindow(
  snapshot: AnaSnapshot,
  range: "6h" | "12h" | "24h",
): AnaSnapshot {
  if (range === "24h" || snapshot.rows.length === 0) {
    return snapshot;
  }
  const windowMs = range === "6h" ? 6 * 3600_000 : 12 * 3600_000;
  if (snapshot.sourceOffset === ANA_UNCONFIRMED_OFFSET) {
    const newestClockMs = Date.parse(`${snapshot.rows[0].measuredAt}Z`);
    if (!Number.isFinite(newestClockMs)) return snapshot;
    return {
      ...snapshot,
      rows: snapshot.rows.filter((row) => {
        const ms = Date.parse(`${row.measuredAt}Z`);
        return Number.isFinite(ms) && newestClockMs - ms <= windowMs;
      }),
    };
  }
  const referenceMs = Date.parse(snapshot.retrievedAt);
  return {
    ...snapshot,
    rows: snapshot.rows.filter(
      (row) => referenceMs - Date.parse(row.measuredAt) <= windowMs,
    ),
  };
}

function hasLocalArchiveAvailable(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const mode = env.FLOODSIM_ANA_MODE;
  if (mode !== "observed" && mode !== "synthetic") {
    return null;
  }
  const dir = resolveLocalDataDir(env);
  if (!dir) return null;
  if (!existsSync(join(dir, COLLECTOR_ARCHIVE_FILENAME))) return null;
  return dir;
}

export async function handleHydroObservationsRequest(
  searchParams: URLSearchParams,
  env: Readonly<Record<string, string | undefined>> = process.env,
  now: () => number = Date.now,
  options?: {
    postgresClient?: PgPoolOrClient;
  },
): Promise<{ status: number; body: unknown; headers: Record<string, string> }> {
  const noStoreHeaders = { "Cache-Control": "no-store" };
  const query = parseHydroQueryParams(searchParams);

  if (!query.ok) {
    const isAnaAttempt = searchParams.getAll("provider").includes("ana");
    return {
      status: query.status,
      body: isAnaAttempt
        ? { error: "invalid_ana_query", detail: query.error, message: query.message }
        : { error: query.error, message: query.message },
      headers: noStoreHeaders,
    };
  }

  const stationEntry = findStationEntry(query.stationId, query.provider);
  if (!stationEntry) {
    return {
      status: 400,
      body: {
        error: "unsupported_station",
        message: "Estação hidrológica não registrada.",
      },
      headers: noStoreHeaders,
    };
  }

  if (query.provider === "ana") {
    if (stationEntry.defaultStatus === "inactive_station") {
      return {
        status: 503,
        body: {
          classification: "observed",
          snapshot: null,
          status: "unavailable",
          observationState: "source_unavailable",
          stationId: stationEntry.stationId,
          crosswalkValidated: false,
        },
        headers: noStoreHeaders,
      };
    }

    const isExtendedRequest = query.range !== null || query.detail !== null;
    const isArchiveRange =
      query.range === "7d" || query.range === "30d" || query.range === "custom";

    if (isArchiveRange) {
      const localDataDir = hasLocalArchiveAvailable(env);
      if (!localDataDir) {
        return {
          status: 503,
          body: {
            classification: "observed",
            snapshot: null,
            status: "unavailable",
            observationState: "source_unavailable",
          },
          headers: noStoreHeaders,
        };
      }

      const nowMs = now();
      const fromIso =
        query.range === "custom" && query.fromIso
          ? query.fromIso
          : new Date(
              nowMs - (query.range === "30d" ? 30 : 7) * 24 * 60 * 60_000,
            ).toISOString();
      const toIso =
        query.range === "custom" && query.toIso
          ? query.toIso
          : new Date(nowMs).toISOString();

      const mode = env.FLOODSIM_ANA_MODE === "synthetic" ? "synthetic" : "observed";
      const archiveResult = queryLocalArchiveWindow(localDataDir, {
        stationId: ANA_STATION_ID,
        fromIso,
        toIso,
        classification: mode,
      });
      if (!archiveResult) {
        return {
          status: 503,
          body: {
            classification: mode,
            snapshot: null,
            status: "unavailable",
            observationState: "source_unavailable",
          },
          headers: noStoreHeaders,
        };
      }

      const { snapshot } = archiveResult;
      const latest = snapshot.rows.find((row) => row.stageM !== null);
      const consultationAge = nowMs - Date.parse(snapshot.retrievedAt);
      const staleConsultationMs = computeAnaStaleConsultationMs(snapshot);
      let status: AnaReading["status"] = "stale";
      if (!latest) {
        status = "unavailable";
      } else if (snapshot.sourceOffset === ANA_UNCONFIRMED_OFFSET) {
        status =
          consultationAge >= 0 && consultationAge < staleConsultationMs
            ? "fresh"
            : "stale";
      } else {
        const measuredAge = nowMs - Date.parse(latest.measuredAt);
        status =
          consultationAge >= 0 &&
          consultationAge < staleConsultationMs &&
          measuredAge >= 0 &&
          measuredAge < ANA_STALE_MS
            ? "fresh"
            : "stale";
      }

      const enriched = enrichAnaReading(
        {
          classification: snapshot.classification,
          status,
          snapshot,
        },
        ["6h", "12h", "24h", "7d", "30d", "custom"],
      );
      return {
        status: enriched.status === "unavailable" ? 503 : 200,
        body: enriched,
        headers: noStoreHeaders,
      };
    }

    let baseReading: AnaReading;
    if (env.FLOODSIM_ANA_MODE === ANA_DEMO_MODE) {
      baseReading = {
        status: "fresh",
        classification: "synthetic",
        snapshot: createAnaSyntheticSnapshot(new Date(now())),
      };
    } else if (
      env.FLOODSIM_ANA_MODE === "observed" &&
      (options?.postgresClient || env.FLOODSIM_ANA_SHARED_POSTGRES_URL?.trim())
    ) {
      let ownedPool: Pool | null = null;
      try {
        const scheduleCadenceMs = resolveAnaScheduleCadenceMs(env);
        const pgConfig = options?.postgresClient ? null : resolveAnaSharedPostgresConfig(env);
        if (!options?.postgresClient && !pgConfig) {
          baseReading = { classification: "observed", status: "unavailable", snapshot: null };
        } else {
          const pgClient: PgPoolOrClient =
            options?.postgresClient ?? (ownedPool = new Pool(pgConfig!));
          ownedPool?.on("error", () => {
            // Pool idle errors surface on active queries and fail closed.
          });
          const store = createPostgresAnaSharedStore({
            client: pgClient,
            now,
            staleConsultationMs: scheduleCadenceMs + ANA_SCHEDULE_MARGIN_MS,
          });
          baseReading = await store.readLatestSnapshot("observed", now);
        }
      } catch {
        baseReading = { classification: "observed", status: "unavailable", snapshot: null };
      } finally {
        await ownedPool?.end().catch(() => undefined);
      }
    } else if (anaRuntimeCacheClassification(env) !== null) {
      baseReading = await readAnaRuntimeCache({ env, now });
    } else {
      baseReading = await readAnaSnapshot(anaSnapshotLocation(env), now, { env });
    }

    if (baseReading.status === "unavailable" || !baseReading.snapshot) {
      return {
        status: 503,
        body: isExtendedRequest
          ? {
              classification: baseReading.classification,
              snapshot: null,
              status: "unavailable",
              observationState: "source_unavailable",
            }
          : {
              classification: "observed",
              snapshot: null,
              status: "unavailable",
            },
        headers: noStoreHeaders,
      };
    }

    const filteredSnapshot =
      query.range === "6h" || query.range === "12h" || query.range === "24h"
        ? filterSnapshotSubWindow(baseReading.snapshot, query.range)
        : baseReading.snapshot;

    const availableRanges = ["6h", "12h", "24h"];
    if (hasLocalArchiveAvailable(env)) {
      availableRanges.push("7d", "30d", "custom");
    }

    const hasValidStage = filteredSnapshot.rows.some((row) => row.stageM !== null);
    const effectiveStatus: AnaReading["status"] = hasValidStage
      ? baseReading.status
      : "unavailable";

    const enriched = enrichAnaReading(
      {
        ...baseReading,
        status: effectiveStatus,
        snapshot: filteredSnapshot,
      },
      availableRanges,
    );

    return {
      status: enriched.status === "unavailable" ? 503 : 200,
      body: enriched,
      headers: noStoreHeaders,
    };
  }

  // Provider === "inea"
  if (
    stationEntry.defaultStatus === "inactive_station" ||
    stationEntry.stationId !== INEA_PADUA_STATION_ID ||
    query.range === "7d" ||
    query.range === "30d" ||
    query.range === "custom"
  ) {
    return {
      status: 503,
      body: {
        schemaVersion: "1.0",
        classification: "observed",
        status: "unavailable",
        observationState: "source_unavailable",
        provider: "inea",
        stationId: stationEntry.stationId,
        crosswalkValidated: false,
        latestStage: null,
        message: "Estação INEA inativa ou janela histórica não autorizada.",
      },
      headers: noStoreHeaders,
    };
  }

  const observation = await hydroMonitoringService.getLatestObservation();

  if (!validateHydroMonitoringResponse(observation)) {
    return {
      status: 502,
      body: {
        error: "invalid_observation_contract",
        message:
          "Falha interna de validação do contrato de observação hidrológica.",
      },
      headers: noStoreHeaders,
    };
  }

  const httpStatus =
    observation.status === "unavailable"
      ? 503
      : observation.status === "invalid"
        ? 502
        : 200;

  const cacheControl =
    httpStatus === 200 ? buildHydroCacheControlHeader(observation, now()) : "no-store";

  return {
    status: httpStatus,
    body: observation,
    headers: {
      "Cache-Control": cacheControl,
      Vary: "Accept-Encoding",
    },
  };
}

export const OFFICIAL_LINKS = {
  anaSwagger: "https://www.ana.gov.br/hidrowebservice/swagger-ui/index.html",
  ineaPadua:
    "https://alertadecheias.inea.rj.gov.br/alertadecheias/21304212020.html",
  sgbReport: "https://rigeo.sgb.gov.br/handle/doc/25035",
} as const;

export function buildHydroDiagnosticsPayload(
  env: Readonly<Record<string, string | undefined>> = process.env,
  now: () => number = Date.now,
) {
  const rawMode = env.FLOODSIM_ANA_MODE;
  const mode =
    rawMode === "demo" || rawMode === "synthetic" || rawMode === "observed"
      ? rawMode
      : "disabled";

  const localDataDir = resolveLocalDataDir(env);
  const archiveStatus = localDataDir
    ? readLocalArchiveStatus(localDataDir, utcDateKey(now()), ANA_STATION_ID)
    : null;

  let pidRunning = false;
  if (localDataDir) {
    const pidFile = join(localDataDir, "collector.pid");
    if (existsSync(pidFile)) {
      try {
        const parsed = JSON.parse(readFileSync(pidFile, "utf8")) as {
          pid?: unknown;
        };
        if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid)) {
          pidRunning = isProcessAlive(parsed.pid);
        }
      } catch {
        pidRunning = false;
      }
    }
  }

  const collectorStatus = pidRunning
    ? "running"
    : archiveStatus
      ? archiveStatus.collectorStatus
      : mode === "disabled"
        ? "disabled"
        : "idle";

  return {
    mode,
    collectionEnabledByDefault: false,
    activeStations: getActiveStationIds(env),
    inactiveStations: getInactiveStationIds(env),
    crosswalkValidated: false,
    collectorStatus,
    dailyQueryCount: archiveStatus?.dailyQueryCount ?? 0,
    dailyQueryCap: ANA_MAX_DAILY_QUERIES,
    lastRunAtUtc: archiveStatus?.lastRunAtUtc ?? null,
    lastSuccessAtUtc: archiveStatus?.lastSuccessAtUtc ?? null,
    lastFailureAtUtc: archiveStatus?.lastFailureAtUtc ?? null,
    lastErrorCode: archiveStatus?.lastErrorCode ?? null,
    totalStoredObservations: archiveStatus?.totalStoredObservations ?? 0,
    localDataDirConfigured: localDataDir !== null,
    officialLinks: OFFICIAL_LINKS,
  };
}

export async function handleHydroDiagnosticsRequest(
  searchParams: URLSearchParams,
  env: Readonly<Record<string, string | undefined>> = process.env,
  now: () => number = Date.now,
): Promise<{ status: number; body: unknown; headers: Record<string, string> }> {
  const headers = { "Cache-Control": "no-store" };
  if (Array.from(searchParams.keys()).length > 0) {
    return {
      status: 400,
      body: {
        error: "unsupported_query_parameter",
        message: "O endpoint de diagnósticos não aceita parâmetros de consulta.",
      },
      headers,
    };
  }

  return {
    status: 200,
    body: buildHydroDiagnosticsPayload(env, now),
    headers,
  };
}
