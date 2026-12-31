import type {
  HistoricalStationId,
  RetrospectiveStationThreshold,
} from "./hydrographTypes.ts";
import { parseHistoricalUtcIso } from "./normalize.ts";

export type RawHydrographPoint = {
  readonly timestampUtc: string;
  readonly stageCm: number | null;
  readonly rainMm?: number | null;
  readonly dischargeM3s?: number | null;
  readonly unresolved?: boolean;
  readonly qualityFlag?: "valid" | "adjusted" | "suspect" | "missing";
};

export type ValidatedHydrographPoint = {
  readonly index: number;
  readonly timestampUtc: string;
  readonly epochMs: number;
  readonly followsMissingSample: boolean;
  readonly stageCm: number;
  readonly rainMm: number | null;
  readonly dischargeM3s?: number | null;
  readonly qualityFlag: "valid" | "adjusted" | "suspect";
};

export type TimestampConflictCandidate = {
  readonly stageCm: number | null;
  readonly rainMm: number | null;
  readonly dischargeM3s?: number | null;
  readonly qualityFlag: "valid" | "adjusted" | "suspect" | "missing";
};

export type TimestampConflict = {
  readonly epochMs: number;
  readonly timestampUtc: string;
  readonly candidates: readonly TimestampConflictCandidate[];
};

export type HydrographGap = {
  readonly afterPointIndex: number;
  readonly startUtc: string;
  readonly endUtc: string;
  readonly durationMinutes: number;
};

export type HydrographContiguousSegment = {
  readonly segmentIndex: number;
  readonly points: readonly ValidatedHydrographPoint[];
};

export type PreparedHydrographResult =
  | {
      readonly status: "ready";
      readonly synthetic?: true;
      readonly stationId: HistoricalStationId;
      readonly stationName: string;
      readonly nativeStageUnit: "cm" | "m";
      readonly nominalCadenceMinutes: number;
      readonly maxGapThresholdMinutes: number;
      readonly points: readonly ValidatedHydrographPoint[];
      readonly segments: readonly HydrographContiguousSegment[];
      readonly gaps: readonly HydrographGap[];
      readonly conflicts: readonly TimestampConflict[];
      readonly unresolvedConflictCount: number;
      readonly minPoint: ValidatedHydrographPoint;
      readonly maxPoint: ValidatedHydrographPoint;
      readonly totalRainMm: number | null;
      readonly hasCompatibleRainfall: boolean;
      readonly rainfallIncrementMinutes?: number;
      readonly retrospectiveThresholds: readonly RetrospectiveStationThreshold[];
      readonly startEpochMs: number;
      readonly endEpochMs: number;
    }
  | {
      readonly status: "unavailable";
      readonly reasonCode:
        | "blocked_local_data"
        | "blocked_authorization"
        | "unavailable_source_gap"
        | "insufficient_points_no_fabrication"
        | "invalid_timestamps_or_station";
      readonly message: string;
      readonly conflicts: readonly TimestampConflict[];
      readonly unresolvedConflictCount: number;
    };

export type ReplaySpeedMultiplier = 1 | 2 | 4 | 8;

export const ALLOWED_REPLAY_SPEEDS: readonly ReplaySpeedMultiplier[] = [
  1, 2, 4, 8,
];

export type HydrographReplayState = {
  readonly isPlaying: boolean;
  readonly speed: ReplaySpeedMultiplier;
  readonly cursorEpochMs: number;
  readonly activePoint: ValidatedHydrographPoint | null;
  readonly isInsideGap: boolean;
  readonly activeGap: HydrographGap | null;
  readonly activeConflict: TimestampConflict | null;
  readonly atEnd: boolean;
};

function sanitizeRainValue(rainMm: number | null | undefined): number | null {
  if (rainMm === undefined || rainMm === null || !Number.isFinite(rainMm)) {
    return null;
  }
  return rainMm >= 0 ? Math.round(rainMm * 100) / 100 : null;
}

