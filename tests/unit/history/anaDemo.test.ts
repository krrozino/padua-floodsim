import assert from "node:assert/strict";
import test from "node:test";
import { readAnaDemoHydrograph } from "../../../lib/history/anaDemo.ts";

const sample = {
  schemaVersion: 1,
  classification: "synthetic_fixture",
  stationId: "RHN-58790002",
  unit: "cm",
  gaugeReference: "synthetic:RHN-58790002-fixture",
  cadenceMinutes: 15,
  points: [
    { timestampUtc: "2026-01-01T03:00:00Z", stageCm: 0, qualityFlag: "valid" },
    { timestampUtc: "2026-01-01T03:15:00Z", stageCm: null, qualityFlag: "missing" },
    { timestampUtc: "2026-01-01T04:00:00Z", stageCm: 42, qualityFlag: "suspect" },
  ],
};

test("replays imported synthetic points without interpolation or official thresholds", () => {
  const result = readAnaDemoHydrograph(JSON.stringify(sample));
  assert.equal(result.status, "ready");
  assert.equal(result.minPoint.stageCm, 0);
  assert.equal(result.maxPoint.qualityFlag, "suspect");
  assert.equal(result.gaps.length, 1);
  assert.equal(result.gaps[0].durationMinutes, 60);
  assert.equal(result.retrospectiveThresholds.length, 0);
});

test("rejects observed input, excessive windows, duplicate timestamps and bad quality flags", () => {
  const inputs = [
    { ...sample, classification: "observed" },
    { ...sample, points: [sample.points[0], sample.points[0]] },
    { ...sample, points: [sample.points[0], { ...sample.points[2], timestampUtc: "2026-01-02T04:00:00Z" }] },
    { ...sample, points: [sample.points[0], { ...sample.points[2], qualityFlag: "missing" }] },
  ];
  for (const input of inputs) {
    assert.throws(() => readAnaDemoHydrograph(JSON.stringify(input)));
  }
});
