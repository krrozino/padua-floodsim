export const ANA_STATION_ID = "58790002";
export const ANA_STATION_NAME = "Santo Antônio de Pádua II";
export const ANA_SOURCE = "ANA HidroWebService";
export const ANA_DISPLAY_ZONE = "America/Sao_Paulo";
export const ANA_DEMO_MODE = "demo";
export const ANA_POLL_MS = 5 * 60_000;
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
  return typeof value === "string" && /^(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(value);
}

function isUtcInstant(value: unknown): value is string {
  return typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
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

  const retrievedAt = Date.parse(snapshot.retrievedAt);
  let previous = Infinity;
  return snapshot.rows.every((row: unknown) => {
    if (!row || typeof row !== "object") return false;
    const { measuredAt, updatedAt, stageM } = row as Partial<AnaStage>;
    if (!isUtcInstant(measuredAt) ||
        (updatedAt !== null && (!isUtcInstant(updatedAt) || Date.parse(updatedAt) > retrievedAt)) ||
        (stageM !== null && (typeof stageM !== "number" || !Number.isFinite(stageM)))) return false;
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