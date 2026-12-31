import { ANA_POLL_MS, ANA_SCHEDULE_CADENCE_MS, ANA_STATION_ID, type AnaMode, type AnaSnapshot } from "./anaContract.ts";
import {
  ANA_MAX_DAILY_QUERIES,
  AnaBudgetExhaustedError,
  AnaLeaseLostError,
  AnaSharedStoreUnavailableError,
  resolveAnaDailyQueryCap,
  type AnaSharedMeasurementStore,
} from "./anaScheduleCoordinator.ts";
import { assertAnaCollectionApproved } from "./hydroRights.ts";
import { normalizeAnaSeries, resolveAnaTelemetryOffset } from "./anaSeries.ts";
import { createAnaAdapter, AnaHttpError, type AnaSessionStore } from "./providers/anaAdapter.ts";

export interface AnaSharedCollectionResult {
  status: "saved" | "skipped_cadence" | "skipped_lease" | "skipped_empty";
  dailyCount?: number;
  dailyCap?: number;
  savedRows?: number;
}

export async function runAnaSharedCollection(options: {
  executionId: string;
  classification: AnaMode;
  store: AnaSharedMeasurementStore | null | undefined;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  officialCadenceMs?: number;
  leaseTtlMs?: number;
  dailyQueryCap?: number;
  fetcher?: typeof fetch;
  sessionStore?: AnaSessionStore;
  collectSnapshot?: () => Promise<AnaSnapshot>;
}): Promise<AnaSharedCollectionResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const officialCadenceMs = options.officialCadenceMs ??
    (options.classification === "observed" ? ANA_SCHEDULE_CADENCE_MS : ANA_POLL_MS);
  const leaseTtlMs = options.leaseTtlMs ?? 60_000;
  const store = options.store;

  if (!store || !store.isAtomicBackend) {
    throw new AnaSharedStoreUnavailableError();
  }

  if (options.classification === "observed" && env.FLOODSIM_ENABLE_ANA_UPDATER !== "true") {
    throw new Error("ANA observed updater is disabled");
  }

  if (options.classification === "observed") {
    assertAnaCollectionApproved(env);
    if (officialCadenceMs < ANA_SCHEDULE_CADENCE_MS || !Number.isSafeInteger(officialCadenceMs)) {
      throw new Error("ANA observed cadence must be at least 15 minutes");
    }
    if (!store.applyRetention) throw new Error("ANA observed mode requires PostgreSQL retention");
    resolveAnaTelemetryOffset(env.FLOODSIM_ANA_SOURCE_OFFSET);
  } else if (!options.collectSnapshot) {
    throw new Error("Synthetic collection requires an inert source");
  }
  const cap = options.dailyQueryCap ?? resolveAnaDailyQueryCap(env);
  if (!Number.isInteger(cap) || cap < 1 || cap > ANA_MAX_DAILY_QUERIES) throw new Error("ANA invalid budget");
  const channelKey = `${options.classification}:${ANA_STATION_ID}`;

  const lease = await store.acquireLease({
    channelKey,
    executionId: options.executionId,
    ttlMs: leaseTtlMs,
    cadenceMs: officialCadenceMs,
  });
  if (!lease.acquired) {
    return {
      status: lease.reason === "cadence" ? "skipped_cadence" : "skipped_lease",
    };
  }

  let outcome: "ok" | "error" | "budget_exhausted" = "error";
  let errorCode: string | null = null;
  let reservedCount: number | undefined;
  let authAttempts = 0;
  let reservationFailure: unknown;

  try {
    await store.applyRetention?.(options.classification);
    const utcDay = () => new Date(now()).toISOString().slice(0, 10);
    const beforeDataRequest = async () => {
      try {
        const day = utcDay();
        const reservation = await store.reserveDataQuery(day, cap, options.classification, {
          channelKey, executionId: options.executionId,
        });
        reservedCount = reservation.count;
        if (!reservation.allowed) throw new AnaBudgetExhaustedError(reservation.count, reservation.cap);
        if (utcDay() !== day) throw new AnaSharedStoreUnavailableError("ANA UTC day changed during reservation");
      } catch (error) {
        reservationFailure = error;
        throw error;
      }
    };

    let collect: () => Promise<AnaSnapshot>;
    if (options.collectSnapshot) {
      const customCollect = options.collectSnapshot;
      collect = async () => {
        await beforeDataRequest();
        return customCollect();
      };
    } else {
      const offset = resolveAnaTelemetryOffset(env.FLOODSIM_ANA_SOURCE_OFFSET);
      const identifier = env.FLOODSIM_ANA_IDENTIFIER;
      const password = env.FLOODSIM_ANA_PASSWORD;
      if (!options.sessionStore || !identifier || !password) {
        throw new Error("ANA observed configuration incomplete");
      }
      const status = await store.getStatus(utcDay(), cap, options.classification);
      if (status.dailyQueryCount >= cap) throw new AnaBudgetExhaustedError(status.dailyQueryCount, cap);
      const fetchSeries = createAnaAdapter({
        beforeDataAttempt: beforeDataRequest,
        onAuthenticationAttempt: () => {
          if (reservedCount !== undefined && reservedCount >= cap) {
            reservationFailure = new AnaBudgetExhaustedError(reservedCount, cap);
            throw reservationFailure;
          }
          authAttempts++;
        },
        sessionStore: options.sessionStore,
        reauthOn401: true,
        identifier,
        password,
        fetcher: options.fetcher,
        now,
      });
      collect = async () => {
        return normalizeAnaSeries(await fetchSeries(), new Date(now()), offset, "observed", { endpointKind: "adotada" });
      };
    }

    const collected = await collect();
    // The ANA grant currently covers only stage. Do not pass rain summaries
    // to storage, even if a valid response contains additional sensors.
    const snapshot = { ...collected };
    if (options.classification === "observed") delete snapshot.rainfall;
    if (snapshot.classification !== options.classification || snapshot.stationId !== ANA_STATION_ID) {
      throw new Error("ANA collection channel mismatch");
    }
    const persisted = await store.saveSnapshot(snapshot, {
      channelKey,
      executionId: options.executionId,
    });
    outcome = "ok";
    return {
      status: persisted.skippedEmpty ? "skipped_empty" : "saved",
      dailyCount: reservedCount,
      dailyCap: cap,
      savedRows: persisted.savedRows,
    };
  } catch (caught) {
    const error = reservationFailure ?? caught;
    if (error instanceof AnaBudgetExhaustedError) {
      outcome = "budget_exhausted";
      errorCode = "budget_exhausted";
    } else {
      outcome = "error";
      errorCode = error instanceof AnaHttpError ? `http_${error.status}`
        : error instanceof AnaLeaseLostError ? "lease_lost"
        : error instanceof AnaSharedStoreUnavailableError ? "storage_unavailable"
        : error instanceof Error && error.name === "TimeoutError" ? "timeout" : "collection_failed";
    }
    throw error;
  } finally {
    try {
      await store.releaseLease({
        channelKey,
        executionId: options.executionId,
        outcome,
        errorCode,
        authAttempts,
      });
    } catch (err) {
      if (outcome === "ok") throw err;
    }
  }
}
