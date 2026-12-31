import { ANA_STATION_ID, ANA_WINDOW_MS, type AnaMode, type AnaStage } from "./anaContract.ts";
import { isUtcIsoTimestamp } from "./temporalContract.ts";

export const ANA_ARCHIVE_VERSION = "ana-stage-utc-v1";
export type AnaResolution = "hour" | "day";
const HOUR = 3_600_000;
export interface AnaStageSummary {
  classification: "derived";
  sourceClassification: AnaMode;
  stationId: typeof ANA_STATION_ID;
  resolution: AnaResolution;
  startUtc: string;
  endUtc: string;
  firstM: number | null;
  firstAt: string | null;
  lastM: number | null;
  lastAt: string | null;
  minM: number | null;
  maxM: number | null;
  peakAt: string | null;
  count: number;
  valid: number;
  conflicts: number;
  maxGapMs: number | null;
  // The polling interval does not establish a sampling interval.
  coverage: null;
  version: typeof ANA_ARCHIVE_VERSION;
}

export function checkSummaryRange(from: string, to: string, resolution: AnaResolution) {
  const interval = resolution === "hour" ? HOUR : ANA_WINDOW_MS;
  if (!isUtcIsoTimestamp(from) || !isUtcIsoTimestamp(to) || from >= to ||
      (resolution !== "hour" && resolution !== "day") ||
      Date.parse(from) % interval || Date.parse(to) % interval ||
      Date.parse(to) - Date.parse(from) > 31 * ANA_WINDOW_MS) {
    throw new RangeError("Invalid aligned ANA summary interval");
  }
}

function bucket(time: string, resolution: AnaResolution, mode: AnaMode): AnaStageSummary {
  const span = resolution === "hour" ? HOUR : ANA_WINDOW_MS;
  const start = Math.floor(Date.parse(time) / span) * span;
  return {
    classification: "derived", stationId: ANA_STATION_ID, sourceClassification: mode, resolution,
    startUtc: new Date(start).toISOString(), endUtc: new Date(start + span).toISOString(),
    firstM: null, firstAt: null, lastM: null, lastAt: null, minM: null, maxM: null,
    peakAt: null, count: 0, valid: 0, conflicts: 0, maxGapMs: null, coverage: null,
    version: ANA_ARCHIVE_VERSION,
  };
}

// Parts are non-overlapping. For a partially expired hour, the sealed prefix
// always precedes the still-revisable tail. Equal peaks retain the first instant.
export function summarizeStages(
  mode: AnaMode, resolution: AnaResolution, sealed: AnaStageSummary[], current: AnaStage[],
): AnaStageSummary[] {
  const buckets = new Map<string, AnaStageSummary>();
  const append = (part: AnaStageSummary) => {
    const empty = bucket(part.startUtc, resolution, mode);
    const result = buckets.get(empty.startUtc) ?? empty;
    buckets.set(empty.startUtc, result);
    result.count += part.count;
    result.conflicts += part.conflicts;
    if (part.firstAt === null || part.maxM === null || part.minM === null) return;
    if (result.lastAt !== null) {
      const gapMs = Date.parse(part.firstAt) - Date.parse(result.lastAt);
      if (gapMs <= 0) throw new Error("Overlapping ANA summary inputs");
      result.maxGapMs = Math.max(result.maxGapMs ?? 0, gapMs);
    }
    if (part.maxGapMs !== null) result.maxGapMs = Math.max(result.maxGapMs ?? 0, part.maxGapMs);
    result.valid += part.valid;
    result.firstAt ??= part.firstAt;
    result.firstM ??= part.firstM;
    result.lastAt = part.lastAt;
    result.lastM = part.lastM;
    result.minM = Math.min(result.minM ?? Infinity, part.minM);
    if (result.maxM === null || part.maxM > result.maxM) {
      result.maxM = part.maxM;
      result.peakAt = part.peakAt;
    }
  };
  for (const prefix of sealed) {
    if (prefix.stationId !== ANA_STATION_ID || prefix.sourceClassification !== mode ||
        prefix.classification !== "derived" || prefix.resolution !== "hour" ||
        prefix.version !== ANA_ARCHIVE_VERSION) throw new Error("Incompatible ANA summary");
    append(prefix);
  }
  for (const row of current) {
    const part = bucket(row.measuredAt, resolution, mode);
    part.count = 1;
    part.conflicts = row.conflict ? 1 : 0;
    if (!row.conflict && row.stageM !== null) {
      part.valid = 1;
      part.firstM = part.lastM = part.maxM = part.minM = row.stageM;
      part.firstAt = part.lastAt = part.peakAt = row.measuredAt;
    }
    append(part);
  }
  return Array.from(buckets.values());
}

export interface AnaIngestCounts {
  inserted: number;
  duplicated: number;
  revised: number;
  conflicts: number;
  superseded: number;
}

/** Equality at the same source revision is never resolved by arrival order. */
export function reconcileStage(
  current: AnaStage | undefined, incoming: AnaStage, counts: AnaIngestCounts,
): AnaStage | null {
  if (!current) {
    counts.inserted++;
    if (incoming.conflict) counts.conflicts++;
    return incoming;
  }
  const present = current.updatedAt ?? "";
  const next = incoming.updatedAt ?? "";
  if (next < present) {
    counts.superseded++;
    return null;
  }
  if (next > present) {
    counts.revised++;
    if (incoming.conflict) counts.conflicts++;
    return incoming;
  }
  if (current.conflict || (current.stageM === incoming.stageM &&
      current.qcStatus === incoming.qcStatus && !incoming.conflict)) {
    counts.duplicated++;
    return null;
  }
  counts.conflicts++;
  return { measuredAt: incoming.measuredAt, updatedAt: incoming.updatedAt, stageM: null,
    rawStageCm: null, unitOriginal: "cm", conflict: true };
}
