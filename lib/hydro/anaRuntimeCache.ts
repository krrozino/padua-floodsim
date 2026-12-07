import { getCache, type RuntimeCache } from "@vercel/functions";
import {
  ANA_MAX_BYTES,
  ANA_RUNTIME_CACHE_TTL_S,
  ANA_SCHEDULE_STALE_MS,
  ANA_STATION_ID,
  isAnaSnapshot,
  type AnaMode,
  type AnaReading,
  type AnaSnapshot,
} from "./anaContract.ts";
import { evaluateAnaSnapshotReading, validateAnaSnapshotUpdate } from "./anaSnapshot.ts";

function sanitizeSegment(value: string, fallback: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

export function buildAnaRuntimeCacheNamespace(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const project = sanitizeSegment(env.VERCEL_PROJECT_ID ?? "", "padua-floodsim");
  const environment = sanitizeSegment(env.VERCEL_ENV ?? "", "local");
  const candidate = sanitizeSegment(
    env.FLOODSIM_ANA_CACHE_NAMESPACE ??
      env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) ??
      env.VERCEL_URL ??
      "",
    "default",
  );
  return `floodsim-ana:${project}:${environment}:${candidate}`;
}

export function anaRuntimeCacheClassification(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AnaMode | null {
  if (env.FLOODSIM_ANA_RUNTIME_CACHE !== "true") return null;
  if (env.FLOODSIM_ANA_MODE === "observed") return "observed";
  if (env.FLOODSIM_ANA_MODE === "synthetic") return "synthetic";
  return null;
}

export function anaRuntimeCacheKey(classification: AnaMode): string {
  return `ana-${ANA_STATION_ID}-${classification}`;
}

function resolveCache(namespace: string, cache?: RuntimeCache): RuntimeCache {
  return cache ?? getCache({ namespace });
}

async function loadCachedSnapshot(cache: RuntimeCache, key: string): Promise<AnaSnapshot | null> {
  const raw = await cache.get(key);
  if (!isAnaSnapshot(raw)) return null;
  return {
    classification: raw.classification,
    stationId: raw.stationId,
    sourceOffset: raw.sourceOffset,
    retrievedAt: raw.retrievedAt,
    rows: raw.rows.map(({ measuredAt, updatedAt, stageM }) => ({ measuredAt, updatedAt, stageM })),
  };
}

export async function readAnaRuntimeCache(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  cache?: RuntimeCache;
  now?: () => number;
  staleConsultationMs?: number;
}): Promise<AnaReading> {
  const env = options?.env ?? process.env;
  const classification = anaRuntimeCacheClassification(env);
  if (!classification) {
    return { classification: "observed", status: "unavailable", snapshot: null };
  }
  const namespace = buildAnaRuntimeCacheNamespace(env);
  let snapshot: AnaSnapshot | null;
  try {
    const cache = resolveCache(namespace, options?.cache);
    snapshot = await loadCachedSnapshot(cache, anaRuntimeCacheKey(classification));
  } catch {
    snapshot = null;
  }
  return evaluateAnaSnapshotReading(
    snapshot,
    classification,
    options?.now ?? Date.now,
    options?.staleConsultationMs ?? ANA_SCHEDULE_STALE_MS,
  );
}

export async function refreshAnaRuntimeCache(options: {
  classification: AnaMode;
  collect: () => Promise<AnaSnapshot>;
  env?: Readonly<Record<string, string | undefined>>;
  cache?: RuntimeCache;
  now?: () => number;
}): Promise<"saved" | "skipped"> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const namespace = buildAnaRuntimeCacheNamespace(env);
  const cache = resolveCache(namespace, options.cache);
  const key = anaRuntimeCacheKey(options.classification);
  const previous = await loadCachedSnapshot(cache, key);

  const snapshot = await options.collect();
  const serializedBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  if (serializedBytes > ANA_MAX_BYTES) {
    throw new Error("ANA snapshot exceeds maximum size");
  }
  validateAnaSnapshotUpdate(previous, snapshot, options.classification, now());

  await cache.set(key, snapshot, {
    ttl: ANA_RUNTIME_CACHE_TTL_S,
    name: `ana-${ANA_STATION_ID}`,
    tags: [namespace, `ana-${ANA_STATION_ID}`],
  });
  return "saved";
}