function isOmittableStagePoint(item: RawHydrographPoint): boolean {
  if (item.qualityFlag === "missing" || item.stageCm === null) {
    return true;
  }
  return !Number.isFinite(item.stageCm) || item.stageCm < 0;
}

function compareNullableNumbers(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a - b;
}

function compareConflictCandidates(
  a: TimestampConflictCandidate,
  b: TimestampConflictCandidate,
): number {
  return (
    compareNullableNumbers(a.stageCm, b.stageCm) ||
    compareNullableNumbers(a.rainMm, b.rainMm) ||
    compareNullableNumbers(a.dischargeM3s ?? null, b.dischargeM3s ?? null) ||
    a.qualityFlag.localeCompare(b.qualityFlag)
  );
}

function deduplicateAndSortCandidates(
  candidates: readonly TimestampConflictCandidate[],
): TimestampConflictCandidate[] {
  const sorted = [...candidates].sort(compareConflictCandidates);
  const unique: TimestampConflictCandidate[] = [];
  for (const item of sorted) {
    const prev = unique.at(-1);
    if (prev && compareConflictCandidates(prev, item) === 0) continue;
    unique.push(item);
  }
  return unique;
}

function parseValidPointsAndConflicts(
  rawPoints: readonly RawHydrographPoint[],
): {
  readonly validPoints: readonly ValidatedHydrographPoint[];
  readonly conflicts: readonly TimestampConflict[];
} | null {
  const groupedByEpoch = new Map<number, TimestampConflictCandidate[]>();
  const flagged = new Set<number>();

  for (const item of rawPoints) {
    const ms = parseHistoricalUtcIso(item.timestampUtc);
    if (ms === null) return null;

    const omittable = isOmittableStagePoint(item);
    if (item.unresolved) flagged.add(ms);
    const candidate: TimestampConflictCandidate = {
      stageCm: omittable ? null : Math.round((item.stageCm as number) * 100) / 100,
      rainMm: sanitizeRainValue(item.rainMm),
      ...(typeof item.dischargeM3s === "number" && Number.isFinite(item.dischargeM3s) &&
        item.dischargeM3s >= 0 ? { dischargeM3s: item.dischargeM3s } : {}),
      qualityFlag: omittable
        ? "missing"
        : item.qualityFlag === "adjusted" || item.qualityFlag === "suspect"
          ? item.qualityFlag
          : "valid",
    };

    const bucket = groupedByEpoch.get(ms);
    if (bucket) {
      bucket.push(candidate);
    } else {
      groupedByEpoch.set(ms, [candidate]);
    }
  }

  const sortedEpochs = [...groupedByEpoch.keys()].sort((a, b) => a - b);
  const parsed: Omit<ValidatedHydrographPoint, "index" | "followsMissingSample">[] = [];
  const missingOrConflictEpochs: number[] = [];
  const conflicts: TimestampConflict[] = [];

  for (const ms of sortedEpochs) {
    const candidates = groupedByEpoch.get(ms)!;
    const first = candidates[0];
    const allAgree = candidates.every(
      (c) =>
        c.stageCm === first.stageCm &&
        c.rainMm === first.rainMm &&
        c.dischargeM3s === first.dischargeM3s &&
        c.qualityFlag === first.qualityFlag,
    );
    const timestampUtc = new Date(ms).toISOString().replace(".000Z", "Z");

    if (!allAgree || flagged.has(ms)) {
      conflicts.push({
        epochMs: ms,
        timestampUtc,
        candidates: deduplicateAndSortCandidates(candidates),
      });
      missingOrConflictEpochs.push(ms);
      continue;
    }

    if (first.stageCm === null || first.qualityFlag === "missing") {
      missingOrConflictEpochs.push(ms);
      continue;
    }

    parsed.push({
      timestampUtc,
      epochMs: ms,
      stageCm: first.stageCm,
      rainMm: first.rainMm,
      dischargeM3s: first.dischargeM3s ?? null,
      qualityFlag: first.qualityFlag,
    });
  }

  let nextMissing = 0;
  const validPoints = parsed.map((pt, index) => {
    const previousEpoch = parsed[index - 1]?.epochMs ?? pt.epochMs;
    while (
      nextMissing < missingOrConflictEpochs.length &&
      missingOrConflictEpochs[nextMissing] <= previousEpoch
    ) {
      nextMissing += 1;
    }
    return {
      ...pt,
      index,
      followsMissingSample:
        nextMissing < missingOrConflictEpochs.length &&
        missingOrConflictEpochs[nextMissing] < pt.epochMs,
    };
  });

  return { validPoints, conflicts };
}

