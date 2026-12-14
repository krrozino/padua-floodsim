import { ANA_POLL_MS, ANA_STATION_ID, isAnaOffset, type AnaMode, type AnaSnapshot } from "./anaContract.ts";
import {
  AnaBudgetExhaustedError,
  AnaLeaseLostError,
  AnaSharedStoreUnavailableError,
  resolveAnaDailyQueryCap,
  type AnaSharedMeasurementStore,
} from "./anaScheduleCoordinator.ts";
import { normalizeAnaSeries } from "./anaSeries.ts";
import { createAnaAdapter } from "./providers/anaAdapter.ts";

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
  collectSnapshot?: () => Promise<AnaSnapshot>;
}): Promise<AnaSharedCollectionResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const officialCadenceMs = options.officialCadenceMs ?? ANA_POLL_MS;
  const leaseTtlMs = options.leaseTtlMs ?? 60_000;
  const store = options.store;

  if (!store || !store.isAtomicBackend) {
    throw new AnaSharedStoreUnavailableError();
  }

  if (options.classification === "observed" && env.FLOODSIM_ENABLE_ANA_UPDATER !== "true") {
    throw new Error("ANA observed updater is disabled");
  }

  const cap = options.dailyQueryCap ?? resolveAnaDailyQueryCap(env);
  const utcDate = new Date(now()).toISOString().slice(0, 10);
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
  let releaseError: unknown = null;

  try {
    const beforeDataRequest = async () => {
      const reservation = await store.reserveDataQuery(utcDate, cap, options.classification);
      reservedCount = reservation.count;
      if (!reservation.allowed) {
        throw new AnaBudgetExhaustedError(reservation.count, reservation.cap);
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
      const offset = env.FLOODSIM_ANA_SOURCE_OFFSET;
      const identifier = env.FLOODSIM_ANA_IDENTIFIER;
      const password = env.FLOODSIM_ANA_PASSWORD;
      if (!isAnaOffset(offset) || !identifier || !password) {
        throw new Error("ANA observed configuration incomplete");
      }
      const fetchSeries = createAnaAdapter({
        identifier,
        password,
        fetcher: options.fetcher,
        now,
      });
      collect = async () => {
        await beforeDataRequest();
        return normalizeAnaSeries(await fetchSeries(), new Date(now()), offset, "observed");
      };
    }

    const snapshot = await collect();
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
  } catch (error) {
    if (error instanceof AnaBudgetExhaustedError) {
      outcome = "budget_exhausted";
      errorCode = "budget_exhausted";
    } else {
      outcome = "error";
      errorCode = error instanceof Error ? error.message : "unknown_error";
    }
    throw error;
  } finally {
    try {
      await store.releaseLease({
        channelKey,
        executionId: options.executionId,
        outcome,
        errorCode,
      });
    } catch (err) {
      releaseError = err;
    }
    if (outcome === "ok" && releaseError instanceof AnaLeaseLostError) {
      throw releaseError;
    }
  }
}
