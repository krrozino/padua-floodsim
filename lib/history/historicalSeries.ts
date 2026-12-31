import type { HydroSeries } from "../hydro/seriesContract.ts";
import { ANA_STATION_ID } from "../hydro/anaContract.ts";
import type { PreparedHydrographResult, TimestampConflictCandidate } from "./hydrographCore.ts";
import { parseHistoricalUtcIso } from "./normalize.ts";
import type { PublicHistoryEvent } from "./publicHistory.ts";

const DAY = 86_400_000;

export type SeriesQuery = {
  from: string;
  to: string;
  resolution: HydroSeries["resolution"];
};

/** The civil dates are a search suggestion only. The selected last UTC date is inclusive. */
export function historyQuery(start: string, end: string, resolution: SeriesQuery["resolution"]): SeriesQuery | null {
  const first = parseHistoricalUtcIso(start + "T00:00:00Z");
  const last = parseHistoricalUtcIso(end + "T00:00:00Z");
  if (first === null || last === null || last < first || last - first >= 31 * DAY ||
      end === "9999-12-31" || !["hour", "day"].includes(resolution)) return null;
  return { from: new Date(first).toISOString(), to: new Date(last + DAY).toISOString(), resolution };
}

export function historyQueryPath(query: SeriesQuery) {
  return "/api/hydro/series?" + new URLSearchParams({
    provider: "ana", station: "58790002", variable: "stage", ...query,
  });
}

export function localStationsForEvent(event: PublicHistoryEvent) {
  return event.stations.filter(({ stationId, status, hasVerifiedMeasurement }) =>
    stationId === `RHN-${ANA_STATION_ID}` && status === "reviewed" && hasVerifiedMeasurement
  );
}

export type LocalReplay = {
  stationId: string;
  eventId: string;
  hydrograph: Extract<PreparedHydrographResult, {status: "ready"}>;
  sourceSha256: string;
};

function isValidLocalGraph(graph: LocalReplay["hydrograph"] | undefined, stationId: string) {
  if (graph?.status !== "ready" || graph.synthetic || graph.stationId !== stationId ||
      stationId !== `RHN-${ANA_STATION_ID}` || graph.nativeStageUnit !== "cm" ||
      !Number.isFinite(graph.nominalCadenceMinutes) || graph.nominalCadenceMinutes <= 0 ||
      !Number.isFinite(graph.maxGapThresholdMinutes) || graph.maxGapThresholdMinutes <= 0 ||
      !Array.isArray(graph.points) || graph.points.length < 2 ||
      !Array.isArray(graph.conflicts) || !Array.isArray(graph.retrospectiveThresholds)) return false;

  // The viewer rebuilds segments, gaps and metrics from these normalized points.
  return graph.points.every((p, index) =>
    p?.index === index && typeof p.timestampUtc === "string" &&
    Number.isFinite(p.epochMs) && parseHistoricalUtcIso(p.timestampUtc) === p.epochMs &&
    (index === 0 || p.epochMs > graph.points[index - 1].epochMs) &&
    typeof p.followsMissingSample === "boolean" &&
    Number.isFinite(p.stageCm) && p.stageCm >= 0 &&
    (p.rainMm === null || (Number.isFinite(p.rainMm) && p.rainMm >= 0)) &&
    (p.dischargeM3s == null || (Number.isFinite(p.dischargeM3s) && p.dischargeM3s >= 0)) &&
    ["valid", "adjusted", "suspect"].includes(p.qualityFlag)
  ) && graph.conflicts.every(c =>
    Number.isFinite(c?.epochMs) && parseHistoricalUtcIso(c.timestampUtc) === c.epochMs &&
    Array.isArray(c.candidates) && c.candidates.every((candidate: TimestampConflictCandidate) =>
      candidate && (candidate.stageCm === null || Number.isFinite(candidate.stageCm))
    )
  ) && graph.retrospectiveThresholds.every(t =>
    t?.stationId === stationId && Number.isFinite(t.stageCm) &&
    typeof t.source === "string" && typeof t.referenceDate === "string" &&
    typeof t.label === "string" && typeof t.nativeDisplayLabel === "string"
  );
}

export function isRequestedLocalReplay(body: unknown, eventId: string, stationId: string): body is LocalReplay {
  if (typeof body !== "object" || body === null) return false;
  const data = body as Record<string, unknown>;
  const graph = data.hydrograph as LocalReplay["hydrograph"] | undefined;
  return data.status === "ready" && data.classification === "processed" &&
    data.crosswalkValidated === false && data.datumContinuityVerified === false &&
    data.canExport === false && data.eventId === eventId && data.stationId === stationId &&
    typeof data.sourceSha256 === "string" && /^[0-9a-f]{64}$/i.test(data.sourceSha256) &&
    isValidLocalGraph(graph, stationId);
}

type Summary = HydroSeries["summaries"][number];

export function summarizeHistorySelection(series: HydroSeries, query: SeriesQuery) {
  const { from, to, resolution } = query;
  if (series.status !== "available" || series.classification !== "derived" || series.canExport !== false ||
      series.stationId !== "58790002" || series.from !== from || series.to !== to ||
      series.resolution !== resolution) return null;
  const span = resolution === "hour" ? DAY / 24 : DAY;
  const start = Date.parse(from);
  const length = (Date.parse(to) - start) / span;
  if (!Number.isInteger(length) || length <= 0 || length > 31 * DAY / span) return null;
  const slots = Array.from({ length }, (_, index) => ({
    epochMs: start + index * span, summary: null as Summary | null,
  }));
  let peak: Summary | null = null;
  let minimumM: number | null = null;
  let valid = 0;
  let conflicts = 0;
  let represented = 0;
  for (const summary of series.summaries) {
    const slot = slots[(Date.parse(summary.startUtc) - start) / span];
    if (!slot || slot.summary || Date.parse(summary.endUtc) !== slot.epochMs + span ||
        summary.stationId !== series.stationId || summary.sourceClassification !== series.sourceClassification ||
        summary.resolution !== resolution) return null;
    slot.summary = summary;
    valid += summary.valid;
    conflicts += summary.conflicts;
    if (summary.valid === 0 || summary.minM === null || summary.maxM === null) continue;
    represented += 1;
    minimumM = Math.min(minimumM ?? Infinity, summary.minM);
    if (!peak || summary.maxM > peak.maxM! ||
      (summary.maxM === peak.maxM && summary.startUtc < peak.startUtc)) peak = summary;
  }
  return { slots, minimumM, peak, valid, conflicts, represented };
}
