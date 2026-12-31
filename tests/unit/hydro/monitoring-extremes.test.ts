import assert from "node:assert/strict";
import test from "node:test";
import {
  ANA_STATION_ID, isAnaReading, isAnaSnapshot, isSyntheticArchiveReading, type AnaSnapshot, type AnaStage,
} from "../../../lib/hydro/anaContract.ts";
import { computeLiveMetrics } from "../../../lib/hydro/liveMetrics.ts";
import { buildRioAgoraChartModel, filterRowsByRange } from "../../../lib/hydro/windowMetrics.ts";

const end = Date.parse("2027-01-01T00:00:00Z");
const iso = (minutes: number) => new Date(end - minutes * 60_000).toISOString();
const point = (minutes: number, stageM: number | null): AnaStage =>
  ({ measuredAt: iso(minutes), stageM, updatedAt: null });
const series = (rows: AnaStage[]): AnaSnapshot => ({
  classification: "synthetic", stationId: ANA_STATION_ID, sourceOffset: "Z", retrievedAt: iso(0), rows,
});

test("variações extremas usam pares exatos em cm, inclusive zero e mudança de ano", () => {
  for (const sign of [1, -1]) {
    const rows = Array.from({ length: 97 }, (_, i) => point(i * 15, sign === 1 ? 96 - i : i));
    const m = computeLiveMetrics(series(rows));
    assert.deepEqual(m.deltasCm, {
      "15m": 100 * sign, "1h": 400 * sign, "3h": 1200 * sign,
      "6h": 2400 * sign, "12h": 4800 * sign, "24h": 9600 * sign,
    });
    assert.equal(m.direction, sign === 1 ? "rising" : "falling");
    assert.equal(m.rateCmPerHour, 400 * sign);
    assert.equal(m.coveragePercent, 100);
    assert.equal(m.valid, 96);
    assert.equal(computeLiveMetrics(series(rows.slice(0, 96))).deltasCm["24h"], null);
  }
});

test("janela de 6h separa a referência de variação das amostras de cobertura e de pico", () => {
  const rows = Array.from({ length: 25 }, (_, i) => point(5 + i * 15, i));
  const m = computeLiveMetrics(series(rows), 6);
  assert.equal(m.valid, 24);
  assert.equal(m.maxM, 23);
  assert.equal(m.deltasCm["6h"], -2400);
  assert.equal(m.deltasCm["12h"], null);
  const exact = [point(0, 0), point(360, 99)];
  assert.deepEqual(filterRowsByRange(exact, "6h", iso(0), false), exact.slice(0, 1));
  assert.equal(computeLiveMetrics(series(exact), 6).deltasCm["6h"], -9900);
});

test("uma posição ausente não é interpolada na grade de 15 min", () => {
  const rows = [0, 15, 45, 60].map((m, i) => point(m, i));
  const model = buildRioAgoraChartModel(rows, { unconfirmedClock: false, cadenceMs: 900_000 });
  assert.equal(model.segments.length, 2);
  assert.equal(model.gaps[0].reason, "cadence_gap");
  assert.equal(computeLiveMetrics(series(rows)).direction, "indeterminate");
});

test("fuso desconhecido e grade sintética irregular não fabricam cobertura", () => {
  const unknown = computeLiveMetrics({
    ...series([point(0, 0)]), sourceOffset: "unconfirmed",
    rows: [{...point(0, 0), measuredAt: iso(0).slice(0, -1)}],
  });
  assert.equal(unknown.coveragePercent, null);
  assert.ok(unknown.flags.includes("clock_unknown"));
  assert.equal(computeLiveMetrics(series([point(2, 0), point(9, 0)])).coveragePercent, null);
});

test("distingue estabilidade com variação pequena de sinal constante e conflito", () => {
  const rows = Array.from({length: 9}, (_, i) => point(15 * i, 2));
  const flat = computeLiveMetrics(series(rows));
  assert.ok(flat.flags.includes("possible_stuck_signal"));
  assert.equal(flat.direction, "indeterminate");
  assert.equal(flat.rateCmPerHour, null);
  rows[0] = point(0, 2.005);
  const stable = computeLiveMetrics(series(rows));
  assert.equal(stable.direction, "stable");
  assert.equal(stable.deltasCm["1h"], 0.5);
  rows[1] = {...point(15, 100), conflict: true};
  rows[2] = point(30, null);
  const conflict = computeLiveMetrics(series(rows));
  assert.equal(conflict.valid, 7);
  assert.equal(conflict.maxM, 2.005);
  assert.equal(conflict.deltasCm["15m"], null);
  assert.equal(conflict.direction, "indeterminate");
  assert.equal(conflict.conflicts, 1);
  assert.ok(conflict.flags.includes("missing"));
});

test("arquivos sintéticos de vários dias não ampliam a janela operacional", () => {
  const day = 24 * 60;
  const archive = {
    classification: "synthetic", status: "fresh", timezoneConfirmed: true, crosswalkValidated: false,
    availableRanges: ["7d", "30d", "custom"],
    snapshot: series(Array.from({length: 672}, (_, i) => point(i * 15 + 5, i / 100))),
  };
  assert.equal(isAnaReading(archive), false);
  assert.equal(isAnaSnapshot(archive.snapshot), false);
  assert.equal(isSyntheticArchiveReading(archive, "7d", end), true);
  const oldest = series([point(8 * day, 0)]);
  const delayed = {...archive, snapshot: oldest};
  assert.equal(isSyntheticArchiveReading(delayed, "7d", end), false);
  assert.equal(isSyntheticArchiveReading(delayed, "30d", end), true);
  assert.equal(isSyntheticArchiveReading(delayed, "custom", end, iso(9 * day), iso(7 * day)), true);
  assert.equal(isSyntheticArchiveReading(delayed, "custom", end, iso(9 * day), iso(8 * day + 1)), false);
  assert.equal(isSyntheticArchiveReading(delayed, "custom", end, iso(8 * day - 1), iso(7 * day)), false);
  assert.equal(isSyntheticArchiveReading(delayed, "custom", end, iso(31 * day), iso(0)), false);
  assert.equal(isSyntheticArchiveReading(delayed, "custom", end, iso(9 * day)), false);
  assert.equal(isSyntheticArchiveReading({...delayed, availableRanges: ["24h"]}, "30d", end), false);
  assert.equal(isSyntheticArchiveReading({
    ...delayed, classification: "observed", snapshot: {...oldest, classification: "observed"},
  }, "30d", end), false);
  assert.equal(isSyntheticArchiveReading({
    ...delayed, snapshot: series(Array.from({length: 4001}, (_, i) => point(i, 0))),
  }, "30d", end), false);
});