function buildSegmentsAndGaps(
  validPoints: readonly ValidatedHydrographPoint[],
  maxGapMs: number,
): {
  readonly segments: readonly HydrographContiguousSegment[];
  readonly gaps: readonly HydrographGap[];
} {
  const segments: HydrographContiguousSegment[] = [];
  const gaps: HydrographGap[] = [];
  let currentBuffer: ValidatedHydrographPoint[] = [validPoints[0]];

  for (let i = 1; i < validPoints.length; i += 1) {
    const prev = validPoints[i - 1];
    const curr = validPoints[i];
    const dtMs = curr.epochMs - prev.epochMs;

    if (curr.followsMissingSample || dtMs > maxGapMs) {
      segments.push({ segmentIndex: segments.length, points: currentBuffer });
      gaps.push({
        afterPointIndex: prev.index,
        startUtc: prev.timestampUtc,
        endUtc: curr.timestampUtc,
        durationMinutes: Math.round((dtMs / 60000) * 100) / 100,
      });
      currentBuffer = [curr];
    } else {
      currentBuffer.push(curr);
    }
  }
  segments.push({ segmentIndex: segments.length, points: currentBuffer });
  return { segments, gaps };
}

function summarizeExtremesAndRainfall(
  validPoints: readonly ValidatedHydrographPoint[],
  rainfallIncrementMinutes?: number,
): {
  readonly minPoint: ValidatedHydrographPoint;
  readonly maxPoint: ValidatedHydrographPoint;
  readonly totalRainMm: number | null;
  readonly hasCompatibleRainfall: boolean;
} {
  let minPoint = validPoints[0];
  let maxPoint = validPoints[0];
  let rainSum = 0;
  let rainCount = 0;

  for (const pt of validPoints) {
    if (pt.stageCm < minPoint.stageCm) minPoint = pt;
    if (pt.stageCm > maxPoint.stageCm) maxPoint = pt;
    if (pt.rainMm !== null) {
      rainSum += pt.rainMm;
      rainCount += 1;
    }
  }

  // A millimetre reading can be an instantaneous value or a cumulative
  // register. Only sum an explicitly documented sequence of increments.
  const complete = !!rainfallIncrementMinutes && rainfallIncrementMinutes > 0 &&
    rainCount === validPoints.length && validPoints.every((pt, index) =>
      pt.qualityFlag !== "suspect" && (index === 0 || (
        !pt.followsMissingSample &&
        pt.epochMs - validPoints[index - 1].epochMs === rainfallIncrementMinutes * 60_000
      )));
  return {
    minPoint,
    maxPoint,
    totalRainMm: complete ? Math.round(rainSum * 100) / 100 : null,
    hasCompatibleRainfall: complete,
  };
}

function buildInsufficientPointsResult(
  conflicts: readonly TimestampConflict[],
): Extract<PreparedHydrographResult, { status: "unavailable" }> {
  return {
    status: "unavailable",
    reasonCode: "insufficient_points_no_fabrication",
    message:
      conflicts.length > 0
        ? "Série insuficiente (< 2 medições válidas não conflitantes). Conflitos de timestamp preservados sem escolha arbitrária."
        : "Série insuficiente (< 2 medições válidas). O replay requer leituras subdiárias.",
    conflicts,
    unresolvedConflictCount: conflicts.length,
  };
}

