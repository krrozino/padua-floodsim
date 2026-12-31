import assert from "node:assert/strict";
import test from "node:test";
import { displayHistoricalInstant } from "../../../lib/history/normalize.ts";
import {
  partitionHydrographByQuality, prepareHydrograph, prepareSyntheticAnaHydrograph, summarizeHydrograph,
  summarizeRetrospectiveThresholds, type RawHydrographPoint,
} from "../../../lib/history/hydrographCore.ts";
import {
  historyQuery, historyQueryPath, isRequestedLocalReplay, localStationsForEvent, summarizeHistorySelection,
} from "../../../lib/history/historicalSeries.ts";
import { isLocalHistoryRequest } from "../../../lib/history/localArchiveCapability.ts";
import { exportHydrographSeries, type ExportProvenanceInput } from "../../../lib/history/exportFormats.ts";
import { recordedYearMismatches, summarizePrivateIneaDay } from "../../../lib/history/privateIneaArchive.ts";
import { ANA_ATTRIBUTION, ANA_STATION_NAME } from "../../../lib/hydro/anaContract.ts";
import { ANA_ARCHIVE_VERSION } from "../../../lib/hydro/anaArchive.ts";
import { isHydroSeries, type HydroSeries } from "../../../lib/hydro/seriesContract.ts";

const station = {
  stationId: "RHN-58790002" as const, stationName: "Estação fictícia",
  nativeStageUnit: "cm" as const, nominalCadenceMinutes: 15,
  retrospectiveThresholds: [
    {id: "r", stationId: "RHN-58790002" as const, label: "Limiar de teste", stageCm: 10,
      nativeDisplayLabel: "10 cm", referenceDate: "2000", source: "Fixture"},
  ],
};
const base = Date.parse("2000-01-01T00:00:00Z");
const at = (minute: number) => new Date(base + minute * 60_000).toISOString();
const point = (minute: number, stageCm: number, flags: Partial<RawHydrographPoint> = {}) =>
  ({ timestampUtc: at(minute), stageCm, ...flags });

test("replay uses the historical São Paulo offset only after normalization and still offers UTC", () => {
  assert.match(displayHistoricalInstant(Date.parse("2012-01-02T02:00:00Z")), /02\/01\/2012.*00:00:00/);
  assert.match(displayHistoricalInstant(Date.parse("2026-01-02T02:00:00Z")), /01\/01\/2026.*23:00:00/);
  assert.equal(displayHistoricalInstant(base, true), "2000-01-01T00:00:00Z");
});

test("duration brackets crossing times, ignores other gauges and marks censored edges", () => {
  const graph = prepareHydrograph([point(0,11), point(15,12), point(30,10), point(45,12), point(60,11)], {
    ...station, retrospectiveThresholds: [
      ...station.retrospectiveThresholds, {...station.retrospectiveThresholds[0], stationId: "INEA-213042120"},
    ],
  });
  assert.equal(graph.status, "ready");
  const summaries = summarizeRetrospectiveThresholds(graph);
  assert.equal(summaries.length, 1);
  const [s] = summaries;
  assert.equal(s.aboveMs, 30 * 60_000);
  assert.equal(s.coveredMs, s.aboveMs);
  assert.equal(s.startsAbove && s.endsAbove, true);
  assert.equal(s.firstCrossing?.direction, "down");
  assert.equal(s.lastCrossing?.direction, "up");
  assert.equal(s.firstCrossing?.fromUtc, "2000-01-01T00:15:00Z");
  assert.equal(s.operationalStatus, "unconfirmed");
});

test("pair coverage, peak and rates exclude suspect points, conflicts and gaps without discarding genuine zero", () => {
  const graph = prepareHydrograph([
    point(0,0), point(16,8), point(30,999,{qualityFlag:"suspect"}), point(45,1),
    point(60,33,{unresolved:true}), point(75,22), point(90,21), point(240,4),
  ], station);
  assert.equal(graph.status, "ready");
  assert.equal(graph.unresolvedConflictCount, 1);
  const metrics = summarizeHydrograph(graph);
  assert.equal(metrics.peak?.stageCm, 22);
  assert.equal(metrics.minimum?.stageCm, 0);
  assert.equal(metrics.coverageFraction, 31 / 240);
  assert.equal(metrics.riseCmH, 30);
  assert.equal(metrics.fallCmH, -4);
  assert.equal(metrics.timeToPeakMs, 75 * 60_000);
  assert.equal(graph.points.some((p) => p.stageCm === 999), true);
  const display = partitionHydrographByQuality(graph);
  assert.deepEqual(display.suspect.map(p => p.stageCm), [999]);
  assert.deepEqual(display.runs.map(run => run.map(p => p.stageCm)), [[0,8],[1],[22,21],[4]]);
});

