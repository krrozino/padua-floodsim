import { randomUUID } from "node:crypto";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  ANA_MAX_BYTES,
  ANA_POLL_MS,
  ANA_STALE_MS,
  ANA_UNCONFIRMED_OFFSET,
  ANA_WINDOW_MS,
  isAnaSnapshot,
  type AnaMode,
  type AnaReading,
  type AnaSnapshot,
} from "./anaContract.ts";

export function anaSnapshotLocation(env: Readonly<Record<string, string | undefined>> = process.env): { classification: AnaMode; path: string | null } {
  const classification = env.FLOODSIM_ANA_MODE === "synthetic" ? "synthetic" : "observed";
  const path = classification === "synthetic"
    ? env.FLOODSIM_ANA_SYNTHETIC_SNAPSHOT
    : env.FLOODSIM_ANA_MODE === "observed" ? env.FLOODSIM_ANA_OBSERVED_SNAPSHOT : undefined;
  return { classification, path: path && isAbsolute(path) ? path : null };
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
      const { stationId, sourceOffset, retrievedAt, rows } = value;
      return {
        classification: value.classification, stationId, sourceOffset, retrievedAt,
        rows: rows.map(({ measuredAt, updatedAt, stageM }) => ({ measuredAt, updatedAt, stageM })),
      };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export function evaluateAnaSnapshotReading(
  snapshot: AnaSnapshot | null,
  classification: AnaMode,
  now: () => number = Date.now,
  staleConsultationMs: number = 2 * ANA_POLL_MS,
): AnaReading {
  const timestamp = now();
  const consultationAge = snapshot ? timestamp - Date.parse(snapshot.retrievedAt) : Infinity;
  if (!snapshot || snapshot.classification !== classification || consultationAge < 0 || consultationAge >= ANA_WINDOW_MS) {
    return { classification, status: "unavailable", snapshot: null };
  }
  const latest = snapshot.rows.find((row) => row.stageM !== null);
  if (snapshot.sourceOffset === ANA_UNCONFIRMED_OFFSET) {
    const status = !latest ? "unavailable"
      : consultationAge >= staleConsultationMs ? "stale"
      : "fresh";
    return { classification, status, snapshot };
  }
  const age = latest ? timestamp - Date.parse(latest.measuredAt) : Infinity;
  const status = age >= ANA_WINDOW_MS ? "unavailable"
    : age >= ANA_STALE_MS || consultationAge >= staleConsultationMs ? "stale"
    : "fresh";
  return {
    classification,
    status,
    snapshot: {
      ...snapshot,
      rows: snapshot.rows.filter((row) => timestamp - Date.parse(row.measuredAt) < ANA_WINDOW_MS),
    },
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
  if (!isAnaSnapshot(snapshot) || snapshot.classification !== classification ||
      snapshot.rows.length === 0 || Date.parse(snapshot.retrievedAt) > nowMs) {
    throw new Error("ANA snapshot rejected");
  }
  if (previous && (previous.sourceOffset !== snapshot.sourceOffset ||
      Date.parse(snapshot.retrievedAt) <= Date.parse(previous.retrievedAt))) {
    throw new Error("ANA snapshot clock mismatch");
  }
}

export async function readAnaSnapshot(
  location = anaSnapshotLocation(),
  now: () => number = Date.now,
): Promise<AnaReading> {
  const { classification, path } = location;
  const snapshot = path ? await loadSnapshot(path) : null;
  return evaluateAnaSnapshotReading(snapshot, classification, now, 2 * ANA_POLL_MS);
}

export function createAnaUpdater(options: {
  path: string;
  classification: AnaMode;
  collect: () => Promise<AnaSnapshot>;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  let lastAttempt = -Infinity;
  let inFlight: Promise<"saved" | "skipped"> | null = null;

  async function refresh(): Promise<"saved" | "skipped"> {
    if (now() - lastAttempt < ANA_POLL_MS) return "skipped";
    const lock = `${options.path}.lock`;
    try {
      const handle = await open(lock, "wx", 0o600);
      await handle.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "skipped";
      throw error;
    }
    try {
      const previous = await loadSnapshot(options.path);
      if (previous && previous.classification !== options.classification) {
        throw new Error("ANA snapshot mode mismatch");
      }
      if (previous && now() - Date.parse(previous.retrievedAt) < ANA_POLL_MS) return "skipped";
      lastAttempt = now();
      const snapshot = await options.collect();
      validateAnaSnapshotUpdate(previous, snapshot, options.classification, now());
      const temporary = `${options.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(snapshot), { flag: "wx", mode: 0o600 });
        await rename(temporary, options.path);
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
      return "saved";
    } finally {
      await unlink(lock);
    }
  }

  return {
    refresh() {
      inFlight ??= refresh().finally(() => { inFlight = null; });
      return inFlight;
    },
  };
}