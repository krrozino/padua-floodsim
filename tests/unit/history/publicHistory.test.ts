import assert from "node:assert/strict";
import test from "node:test";
import { HISTORICAL_FLOOD_EVENTS, PROVENANCE_ARTIFACTS } from "../../../lib/history/catalog.ts";
import { projectPublicHistory } from "../../../lib/history/projectPublicHistory.ts";
import { formatPublicComparison, formatPublicEventSheet } from "../../../lib/history/publicHistoryDownload.ts";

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
});
