import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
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
import type { AnaSession, AnaSessionStore } from "./providers/anaAdapter.ts";

const SESSION_KEY = `ana-session-${ANA_STATION_ID}`;
const SESSION_PROBE_KEY = `ana-session-probe-${ANA_STATION_ID}`;
const SESSION_INFO = Buffer.from("padua-floodsim-ana-session-v1", "utf8");
const MIN_SESSION_SECRET_LENGTH = 16;

interface SealedAnaSessionEnvelope {
  v: 1;
  iv: string;
  tag: string;
  ciphertext: string;
  expiresAt: number;
}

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

function deriveSessionKey(secret: string, namespace: string): Buffer {
  const raw = hkdfSync(
    "sha256",
    Buffer.from(secret, "utf8"),
    Buffer.from(namespace, "utf8"),
    SESSION_INFO,
    32,
  );
  return Buffer.from(raw);
}

function isSealedEnvelope(value: unknown): value is SealedAnaSessionEnvelope {
  if (!value || typeof value !== "object") return false;
  const env = value as Partial<SealedAnaSessionEnvelope>;
  return env.v === 1 &&
    typeof env.iv === "string" &&
    typeof env.tag === "string" &&
    typeof env.ciphertext === "string" &&
    typeof env.expiresAt === "number" &&
    Number.isFinite(env.expiresAt);
}

export function createSealedRuntimeAnaSessionStore(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  cache?: RuntimeCache;
  now?: () => number;
}): AnaSessionStore {
  const env = options?.env ?? process.env;
  const now = options?.now ?? Date.now;
  const secret = env.FLOODSIM_ANA_SESSION_SECRET;
  if (!secret || secret.trim().length < MIN_SESSION_SECRET_LENGTH) {
    throw new Error("ANA session secret is missing or too short");
  }
  const namespace = buildAnaRuntimeCacheNamespace(env);
  const key = deriveSessionKey(secret, namespace);
  const aad = Buffer.from(namespace, "utf8");
  const cache = resolveCache(namespace, options?.cache);

  return {
    async load(): Promise<AnaSession | null> {
      const raw = await cache.get(SESSION_KEY);
      if (!isSealedEnvelope(raw) || raw.expiresAt <= now()) {
        return null;
      }
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(raw.iv, "base64url"));
        decipher.setAAD(aad);
        decipher.setAuthTag(Buffer.from(raw.tag, "base64url"));
        const plain = Buffer.concat([
          decipher.update(Buffer.from(raw.ciphertext, "base64url")),
          decipher.final(),
        ]).toString("utf8");
        const parsed = JSON.parse(plain) as Partial<AnaSession>;
        if (typeof parsed.token !== "string" || typeof parsed.expiresAt !== "number" || parsed.expiresAt <= now()) {
          return null;
        }
        return { token: parsed.token, expiresAt: parsed.expiresAt };
      } catch {
        return null;
      }
    },

    async ensureWritable(): Promise<void> {
      const nonce = randomBytes(12).toString("base64url");
      await cache.set(SESSION_PROBE_KEY, { v: 1, nonce }, {
        ttl: 60,
        name: `ana-session-probe-${ANA_STATION_ID}`,
        tags: [namespace, `ana-session-probe-${ANA_STATION_ID}`],
      });
      const readBack = await cache.get(SESSION_PROBE_KEY) as { v?: unknown; nonce?: unknown } | null;
      await cache.delete(SESSION_PROBE_KEY).catch(() => undefined);
      if (!readBack || readBack.v !== 1 || readBack.nonce !== nonce) {
        throw new Error("ANA session cache is not writable");
      }
    },

    async save(session: AnaSession): Promise<void> {
      const ttlSeconds = Math.max(1, Math.ceil((session.expiresAt - now()) / 1000));
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad);
      const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify({ token: session.token, expiresAt: session.expiresAt }), "utf8"),
        cipher.final(),
      ]);
      const envelope: SealedAnaSessionEnvelope = {
        v: 1,
        iv: iv.toString("base64url"),
        tag: cipher.getAuthTag().toString("base64url"),
        ciphertext: ciphertext.toString("base64url"),
        expiresAt: session.expiresAt,
      };
      await cache.set(SESSION_KEY, envelope, {
        ttl: ttlSeconds,
        name: `ana-session-${ANA_STATION_ID}`,
        tags: [namespace, `ana-session-${ANA_STATION_ID}`],
      });
    },

    async clear(): Promise<void> {
      await cache.delete(SESSION_KEY);
    },
  };
}
