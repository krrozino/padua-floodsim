import {
  isObservationState,
  isSourceClockTimestamp,
  isUtcIsoTimestamp,
  type ObservationState,
} from "./temporalContract.ts";

export const ANA_STATION_ID = "58790002";
export const ANA_STATION_NAME = "Santo Antônio de Pádua II";
export const ANA_SOURCE = "ANA HidroWebService";
export const ANA_ATTRIBUTION = "ANA — Agência Nacional de Águas e Saneamento Básico / HidroWeb";
export const ANA_DISPLAY_ZONE = "America/Sao_Paulo";
export const ANA_UNCONFIRMED_OFFSET = "unconfirmed";
export const ANA_DEMO_MODE = "demo";
export const ANA_POLL_MS = 5 * 60_000;
export const ANA_SCHEDULE_CADENCE_MS = 15 * 60_000;
export const ANA_SCHEDULE_JITTER_MS = 15 * 60_000;
export const ANA_SCHEDULE_MARGIN_MS = ANA_SCHEDULE_JITTER_MS + 5 * 60_000;
export const ANA_SCHEDULE_STALE_MS = ANA_SCHEDULE_CADENCE_MS + ANA_SCHEDULE_MARGIN_MS;
export const ANA_RUNTIME_CACHE_TTL_S = 24 * 60 * 60;
export const ANA_WINDOW_MS = 24 * 60 * 60_000;
export const ANA_STALE_MS = 45 * 60_000;
export const ANA_MAX_ROWS = 300;
export const ANA_MAX_BYTES = 256 * 1024;

export function resolveAnaScheduleCadenceMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env.FLOODSIM_ANA_SCHEDULE_CADENCE_MS?.trim();
  if (!raw) return ANA_SCHEDULE_CADENCE_MS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < ANA_POLL_MS || parsed > ANA_WINDOW_MS) {
    throw new Error("ANA schedule cadence is invalid");
  }
  return parsed;
}

export type AnaMode = "observed" | "synthetic";

export type AnaEndpointKind = "adotada" | "detalhada";

export interface AnaTimestampConflictCandidate {
  updatedAt: string | null;
  stageM: number | null;
  rawStageCm?: number | null;
  qcStatus?: string;
}

export interface AnaTimestampConflict {
  measuredAt: string;
  candidates: AnaTimestampConflictCandidate[];
}

export interface AnaRainfallSummary {
  rainMm: number | null;
  windowMinutes: number | null;
  coverageKnown: boolean;
  measuredAt: string | null;
  unitOriginal: "mm";
  qualityFlags?: string[];
}

export interface AnaStage {
  /** Only retained inside the authorized operational window. */
  originalMeasuredAt?: string;
  originalUpdatedAt?: string | null;
  originalStage?: string | number | null;
  measuredAt: string;
  updatedAt: string | null;
  stageM: number | null;
  publishedAt?: string | null;
  rawStageCm?: number | null;
  unitOriginal?: "cm";
  qcStatus?: string;
  conflict?: boolean;
}

export interface AnaSnapshot {
  parserVersion?: string;
  quality?: { duplicates: number; revisions: number; outOfOrder: boolean };
  classification: AnaMode;
  stationId: typeof ANA_STATION_ID;
  sourceOffset: string;
  retrievedAt: string;
  rows: AnaStage[];
  publishedAt?: string | null;
  endpointKind?: AnaEndpointKind;
  cadenceMs?: number;
  conflicts?: AnaTimestampConflict[];
  rainfall?: AnaRainfallSummary | null;
}

export interface AnaReading {
  status: "fresh" | "stale" | "unavailable";
  classification: AnaMode;
  snapshot: AnaSnapshot | null;
  observationState?: ObservationState;
  timezoneConfirmed?: boolean;
  unitOriginal?: "cm";
  crosswalkValidated?: false;
  availableRanges?: string[];
  windowIndicators?: unknown;
  rainfall?: AnaRainfallSummary | null;
  publishedAt?: string | null;
}

