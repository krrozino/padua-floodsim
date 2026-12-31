import {
  ANA_SOURCE,
  ANA_STATION_ID,
  ANA_UNCONFIRMED_OFFSET,
  type AnaRainfallSummary,
  type AnaSnapshot,
  type AnaStage,
  type AnaTimestampConflict,
} from "./anaContract.ts";
import {
  computeExactRateCmPerHour,
  validateRainfallRecord,
} from "./temporalContract.ts";

export type RioAgoraRangeKey = "6h" | "12h" | "24h" | "7d" | "30d" | "custom";

export interface RioAgoraRangeOption {
  readonly key: RioAgoraRangeKey;
  readonly label: string;
  readonly requiresArchive: boolean;
}

export const RIO_AGORA_RANGE_OPTIONS: readonly RioAgoraRangeOption[] = [
  { key: "6h", label: "6h", requiresArchive: false },
  { key: "12h", label: "12h", requiresArchive: false },
  { key: "24h", label: "24h", requiresArchive: false },
  { key: "7d", label: "7d", requiresArchive: true },
  { key: "30d", label: "30d", requiresArchive: true },
  { key: "custom", label: "Personalizado", requiresArchive: true },
] as const;

export const DELTA_TOLERANCE_MS = 7.5 * 60_000;
export const CHART_GAP_THRESHOLD_MS = 30 * 60_000;

export interface WindowDeltaMetric {
  readonly hours: 1 | 3 | 6;
  readonly deltaM: number | null;
  readonly deltaCm: number | null;
  readonly referenceMeasuredAt: string | null;
  readonly referenceStageM: number | null;
}

export interface WindowExtremum {
  readonly stageM: number;
  readonly rawStageCm: number;
  readonly measuredAt: string;
}

export interface WindowTrendMetric {
  readonly rateCmPerHour: number | null;
  readonly deltaCm: number | null;
  readonly deltaMinutes: number | null;
  readonly fromMeasuredAt: string | null;
  readonly toMeasuredAt: string | null;
}

export interface RainfallDisplayState {
  readonly available: boolean;
  readonly rainMm: number | null;
  readonly windowMinutes: number | null;
  readonly measuredAt: string | null;
  readonly reasonLabel: string;
}

export interface RioAgoraWindowMetrics {
  readonly latestValid: {
    readonly stageM: number;
    readonly rawStageCm: number;
    readonly measuredAt: string;
    readonly updatedAt: string | null;
    readonly publishedAt: string | null;
  } | null;
  readonly deltas: Readonly<Record<"1h" | "3h" | "6h", WindowDeltaMetric>>;
  readonly max: WindowExtremum | null;
  readonly min: WindowExtremum | null;
  readonly trend: WindowTrendMetric;
  readonly rainfall: RainfallDisplayState;
  readonly validCount: number;
  readonly gapCount: number;
  readonly conflictCount: number;
}

export interface RioAgoraChartPoint {
  readonly index: number;
  readonly epochMs: number;
  readonly measuredAt: string;
  readonly updatedAt: string | null;
  readonly stageM: number;
  readonly rawStageCm: number;
  readonly qcStatus?: string;
}

export interface RioAgoraChartSegment {
  readonly segmentIndex: number;
  readonly points: readonly RioAgoraChartPoint[];
}

export interface RioAgoraChartGapBand {
  readonly startMs: number;
  readonly endMs: number;
  readonly startMeasuredAt: string;
  readonly endMeasuredAt: string;
  readonly reason: "missing_value" | "conflict" | "cadence_gap";
}

export interface RioAgoraChartConflictMarker {
  readonly epochMs: number;
  readonly measuredAt: string;
}

export interface RioAgoraChartModel {
  readonly points: readonly RioAgoraChartPoint[];
  readonly segments: readonly RioAgoraChartSegment[];
  readonly gaps: readonly RioAgoraChartGapBand[];
  readonly conflictMarkers: readonly RioAgoraChartConflictMarker[];
  readonly startMs: number;
  readonly endMs: number;
  readonly minStageM: number;
  readonly maxStageM: number;
}

