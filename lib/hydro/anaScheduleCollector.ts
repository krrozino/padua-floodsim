import { handleSchedule, type ScheduleMetadata } from "@vercel/schedules";
import type { RuntimeCache } from "@vercel/functions";
import { ANA_UNCONFIRMED_OFFSET, isAnaOffset, type AnaSnapshot } from "./anaContract.ts";
import {
  anaRuntimeCacheClassification,
  createSealedRuntimeAnaSessionStore,
  refreshAnaRuntimeCache,
} from "./anaRuntimeCache.ts";
import { normalizeAnaSeries } from "./anaSeries.ts";
import { createAnaSyntheticSnapshot } from "./anaSynthetic.ts";
import { createAnaAdapter } from "./providers/anaAdapter.ts";

export const DEFAULT_ANA_SCHEDULE_NAME = "ana-58790002-collect";

export async function runAnaScheduledCollection(
  metadata: ScheduleMetadata,
  options?: {
    env?: Readonly<Record<string, string | undefined>>;
    cache?: RuntimeCache;
    now?: () => number;
    fetcher?: typeof fetch;
    collectObserved?: () => Promise<AnaSnapshot>;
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
  const classification = anaRuntimeCacheClassification(env);
  if (!classification) {
    throw new Error("ANA runtime cache mode is not enabled");
  }

  let collect: () => Promise<AnaSnapshot>;
  if (classification === "synthetic") {
    collect = async () => createAnaSyntheticSnapshot(new Date(now()));
  } else if (options?.collectObserved) {
    collect = options.collectObserved;
  } else {
    const offset = env.FLOODSIM_ANA_SOURCE_OFFSET || ANA_UNCONFIRMED_OFFSET;
    const identifier = env.FLOODSIM_ANA_IDENTIFIER;
    const password = env.FLOODSIM_ANA_PASSWORD;
    if (!isAnaOffset(offset) || !identifier || !password || env.FLOODSIM_ENABLE_ANA_UPDATER !== "true") {
      throw new Error("ANA observed updater is disabled or missing configuration");
    }
    const sessionStore = createSealedRuntimeAnaSessionStore({
      env,
      cache: options?.cache,
      now,
    });
    const fetchSeries = createAnaAdapter({
      identifier,
      password,
      fetcher: options?.fetcher,
      now,
      sessionStore,
    });
    collect = async () => normalizeAnaSeries(await fetchSeries(), new Date(now()), offset, "observed");
  }

  return refreshAnaRuntimeCache({
    classification,
    collect,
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
}) {
  return handleSchedule(async (metadata) => {
    await runAnaScheduledCollection(metadata, options);
  });
}