export function isAnaOffset(value: unknown): value is string {
  return value === ANA_UNCONFIRMED_OFFSET ||
    (typeof value === "string" && /^(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(value));
}

function validRain(r: AnaRainfallSummary | undefined | null, unconfirmed: boolean) {
  return r == null || (r.unitOriginal === "mm" && typeof r.coverageKnown === "boolean" &&
    (r.rainMm === null || (Number.isFinite(r.rainMm) && r.rainMm >= 0)) &&
    (r.windowMinutes === null || (Number.isFinite(r.windowMinutes) && r.windowMinutes > 0)) &&
    isOptionalTimestamp(r.measuredAt, unconfirmed) &&
    (r.qualityFlags === undefined || (Array.isArray(r.qualityFlags) &&
      r.qualityFlags.every(f => typeof f === "string") &&
      (r.rainMm === null || !r.qualityFlags.includes("conflicting_rainfall")))));
}

function isOptionalTimestamp(value: unknown, unconfirmed: boolean): boolean {
  if (value === undefined || value === null) return true;
  if (isUtcIsoTimestamp(value)) return true;
  return unconfirmed && isSourceClockTimestamp(value);
}

export function isAnaSnapshot(value: unknown): value is AnaSnapshot {
  return validSnapshot(value, null);
}

type ArchiveBounds = { from: number; to: number };

function validSnapshot(value: unknown, archive: ArchiveBounds | null): value is AnaSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<AnaSnapshot>;
  if (
    (snapshot.classification !== "observed" && snapshot.classification !== "synthetic") ||
    snapshot.stationId !== ANA_STATION_ID ||
    !isAnaOffset(snapshot.sourceOffset) ||
    !isUtcIsoTimestamp(snapshot.retrievedAt) ||
    !Array.isArray(snapshot.rows) || snapshot.rows.length > (archive ? 4000 : ANA_MAX_ROWS)
  ) return false;

  const unconfirmed = snapshot.sourceOffset === ANA_UNCONFIRMED_OFFSET;
  if (archive && (snapshot.classification !== "synthetic" || unconfirmed || !snapshot.rows.length)) return false;
  if (!isOptionalTimestamp(snapshot.publishedAt, unconfirmed)) return false;
  if (
    snapshot.endpointKind !== undefined &&
    snapshot.endpointKind !== "adotada" &&
    snapshot.endpointKind !== "detalhada"
  ) return false;
  if (
    snapshot.cadenceMs !== undefined &&
    (typeof snapshot.cadenceMs !== "number" || !Number.isFinite(snapshot.cadenceMs) || snapshot.cadenceMs <= 0)
  ) return false;
  if (!validRain(snapshot.rainfall,unconfirmed)) return false;
  if (snapshot.quality !== undefined && (!snapshot.quality ||
      typeof snapshot.quality.outOfOrder !== "boolean" ||
      ![snapshot.quality.duplicates,snapshot.quality.revisions].every(n => Number.isSafeInteger(n) && n>=0))) return false;
  if (snapshot.conflicts !== undefined && (!Array.isArray(snapshot.conflicts) ||
      snapshot.conflicts.length>ANA_MAX_ROWS ||
      snapshot.conflicts.some(c=>!c || !c.measuredAt || !isOptionalTimestamp(c.measuredAt,unconfirmed) ||
        !Array.isArray(c.candidates) || c.candidates.length>ANA_MAX_ROWS ||
        c.candidates.some(r=>!r || !isOptionalTimestamp(r.updatedAt,unconfirmed) ||
          (r.stageM!==null && !Number.isFinite(r.stageM)))))) return false;

  const retrievedAt = Date.parse(snapshot.retrievedAt);
  let previous = Infinity;
  let previousClock = "";
  return snapshot.rows.every((row: unknown) => {
    if (!row || typeof row !== "object") return false;
    const {
      measuredAt,
      updatedAt,
      stageM,
      publishedAt,
      rawStageCm,
      unitOriginal,
      qcStatus,
      conflict,
    } = row as Partial<AnaStage>;
    if (stageM !== null && (typeof stageM !== "number" || !Number.isFinite(stageM))) return false;
    if (!isOptionalTimestamp(publishedAt, unconfirmed)) return false;
    if (
      rawStageCm !== undefined &&
      rawStageCm !== null &&
      (typeof rawStageCm !== "number" || !Number.isFinite(rawStageCm))
    ) return false;
    if (unitOriginal !== undefined && unitOriginal !== "cm") return false;
    if (qcStatus !== undefined && typeof qcStatus !== "string") return false;
    if (conflict !== undefined && typeof conflict !== "boolean") return false;
    if (unconfirmed) {
      if (!isSourceClockTimestamp(measuredAt) ||
          (updatedAt !== null && !isSourceClockTimestamp(updatedAt))) return false;
      if (previousClock && measuredAt >= previousClock) return false;
      previousClock = measuredAt;
      return true;
    }
    if (!isUtcIsoTimestamp(measuredAt) ||
        (updatedAt !== null && (!isUtcIsoTimestamp(updatedAt) || Date.parse(updatedAt) > retrievedAt))) {
      return false;
    }
    const timestamp = Date.parse(measuredAt);
    if (timestamp > retrievedAt || timestamp < (archive?.from ?? retrievedAt - ANA_WINDOW_MS) ||
        (archive && timestamp > archive.to) || timestamp >= previous) {
      return false;
    }
    previous = timestamp;
    return true;
  });
}