test("rain is not summed without complete, documented increments and reported flow stays distinct", () => {
  const points = [point(0,1,{rainMm:0,dischargeM3s:0}), point(15,1,{rainMm:3})];
  const graph = prepareHydrograph(points, station);
  assert.equal(graph.status, "ready");
  assert.equal(graph.points[0].dischargeM3s, 0);
  assert.equal(graph.points[1].dischargeM3s, null);
  assert.equal(graph.totalRainMm, null);
  for (const [minutes, total] of [[15,3],[30,null]] as const) {
    const result = prepareHydrograph(points, {...station, rainfallIncrementMinutes: minutes});
    assert.equal(result.status, "ready");
    assert.equal(result.totalRainMm, total);
  }
});

test("bounded history queries convert inclusive UTC dates into a half-open interval", () => {
  const q = historyQuery("1999-12-31", "2000-01-01", "hour");
  assert.deepEqual(q, { from:"1999-12-31T00:00:00.000Z", to:"2000-01-02T00:00:00.000Z", resolution:"hour" });
  assert.match(historyQueryPath(q!), /provider=ana&station=58790002&variable=stage/);
  assert.equal(historyQuery("2023-02-29", "2023-03-01", "day"), null);
  assert.equal(historyQuery("2024-02-29", "2024-02-28", "day"), null);
  assert.equal(historyQuery("2024-01-01", "2024-02-01", "day"), null);
  assert.ok(historyQuery("2024-01-01", "2024-01-31", "day"));
});

test("derived slots preserve missing periods and reject mixed origins, overlaps and mismatched windows", () => {
  const q = historyQuery("2000-01-01", "2000-01-01", "hour")!;
  const series: HydroSeries = {
    ...q, status:"available", stationName: ANA_STATION_NAME, stationId:"58790002", attribution: ANA_ATTRIBUTION,
    classification:"derived", sourceClassification:"synthetic", canExport:false, message:"",
    summaries: [0,120].map((offset) => ({
      stationId:"58790002", resolution:"hour", classification:"derived", sourceClassification:"synthetic",
      startUtc:at(offset), endUtc:at(offset + 60), firstAt:at(offset), lastAt:at(offset), peakAt:at(offset),
      firstM:0, lastM:0, minM:0, maxM:0, valid:1, count:1, conflicts:0,
      version: ANA_ARCHIVE_VERSION, coverage:null, maxGapMs:null,
    })),
  };
  assert.ok(isHydroSeries(series));
  const selection = summarizeHistorySelection(series, q)!;
  assert.equal(selection.slots.length, 24);
  assert.equal(selection.slots[1].summary, null);
  assert.equal(selection.represented, 2);
  assert.equal(selection.peak?.peakAt, at(0));
  assert.equal(summarizeHistorySelection({...series, sourceClassification:"observed"}, q), null);
  assert.equal(summarizeHistorySelection({...series, summaries:[...series.summaries,series.summaries[0]]}, q), null);
  assert.equal(summarizeHistorySelection(series,{...q, resolution:"day"}), null);
});

test("the local archive requires matching loopback and same-origin context", () => {
  const safe = { host:"127.0.0.1:3000", "sec-fetch-site":"same-origin", "x-forwarded-for":"127.0.0.1", "x-floodsim-private":"local-series" };
  assert.equal(isLocalHistoryRequest(new Headers(safe)), true);
  const rejected: Record<string, string>[] = [{host:"example.org"}, {origin:"http://example.org"}, {"x-forwarded-for":"10.0.0.1"},
      {"sec-fetch-site":"cross-site"}, {"x-forwarded-host":"other.invalid"}, {"x-floodsim-private":""}];
  for (const override of rejected) {
    assert.equal(isLocalHistoryRequest(new Headers({...safe,...override})), false);
  }
});

