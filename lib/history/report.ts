import {
  findStationObservation,
  type CompatibleEventComparisonResult,
} from "./analysis.ts";
import {
  HISTORICAL_CATALOG_VERSION,
  PROVENANCE_ARTIFACTS,
} from "./catalog.ts";
import type {
  HistoricalFloodEvent,
  ProvenanceArtifact,
  StationEventObservation,
} from "./contract.ts";

type ReportEvent = {
  readonly id: string;
  readonly title: string;
  readonly verticalReferenceLabel: string;
  readonly publicCanonicalUrls: readonly string[];
  readonly referenceStatus: "available" | "unavailable";
};

export type CompatibleComparisonReport = {
  readonly catalogVersion: string;
  readonly stationId: string;
  readonly stationLabel: string;
  readonly datumContinuityUnverified: boolean;
  readonly events: readonly [ReportEvent, ReportEvent];
};

function isPublicHttpUrl(url: string): boolean {
  return url.startsWith("https://") || url.startsWith("http://");
}

function collectPublicCanonicalUrlsForEvent(
  event: HistoricalFloodEvent,
  stationProvenanceIds: readonly string[],
  artifacts: readonly ProvenanceArtifact[],
): readonly string[] {
  const artifactById = new Map(artifacts.map((item) => [item.id, item]));
  const urls = new Set<string>();

  const provenanceIds = [...stationProvenanceIds];
  for (const doc of event.documentaryEvidence) {
    if (doc.provenanceId) provenanceIds.push(doc.provenanceId);
  }

  for (const id of provenanceIds) {
    const artifact = artifactById.get(id);
    if (
      artifact &&
      artifact.accessStatus === "verified_public" &&
      isPublicHttpUrl(artifact.url)
    ) {
      urls.add(artifact.url);
    }
  }

  return Array.from(urls);
}

/**
 * Builds a minimal, provenance-only report for a compatible historical comparison.
 * Returns null when the comparison is blocked, and excludes hydrological peaks,
 * time series, third-party measurements, and document/media contents.
 */
export function buildCompatibleComparisonReport(
  comparison: CompatibleEventComparisonResult,
  eventA: HistoricalFloodEvent,
  eventB: HistoricalFloodEvent,
  options?: {
    readonly catalogVersion?: string;
    readonly provenanceArtifacts?: readonly ProvenanceArtifact[];
  },
): CompatibleComparisonReport | null {
  if (comparison.status !== "compatible") {
    return null;
  }

  const catalogVersion = options?.catalogVersion ?? HISTORICAL_CATALOG_VERSION;
  const artifacts = options?.provenanceArtifacts ?? PROVENANCE_ARTIFACTS;

  const [first, second] =
    eventA.id < eventB.id ? [eventA, eventB] : [eventB, eventA];
  const firstObservation = findStationObservation(first, comparison.stationId);
  const secondObservation = findStationObservation(second, comparison.stationId);
  if (!firstObservation || !secondObservation) return null;

  function buildEvent(
    event: HistoricalFloodEvent,
    observation: StationEventObservation,
  ): ReportEvent {
    const urls = collectPublicCanonicalUrlsForEvent(
      event,
      observation.provenanceIds,
      artifacts,
    );
    return {
      id: event.id,
      title: event.title,
      verticalReferenceLabel: observation.verticalReferenceLabel,
      publicCanonicalUrls: urls,
      referenceStatus: urls.length > 0 ? "available" : "unavailable",
    };
  }

  return {
    catalogVersion,
    stationId: comparison.stationId,
    stationLabel: comparison.stationLabel,
    datumContinuityUnverified:
      !firstObservation.datumContinuityVerified ||
      !secondObservation.datumContinuityVerified,
    events: [
      buildEvent(first, firstObservation),
      buildEvent(second, secondObservation),
    ],
  };
}

export function formatCompatibleComparisonReportMarkdown(
  report: CompatibleComparisonReport,
): string {
  return [
    "# Relatório de Comparação Histórica Compatível",
    "",
    `- **Versão do catálogo:** ${report.catalogVersion}`,
    `- **Estação:** ${report.stationId} (${report.stationLabel})`,
    ...(report.datumContinuityUnverified
      ? [
          "- **Ressalva do par:** Continuidade geodésica do zero da régua não comprovada entre os períodos dos eventos.",
        ]
      : []),
    "",
    ...report.events.flatMap((event) => [
      `## Evento: ${event.id} — ${event.title}`,
      `- **Referencial vertical:** ${event.verticalReferenceLabel}`,
      "URLs canônicas públicas da estação selecionada e dos documentos vinculados no catálogo:",
      ...(event.referenceStatus === "available"
        ? event.publicCanonicalUrls.map((url) => `- ${url}`)
        : [
            "- Referência pública verificável indisponível para a estação selecionada e os documentos vinculados no catálogo.",
          ]),
      "",
    ]),
  ].join("\n");
}
