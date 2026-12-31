import { summarizeHydrograph, summarizeRetrospectiveThresholds, type PreparedHydrographResult } from "./hydrographCore.ts";

export type ExportFormat = "markdown" | "csv" | "json" | "metadata";

export type ExportAuthorizationStatus =
  | "authorized"
  | "synthetic"
  | "blocked_authorization"
  | "blocked_local_data";

export type ExportInformationClass =
  | "observed"
  | "processed"
  | "official_reference"
  | "derived"
  | "synthetic";

export interface ExportProvenanceInput {
  readonly datasetId: string;
  readonly title: string;
  readonly stationId: string;
  readonly stationName: string;
  readonly source: string;
  readonly classification: ExportInformationClass;
  readonly authorizationStatus: ExportAuthorizationStatus;
  readonly unit: "cm" | "m";
  readonly timezone: string;
  readonly sourceOffset: string;
  readonly crosswalkValidated: false;
  readonly datumContinuityVerified?: boolean;
  readonly retrievedAt?: string | null;
  readonly sourceSha256?: string | null;
  readonly referenceUrls?: readonly string[];
  readonly limitations?: readonly string[];
}

export type AuthorizedExportOutput =
  | {
      readonly status: "ready";
      readonly format: ExportFormat;
      readonly filename: string;
      readonly mimeType: string;
      readonly content: string;
    }
  | {
      readonly status: "blocked";
      readonly reasonCode:
        | "blocked_authorization"
        | "blocked_local_data"
        | "unavailable_series";
      readonly message: string;
    };

export const DEFAULT_SCIENTIFIC_LIMITATIONS: readonly string[] = [
  "Sem equivalência altimétrica validada entre estações (crosswalkValidated = false).",
  "Lacunas telemétricas e conflitos de timestamp não são interpolados nem preenchidos com zero.",
  "Os 11 cenários oficiais do SGB (300–550 cm, zero 79,709 m, datum hgeoHNOR_IMBITUBA) permanecem independentes.",
];