export function isAnaReading(value: unknown): value is AnaReading {
  return validReading(value, null);
}

/** Local synthetic archive only. Never relax the 24 h operational projection. */
export function isSyntheticArchiveReading(
  value: unknown,
  range: "7d" | "30d" | "custom",
  referenceMs: number,
  customFrom?: string,
  customTo?: string,
): value is AnaReading {
  if (!Number.isFinite(referenceMs)) return false;
  let from: number;
  let to: number;
  if (range === "custom") {
    if (!isUtcIsoTimestamp(customFrom) || !isUtcIsoTimestamp(customTo)) return false;
    from = Date.parse(customFrom);
    to = Date.parse(customTo);
    if (to <= from || to - from > 30 * ANA_WINDOW_MS) return false;
  } else if (range === "7d" || range === "30d") {
    to = referenceMs;
    from = to - (range === "7d" ? 7 : 30) * ANA_WINDOW_MS;
  } else {
    return false;
  }
  return validReading(value, {from, to}) && value.classification === "synthetic" &&
    value.status !== "unavailable" && value.timezoneConfirmed === true &&
    value.crosswalkValidated === false && value.availableRanges?.includes(range) === true &&
    !!value.snapshot && Date.parse(value.snapshot.retrievedAt) <= referenceMs &&
    value.snapshot.rows.some(row => row.stageM !== null && !row.conflict);
}

function validReading(value: unknown, archive: ArchiveBounds | null): value is AnaReading {
  if (!value || typeof value !== "object") return false;
  const {
    status,
    classification,
    snapshot,
    observationState,
    timezoneConfirmed,
    unitOriginal,
    crosswalkValidated,
    availableRanges,
    publishedAt,
  } = value as Partial<AnaReading>;
  if (classification !== "observed" && classification !== "synthetic") return false;
  if (observationState !== undefined && !isObservationState(observationState)) return false;
  if (timezoneConfirmed !== undefined && typeof timezoneConfirmed !== "boolean") return false;
  if (unitOriginal !== undefined && unitOriginal !== "cm") return false;
  if (crosswalkValidated !== undefined && crosswalkValidated !== false) return false;
  if (
    availableRanges !== undefined &&
    (!Array.isArray(availableRanges) || !availableRanges.every((r) => typeof r === "string"))
  ) return false;
  const unconfirmed = snapshot?.sourceOffset === ANA_UNCONFIRMED_OFFSET;
  if (!isOptionalTimestamp(publishedAt,unconfirmed) || !validRain((value as AnaReading).rainfall,unconfirmed)) return false;
  if (snapshot === null) return status === "unavailable";
  return (status === "fresh" || status === "stale" || status === "unavailable") &&
    validSnapshot(snapshot, archive) && snapshot.classification === classification;
}