export interface RioAgoraReferenceLine {
  readonly id: "attention" | "alert" | "flood";
  readonly label: string;
  readonly stageM: number;
  readonly color: string;
}

export function parseStageEpochMs(
  measuredAt: string,
  unconfirmedClock: boolean,
): number | null {
  if (!measuredAt || typeof measuredAt !== "string") return null;
  if (unconfirmedClock || !measuredAt.endsWith("Z")) {
    const parsed = Date.parse(
      measuredAt.endsWith("Z") ? measuredAt : `${measuredAt}Z`,
    );
    return Number.isFinite(parsed) ? parsed : null;
  }
  const parsed = Date.parse(measuredAt);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveRawStageCm(row: AnaStage): number | null {
  if (typeof row.rawStageCm === "number" && Number.isFinite(row.rawStageCm)) {
    return row.rawStageCm;
  }
  if (typeof row.stageM === "number" && Number.isFinite(row.stageM)) {
    return Math.round(row.stageM * 10000) / 100;
  }
  return null;
}

export function filterRowsByRange(
  rows: readonly AnaStage[],
  range: "6h" | "12h" | "24h",
  retrievedAt: string,
  unconfirmedClock: boolean,
): readonly AnaStage[] {
  if (rows.length === 0) {
    return rows;
  }
  const windowMs = (range === "6h" ? 6 : range === "12h" ? 12 : 24) * 3_600_000;
  let referenceMs: number | null = null;
  if (unconfirmedClock) {
    for (const row of rows) {
      const ms = parseStageEpochMs(row.measuredAt, true);
      if (ms !== null && (referenceMs === null || ms > referenceMs)) {
        referenceMs = ms;
      }
    }
  } else {
    const parsed = Date.parse(retrievedAt);
    referenceMs = Number.isFinite(parsed) ? parsed : null;
  }
  if (referenceMs === null) return rows;

  return rows.filter((row) => {
    const ms = parseStageEpochMs(row.measuredAt, unconfirmedClock);
    return ms !== null && referenceMs - ms < windowMs && ms <= referenceMs;
  });
}

function findWindowDelta(
  validDesc: readonly { row: AnaStage; epochMs: number; rawCm: number }[],
  latest: { row: AnaStage; epochMs: number; rawCm: number },
  hours: 1 | 3 | 6,
): WindowDeltaMetric {
  const targetMs = latest.epochMs - hours * 3_600_000;
  let best: { row: AnaStage; epochMs: number; rawCm: number } | null = null;
  let bestDiff = Infinity;

  for (const candidate of validDesc) {
    if (candidate.epochMs >= latest.epochMs) continue;
    const diff = Math.abs(candidate.epochMs - targetMs);
    if (diff > DELTA_TOLERANCE_MS) continue;
    if (
      diff < bestDiff ||
      (diff === bestDiff && best !== null && candidate.epochMs > best.epochMs)
    ) {
      best = candidate;
      bestDiff = diff;
    }
  }

  if (!best || latest.row.stageM === null || best.row.stageM === null) {
    return {
      hours,
      deltaM: null,
      deltaCm: null,
      referenceMeasuredAt: null,
      referenceStageM: null,
    };
  }

  return {
    hours,
    deltaM: Math.round((latest.row.stageM - best.row.stageM) * 10000) / 10000,
    deltaCm: Math.round((latest.rawCm - best.rawCm) * 100) / 100,
    referenceMeasuredAt: best.row.measuredAt,
    referenceStageM: best.row.stageM,
  };
}

export function resolveRainfallDisplayState(
  rainfall: AnaRainfallSummary | null | undefined,
): RainfallDisplayState {
  if (!rainfall) {
    return {
      available: false,
      rainMm: null,
      windowMinutes: null,
      measuredAt: null,
      reasonLabel: "cobertura indisponível",
    };
  }
  const validated = validateRainfallRecord({
    rainMm: rainfall.rainMm,
    windowMinutes: rainfall.windowMinutes,
    coverageKnown: rainfall.coverageKnown,
    qualityFlags: rainfall.qualityFlags,
  });
  if (!validated.accepted || validated.rainMm === null) {
    return {
      available: false,
      rainMm: null,
      windowMinutes: validated.windowMinutes,
      measuredAt: rainfall.measuredAt ?? null,
      reasonLabel:
        validated.rejectionReason === "conflicting_rainfall"
          ? "chuva conflitante · cobertura indisponível"
          : "cobertura indisponível",
    };
  }
  return {
    available: true,
    rainMm: validated.rainMm,
    windowMinutes: validated.windowMinutes,
    measuredAt: rainfall.measuredAt ?? null,
    reasonLabel: "",
  };
}

export function computeRioAgoraWindowMetrics(
  snapshot: AnaSnapshot | null | undefined,
  options?: {
    readingRainfall?: AnaRainfallSummary | null;
    rangeRows?: readonly AnaStage[];
    measurementStepMs?: number;
  },
): RioAgoraWindowMetrics {
  const rows = options?.rangeRows ?? snapshot?.rows ?? [];
  const unconfirmedClock = snapshot?.sourceOffset === ANA_UNCONFIRMED_OFFSET;

  const validEntries: { row: AnaStage; epochMs: number; rawCm: number }[] = [];
  let gapCount = 0;
  let conflictCount = 0;

  for (const row of rows) {
    if (row.conflict === true) {
      conflictCount += 1;
      continue;
    }
    if (row.stageM === null || !Number.isFinite(row.stageM)) {
      gapCount += 1;
      continue;
    }
    const epochMs = parseStageEpochMs(row.measuredAt, unconfirmedClock);
    const rawCm = resolveRawStageCm(row);
    if (epochMs === null || rawCm === null) continue;
    validEntries.push({ row, epochMs, rawCm });
  }

  validEntries.sort((a, b) => b.epochMs - a.epochMs);

  const latest = validEntries[0] ?? null;
  const previous = validEntries[1] ?? null;

  let maxExtremum: WindowExtremum | null = null;
  let minExtremum: WindowExtremum | null = null;
  for (const entry of validEntries) {
    if (entry.row.stageM === null) continue;
    if (
      maxExtremum === null ||
      entry.row.stageM > maxExtremum.stageM
    ) {
      maxExtremum = {
        stageM: entry.row.stageM,
        rawStageCm: entry.rawCm,
        measuredAt: entry.row.measuredAt,
      };
    }
    if (
      minExtremum === null ||
      entry.row.stageM < minExtremum.stageM
    ) {
      minExtremum = {
        stageM: entry.row.stageM,
        rawStageCm: entry.rawCm,
        measuredAt: entry.row.measuredAt,
      };
    }
  }

  let trend: WindowTrendMetric = {
    rateCmPerHour: null,
    deltaCm: null,
    deltaMinutes: null,
    fromMeasuredAt: null,
    toMeasuredAt: null,
  };

  if (latest && previous && latest.epochMs > previous.epochMs) {
    const rate = computeExactRateCmPerHour({
      h1Cm: previous.rawCm,
      t1Ms: previous.epochMs,
      h2Cm: latest.rawCm,
      t2Ms: latest.epochMs,
    });
    trend = {
      rateCmPerHour: rate,
      deltaCm: Math.round((latest.rawCm - previous.rawCm) * 100) / 100,
      deltaMinutes: Math.round(((latest.epochMs - previous.epochMs) / 60_000) * 10) / 10,
      fromMeasuredAt: previous.row.measuredAt,
      toMeasuredAt: latest.row.measuredAt,
    };
  }

  const emptyDelta = (hours: 1 | 3 | 6): WindowDeltaMetric => ({
    hours,
    deltaM: null,
    deltaCm: null,
    referenceMeasuredAt: null,
    referenceStageM: null,
  });

  const deltas = latest
    ? {
        "1h": findWindowDelta(validEntries, latest, 1),
        "3h": findWindowDelta(validEntries, latest, 3),
        "6h": findWindowDelta(validEntries, latest, 6),
      }
    : {
        "1h": emptyDelta(1),
        "3h": emptyDelta(3),
        "6h": emptyDelta(6),
      };

  const chartModel = buildRioAgoraChartModel(rows, {
    unconfirmedClock,
    cadenceMs: options?.measurementStepMs,
    conflicts: snapshot?.conflicts,
  });

  return {
    latestValid:
      latest && latest.row.stageM !== null
        ? {
            stageM: latest.row.stageM,
            rawStageCm: latest.rawCm,
            measuredAt: latest.row.measuredAt,
            updatedAt: latest.row.updatedAt,
            publishedAt:
              latest.row.publishedAt ?? snapshot?.publishedAt ?? null,
          }
        : null,
    deltas,
    max: maxExtremum,
    min: minExtremum,
    trend,
    rainfall: resolveRainfallDisplayState(
      options?.readingRainfall !== undefined
        ? options.readingRainfall
        : snapshot?.rainfall,
    ),
    validCount: validEntries.length,
    gapCount: Math.max(gapCount, chartModel.gaps.length),
    conflictCount: Math.max(conflictCount, chartModel.conflictMarkers.length),
  };
}

export function buildRioAgoraChartModel(
  rows: readonly AnaStage[],
  options: {
    unconfirmedClock: boolean;
    /** Sampling interval inferred from measurements, never the collector schedule. */
    cadenceMs?: number;
    conflicts?: readonly AnaTimestampConflict[];
  },
): RioAgoraChartModel {
  const gapThresholdMs =
    typeof options.cadenceMs === "number" &&
    Number.isFinite(options.cadenceMs) &&
    options.cadenceMs > 0
      ? options.cadenceMs
      : CHART_GAP_THRESHOLD_MS;

  const parsedRows = rows
    .map((row) => ({
      row,
      epochMs: parseStageEpochMs(row.measuredAt, options.unconfirmedClock),
    }))
    .filter(
      (item): item is { row: AnaStage; epochMs: number } =>
        item.epochMs !== null,
    )
    .sort((a, b) => a.epochMs - b.epochMs);

  const points: RioAgoraChartPoint[] = [];
  const segments: RioAgoraChartSegment[] = [];
  const gaps: RioAgoraChartGapBand[] = [];
  const conflictMarkers: RioAgoraChartConflictMarker[] = [];
  const conflictSet = new Set<string>();

  let currentSegment: RioAgoraChartPoint[] = [];
  let lastValidPoint: RioAgoraChartPoint | null = null;
  let openGap: {
    startMs: number;
    startMeasuredAt: string;
    reason: "missing_value" | "conflict";
  } | null = null;

  const flushSegment = () => {
    if (currentSegment.length > 0) {
      segments.push({
        segmentIndex: segments.length,
        points: currentSegment,
      });
      currentSegment = [];
    }
  };

  for (const { row, epochMs } of parsedRows) {
    if (row.conflict === true) {
      flushSegment();
      conflictSet.add(row.measuredAt);
      conflictMarkers.push({ epochMs, measuredAt: row.measuredAt });
      if (!openGap) {
        openGap = {
          startMs: lastValidPoint ? lastValidPoint.epochMs : epochMs,
          startMeasuredAt: lastValidPoint
            ? lastValidPoint.measuredAt
            : row.measuredAt,
          reason: "conflict",
        };
      } else {
        openGap.reason = "conflict";
      }
      continue;
    }

    if (row.stageM === null || !Number.isFinite(row.stageM)) {
      flushSegment();
      if (!openGap) {
        openGap = {
          startMs: lastValidPoint ? lastValidPoint.epochMs : epochMs,
          startMeasuredAt: lastValidPoint
            ? lastValidPoint.measuredAt
            : row.measuredAt,
          reason: "missing_value",
        };
      }
      continue;
    }

    const rawCm = resolveRawStageCm(row);
    if (rawCm === null) continue;

    if (openGap) {
      gaps.push({
        startMs: openGap.startMs,
        endMs: epochMs,
        startMeasuredAt: openGap.startMeasuredAt,
        endMeasuredAt: row.measuredAt,
        reason: openGap.reason,
      });
      openGap = null;
    } else if (
      lastValidPoint !== null &&
      epochMs - lastValidPoint.epochMs > gapThresholdMs
    ) {
      flushSegment();
      gaps.push({
        startMs: lastValidPoint.epochMs,
        endMs: epochMs,
        startMeasuredAt: lastValidPoint.measuredAt,
        endMeasuredAt: row.measuredAt,
        reason: "cadence_gap",
      });
    }

    const pt: RioAgoraChartPoint = {
      index: points.length,
      epochMs,
      measuredAt: row.measuredAt,
      updatedAt: row.updatedAt,
      stageM: row.stageM,
      rawStageCm: rawCm,
      ...(row.qcStatus !== undefined ? { qcStatus: row.qcStatus } : {}),
    };
    points.push(pt);
    currentSegment.push(pt);
    lastValidPoint = pt;
  }

  flushSegment();

  if (openGap && parsedRows.length > 0) {
    const lastRow = parsedRows[parsedRows.length - 1];
    gaps.push({
      startMs: openGap.startMs,
      endMs: lastRow.epochMs,
      startMeasuredAt: openGap.startMeasuredAt,
      endMeasuredAt: lastRow.row.measuredAt,
      reason: openGap.reason,
    });
  }

  for (const conflict of options.conflicts ?? []) {
    if (conflictSet.has(conflict.measuredAt)) continue;
    const ms = parseStageEpochMs(conflict.measuredAt, options.unconfirmedClock);
    if (ms === null) continue;
    const startMs = parsedRows[0]?.epochMs ?? ms;
    const endMs = parsedRows[parsedRows.length - 1]?.epochMs ?? ms;
    if (ms >= startMs && ms <= endMs) {
      conflictSet.add(conflict.measuredAt);
      conflictMarkers.push({ epochMs: ms, measuredAt: conflict.measuredAt });
    }
  }

  const startMs = parsedRows[0]?.epochMs ?? 0;
  const endMs = parsedRows[parsedRows.length - 1]?.epochMs ?? startMs;
  let minStageM = Infinity;
  let maxStageM = -Infinity;
  for (const pt of points) {
    if (pt.stageM < minStageM) minStageM = pt.stageM;
    if (pt.stageM > maxStageM) maxStageM = pt.stageM;
  }

  return {
    points,
    segments,
    gaps,
    conflictMarkers,
    startMs,
    endMs,
    minStageM: Number.isFinite(minStageM) ? minStageM : 0,
    maxStageM: Number.isFinite(maxStageM) ? maxStageM : 0,
  };
}

/**
 * Returns conditional reference lines ONLY when station, source, and unit match
 * Santo Antônio de Pádua II (RHN 58790002) in meters from ANA HidroWebService.
 * Never returns INEA 4.00 m / 5.00 m thresholds.
 */
export function getRioAgoraReferenceLines(params: {
  stationId: string;
  source: string;
  unit: "m" | "cm";
}): readonly RioAgoraReferenceLine[] {
  if (
    params.stationId !== ANA_STATION_ID ||
    params.unit !== "m" ||
    !params.source.includes(ANA_SOURCE)
  ) {
    return [];
  }
  return [
    { id: "attention", label: "Atenção (2,40 m)", stageM: 2.4, color: "#b45309" },
    { id: "alert", label: "Alerta (2,75 m)", stageM: 2.75, color: "#c2410c" },
    { id: "flood", label: "Inundação (3,10 m)", stageM: 3.1, color: "#b91c1c" },
  ];
}
