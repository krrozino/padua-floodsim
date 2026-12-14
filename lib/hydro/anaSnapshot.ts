import { randomUUID } from "node:crypto";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  ANA_MAX_BYTES,
  ANA_POLL_MS,
  ANA_STALE_MS,
  ANA_WINDOW_MS,
  isAnaSnapshot,
  type AnaMode,
  type AnaReading,
  type AnaSnapshot,
} from "./anaContract.ts";
import { createSqliteAnaSharedStore, resolveAnaSharedStorePath } from "./anaSharedStore.ts";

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

function hasEligibleStage(snapshot: AnaSnapshot, timestamp: number): boolean {
  const consultationAge = timestamp - Date.parse(snapshot.retrievedAt);
  if (consultationAge < 0 || consultationAge >= ANA_WINDOW_MS) return false;
  return snapshot.rows.some(
    (row) => row.stageM !== null && timestamp - Date.parse(row.measuredAt) < ANA_WINDOW_MS,
  );
}

export async function readAnaSnapshot(
  location = anaSnapshotLocation(),
  now: () => number = Date.now,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<AnaReading> {
  const { classification, path } = location;
  const sharedStorePath = !path ? resolveAnaSharedStorePath(env) : null;
  if (sharedStorePath && (env.FLOODSIM_ANA_MODE === "synthetic" || env.FLOODSIM_ANA_MODE === "observed")) {
    const store = createSqliteAnaSharedStore({ path: sharedStorePath, now });
    try {
      return await store.readLatestSnapshot(classification, now);
    } catch {
      return { classification, status: "unavailable", snapshot: null };
    } finally {
      store.close?.();
    }
  }
  const snapshot = path ? await loadSnapshot(path) : null;
  const timestamp = now();
  const consultationAge = snapshot ? timestamp - Date.parse(snapshot.retrievedAt) : Infinity;
  if (!snapshot || snapshot.classification !== classification || consultationAge < 0 || consultationAge >= ANA_WINDOW_MS) {
    return { classification, status: "unavailable", snapshot: null };
  }
  const latest = snapshot.rows.find((row) => row.stageM !== null);
  const age = latest ? timestamp - Date.parse(latest.measuredAt) : Infinity;
  const status = age >= ANA_WINDOW_MS ? "unavailable"
    : age >= ANA_STALE_MS || consultationAge >= 2 * ANA_POLL_MS ? "stale"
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
      if (!isAnaSnapshot(snapshot) || snapshot.classification !== options.classification) {
        throw new Error("ANA snapshot rejected");
      }
      const current = now();
      if (!hasEligibleStage(snapshot, current) && previous && hasEligibleStage(previous, current)) {
        return "skipped";
      }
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