import type { AnaIngestCounts } from "./anaArchive.ts";
import type { AnaMode, AnaReading, AnaSnapshot } from "./anaContract.ts";

export const ANA_MAX_DAILY_QUERIES = 96;

export class AnaBudgetExhaustedError extends Error {
  readonly count: number;
  readonly cap: number;

  constructor(count: number, cap: number) {
    super(`ANA daily query budget exhausted (${count}/${cap})`);
    this.name = "AnaBudgetExhaustedError";
    this.count = count;
    this.cap = cap;
  }
}

export class AnaSharedStoreUnavailableError extends Error {
  constructor(message = "ANA shared atomic store is unavailable") {
    super(message);
    this.name = "AnaSharedStoreUnavailableError";
  }
}

export class AnaLeaseLostError extends Error {
  constructor(message = "ANA channel lease lost or superseded by another owner") {
    super(message);
    this.name = "AnaLeaseLostError";
  }
}

export interface AnaScheduleCoordinatorStatus {
  utcDate: string;
  dailyQueryCount: number;
  dailyQueryCap: number;
  collectorStatus: "idle" | "ok" | "error" | "budget_exhausted" | "unavailable";
  lastRunAtUtc: string | null;
  lastSuccessAtUtc: string | null;
  lastFailureAtUtc: string | null;
  lastErrorCode: string | null;
  lastExecutionId: string | null;
  atomicBackendConfigured: boolean;
  lastIngest?: AnaIngestCounts | null;
  durationMs?: number | null;
  authAttempts?: number | null;
  remaining?: number;
}

export type AnaLeaseAcquireResult =
  | { acquired: true }
  | { acquired: false; reason: "cadence" | "lease_held"; owner?: string };

export interface AnaScheduleCoordinator {
  readonly isAtomicBackend: boolean;
  claimExecution(
    executionId: string,
    utcDate: string,
  ): Promise<"claimed" | "duplicate" | "in_progress">;
  releaseExecution(
    executionId: string,
    outcome: "ok" | "error" | "budget_exhausted",
    errorCode?: string | null,
  ): Promise<void>;
  reserveDataQuery(
    utcDate: string,
    cap: number,
    classification?: AnaMode,
    fencing?: { channelKey: string; executionId: string },
  ): Promise<{ allowed: boolean; count: number; cap: number }>;
  getStatus(
    utcDate: string,
    cap: number,
    classification?: AnaMode,
  ): Promise<AnaScheduleCoordinatorStatus>;
}

export interface AnaSharedMeasurementStore extends AnaScheduleCoordinator {
  acquireLease(options: {
    channelKey: string;
    executionId: string;
    ttlMs: number;
    cadenceMs: number;
  }): Promise<AnaLeaseAcquireResult>;
  releaseLease(options: {
    channelKey: string;
    executionId: string;
    outcome: "ok" | "error" | "budget_exhausted";
    errorCode?: string | null;
    authAttempts?: number;
  }): Promise<void>;
  applyRetention?(classification: AnaMode): Promise<void>;
  saveSnapshot(
    snapshot: AnaSnapshot,
    fencing?: { channelKey: string; executionId: string },
  ): Promise<{ savedRows: number; skippedEmpty: boolean }>;
  readLatestSnapshot(classification: AnaMode, now?: () => number): Promise<AnaReading>;
  close?(): void;
}

export function resolveAnaDailyQueryCap(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env.FLOODSIM_ANA_DAILY_QUERY_CAP;
  if (raw === undefined || raw.trim() === "") {
    return ANA_MAX_DAILY_QUERIES;
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error("FLOODSIM_ANA_DAILY_QUERY_CAP invalid");
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > ANA_MAX_DAILY_QUERIES) {
    throw new Error("FLOODSIM_ANA_DAILY_QUERY_CAP invalid");
  }
  return parsed;
}

/**
 * Single-process atomic substitute for offline tests and local contract proofs.
 * Never provides cross-instance coordination on multi-process or hosted platforms.
 */
export function createInMemoryAnaScheduleCoordinator(options?: {
  now?: () => number;
}): AnaScheduleCoordinator {
  const now = options?.now ?? Date.now;
  const countsByKey = new Map<string, number>();
  const completedExecutions = new Set<string>();
  const activeExecutions = new Set<string>();

  let collectorStatus: AnaScheduleCoordinatorStatus["collectorStatus"] = "idle";
  let lastRunAtUtc: string | null = null;
  let lastSuccessAtUtc: string | null = null;
  let lastFailureAtUtc: string | null = null;
  let lastErrorCode: string | null = null;
  let lastExecutionId: string | null = null;

  return {
    isAtomicBackend: true,

    async claimExecution(executionId: string, _utcDate: string) {
      if (!executionId || typeof executionId !== "string") {
        throw new Error("ANA schedule executionId missing");
      }
      if (completedExecutions.has(executionId)) {
        return "duplicate";
      }
      if (activeExecutions.has(executionId)) {
        return "in_progress";
      }
      activeExecutions.add(executionId);
      lastRunAtUtc = new Date(now()).toISOString();
      lastExecutionId = executionId;
      return "claimed";
    },

    async releaseExecution(
      executionId: string,
      outcome: "ok" | "error" | "budget_exhausted",
      errorCode?: string | null,
    ) {
      activeExecutions.delete(executionId);
      completedExecutions.add(executionId);
      const timestamp = new Date(now()).toISOString();
      if (outcome === "ok") {
        collectorStatus = "ok";
        lastSuccessAtUtc = timestamp;
        lastErrorCode = null;
      } else {
        collectorStatus = outcome;
        lastFailureAtUtc = timestamp;
        lastErrorCode = errorCode ?? outcome;
      }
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
      const key = `${utcDate}:${classification}`;
      const current = countsByKey.get(key) ?? 0;
      if (current >= cap) {
        return { allowed: false, count: current, cap };
      }
      const next = current + 1;
      countsByKey.set(key, next);
      return { allowed: true, count: next, cap };
    },

    async getStatus(
      utcDate: string,
      cap: number,
      classification: AnaMode = "observed",
    ): Promise<AnaScheduleCoordinatorStatus> {
      return {
        utcDate,
        dailyQueryCount: countsByKey.get(`${utcDate}:${classification}`) ?? 0,
        dailyQueryCap: cap,
        collectorStatus,
        lastRunAtUtc,
        lastSuccessAtUtc,
        lastFailureAtUtc,
        lastErrorCode,
        lastExecutionId,
        atomicBackendConfigured: true,
      };
    },
  };
}
