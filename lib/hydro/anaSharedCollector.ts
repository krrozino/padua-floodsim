import { ANA_POLL_MS, isAnaOffset, type AnaMode, type AnaSnapshot } from "./anaContract.ts";
import {
  AnaBudgetExhaustedError,
  AnaSharedStoreUnavailableError,
  resolveAnaDailyQueryCap,
  type AnaSharedMeasurementStore,
} from "./anaScheduleCoordinator.ts";
import { normalizeAnaSeries } from "./anaSeries.ts";
import { createAnaAdapter } from "./providers/anaAdapter.ts";

export interface AnaSharedCollectionResult {
  status: "saved" | "skipped_cadence" | "skipped_duplicate" | "skipped_empty";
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
  dailyQueryCap?: number;
  fetcher?: typeof fetch;
  collectSnapshot?: () => Promise<AnaSnapshot>;
}): Promise<AnaSharedCollectionResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const officialCadenceMs = options.officialCadenceMs ?? ANA_POLL_MS;
  const store = options.store;

  if (!store || !store.isAtomicBackend) {
    throw new AnaSharedStoreUnavailableError();
  }

  if (options.classification === "observed" && env.FLOODSIM_ENABLE_ANA_UPDATER !== "true") {
    throw new Error("ANA observed updater is disabled");
  }

  const cap = options.dailyQueryCap ?? resolveAnaDailyQueryCap(env);
  const utcDate = new Date(now()).toISOString().slice(0, 10);

  const statusBefore = await store.getStatus(utcDate, cap);
  if (statusBefore.lastSuccessAtUtc) {
    const elapsed = now() - Date.parse(statusBefore.lastSuccessAtUtc);
    if (elapsed >= 0 && elapsed < officialCadenceMs) {
      return {
        status: "skipped_cadence",
        dailyCount: statusBefore.dailyQueryCount,
        dailyCap: cap,
      };
    }
  }

  const claim = await store.claimExecution(options.executionId, utcDate);
  if (claim !== "claimed") {
    return { status: "skipped_duplicate" };
  }

  let outcome: "ok" | "error" | "budget_exhausted" = "error";
  let errorCode: string | null = null;
  let reservedCount: number | undefined;

  try {
    const beforeDataRequest = async () => {
      const reservation = await store.reserveDataQuery(utcDate, cap);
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
    const persisted = await store.saveSnapshot(snapshot);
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
    await store.releaseExecution(options.executionId, outcome, errorCode).catch(() => undefined);
  }
}
