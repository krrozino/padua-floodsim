import {
  findStationObservation,
  type CompatibleEventComparisonResult,
} from "./analysis.ts";
import {
  getStationReferenceById,
  HISTORICAL_CATALOG_VERSION,
  PROVENANCE_ARTIFACTS,
} from "./catalog.ts";
import type {
  HistoricalFloodEvent,
  ProvenanceArtifact,
  StationEventObservation,
} from "./contract.ts";
import { describeEventCoverage, OBSERVATION_STATUS_LABELS, SERIES_ACCESS_LABELS } from "./coverage.ts";

export function downloadHistoryMarkdown(filename: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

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
    if (doc.provenanceId && doc.kind !== "external_photograph" && !doc.photoAttribution) {
      provenanceIds.push(doc.provenanceId);
    }
  }

  for (const id of provenanceIds) {
    const artifact = artifactById.get(id);
    if (
      artifact?.accessStatus === "verified_public" &&
      isPublicHttpUrl(artifact.url)
    ) {
      urls.add(artifact.url);
    }
  }

  return Array.from(urls);
}

export function formatEventProvenanceMarkdown(event: HistoricalFloodEvent): string {
  const publicUrls = new Set(collectPublicCanonicalUrlsForEvent(
    event,
    event.stationObservations.flatMap((observation) => observation.provenanceIds),
    PROVENANCE_ARTIFACTS,
  ));
  const references = PROVENANCE_ARTIFACTS
    .filter((artifact) => publicUrls.delete(artifact.url))
    .map((artifact) => `- ${artifact.title} (${artifact.versionOrDate}) — <${artifact.url}>`);

  return [
    `# Ficha de procedência — ${event.id}`,
    "",
    event.title,
    "",
    `- Catálogo: ${HISTORICAL_CATALOG_VERSION}`,
    `- Período catalogado: ${event.startDateIso} a ${event.endDateIso}`,
    ...(event.candidateEventId ? [`- Identificador no manifesto: ${event.candidateEventId}`] : []),
    "",
    "## Cobertura e qualidade por estação",
    "",
    ...event.stationObservations.flatMap((observation) => {
      const station = getStationReferenceById(observation.stationId);
      const { window, coverage } = describeEventCoverage(event, observation);
      return [
        `### ${observation.stationId}${station ? ` · ${station.shortName}` : ""}`,
        `- Régua: ${observation.verticalReferenceLabel}`,
        `- Continuidade vertical: ${observation.datumContinuityNote}`,
        `- Janela: ${window}`,
        `- Cobertura: ${coverage}`,
        `- Qualidade documental: ${OBSERVATION_STATUS_LABELS[observation.availability]}`,
        `- Acesso: ${SERIES_ACCESS_LABELS[observation.seriesAvailability]}`,
        "",
      ];
    }),
    "## Referências públicas verificadas",
    "",
    ...(references.length ? references : ["- Referência pública verificável indisponível."]),
    "",
  ].join("\n");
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
