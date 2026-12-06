import manifest from "../../data/metadata/hydrology/candidate_events.json" with { type: "json" };
import type { HistoricalFloodEvent, StationEventObservation } from "./contract.ts";
import { formatCoveragePct } from "./normalize.ts";

const upstreamWindowLeadMs = 24 * 60 * 60_000;
const eventsById = new Map(manifest.events.map((event) => [event.event_id, event]));
const countFormat = new Intl.NumberFormat("pt-BR");

export const OBSERVATION_STATUS_LABELS = {
  verified_telemetry: "Telemetria verificada",
  verified_documentary_peak: "Pico documental oficial",
  unavailable_critical_gap: "Lacuna crítica na fonte",
  suspect_flatline: "Sinal travado (flatline)",
  partial_coverage_unusable: "Cobertura parcial insuficiente",
  not_audited_for_period: "Recorte não extraído",
} satisfies Record<StationEventObservation["availability"], string>;

export const SERIES_ACCESS_LABELS = {
  available_authorized: "Série autorizada",
  blocked_local_data: "Série contínua indisponível neste ambiente",
  blocked_authorization: "Série contínua sem autorização de exibição",
  unavailable_source_gap: "Série contínua indisponível por lacuna ou falha de qualidade",
} satisfies Record<StationEventObservation["seriesAvailability"], string>;

export function describeEventCoverage(
  event: HistoricalFloodEvent,
  observation: StationEventObservation,
) {
  const entry = event.candidateEventId ? eventsById.get(event.candidateEventId) : undefined;
  const eventWindow = `${event.startDateIso} a ${event.endDateIso}`;
  const upstream = observation.stationId === "RHN-58788600"
    ? entry?.upstream_58788600_brauna
    : observation.stationId === "RHN-58770000" ? entry?.upstream_58770000_cataguases : undefined;

  if (!entry || !upstream) {
    return {
      window: eventWindow,
      coverage: observation.coveragePct === null
        ? "Cobertura do evento não quantificada"
        : `${formatCoveragePct(observation.coveragePct)} (denominador não documentado)`,
    };
  }

  // Match _upstream_window_summary: the count includes non-null flagged readings.
  const cadenceMinutes = observation.stationId === "RHN-58788600" ? 60 : 15;
  const start = Date.parse(entry.start_utc) - upstreamWindowLeadMs;
  const end = Date.parse(entry.end_utc);
  const expected = Math.floor((end - start) / (cadenceMinutes * 60_000)) + 1;
  const count = countFormat.format(upstream.available_records);
  const denominator = countFormat.format(expected);
  return {
    window: `${new Date(start).toISOString().slice(0, 16)} a ${entry.end_utc.slice(0, 16)} UTC (inclui as 24 h anteriores ao evento)`,
    coverage: `${formatCoveragePct(upstream.coverage_pct)} · ${count}/${denominator} leituras não nulas · cadência nominal de ${cadenceMinutes} min`,
  };
}
