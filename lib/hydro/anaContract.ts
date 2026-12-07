export const ANA_STATION_ID = "58790002";
export const ANA_STATION_NAME = "Santo Antônio de Pádua II";
export const ANA_SOURCE = "ANA HidroWebService";
export const ANA_DISPLAY_ZONE = "America/Sao_Paulo";
export const ANA_UNCONFIRMED_OFFSET = "unconfirmed";
export const ANA_DEMO_MODE = "demo";
export const ANA_POLL_MS = 5 * 60_000;
export const ANA_SCHEDULE_CADENCE_MS = 15 * 60_000;
export const ANA_SCHEDULE_JITTER_MS = 15 * 60_000;
export const ANA_SCHEDULE_STALE_MS = ANA_SCHEDULE_CADENCE_MS + ANA_SCHEDULE_JITTER_MS + 5 * 60_000;
export const ANA_RUNTIME_CACHE_TTL_S = 24 * 60 * 60;
export const ANA_WINDOW_MS = 24 * 60 * 60_000;
export const ANA_STALE_MS = 45 * 60_000;
export const ANA_MAX_ROWS = 300;
export const ANA_MAX_BYTES = 256 * 1024;

export type AnaMode = "observed" | "synthetic";

export interface AnaStage {
  measuredAt: string;
  updatedAt: string | null;
  stageM: number | null;
}

export interface AnaSnapshot {
  classification: AnaMode;
  stationId: typeof ANA_STATION_ID;
  sourceOffset: string;
  retrievedAt: string;
  rows: AnaStage[];
}

export interface AnaReading {
  status: "fresh" | "stale" | "unavailable";
  classification: AnaMode;
  snapshot: AnaSnapshot | null;
}

export function isAnaOffset(value: unknown): value is string {
  return value === ANA_UNCONFIRMED_OFFSET ||
    (typeof value === "string" && /^(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(value));
}

function isUtcInstant(value: unknown): value is string {
  return typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function isSourceClockTimestamp(value: unknown): value is string {
  return typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}$/.test(value) &&
    isUtcInstant(`${value}Z`);
}

export function isAnaSnapshot(value: unknown): value is AnaSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<AnaSnapshot>;
  if (
    (snapshot.classification !== "observed" && snapshot.classification !== "synthetic") ||
    snapshot.stationId !== ANA_STATION_ID ||
    !isAnaOffset(snapshot.sourceOffset) ||
    !isUtcInstant(snapshot.retrievedAt) ||
    !Array.isArray(snapshot.rows) || snapshot.rows.length > ANA_MAX_ROWS
  ) return false;

  const unconfirmed = snapshot.sourceOffset === ANA_UNCONFIRMED_OFFSET;
  const retrievedAt = Date.parse(snapshot.retrievedAt);
  let previous = Infinity;
  let previousClock = "";
  return snapshot.rows.every((row: unknown) => {
    if (!row || typeof row !== "object") return false;
    const { measuredAt, updatedAt, stageM } = row as Partial<AnaStage>;
    if (stageM !== null && (typeof stageM !== "number" || !Number.isFinite(stageM))) return false;
    if (unconfirmed) {
      if (!isSourceClockTimestamp(measuredAt) ||
          (updatedAt !== null && !isSourceClockTimestamp(updatedAt))) return false;
      if (previousClock && measuredAt >= previousClock) return false;
      previousClock = measuredAt;
      return true;
    }
    if (!isUtcInstant(measuredAt) ||
        (updatedAt !== null && (!isUtcInstant(updatedAt) || Date.parse(updatedAt) > retrievedAt))) {
      return false;
    }
    const timestamp = Date.parse(measuredAt);
    if (timestamp > retrievedAt || timestamp < retrievedAt - ANA_WINDOW_MS || timestamp >= previous) {
      return false;
    }
    previous = timestamp;
    return true;
  });
}

export function isAnaReading(value: unknown): value is AnaReading {
  if (!value || typeof value !== "object") return false;
  const { status, classification, snapshot } = value as Partial<AnaReading>;
  if (classification !== "observed" && classification !== "synthetic") return false;
  if (snapshot === null) return status === "unavailable";
  return (status === "fresh" || status === "stale" || status === "unavailable") &&
    isAnaSnapshot(snapshot) && snapshot.classification === classification;
}