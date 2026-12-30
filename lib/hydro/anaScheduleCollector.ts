import { handleSchedule, type ScheduleMetadata } from "@vercel/schedules";
import type { RuntimeCache } from "@vercel/functions";
import { Pool } from "pg";
import {
  ANA_SCHEDULE_CADENCE_MS,
  resolveAnaScheduleCadenceMs,
  type AnaSnapshot,
} from "./anaContract.ts";
import {
  createPostgresAnaSharedStore,
  resolveAnaSharedPostgresConfig,
  type PgPoolOrClient,
} from "./anaPostgresStore.ts";
import {
  anaRuntimeCacheClassification,
  createSealedRuntimeAnaSessionStore,
  refreshAnaRuntimeCache,
} from "./anaRuntimeCache.ts";
import { AnaSharedStoreUnavailableError } from "./anaScheduleCoordinator.ts";
import { resolveAnaTelemetryOffset } from "./anaSeries.ts";
import { runAnaSharedCollection } from "./anaSharedCollector.ts";
import { createAnaSyntheticSnapshot } from "./anaSynthetic.ts";
import { assertAnaCollectionApproved } from "./hydroRights.ts";

export const DEFAULT_ANA_SCHEDULE_NAME = "ana-58790002-collect";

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
  if (env.VERCEL_ENV === "production") {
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
    assertAnaCollectionApproved(env);
    resolveAnaTelemetryOffset(env.FLOODSIM_ANA_SOURCE_OFFSET);
    const cadenceMs = resolveAnaScheduleCadenceMs(env);
    if (cadenceMs < ANA_SCHEDULE_CADENCE_MS) throw new Error("Invalid ANA observed cadence");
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

    // Only the test injection skips the sealed session. Every real HTTP
    // attempt is reserved by the shared collector, including a 401 renewal.
    const sessionStore = options?.collectObserved ? undefined :
      createSealedRuntimeAnaSessionStore({ env, cache: options?.cache, now });

    let ownedPool: Pool | null = null;
    try {
      const pgClient: PgPoolOrClient =
        options?.postgresClient ?? (ownedPool = new Pool(pgConfig!));
      ownedPool?.on("error", () => {
        // Pool idle errors surface on active queries as AnaSharedStoreUnavailableError.
      });
      const store = createPostgresAnaSharedStore({ client: pgClient, now });
      const result = await runAnaSharedCollection({
        executionId: metadata.executionId,
        classification: "observed",
        store,
        env,
        now,
        officialCadenceMs: cadenceMs,
        fetcher: options?.fetcher,
        sessionStore,
        collectSnapshot: options?.collectObserved,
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
