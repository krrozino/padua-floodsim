import type { CompatibleEventComparisonResult } from "./analysis.ts";
import {
  HISTORICAL_CATALOG_VERSION,
  PROVENANCE_ARTIFACTS,
} from "./catalog.ts";
import type {
  HistoricalFloodEvent,
  ProvenanceArtifact,
} from "./contract.ts";

export type CompatibleComparisonReport = {
  readonly catalogVersion: string;
  readonly stationId: string;
  readonly stationLabel: string;
  readonly verticalReferenceLabel: string;
  readonly eventA: {
    readonly id: string;
    readonly title: string;
    readonly publicCanonicalUrls: readonly string[];
    readonly referenceStatus: "available" | "unavailable";
  };
  readonly eventB: {
    readonly id: string;
    readonly title: string;
    readonly publicCanonicalUrls: readonly string[];
    readonly referenceStatus: "available" | "unavailable";
  };
};

function isPublicHttpUrl(url: string): boolean {
  return url.startsWith("https://") || url.startsWith("http://");
}

function collectPublicCanonicalUrlsForEvent(
  event: HistoricalFloodEvent,
  stationId: string,
  artifacts: readonly ProvenanceArtifact[],
): readonly string[] {
  const artifactById = new Map(artifacts.map((item) => [item.id, item]));
  const urls = new Set<string>();

  const stationObs = event.stationObservations.find(
    (obs) => obs.stationId === stationId,
  );
  if (stationObs) {
    for (const provId of stationObs.provenanceIds) {
      const artifact = artifactById.get(provId);
      if (
        artifact &&
        artifact.accessStatus === "verified_public" &&
        isPublicHttpUrl(artifact.url)
      ) {
        urls.add(artifact.url);
      }
    }
  }

  for (const doc of event.documentaryEvidence) {
    if (!doc.provenanceId) continue;
    const artifact = artifactById.get(doc.provenanceId);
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

  const urlsA = collectPublicCanonicalUrlsForEvent(
    eventA,
    comparison.stationId,
    artifacts,
  );
  const urlsB = collectPublicCanonicalUrlsForEvent(
    eventB,
    comparison.stationId,
    artifacts,
  );

  return {
    catalogVersion,
    stationId: comparison.stationId,
    stationLabel: comparison.stationLabel,
    verticalReferenceLabel: comparison.verticalReferenceLabel,
    eventA: {
      id: eventA.id,
      title: eventA.title,
      publicCanonicalUrls: urlsA,
      referenceStatus: urlsA.length > 0 ? "available" : "unavailable",
    },
    eventB: {
      id: eventB.id,
      title: eventB.title,
      publicCanonicalUrls: urlsB,
      referenceStatus: urlsB.length > 0 ? "available" : "unavailable",
    },
  };
}

export function formatCompatibleComparisonReportMarkdown(
  report: CompatibleComparisonReport,
): string {
  const formatEventRefs = (urls: readonly string[]) =>
    urls.length > 0
      ? urls.map((url) => `- ${url}`).join("\n")
      : "- Referência pública verificável indisponível no catálogo.";

  return [
    "# Relatório de Comparação Histórica Compatível",
    "",
    `- **Versão do catálogo:** ${report.catalogVersion}`,
    `- **Estação:** ${report.stationId} (${report.stationLabel})`,
    `- **Referencial vertical:** ${report.verticalReferenceLabel}`,
    "",
    `## Evento Base (A): ${report.eventA.id} — ${report.eventA.title}`,
    "URLs canônicas públicas registradas no catálogo:",
    formatEventRefs(report.eventA.publicCanonicalUrls),
    "",
    `## Evento Comparado (B): ${report.eventB.id} — ${report.eventB.title}`,
    "URLs canônicas públicas registradas no catálogo:",
    formatEventRefs(report.eventB.publicCanonicalUrls),
    "",
  ].join("\n");
}