export function prepareSyntheticAnaHydrograph(
  rawPoints: readonly RawHydrographPoint[],
): PreparedHydrographResult {
  const result = prepareHydrograph(rawPoints, {
    stationId: "RHN-58790002",
    stationName: "Pádua II (série sintética)",
    nativeStageUnit: "cm",
    nominalCadenceMinutes: 15,
    retrospectiveThresholds: [],
  });
  return result.status === "ready" ? { ...result, synthetic: true } : result;
}

export function prepareHydrograph(
  rawPoints: readonly RawHydrographPoint[],
  station: Pick<
    Extract<PreparedHydrographResult, { status: "ready" }>,
    "stationId" | "stationName" | "nativeStageUnit" | "nominalCadenceMinutes" | "retrospectiveThresholds" | "rainfallIncrementMinutes"
  >,
): PreparedHydrographResult {
  const parsed = parseValidPointsAndConflicts(rawPoints);
  if (!parsed || !Number.isFinite(station.nominalCadenceMinutes) || station.nominalCadenceMinutes <= 0) {
    return {
      status: "unavailable",
      reasonCode: "invalid_timestamps_or_station",
      message: "Série contém timestamps inválidos; hidrograma rejeitado.",
      conflicts: [],
      unresolvedConflictCount: 0,
    };
  }

  const { validPoints, conflicts } = parsed;
  if (validPoints.length < 2) {
    return buildInsufficientPointsResult(conflicts);
  }

  // Tolerate clock jitter without bridging a single missing nominal sample.
  const maxGapThresholdMinutes = station.nominalCadenceMinutes * 1.5;
  const { segments, gaps } = buildSegmentsAndGaps(
    validPoints,
    maxGapThresholdMinutes * 60 * 1000,
  );
  const summary = summarizeExtremesAndRainfall(validPoints, station.rainfallIncrementMinutes);

  return {
    status: "ready",
    ...station,
    maxGapThresholdMinutes,
    points: validPoints,
    segments,
    gaps,
    conflicts,
    unresolvedConflictCount: conflicts.length,
    ...summary,
    startEpochMs: validPoints[0].epochMs,
    endEpochMs: (validPoints.at(-1) ?? validPoints[0]).epochMs,
  };
}

/**
 * Slices a prepared hydrograph to a user-selected `[startEpochMs, endEpochMs]`
 * sub-window while preserving gaps, filtering conflicts, and refusing `< 2` points.
 */
export function sliceHydrographInterval(
  prepared: Extract<PreparedHydrographResult, { status: "ready" }>,
  startEpochMs: number,
  endEpochMs: number,
): PreparedHydrographResult {
  if (
    !Number.isFinite(startEpochMs) ||
    !Number.isFinite(endEpochMs) ||
    endEpochMs <= startEpochMs
  ) {
    return {
      status: "unavailable",
      reasonCode: "invalid_timestamps_or_station",
      message: "Intervalo temporal selecionado é inválido.",
      conflicts: [],
      unresolvedConflictCount: 0,
    };
  }

  const conflicts = prepared.conflicts.filter(
    (conflict) => conflict.epochMs >= startEpochMs && conflict.epochMs <= endEpochMs,
  );
  const points = prepared.points
    .filter((pt) => pt.epochMs >= startEpochMs && pt.epochMs <= endEpochMs)
    .map((point, index) => ({ ...point, index }));
  if (points.length < 2) {
    return buildInsufficientPointsResult(conflicts);
  }

  return {
    ...prepared,
    ...buildSegmentsAndGaps(points, prepared.maxGapThresholdMinutes * 60_000),
    ...summarizeExtremesAndRainfall(points, prepared.rainfallIncrementMinutes),
    points,
    conflicts,
    unresolvedConflictCount: conflicts.length,
    startEpochMs: points[0].epochMs,
    endEpochMs: points[points.length - 1].epochMs,
  };
}

type ReadyHydrograph = Extract<PreparedHydrographResult, { status: "ready" }>;

