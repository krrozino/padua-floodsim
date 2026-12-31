import assert from "node:assert/strict";
import test from "node:test";
import { HISTORICAL_FLOOD_EVENTS, PROVENANCE_ARTIFACTS } from "../../../lib/history/catalog.ts";
import { isLocalHistoricalArchiveEnabled } from "../../../lib/history/localArchiveCapability.ts";
import { projectPublicHistory } from "../../../lib/history/projectPublicHistory.ts";
import { PUBLIC_HISTORY_SNAPSHOT } from "../../../lib/history/publicHistorySnapshot.ts";
import {
  formatCivilDatePtBr,
  formatCivilDateRangePtBr,
  matchesPublicEventSearch,
  summarizePublicHistory,
  type PublicHistoryEvent,
} from "../../../lib/history/publicHistory.ts";
import {
  formatPublicComparison,
  formatPublicEventMetadataJson,
  formatPublicEventSheet,
} from "../../../lib/history/publicHistoryDownload.ts";

test("filtro público exige medição verificada e finita sem publicar o pico", () => {
  const original = HISTORICAL_FLOOD_EVENTS.find(({ id }) => id === "HIST-2022-01-08")!;
  const stationId = "INEA-213042120";
  const station = original.stationObservations.find((observation) => observation.stationId === stationId)!;
  for (const [peakStageCm, expected] of [[0, true], [null, false], [Infinity, false], [NaN, false]] as const) {
    const [event] = projectPublicHistory([{
      ...original,
      stationObservations: [{ ...station, peakStageCm, availability: "verified_telemetry" }],
    }]).events;
    assert.deepEqual(event.stations, [{ stationId, status: "reviewed", hasVerifiedMeasurement: expected }]);
  }
});

test("decreto 007/2020 exige referência verificada no endereço municipal exato", () => {
  const id = "PROV-DECRETO-007-2020";
  const original = HISTORICAL_FLOOD_EVENTS.find(({ id }) => id === "HIST-2020-01-25")!;
  const artifact = PROVENANCE_ARTIFACTS.find((item) => item.id === id)!;
  assert.equal(projectPublicHistory([original], [artifact]).events[0].references[0]?.url, artifact.url);
  for (const blocked of [
    { ...artifact, accessStatus: "blocked_direct_access" as const },
    { ...artifact, url: artifact.url + "?copy=1" },
  ]) assert.deepEqual(projectPublicHistory([original], [blocked]).events[0].references, []);
});

test("projeção e downloads omitem campos de acervo e referências fora da lista aprovada", () => {
  const original = HISTORICAL_FLOOD_EVENTS.find(({ id }) => id === "HIST-2023-01-08")!;
  const marker = "ARCHIVE_SENTINEL_TEST";
  const source = {
    ...original,
    title: marker,
    candidateEventId: marker,
    stationObservations: original.stationObservations.map((observation) => ({
      ...observation,
      peakAt: marker,
      datumContinuityNote: marker,
      verticalReferenceLabel: marker,
      coveragePct: 99.1234,
    })),
    documentaryEvidence: original.documentaryEvidence.map((doc) => ({ ...doc, summary: marker, sha256: marker })),
  };
  const artifacts = PROVENANCE_ARTIFACTS.map((artifact) =>
    artifact.id === "PROV-SGB-SAH-2023"
      ? { ...artifact, url: `https://rigeo.sgb.gov.br/${marker}.pdf` }
      : { ...artifact, sha256: marker },
  );
  const genuine = projectPublicHistory();
  assert.equal(genuine.events.length, 13);
  const history = projectPublicHistory([source], artifacts);
  const [event] = history.events;
  const comparison = genuine.events.find(({ id }) => id === "HIST-2026-02-25")!;
  const station = history.stations.find(({ id }) => id === "RHN-58790002")!;
  const sheet = formatPublicEventSheet(event, history.stations);
  const report = formatPublicComparison(event, comparison, station);
  for (const output of [JSON.stringify(history), sheet, report]) {
    assert.doesNotMatch(output, /ARCHIVE_SENTINEL|99\.1234|candidateEventId|drive\.google|\.xlsx/);
  }
  assert.match(sheet, /Decreto Municipal nº 002\/2023/);
  assert.match(sheet, /lacuna na cheia de 08\/01\/2023/);
  assert.doesNotMatch(report, /lacuna na cheia|INEA 213042120/);
  assert.equal(report, formatPublicComparison(comparison, event, station));

  const metadataJson = formatPublicEventMetadataJson(event, history.stations);
  assert.doesNotMatch(metadataJson, /ARCHIVE_SENTINEL|99\.1234|candidateEventId|drive\.google|\.xlsx/);
  const parsedMeta = JSON.parse(metadataJson);
  assert.equal(parsedMeta.provenance.crosswalkValidated, false);
  assert.ok(Array.isArray(parsedMeta.limitations) && parsedMeta.limitations.length >= 2);
});