test("the event and station in a local replay must be the requested pair, independently of export permission", () => {
  const available = localStationsForEvent({
    id:"a", title:"A", start:"2000-01-01", end:"2000-01-02", classification:"elevated_hydrological_event",
    references:[], stations:[
      {stationId:station.stationId,status:"reviewed",hasVerifiedMeasurement:true},
      {stationId:"INEA-213042120",status:"reviewed",hasVerifiedMeasurement:true},
      {stationId:"RHN-58788600",status:"flatline",hasVerifiedMeasurement:false},
      {stationId:"RHN-58770000",status:"reviewed",hasVerifiedMeasurement:true},
    ],
  });
  assert.equal(available.length, 1);
  const local = { status:"ready", stationId:station.stationId, eventId:"a", classification:"processed",
    crosswalkValidated:false, datumContinuityVerified:false, sourceSha256:"0".repeat(64), canExport:false,
    hydrograph:prepareHydrograph([point(0,10),point(15,12)], station) };
  assert.equal(isRequestedLocalReplay(local,"a",station.stationId), true);
  assert.equal(isRequestedLocalReplay({...local,hydrograph:{...local.hydrograph,points:[null,null]}},"a",station.stationId), false);
  assert.equal(isRequestedLocalReplay({...local,hydrograph:{...local.hydrograph,nativeStageUnit:"m"}},"a",station.stationId),false);
  assert.equal(isRequestedLocalReplay(local,"b",station.stationId), false);
  assert.equal(isRequestedLocalReplay({...local,canExport:true},"a",station.stationId), false);
  assert.equal(isRequestedLocalReplay(local,"a","INEA-213042120"), false);
});

test("synthetic replay exports include method and coverage, unknown or inconsistent rights fail closed", () => {
  const graph = prepareSyntheticAnaHydrograph([point(0,0), point(15,3)]);
  const provenance: ExportProvenanceInput = {
    datasetId:"test", title:"Teste", stationId:station.stationId, stationName:station.stationName,
    unit:"cm", classification:"synthetic", authorizationStatus:"synthetic", timezone:"UTC",
    sourceOffset:"UTC", source:"Fixture", crosswalkValidated:false,
  };
  for (const format of ["metadata","csv","json","markdown"] as const) {
    const unmarked = prepareHydrograph([point(0,0), point(15,3)], station);
    assert.equal(exportHydrographSeries(unmarked,provenance,format).status,"blocked");
    assert.equal(exportHydrographSeries(graph,{...provenance,unit:"m"},format).status,"blocked");
    const result = exportHydrographSeries(graph, provenance, format);
    assert.equal(result.status, "ready");
    assert.match(result.content,/hydrograph-pairs-v1/);
    assert.match(result.content,/2000-01-01/);
    assert.equal(exportHydrographSeries(graph,{...provenance, stationId:"OTHER"},format).status,"blocked");
    assert.equal(exportHydrographSeries(graph,{...provenance, classification:"processed",authorizationStatus:"authorized"},format).status,"blocked");
    assert.equal(exportHydrographSeries(graph,{...provenance, classification:"derived"},format).status,"blocked");
  }
});

test("private INEA summaries do not let conflicts or unverified readings become peaks", () => {
  const baseRow = {
    time:at(0), raw:0, corrected:null, quality:null, origin:null, conflict:0, clockRule:"utc_archive",
    verificationState:"verified" as const,
  };
  const result = summarizePrivateIneaDay([
    baseRow, {...baseRow,time:at(15),raw:222,conflict:1},
    {...baseRow,time:at(30),raw:999,verificationState:"unverified"},
    {...baseRow,time:at(45),raw:999,quality:"suspeito"},
  ]);
  assert.equal(result.conflictRows, 1);
  assert.equal(result.verifiedRows, 1);
  assert.equal(result.unverifiedRows, 3);
  assert.equal(result.maxStageCm, 0);
});

test("the private clock audit uses sheet evidence and does not invent zero for an unknown count", () => {
  assert.equal(recordedYearMismatches('{"2000":{"year_mismatch":2},"2001":{"year_mismatch":1}}'),3);
  assert.equal(recordedYearMismatches('{"2000":{"year_mismatch":0}}'),0);
  for (const missing of [undefined, "{}", "[]", "invalid", '{"2000":{}}', '{"2000":{"year_mismatch":-1}}']) {
    assert.equal(recordedYearMismatches(missing), null);
  }
});