/** Keep suspect readings available for inspection, outside the usable curve. */
export function partitionHydrographByQuality(hydrograph: ReadyHydrograph) {
  const runs: ValidatedHydrographPoint[][] = [];
  const suspect: ValidatedHydrographPoint[] = [];
  for (const { points } of hydrograph.segments) {
    let current: ValidatedHydrographPoint[] | undefined;
    for (const point of points) {
      if (point.qualityFlag === "suspect") {
        current = undefined;
        suspect.push(point);
      } else {
        if (!current) {
          current = [];
          runs.push(current);
        }
        current.push(point);
      }
    }
  }
  return { runs, suspect };
}

function* usablePairs(hydrograph: ReadyHydrograph) {
  for (const { points } of hydrograph.segments) {
    for (let index = 1; index < points.length; index += 1) {
      const previous = points[index - 1];
      const current = points[index];
      if (previous.qualityFlag === "suspect" || current.qualityFlag === "suspect") continue;
      yield { previous, current, elapsedMs: current.epochMs - previous.epochMs };
    }
  }
}

/** Pair support describes this slice only. It cannot establish full event coverage. */
export function summarizeHydrograph(hydrograph: ReadyHydrograph) {
  let coveredMs = 0;
  let riseCmH: number | null = null;
  let fallCmH: number | null = null;
  for (const { previous, current, elapsedMs } of usablePairs(hydrograph)) {
    coveredMs += elapsedMs;
    const rate = (current.stageCm - previous.stageCm) * 3_600_000 / elapsedMs;
    if (rate > 0 && (riseCmH === null || rate > riseCmH)) riseCmH = rate;
    if (rate < 0 && (fallCmH === null || rate < fallCmH)) fallCmH = rate;
  }
  let peak: ValidatedHydrographPoint | null = null;
  let minimum: ValidatedHydrographPoint | null = null;
  let usableCount = 0;
  for (const pt of hydrograph.points) {
    if (pt.qualityFlag === "suspect") continue;
    usableCount += 1;
    if (!peak || pt.stageCm > peak.stageCm) peak = pt;
    if (!minimum || pt.stageCm < minimum.stageCm) minimum = pt;
  }
  return {
    coveredMs, usableCount, peak, minimum, riseCmH, fallCmH,
    coverageFraction: coveredMs / (hydrograph.endEpochMs - hydrograph.startEpochMs),
    timeToPeakMs: peak ? peak.epochMs - hydrograph.startEpochMs : null,
  };
}

type CrossingBracket = { fromUtc: string; toUtc: string; direction: "up" | "down" };

/** A crossing is bracketed by two samples. Its precise time remains unknown. */
export function summarizeRetrospectiveThresholds(
  hydrograph: ReadyHydrograph,
) {
  return hydrograph.retrospectiveThresholds
    .filter((reference) =>
      reference.source.trim() && reference.referenceDate.trim() &&
      Number.isFinite(reference.stageCm) &&
      (!reference.stationId || reference.stationId === hydrograph.stationId))
    .map((reference) => {
      let aboveMs = 0;
      let coveredMs = 0;
      let firstCrossing: CrossingBracket | null = null;
      let lastCrossing: CrossingBracket | null = null;
      for (const { previous, current, elapsedMs } of usablePairs(hydrograph)) {
        const previousAbove = previous.stageCm > reference.stageCm;
        const currentAbove = current.stageCm > reference.stageCm;
        if (previousAbove !== currentAbove) {
          lastCrossing = {
            fromUtc: previous.timestampUtc, toUtc: current.timestampUtc,
            direction: currentAbove ? "up" : "down",
          };
          firstCrossing ??= lastCrossing;
          continue;
        }
        coveredMs += elapsedMs;
        if (currentAbove) aboveMs += elapsedMs;
      }
      const aboveAtEdge = (point: ValidatedHydrographPoint) =>
        point.qualityFlag === "suspect" ? null : point.stageCm > reference.stageCm;
      return {
        stationId: hydrograph.stationId, unit: "cm" as const,
        type: "documentary" as const, operationalStatus: "unconfirmed" as const,
        reference, coveredMs, aboveMs: coveredMs > 0 ? aboveMs : null,
        firstCrossing, lastCrossing,
        startsAbove: aboveAtEdge(hydrograph.points[0]),
        endsAbove: aboveAtEdge(hydrograph.points[hydrograph.points.length - 1]),
      };
    });
}