test("indicadores dinâmicos calculam totais e período para catálogos público, sintético e vazio", () => {
  const publicSummary = summarizePublicHistory(projectPublicHistory().events);
  assert.deepEqual(publicSummary, {
    totalEvents: 13,
    urbanFloodCount: 6,
    elevatedEventCount: 7,
    startYear: "2012",
    endYear: "2026",
    periodLabel: "2012–2026",
  });

  const syntheticEvents: PublicHistoryEvent[] = [
    {
      id: "DEMO-2000-02",
      title: "Evento fictício · cheia de fevereiro",
      start: "2000-02-03",
      end: "2000-02-04",
      classification: "documented_urban_flood",
      stations: [],
      references: [],
    },
    {
      id: "DEMO-1999-12",
      title: "Evento fictício · pulso de dezembro",
      start: "1999-12-08",
      end: "1999-12-08",
      classification: "elevated_hydrological_event",
      stations: [],
      references: [],
    },
  ];
  assert.deepEqual(summarizePublicHistory(syntheticEvents), {
    totalEvents: 2,
    urbanFloodCount: 1,
    elevatedEventCount: 1,
    startYear: "1999",
    endYear: "2000",
    periodLabel: "1999–2000",
  });

  assert.deepEqual(summarizePublicHistory([]), {
    totalEvents: 0,
    urbanFloodCount: 0,
    elevatedEventCount: 0,
    startYear: null,
    endYear: null,
    periodLabel: "Indisponível",
  });
});

test("formatação de datas civis em português preserva dia exato sem deslocamento de fuso", () => {
  assert.equal(formatCivilDatePtBr("2023-01-01"), "01 de jan. de 2023");
  assert.equal(formatCivilDatePtBr("2023-01-01", "long"), "01 de janeiro de 2023");
  assert.equal(formatCivilDateRangePtBr("1999-12-08", "1999-12-08"), "08 de dez. de 1999");
  assert.equal(formatCivilDateRangePtBr("2026-03-21", "2026-03-23"), "21 a 23 de mar. de 2026");
  assert.equal(
    formatCivilDateRangePtBr("2026-02-25", "2026-03-02", "long"),
    "25 de fevereiro a 02 de março de 2026",
  );
  assert.equal(
    formatCivilDateRangePtBr("2022-12-31", "2023-01-16"),
    "31 de dez. de 2022 a 16 de jan. de 2023",
  );
});

test("busca local opera apenas sobre campos públicos e normaliza acentos", () => {
  const genuine = projectPublicHistory().events;
  const feb2026 = genuine.find(({ id }) => id === "HIST-2026-02-25")!;
  assert.equal(matchesPublicEventSearch(feb2026, "marco"), true);
  assert.equal(matchesPublicEventSearch(feb2026, "HIST-2026-02-25"), true);
  assert.equal(matchesPublicEventSearch(feb2026, "2026"), true);
  assert.equal(matchesPublicEventSearch(feb2026, "EVT-20260225-38"), false);
  assert.equal(matchesPublicEventSearch(feb2026, "412 cm"), false);
});

test("capacidade server-side de acervo local falha fechado na Vercel ou sem diretório configurado", () => {
  assert.equal(isLocalHistoricalArchiveEnabled({}), false);
  assert.equal(isLocalHistoricalArchiveEnabled({ FLOODSIM_LOCAL_HYDRO_DATA_DIR: "   " }), false);
  assert.equal(isLocalHistoricalArchiveEnabled({
    VERCEL_TARGET_ENV:"preview", FLOODSIM_LOCAL_HYDRO_DATA_DIR:"D:/local/data",
  }), false);
  assert.equal(
    isLocalHistoricalArchiveEnabled({
      VERCEL: "1",
      FLOODSIM_LOCAL_HYDRO_DATA_DIR: "D:/local/data",
    }),
    false,
  );
  assert.equal(
    isLocalHistoricalArchiveEnabled({
      VERCEL_ENV: "production",
      FLOODSIM_LOCAL_HYDRO_DATA_DIR: "D:/local/data",
    }),
    false,
  );
  assert.equal(
    isLocalHistoricalArchiveEnabled({
      FLOODSIM_LOCAL_HYDRO_DATA_DIR: "D:/local/data",
    }),
    true,
  );
});

test("snapshot público estático coincide com projectPublicHistory e omite campos restritos", () => {
  assert.deepEqual(PUBLIC_HISTORY_SNAPSHOT, projectPublicHistory());
  const serialized = JSON.stringify(PUBLIC_HISTORY_SNAPSHOT);
  for (const forbidden of [
    "peakStageCm",
    "peakTimestamp",
    "peakDischargeM3s",
    "photoAttribution",
    "candidateEventId",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `Snapshot público não deve conter ${forbidden}`);
  }
});
