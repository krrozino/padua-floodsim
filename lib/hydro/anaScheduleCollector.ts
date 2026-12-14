import { handleSchedule, type ScheduleMetadata } from "@vercel/schedules";
import type { RuntimeCache } from "@vercel/functions";
import { Pool } from "pg";
import {
  ANA_POLL_MS,
  ANA_SCHEDULE_CADENCE_MS,
  ANA_UNCONFIRMED_OFFSET,
  isAnaOffset,
  type AnaSnapshot,
} from "./anaContract.ts";
import {
  createPostgresAnaSharedStore,
  ensureAnaPostgresSchema,
  resolveAnaSharedPostgresConfig,
  type PgPoolOrClient,
} from "./anaPostgresStore.ts";
import {
  anaRuntimeCacheClassification,
  createSealedRuntimeAnaSessionStore,
  refreshAnaRuntimeCache,
} from "./anaRuntimeCache.ts";
import { AnaSharedStoreUnavailableError } from "./anaScheduleCoordinator.ts";
import { normalizeAnaSeries } from "./anaSeries.ts";
import { runAnaSharedCollection } from "./anaSharedCollector.ts";
import { createAnaSyntheticSnapshot } from "./anaSynthetic.ts";
import { createAnaAdapter } from "./providers/anaAdapter.ts";

export const DEFAULT_ANA_SCHEDULE_NAME = "ana-58790002-collect";
const MAX_SCHEDULE_CADENCE_MS = 24 * 60 * 60_000;

export function resolveAnaScheduleCadenceMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env.FLOODSIM_ANA_SCHEDULE_CADENCE_MS?.trim();
  if (!raw) return ANA_SCHEDULE_CADENCE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < ANA_POLL_MS || parsed > MAX_SCHEDULE_CADENCE_MS) {
    throw new Error("ANA schedule cadence is invalid");
  }
  return parsed;
}

export async function runAnaScheduledCollection(
  metadata: ScheduleMetadata,
  options?: {
    env?: Readonly<Record<string, string | undefined>>;
    cache?: RuntimeCache;
    now?: () => number;
    fetcher?: typeof fetch;
    collectObserved?: () => Promise<AnaSnapshot>;
    postgresClient?: PgPoolOrClient;
  },
): Promise<"saved" | "skipped"> {
  const env = options?.env ?? process.env;
  const now = options?.now ?? Date.now;
  const expectedName = env.FLOODSIM_ANA_SCHEDULE_NAME ?? DEFAULT_ANA_SCHEDULE_NAME;
  if (metadata.name !== expectedName) {
    throw new Error("Unexpected schedule name");
  }
  if (env.VERCEL_ENV === "production" && env.FLOODSIM_ALLOW_PROD_SCHEDULE !== "true") {
    throw new Error("Scheduled ANA collection is disabled in production");
  }

  if (env.FLOODSIM_ANA_MODE === "observed") {
    const hasOptInSurface =
      env.FLOODSIM_ANA_RUNTIME_CACHE === "true" ||
      Boolean(options?.postgresClient) ||
      Boolean(env.FLOODSIM_ANA_SHARED_POSTGRES_URL?.trim());
    if (!hasOptInSurface) {
      throw new Error("ANA runtime cache mode is not enabled");
    }
    if (env.FLOODSIM_ENABLE_ANA_UPDATER !== "true") {
      throw new Error("ANA observed updater is disabled");
    }
    const offset = env.FLOODSIM_ANA_SOURCE_OFFSET;
    if (!offset || !isAnaOffset(offset) || offset === ANA_UNCONFIRMED_OFFSET) {
      throw new Error("ANA observed source offset is missing or unconfirmed");
    }
    const cadenceMs = resolveAnaScheduleCadenceMs(env);
    if (env.FLOODSIM_ANA_SHARED_STORE_PATH?.trim()) {
      throw new AnaSharedStoreUnavailableError(
        "Modo observado agendado não aceita SQLite local; utilize FLOODSIM_ANA_SHARED_POSTGRES_URL.",
      );
    }
    const pgConfig = options?.postgresClient ? null : resolveAnaSharedPostgresConfig(env);
    if (!options?.postgresClient && !pgConfig) {
      throw new AnaSharedStoreUnavailableError(
        "Modo observado agendado exige FLOODSIM_ANA_SHARED_POSTGRES_URL para coordenação atômica.",
      );
    }

    let collectSnapshot: (() => Promise<AnaSnapshot>) | undefined;
    if (options?.collectObserved) {
      collectSnapshot = options.collectObserved;
    } else {
      const identifier = env.FLOODSIM_ANA_IDENTIFIER;
      const password = env.FLOODSIM_ANA_PASSWORD;
      if (!identifier || !password) {
        throw new Error("ANA observed configuration incomplete");
      }
      const sessionStore =
        env.FLOODSIM_ANA_RUNTIME_CACHE === "true" || env.FLOODSIM_ANA_SESSION_SECRET?.trim()
          ? createSealedRuntimeAnaSessionStore({
              env,
              cache: options?.cache,
              now,
            })
          : undefined;
      const fetchSeries = createAnaAdapter({
        identifier,
        password,
        fetcher: options?.fetcher,
        now,
        sessionStore,
      });
      collectSnapshot = async () =>
        normalizeAnaSeries(await fetchSeries(), new Date(now()), offset, "observed");
    }

    let ownedPool: Pool | null = null;
    try {
      const pgClient: PgPoolOrClient =
        options?.postgresClient ?? (ownedPool = new Pool(pgConfig!));
      ownedPool?.on("error", () => {
        // Pool idle errors surface on active queries as AnaSharedStoreUnavailableError.
      });
      await ensureAnaPostgresSchema(pgClient);
      const store = createPostgresAnaSharedStore({ client: pgClient, now });
      const result = await runAnaSharedCollection({
        executionId: metadata.executionId,
        classification: "observed",
        store,
        env,
        now,
        officialCadenceMs: cadenceMs,
        fetcher: options?.fetcher,
        collectSnapshot,
      });
      return result.status === "saved" ? "saved" : "skipped";
    } finally {
      await ownedPool?.end().catch(() => undefined);
    }
  }

  const classification = anaRuntimeCacheClassification(env);
  if (classification !== "synthetic") {
    throw new Error("ANA runtime cache mode is not enabled");
  }

  return refreshAnaRuntimeCache({
    classification: "synthetic",
    collect: async () => createAnaSyntheticSnapshot(new Date(now())),
    env,
    cache: options?.cache,
    now,
  });
}

export function createAnaSchedulePostHandler(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  cache?: RuntimeCache;
  now?: () => number;
  collectObserved?: () => Promise<AnaSnapshot>;
  postgresClient?: PgPoolOrClient;
}) {
  return handleSchedule(async (metadata) => {
    await runAnaScheduledCollection(metadata, options);
  });
}
