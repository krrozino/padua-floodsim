import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  ANA_MAX_BYTES,
  ANA_POLL_MS,
  ANA_SCHEDULE_CADENCE_MS,
  ANA_STALE_MS,
  ANA_UNCONFIRMED_OFFSET,
  ANA_WINDOW_MS,
  isAnaSnapshot,
  type AnaMode,
  type AnaReading,
  type AnaSnapshot,
  type AnaStage,
} from "./anaContract.ts";
import {
  deriveObservationState,
  isTimezoneConfirmed,
  type ObservationState,
} from "./temporalContract.ts";
import { createSqliteAnaSharedStore, resolveAnaSharedStorePath } from "./anaSharedStore.ts";

export const ANA_LOCAL_CADENCE_MS = ANA_SCHEDULE_CADENCE_MS;

export function anaSnapshotLocation(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { classification: AnaMode; path: string | null } {
  const classification =
    env.FLOODSIM_ANA_MODE === "synthetic" ? "synthetic" : "observed";
  if (Boolean(env.VERCEL?.trim() || env.VERCEL_ENV?.trim())) {
    return { classification, path: null };
  }
  const path =
    classification === "synthetic"
      ? env.FLOODSIM_ANA_SYNTHETIC_SNAPSHOT
      : env.FLOODSIM_ANA_MODE === "observed"
        ? env.FLOODSIM_ANA_OBSERVED_SNAPSHOT
        : undefined;
  return { classification, path: path && isAbsolute(path) ? path : null };
}

function sanitizeStageRow(row: AnaStage): AnaStage {
  const out: AnaStage = {
    measuredAt: row.measuredAt,
    updatedAt: row.updatedAt,
    stageM: row.stageM,
  };
  if (row.publishedAt !== undefined) out.publishedAt = row.publishedAt;
  if (row.rawStageCm !== undefined) out.rawStageCm = row.rawStageCm;
  if (row.unitOriginal !== undefined) out.unitOriginal = row.unitOriginal;
  if (row.qcStatus !== undefined) out.qcStatus = row.qcStatus;
  if (row.conflict !== undefined) out.conflict = row.conflict;
  return out;
}

async function loadSnapshot(path: string): Promise<AnaSnapshot | null> {
  try {
    const handle = await open(path, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > ANA_MAX_BYTES) return null;
      const bytes = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(bytes);
      if (bytesRead !== stat.size) return null;
      const value: unknown = JSON.parse(bytes.toString("utf8"));
      if (!isAnaSnapshot(value)) return null;
      const snapshot: AnaSnapshot = {
        classification: value.classification,
        stationId: value.stationId,
        sourceOffset: value.sourceOffset,
        retrievedAt: value.retrievedAt,
        rows: value.rows.map(sanitizeStageRow),
      };
      if (value.publishedAt !== undefined) snapshot.publishedAt = value.publishedAt;
      if (value.endpointKind !== undefined) snapshot.endpointKind = value.endpointKind;
      if (value.cadenceMs !== undefined) snapshot.cadenceMs = value.cadenceMs;
      if (value.conflicts !== undefined) snapshot.conflicts = value.conflicts;
      if (value.rainfall !== undefined) snapshot.rainfall = value.rainfall;
      return snapshot;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function hasEligibleStage(snapshot: AnaSnapshot, timestamp: number): boolean {
  const consultationAge = timestamp - Date.parse(snapshot.retrievedAt);
  if (consultationAge < 0 || consultationAge >= ANA_WINDOW_MS) return false;
  return snapshot.rows.some(
    (row) => row.stageM !== null && timestamp - Date.parse(row.measuredAt) < ANA_WINDOW_MS,
  );
}

export function computeAnaStaleConsultationMs(
  snapshot: Pick<AnaSnapshot, "cadenceMs"> | null | undefined,
  explicitStaleConsultationMs?: number,
): number {
  if (
    typeof explicitStaleConsultationMs === "number" &&
    Number.isFinite(explicitStaleConsultationMs) &&
    explicitStaleConsultationMs > 0
  ) {
    return explicitStaleConsultationMs;
  }
  if (
    snapshot &&
    typeof snapshot.cadenceMs === "number" &&
    Number.isFinite(snapshot.cadenceMs) &&
    snapshot.cadenceMs > 0
  ) {
    return 2 * snapshot.cadenceMs + 5 * 60_000;
  }
  return 2 * ANA_POLL_MS;
}

export function evaluateAnaSnapshotReading(
  snapshot: AnaSnapshot | null,
  classification: AnaMode,
  now: () => number = Date.now,
  staleConsultationMs?: number,
): AnaReading {
  const effectiveStaleMs = computeAnaStaleConsultationMs(
    snapshot,
    staleConsultationMs,
  );
  const timestamp = now();
  const consultationAge = snapshot
    ? timestamp - Date.parse(snapshot.retrievedAt)
    : Infinity;
  if (
    !snapshot ||
    snapshot.classification !== classification ||
    consultationAge < 0 ||
    consultationAge >= ANA_WINDOW_MS
  ) {
    return { classification, status: "unavailable", snapshot: null };
  }
  const latest = snapshot.rows.find((row) => row.stageM !== null);
  if (snapshot.sourceOffset === ANA_UNCONFIRMED_OFFSET) {
    const status = !latest
      ? "unavailable"
      : consultationAge >= effectiveStaleMs
        ? "stale"
        : "fresh";
    return { classification, status, snapshot };
  }
  const age = latest ? timestamp - Date.parse(latest.measuredAt) : Infinity;
  const status =
    age >= ANA_WINDOW_MS
      ? "unavailable"
      : age >= ANA_STALE_MS || consultationAge >= effectiveStaleMs
        ? "stale"
        : "fresh";
  return {
    classification,
    status,
    snapshot: {
      ...snapshot,
      rows: snapshot.rows.filter(
        (row) => timestamp - Date.parse(row.measuredAt) < ANA_WINDOW_MS,
      ),
    },
  };
}

export function deriveAnaObservationState(reading: AnaReading): ObservationState {
  if (!reading.snapshot) {
    return "source_unavailable";
  }
  const hasMeasurements = reading.snapshot.rows.some((row) => row.stageM !== null);
  return deriveObservationState({
    status: reading.status,
    sourceOffset: reading.snapshot.sourceOffset,
    hasMeasurements,
    sourceReachable: true,
  });
}

export function enrichAnaReading(
  reading: AnaReading,
  availableRanges: string[] = ["6h", "12h", "24h"],
): AnaReading {
  const observationState = deriveAnaObservationState(reading);
  const timezoneConfirmed = reading.snapshot
    ? isTimezoneConfirmed(reading.snapshot.sourceOffset)
    : false;
  return {
    ...reading,
    observationState,
    timezoneConfirmed,
    unitOriginal: "cm",
    crosswalkValidated: false,
    availableRanges,
    rainfall: reading.snapshot?.rainfall ?? null,
    publishedAt: reading.snapshot?.publishedAt ?? null,
  };
}

export function validateAnaSnapshotUpdate(
  previous: AnaSnapshot | null,
  snapshot: AnaSnapshot,
  classification: AnaMode,
  nowMs: number,
): void {
  if (previous && previous.classification !== classification) {
    throw new Error("ANA snapshot mode mismatch");
  }
  if (
    !isAnaSnapshot(snapshot) ||
    snapshot.classification !== classification ||
    (previous !== null && snapshot.rows.length === 0) ||
    Date.parse(snapshot.retrievedAt) > nowMs
  ) {
    throw new Error("ANA snapshot rejected");
  }
  if (
    previous &&
    (previous.sourceOffset !== snapshot.sourceOffset ||
      Date.parse(snapshot.retrievedAt) <= Date.parse(previous.retrievedAt))
  ) {
    throw new Error("ANA snapshot clock mismatch");
  }
}

export async function readAnaSnapshot(
  location = anaSnapshotLocation(),
  now: () => number = Date.now,
  options?: { staleConsultationMs?: number; env?: Readonly<Record<string, string | undefined>> } | Readonly<Record<string, string | undefined>>,
): Promise<AnaReading> {
  const { classification, path } = location;
  const isOptionsObj = options && ("staleConsultationMs" in options || "env" in options);
  const staleConsultationMs = isOptionsObj ? (options as { staleConsultationMs?: number }).staleConsultationMs : undefined;
  const env = isOptionsObj
    ? ((options as { env?: Readonly<Record<string, string | undefined>> }).env ?? process.env)
    : ((options as Readonly<Record<string, string | undefined>> | undefined) ?? process.env);
  const sharedStorePath = !path ? resolveAnaSharedStorePath(env) : null;
  if (sharedStorePath && (env.FLOODSIM_ANA_MODE === "synthetic" || env.FLOODSIM_ANA_MODE === "observed")) {
    try {
      const store = createSqliteAnaSharedStore({ path: sharedStorePath, now });
      try {
        return await store.readLatestSnapshot(classification, now);
      } finally {
        store.close?.();
      }
    } catch {
      return { classification, status: "unavailable", snapshot: null };
    }
  }
  const snapshot = path ? await loadSnapshot(path) : null;
  return evaluateAnaSnapshotReading(
    snapshot,
    classification,
    now,
    staleConsultationMs,
  );
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function acquireExclusiveLock(
  lockPath: string,
  nowMs: number,
): Promise<boolean> {
  const lockPayload = JSON.stringify({
    pid: process.pid,
    startedAt: new Date(nowMs).toISOString(),
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(lockPayload, "utf8");
      } finally {
        await handle.close();
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      if (attempt > 0) return false;

      // Inspect existing lock for proven dead-PID stale lock recovery.
      try {
        const raw = await readFile(lockPath, "utf8");
        const parsed = JSON.parse(raw) as { pid?: unknown } | null;
        if (
          parsed &&
          typeof parsed.pid === "number" &&
          Number.isInteger(parsed.pid) &&
          parsed.pid > 0 &&
          !isProcessAlive(parsed.pid)
        ) {
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch {
        // Unreadable/empty/in-flight lock: treat conservatively as active.
      }
      return false;
    }
  }
  return false;
}

export function createAnaUpdater(options: {
  path: string;
  classification: AnaMode;
  collect: () => Promise<AnaSnapshot>;
  now?: () => number;
  cadenceMs?: number;
}) {
  const now = options.now ?? Date.now;
  const cadenceMs =
    typeof options.cadenceMs === "number" &&
    Number.isFinite(options.cadenceMs) &&
    options.cadenceMs > 0
      ? options.cadenceMs
      : ANA_POLL_MS;
  let lastAttempt = -Infinity;
  let inFlight: Promise<"saved" | "skipped"> | null = null;

  async function refresh(): Promise<"saved" | "skipped"> {
    if (now() - lastAttempt < cadenceMs) return "skipped";
    const lock = `${options.path}.lock`;
    const acquired = await acquireExclusiveLock(lock, now());
    if (!acquired) return "skipped";
    try {
      const previous = await loadSnapshot(options.path);
      if (previous && previous.classification !== options.classification) {
        throw new Error("ANA snapshot mode mismatch");
      }
      if (previous && now() - Date.parse(previous.retrievedAt) < cadenceMs) {
        return "skipped";
      }
      lastAttempt = now();
      const snapshot = await options.collect();
      const current = now();
      if (!hasEligibleStage(snapshot, current) && previous && hasEligibleStage(previous, current)) {
        return "skipped";
      }
      validateAnaSnapshotUpdate(previous, snapshot, options.classification, current);
      const temporary = `${options.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(snapshot), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(temporary, options.path);
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
      return "saved";
    } finally {
      await unlink(lock).catch(() => undefined);
    }
  }

  return {
    refresh() {
      inFlight ??= refresh().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
}