function sanitizeCsvField(value: string): string {
  const safe =
    /^[=+\-@\t\r]/.test(value) && !/^-\d+(?:\.\d+)?$/.test(value)
      ? `'${value}`
      : value;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function sanitizeFilenameSegment(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "serie-hidrologica";
}

function checkAuthorization(
  provenance: ExportProvenanceInput,
  hydrograph: PreparedHydrographResult,
): Extract<AuthorizedExportOutput, { status: "blocked" }> | null {
  if (provenance.authorizationStatus === "blocked_local_data") {
    return {
      status: "blocked",
      reasonCode: "blocked_local_data",
      message:
        "Exportação bloqueada: série local indisponível ou não autorizada neste ambiente.",
    };
  }
  if (provenance.authorizationStatus === "blocked_authorization") {
    return {
      status: "blocked",
      reasonCode: "blocked_authorization",
      message:
        "Exportação bloqueada até confirmação formal de autorização institucional para redistribuição.",
    };
  }
  const synthetic = provenance.classification === "synthetic";
  if (provenance.crosswalkValidated !== false ||
      provenance.authorizationStatus !== (synthetic ? "synthetic" : "authorized") ||
      (hydrograph.status === "ready" &&
       (hydrograph.stationId !== provenance.stationId ||
        hydrograph.nativeStageUnit !== provenance.unit ||
        (hydrograph.synthetic === true) !== synthetic))) {
    return {
      status: "blocked",
      reasonCode: "blocked_authorization",
      message:
        "A autorização de exportação deve corresponder à estação, unidade e classificação da série.",
    };
  }
  return null;
}

function buildNormalizedLimitations(
  custom: readonly string[] | undefined,
): readonly string[] {
  const seen = new Set<string>(DEFAULT_SCIENTIFIC_LIMITATIONS);
  for (const note of custom ?? []) {
    const trimmed = note.trim();
    if (trimmed) seen.add(trimmed);
  }
  return Array.from(seen);
}

function buildNormalizedReferenceUrls(
  urls: readonly string[] | undefined,
): readonly string[] {
  return Array.from(
    new Set((urls ?? []).map((u) => u.trim()).filter(Boolean)),
  ).sort((a, b) => a.localeCompare(b));
}

function formatExtensionAndMime(format: ExportFormat): {
  readonly ext: string;
  readonly mimeType: string;
} {
  switch (format) {
    case "markdown":
      return { ext: "md", mimeType: "text/markdown;charset=utf-8" };
    case "csv":
      return { ext: "csv", mimeType: "text/csv;charset=utf-8" };
    case "json":
      return { ext: "json", mimeType: "application/json;charset=utf-8" };
    case "metadata":
      return {
        ext: "metadata.json",
        mimeType: "application/json;charset=utf-8",
      };
  }
}

export function exportHydrographSeries(
  hydrograph: PreparedHydrographResult,
  provenance: ExportProvenanceInput,
  format: ExportFormat,
): AuthorizedExportOutput {
  const blocked = checkAuthorization(provenance, hydrograph);
  if (blocked) return blocked;

  const baseName = `${sanitizeFilenameSegment(provenance.datasetId)}-${sanitizeFilenameSegment(provenance.stationId)}`;
  const { ext, mimeType } = formatExtensionAndMime(format);
  const filename = `${baseName}.${ext}`;

  const referenceUrls = buildNormalizedReferenceUrls(provenance.referenceUrls);
  const limitations = buildNormalizedLimitations(provenance.limitations);
  const conflictsCount = hydrograph.unresolvedConflictCount;

  const metrics = hydrograph.status === "ready" ? summarizeHydrograph(hydrograph) : null;
  const provenanceBlock = {
    provider: provenance.classification === "synthetic" ? "synthetic" :
      provenance.stationId.startsWith("INEA-") ? "INEA" : "ANA",
    variable: "stage",
    processingVersion: "hydrograph-pairs-v1",
    nominalCadenceMinutes: hydrograph.status === "ready" ? hydrograph.nominalCadenceMinutes : null,
    intervalUtc: hydrograph.status === "ready"
      ? [hydrograph.points[0].timestampUtc, hydrograph.points.at(-1)!.timestampUtc] : null,
    pairCoverageFraction: metrics?.coverageFraction ?? null,
    coverageBasis: "Pares consecutivos sem suspeita, conflito ou lacuna, entre a primeira e a última amostra.",
    datasetId: provenance.datasetId,
    title: provenance.title,
    stationId: provenance.stationId,
    stationName: provenance.stationName,
    source: provenance.source,
    classification: provenance.classification,
    authorizationStatus: provenance.authorizationStatus,
    unit: provenance.unit,
    timezone: provenance.timezone,
    sourceOffset: provenance.sourceOffset,
    crosswalkValidated: false as const,
    datumContinuityVerified: Boolean(provenance.datumContinuityVerified),
    retrievedAt: provenance.retrievedAt ?? null,
    sourceSha256: provenance.sourceSha256 ?? null,
    referenceUrls,
  };

  if (format === "metadata") {
    const metadataPayload = {
      schemaVersion: 1,
      provenance: provenanceBlock,
      qualitySummary: {
        seriesStatus: hydrograph.status,
        pointCount: hydrograph.status === "ready" ? hydrograph.points.length : 0,
        gapCount: hydrograph.status === "ready" ? hydrograph.gaps.length : 0,
        conflicts: conflictsCount,
        unresolvedConflictCount: conflictsCount,
        conflictTimestampsUtc: hydrograph.conflicts.map((c) => c.timestampUtc),
        minStageCm:
          metrics?.minimum?.stageCm ?? null,
        maxStageCm:
          metrics?.peak?.stageCm ?? null,
        startUtc:
          hydrograph.status === "ready"
            ? hydrograph.points[0].timestampUtc
            : null,
        endUtc:
          hydrograph.status === "ready"
            ? (hydrograph.points.at(-1)?.timestampUtc ?? null)
            : null,
      },
      limitations,
    };
    return {
      status: "ready",
      format,
      filename,
      mimeType,
      content: `${JSON.stringify(metadataPayload, null, 2)}\n`,
    };
  }

  if (hydrograph.status !== "ready") {
    if (format === "markdown") {
      const mdLines = [
        `# Exportação de série hidrológica — ${provenance.title}`,
        "",
        `- Identificador: ${provenance.datasetId}`,
        `- Estação: ${provenance.stationId} · ${provenance.stationName}`,
        `- Fonte: ${provenance.source}`,
        `- Classificação: ${provenance.classification}`,
        `- Unidade: ${provenance.unit}`,
        `- Fuso / offset da fonte: ${provenance.timezone} (${provenance.sourceOffset})`,
        `- crosswalkValidated: false`,
        `- Conflitos de timestamp: ${conflictsCount}`,
        `- Estado da série: indisponível (${hydrograph.reasonCode}) — ${hydrograph.message}`,
        "",
        "## Limitações científicas",
        ...limitations.map((item) => `- ${item}`),
        "",
      ];
      return {
        status: "ready",
        format,
        filename,
        mimeType,
        content: mdLines.join("\n"),
      };
    }

    return {
      status: "blocked",
      reasonCode: "unavailable_series",
      message: hydrograph.message,
    };
  }

  if (format === "json") {
    const jsonPayload = {
      schemaVersion: 1,
      provenance: provenanceBlock,
      summary: {
        pointCount: hydrograph.points.length,
        gapCount: hydrograph.gaps.length,
        conflicts: conflictsCount,
        unresolvedConflictCount: conflictsCount,
        minStageCm: metrics?.minimum?.stageCm ?? null,
        maxStageCm: metrics?.peak?.stageCm ?? null,
        peakAtUtc: metrics?.peak?.timestampUtc ?? null,
        riseCmH: metrics?.riseCmH ?? null,
        fallCmH: metrics?.fallCmH ?? null,
        thresholds: summarizeRetrospectiveThresholds(hydrograph),
        totalRainMm: hydrograph.totalRainMm,
        startUtc: hydrograph.points[0].timestampUtc,
        endUtc: (hydrograph.points.at(-1) ?? hydrograph.points[0]).timestampUtc,
      },
      limitations,
      points: hydrograph.points.map((pt) => ({
        timestampUtc: pt.timestampUtc,
        stageCm: pt.stageCm,
        stageM: Math.round((pt.stageCm / 100) * 10000) / 10000,
        rainMm: pt.rainMm,
        qualityFlag: pt.qualityFlag,
        followsMissingSample: pt.followsMissingSample,
      })),
      gaps: hydrograph.gaps,
      conflicts: hydrograph.conflicts,
    };
    return {
      status: "ready",
      format,
      filename,
      mimeType,
      content: `${JSON.stringify(jsonPayload, null, 2)}\n`,
    };
  }

  if (format === "csv") {
    const headerComments = [
      `# provider: ${provenanceBlock.provider}`,
      `# variable: ${provenanceBlock.variable}`,
      `# processingVersion: ${provenanceBlock.processingVersion}`,
      `# authorizationStatus: ${provenance.authorizationStatus}`,
      `# retrievedAt: ${provenance.retrievedAt ?? "indisponível"}`,
      `# intervalUtc: ${provenanceBlock.intervalUtc?.join(" / ")}`,
      `# nominalCadenceMinutes: ${hydrograph.nominalCadenceMinutes}`,
      `# pairCoverageFraction: ${provenanceBlock.pairCoverageFraction}`,
      `# coverageBasis: ${provenanceBlock.coverageBasis}`,
      `# datasetId: ${provenance.datasetId}`,
      `# stationId: ${provenance.stationId}`,
      `# stationName: ${provenance.stationName}`,
      `# source: ${provenance.source}`,
      `# classification: ${provenance.classification}`,
      `# unit: ${provenance.unit}`,
      `# timezone: ${provenance.timezone}`,
      `# sourceOffset: ${provenance.sourceOffset}`,
      `# crosswalkValidated: false`,
      `# conflicts: ${conflictsCount}`,
      ...(provenance.sourceSha256
        ? [`# sourceSha256: ${provenance.sourceSha256}`]
        : []),
      ...limitations.map((item) => `# limitation: ${item}`),
    ];
    const columns =
      "station_id,timestamp_utc,stage_cm,stage_m,rain_mm,quality_flag,follows_missing_sample";
    const rows = hydrograph.points.map((pt) =>
      [
        sanitizeCsvField(provenance.stationId),
        sanitizeCsvField(pt.timestampUtc),
        String(pt.stageCm),
        String(Math.round((pt.stageCm / 100) * 10000) / 10000),
        pt.rainMm === null ? "" : String(pt.rainMm),
        sanitizeCsvField(pt.qualityFlag),
        pt.followsMissingSample ? "true" : "false",
      ].join(","),
    );
    return {
      status: "ready",
      format,
      filename,
      mimeType,
      content: `${[...headerComments.map((line) => sanitizeCsvField(line.replace(/[\r\n]/g, " "))), columns, ...rows].join("\n")}\n`,
    };
  }

  // Markdown
  const lines = [
    `# Série hidrológica — ${provenance.title}`,
    "",
    "## Procedência e contrato",
    `- Provedor e variável: ${provenanceBlock.provider} · nível`,
    `- Versão e autorização: ${provenanceBlock.processingVersion} · ${provenance.authorizationStatus}`,
    `- Consulta: ${provenance.retrievedAt ?? "indisponível"}`,
    `- Intervalo UTC: ${provenanceBlock.intervalUtc?.join(" a ")}`,
    `- Cadência nominal: ${hydrograph.nominalCadenceMinutes} min`,
    `- Cobertura temporal: ${((metrics?.coverageFraction ?? 0) * 100).toFixed(2)}%. ${provenanceBlock.coverageBasis}`,
    `- Identificador: ${provenance.datasetId}`,
    `- Estação: ${provenance.stationId} · ${provenance.stationName}`,
    `- Fonte: ${provenance.source}`,
    `- Classificação: ${provenance.classification}`,
    `- Unidade: ${provenance.unit}`,
    `- Fuso / offset da fonte: ${provenance.timezone} (${provenance.sourceOffset})`,
    `- crosswalkValidated: false`,
    `- Conflitos não resolvidos: ${conflictsCount}`,
    ...(provenance.sourceSha256
      ? [`- SHA-256 do artefato processado: ${provenance.sourceSha256}`]
      : []),
    "",
    "## Resumo do recorte",
    `- Leituras utilizáveis: ${metrics?.usableCount} de ${hydrograph.points.length}`,
    `- Lacunas preservadas: ${hydrograph.gaps.length}`,
    ...(metrics?.minimum && metrics.peak
      ? [`- Cota mínima: ${metrics.minimum.stageCm} cm (${metrics.minimum.timestampUtc})`,
         `- Cota máxima: ${metrics.peak.stageCm} cm (${metrics.peak.timestampUtc})`]
      : ["- Extremos indisponíveis por insuficiência de amostras utilizáveis."]),
    ...(hydrograph.hasCompatibleRainfall && hydrograph.totalRainMm !== null
      ? [`- Chuva compatível acumulada: ${hydrograph.totalRainMm} mm`]
      : []),
    "",
  ];

  if (hydrograph.conflicts.length > 0) {
    lines.push("## Conflitos de timestamp preservados (sem escolha arbitrária)");
    for (const conflict of hydrograph.conflicts) {
      const candidateText = conflict.candidates
        .map(
          (c) =>
            `${c.stageCm === null ? "ausente" : `${c.stageCm} cm`} (${c.qualityFlag})`,
        )
        .join(" vs. ");
      lines.push(`- ${conflict.timestampUtc}: ${candidateText}`);
    }
    lines.push("");
  }

  if (referenceUrls.length > 0) {
    lines.push("## Referências institucionais");
    for (const url of referenceUrls) {
      lines.push(`- <${url}>`);
    }
    lines.push("");
  }

  lines.push("## Limitações científicas");
  for (const item of limitations) {
    lines.push(`- ${item}`);
  }
  lines.push("");

  return {
    status: "ready",
    format,
    filename,
    mimeType,
    content: lines.join("\n"),
  };
}
