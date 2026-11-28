import type {
  DocumentedTimeInterval,
  HistoricalFloodEvent,
  HistoricalStationId,
  HistoricalStationReference,
  OperationalThresholdReference,
  ProvenanceArtifact,
} from "./contract.ts";
import rawCatalog from "./data/historicalCatalog.json" with { type: "json" };

export const HISTORICAL_CATALOG_VERSION = rawCatalog.catalogVersion;

export const HISTORICAL_STATION_REGISTRY: readonly HistoricalStationReference[] =
  rawCatalog.stations as unknown as readonly HistoricalStationReference[];

export const PROVENANCE_ARTIFACTS: readonly ProvenanceArtifact[] =
  rawCatalog.provenanceArtifacts as unknown as readonly ProvenanceArtifact[];

export const OPERATIONAL_THRESHOLD_REFERENCES =
  rawCatalog.operationalThresholdReferences as readonly OperationalThresholdReference[];

export const HISTORICAL_FLOOD_EVENTS: readonly HistoricalFloodEvent[] =
  (rawCatalog.events as unknown as readonly HistoricalFloodEvent[]).map((event) => {
    const references = OPERATIONAL_THRESHOLD_REFERENCES.filter((ref) => ref.eventId === event.id);
    if (references.length === 0) return event;

    return {
      ...event,
      stationObservations: event.stationObservations.map((observation) => {
        const stationReferences = references.filter((ref) => ref.stationId === observation.stationId);
        return stationReferences.length === 0
          ? observation
          : { ...observation, operationalThresholdReferences: stationReferences };
      }),
    };
  });

export function getDocumentedIntervalHours(interval: DocumentedTimeInterval): number {
  return (Date.parse(interval.belowThresholdAt) - Date.parse(interval.overflowAt)) / 3_600_000;
}

export function getStationReferenceById(
  stationId: HistoricalStationId,
): HistoricalStationReference | undefined {
  return HISTORICAL_STATION_REGISTRY.find((s) => s.id === stationId);
}

export function getProvenanceArtifactById(
  provenanceId: string,
): ProvenanceArtifact | undefined {
  return PROVENANCE_ARTIFACTS.find((p) => p.id === provenanceId);
}

export function getHistoricalEventById(
  eventId: string,
): HistoricalFloodEvent | undefined {
  return HISTORICAL_FLOOD_EVENTS.find((ev) => ev.id === eventId);
}
