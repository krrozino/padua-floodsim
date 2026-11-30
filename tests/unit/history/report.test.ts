import assert from "node:assert/strict";
import test from "node:test";
import type { CompatibleEventComparisonResult } from "../../../lib/history/analysis.ts";
import type {
  HistoricalFloodEvent,
  ProvenanceArtifact,
} from "../../../lib/history/contract.ts";
import {
  buildCompatibleComparisonReport,
  formatCompatibleComparisonReportMarkdown,
} from "../../../lib/history/report.ts";

function makeSyntheticEvent(
  id: string,
  title: string,
  provenanceIds: readonly string[],
): HistoricalFloodEvent {
  return {
    id,
    candidateEventId: null,
    title,
    periodLabel: "Jan/2022",
    year: 2022,
    startDateIso: "2022-01-08",
    endDateIso: "2022-01-10",
    windowTimestampNote: "Janela sintética de teste.",
    classification: "documented_urban_flood",
    documentaryBasisLevel: "primary_official_act_and_report",
    classificationRationale: "Fixture sintética.",
    primaryStationId: "RHN-58790002",
    summary: "Resumo sintético não deve vazar para o relatório.",
    hydrologicalContext: "Contexto sintético.",
    urbanImpactSummary: null,
    stationObservations: [
      {
        stationId: "RHN-58790002",
        availability: "verified_telemetry",
        nativeStageUnit: "cm",
        rawPeakStageValue: 612,
        peakStageCm: 612,
        peakTimestampIso: "2022-01-09T04:00:00Z",
        peakDischargeM3s: 980,
        accumulatedRainMm: 120,
        thresholdDurations: [],
        periodAggregateNote: null,
        qualitySummary: "Sintético",
        gapsAndInconsistencies: [],
        verticalReferenceLabel: "hgeoHNOR / Imbituba",
        seriesAvailability: "blocked_local_data",
        seriesAvailabilityNote: "Sem série.",
        provenanceIds,
      },
    ],
    documentaryEvidence: [],
    keyDivergencesAndCaveats: [],
    controlPointIds: [],
  } as unknown as HistoricalFloodEvent;
}

const SYNTHETIC_ARTIFACTS: readonly ProvenanceArtifact[] = [
  {
    id: "prov-public",
    title: "Boletim Público SGB",
    institution: "SGB",
    url: "https://example.org/sgb/boletim-2022",
    sha256: null,
    sizeBytes: null,
    versionOrDate: "2022-01-10",
    informationClass: "official_reference",
    accessStatus: "verified_public",
    usageAndRedistribution: "Público",
  },
  {
    id: "prov-blocked",
    title: "Arquivo Restrito Terceiro",
    institution: "Terceiro",
    url: "https://example.org/restrito/serie.csv",
    sha256: null,
    sizeBytes: null,
    versionOrDate: "2022-01-10",
    informationClass: "observed",
    accessStatus: "blocked_local_data",
    usageAndRedistribution: "Restrito",
  },
];

const COMPATIBLE_COMPARISON: CompatibleEventComparisonResult = {
  status: "compatible",
  stationId: "RHN-58790002",
  stationLabel: "Santo Antônio de Pádua II",
  verticalReferenceLabel: "hgeoHNOR / Imbituba",
  eventAId: "HIST-SYNTH-A",
  eventBId: "HIST-SYNTH-B",
  peakACm: 612,
  peakBCm: 540,
  deltaPeakCm: -72,
  rawUnit: "cm",
  rawPeakA: 612,
  rawPeakB: 540,
  deltaRawPeak: -72,
  dischargeAM3s: 980,
  dischargeBM3s: 810,
  deltaDischargeM3s: -170,
  rainAMm: 120,
  rainBMm: 95,
  deltaRainMm: -25,
  sharedThresholdLabel: null,
  provenDurationAHours: null,
  provenDurationBHours: null,
  deltaProvenDurationHours: null,
  inferredSampleSpanAHours: null,
  inferredSampleSpanBHours: null,
  nominalSupportAHours: null,
  nominalSupportBHours: null,
  mergedWindowSpanAHours: null,
  mergedWindowSpanBHours: null,
  warnings: [],
};

test("buildCompatibleComparisonReport inclui apenas metadados, referencial, versão e URLs públicas", () => {
  const eventA = makeSyntheticEvent("HIST-SYNTH-A", "Evento Sintético A", [
    "prov-public",
    "prov-blocked",
  ]);
  const eventB = makeSyntheticEvent("HIST-SYNTH-B", "Evento Sintético B", [
    "prov-blocked",
  ]);

  const report = buildCompatibleComparisonReport(
    COMPATIBLE_COMPARISON,
    eventA,
    eventB,
    {
      catalogVersion: "2026.11.29-synth",
      provenanceArtifacts: SYNTHETIC_ARTIFACTS,
    },
  );

  assert.ok(report);
  assert.equal(report.catalogVersion, "2026.11.29-synth");
  assert.equal(report.stationId, "RHN-58790002");
  assert.equal(report.verticalReferenceLabel, "hgeoHNOR / Imbituba");
  assert.deepEqual(report.eventA.publicCanonicalUrls, [
    "https://example.org/sgb/boletim-2022",
  ]);
  assert.equal(report.eventA.referenceStatus, "available");
  assert.deepEqual(report.eventB.publicCanonicalUrls, []);
  assert.equal(report.eventB.referenceStatus, "unavailable");

  const markdown = formatCompatibleComparisonReportMarkdown(report);
  assert.match(markdown, /HIST-SYNTH-A — Evento Sintético A/);
  assert.match(markdown, /HIST-SYNTH-B — Evento Sintético B/);
  assert.match(markdown, /2026\.11\.29-synth/);
  assert.match(markdown, /https:\/\/example\.org\/sgb\/boletim-2022/);
  assert.match(markdown, /Referência pública verificável indisponível no catálogo/);
  assert.doesNotMatch(markdown, /612|980|120|restrito\/serie\.csv/);
});

test("buildCompatibleComparisonReport retorna null quando comparação está bloqueada", () => {
  const eventA = makeSyntheticEvent("HIST-SYNTH-A", "Evento Sintético A", [
    "prov-public",
  ]);
  const eventB = makeSyntheticEvent("HIST-SYNTH-B", "Evento Sintético B", [
    "prov-public",
  ]);

  const blocked = buildCompatibleComparisonReport(
    {
      status: "blocked",
      stationId: "RHN-58790002",
      reason: "Estação incompatível.",
    },
    eventA,
    eventB,
  );

  assert.equal(blocked, null);
});