export function createInitialReplayState(
  prepared: Extract<PreparedHydrographResult, { status: "ready" }>,
): HydrographReplayState {
  return {
    isPlaying: false,
    speed: 1,
    cursorEpochMs: prepared.startEpochMs,
    activePoint: prepared.points[0],
    isInsideGap: false,
    activeGap: null,
    activeConflict: null,
    atEnd: false,
  };
}

function findActiveConflictForGapSlot(
  prepared: Extract<PreparedHydrographResult, { status: "ready" }>,
  gapStartMs: number,
  gapEndMs: number,
  clampedMs: number,
): TimestampConflict | null {
  const exact = prepared.conflicts.find((c) => c.epochMs === clampedMs);
  if (exact) return exact;

  const inGap = prepared.conflicts.filter(
    (c) => c.epochMs > gapStartMs && c.epochMs < gapEndMs,
  );
  if (inGap.length === 0) return null;

  const cadenceMs = prepared.nominalCadenceMinutes * 60_000;
  let nearest = inGap[0];
  let nearestDistance = Math.abs(inGap[0].epochMs - clampedMs);
  for (let i = 1; i < inGap.length; i += 1) {
    const distance = Math.abs(inGap[i].epochMs - clampedMs);
    if (distance < nearestDistance) {
      nearest = inGap[i];
      nearestDistance = distance;
    }
  }

  if (nearestDistance <= cadenceMs / 2) {
    return nearest;
  }
  if (inGap.length === 1 && gapEndMs - gapStartMs <= 2 * cadenceMs) {
    return inGap[0];
  }
  return null;
}

export function seekHydrographReplay(
  prepared: Extract<PreparedHydrographResult, { status: "ready" }>,
  current: HydrographReplayState,
  targetEpochMs: number,
): HydrographReplayState {
  const clampedMs = Math.max(
    prepared.startEpochMs,
    Math.min(prepared.endEpochMs, targetEpochMs),
  );
  const atEnd = clampedMs >= prepared.endEpochMs;

  for (const gap of prepared.gaps) {
    const gapStartMs = Date.parse(gap.startUtc);
    const gapEndMs = Date.parse(gap.endUtc);
    if (clampedMs > gapStartMs && clampedMs < gapEndMs) {
      const activeConflict = findActiveConflictForGapSlot(
        prepared,
        gapStartMs,
        gapEndMs,
        clampedMs,
      );
      return {
        ...current,
        cursorEpochMs: clampedMs,
        activePoint: null,
        isInsideGap: true,
        activeGap: gap,
        activeConflict,
        atEnd: false,
      };
    }
  }

  let latestPoint = prepared.points[0];
  for (const pt of prepared.points) {
    if (pt.epochMs <= clampedMs) {
      latestPoint = pt;
    } else {
      break;
    }
  }

  return {
    ...current,
    cursorEpochMs: clampedMs,
    activePoint: latestPoint,
    isInsideGap: false,
    activeGap: null,
    activeConflict: null,
    atEnd,
    isPlaying: atEnd ? false : current.isPlaying,
  };
}

export function stepHydrographReplay(
  prepared: Extract<PreparedHydrographResult, { status: "ready" }>,
  current: HydrographReplayState,
): HydrographReplayState {
  if (!current.isPlaying || current.atEnd) {
    return current;
  }
  const stepMs =
    prepared.nominalCadenceMinutes * 60 * 1000 * current.speed;
  return seekHydrographReplay(prepared, current, current.cursorEpochMs + stepMs);
}
