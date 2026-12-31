import assert from "node:assert/strict";
import test from "node:test";
import { readAnaDemoHydrograph } from "../../../lib/history/anaDemo.ts";
import { createAnaSyntheticSnapshot } from "../../../lib/hydro/anaSynthetic.ts";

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

test("replays a collected synthetic snapshot and refuses the observed classification", () => {
  const snapshot = createAnaSyntheticSnapshot(new Date("2026-01-01T03:00:00Z"));
  const replay = readAnaDemoHydrograph(JSON.stringify(snapshot));
  assert.equal(replay.status, "ready");
  assert.equal(replay.minPoint.stageCm, 0);
  assert.equal(replay.gaps.length, 1);
  assert.equal(replay.retrospectiveThresholds.length, 0);
  assert.throws(() => readAnaDemoHydrograph(JSON.stringify({ ...snapshot, classification: "observed" })));
});

test("keeps conflicts and non-approved status codes out of usable synthetic replay samples", () => {
  const snapshot = createAnaSyntheticSnapshot(new Date("2026-01-01T03:00:00Z"));
  const [latest, previous] = snapshot.rows;
  latest.conflict = true;
  snapshot.conflicts = [{ measuredAt: latest.measuredAt, candidates: [
    { updatedAt: latest.updatedAt, stageM: 2 },
    { updatedAt: latest.updatedAt, stageM: 3 },
  ] }];
  previous.qcStatus = "1";
  const replay = readAnaDemoHydrograph(JSON.stringify(snapshot));
  assert.equal(replay.status, "ready");
  assert.equal(replay.conflicts.length, 1);
  assert.deepEqual(replay.conflicts[0].candidates.map(c => c.stageCm), [200,300]);
  assert.equal(replay.points.some(pt => pt.epochMs === Date.parse(latest.measuredAt)), false);
  assert.equal(replay.points.find(pt => pt.epochMs === Date.parse(previous.measuredAt))?.qualityFlag, "suspect");
});
