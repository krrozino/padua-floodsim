import assert from "node:assert/strict";
import test from "node:test";
import { ANA_POLL_MS, ANA_STATION_ID, ANA_WINDOW_MS, type AnaReading } from "../../../lib/hydro/anaContract.ts";
import {
  ageMonitoringState,
  initialMonitoringState,
  measurementAgeMinutes,
  nextPollDelay,
  updateMonitoringState,
} from "../../../lib/hydro/monitoringState.ts";

const now = Date.parse("2026-12-31T23:59:00.000Z");
const iso = (offset: number) => new Date(now + offset).toISOString();
const snapshot = {
  classification: "synthetic",
  stationId: ANA_STATION_ID,
  retrievedAt: iso(0),
  sourceOffset: "Z",
  cadenceMs: 900_000,
  rows: [
    { measuredAt: iso(-300_000), updatedAt: null, stageM: 0 },
    { measuredAt: iso(1 - ANA_WINDOW_MS), updatedAt: null, stageM: 2 },
  ],
} as const;
const fresh: AnaReading = {
  status: "fresh",
  classification: "synthetic",
  snapshot: { ...snapshot, rows: [...snapshot.rows] },
};
const initial = updateMonitoringState(initialMonitoringState, 200, fresh, now);

test("preserva zero e vence amostras individualmente mesmo na virada de ano", () => {
  assert.equal(initial.reading?.snapshot?.rows.length, 2);
  const aged = ageMonitoringState(initial, now + 60_000);
  assert.equal(aged.reading?.snapshot?.rows.length, 1);
  assert.equal(aged.reading?.snapshot?.rows[0].stageM, 0);
  assert.equal(measurementAgeMinutes(aged.reading, now + 60_000), 6);
  const stale = ageMonitoringState(aged, now + 35 * 60_000);
  assert.equal(stale.reading?.status, "stale");
  assert.equal(stale.reading?.observationState, "delayed_data");
  assert.equal(ageMonitoringState(stale, now + ANA_WINDOW_MS - 300_000).reading, null);
});

test("falhas transitórias não rejuvenescem a cópia nem substituem o instante da consulta", () => {
  for (const status of [0, 408, 429, 500, 502, 503, 504]) {
    const failed = updateMonitoringState(initial, status, null, now + 10_000);
    assert.equal(failed.problem, "unavailable");
    assert.equal(failed.reading?.status, "stale");
    assert.equal(failed.reading?.snapshot?.retrievedAt, iso(0));
    assert.equal(failed.checkedAt, iso(10_000));
    const recovered = updateMonitoringState(failed, 200, fresh, now + 100_000);
    assert.equal(recovered.problem, null);
    assert.equal(recovered.reading?.status, "fresh");
  }
});

test("não reapresenta série em bloqueio de acesso, troca de ambiente ou resposta nula", () => {
  for (const status of [401, 403, 410]) {
    const blocked = updateMonitoringState(initial, status, fresh, now);
    assert.equal(blocked.reading, null);
    assert.equal(blocked.problem, "disabled");
  }
  const unavailable = { classification: "observed", status: "unavailable", snapshot: null };
  assert.equal(updateMonitoringState(initial, 503, unavailable, now).reading, null);
  assert.equal(updateMonitoringState(initial, 200, unavailable, now).problem, "empty");
  assert.equal(updateMonitoringState(initial, 200, { ...fresh, snapshot: {} }, now).problem, "invalid");
  assert.equal(updateMonitoringState(initial, 200, fresh, now - 1).reading, null);
});

test("relógio sem fuso documentado não produz idade fictícia", () => {
  const withoutZone = updateMonitoringState(initialMonitoringState, 200, {
    ...fresh,
    snapshot: { ...snapshot, sourceOffset: "unconfirmed", rows: [
      { measuredAt: "2026-12-31T21:00:00.000", updatedAt: null, stageM: 0 },
    ] },
  }, now);
  assert.equal(withoutZone.reading?.status, "fresh");
  assert.equal(measurementAgeMinutes(withoutZone.reading, now), null);
  assert.equal(ageMonitoringState(withoutZone, now + ANA_WINDOW_MS).reading, null);
});

test("reconsulta desacelera após falhas e respeita o teto de 30 min", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 100].map(nextPollDelay),
    [1, 1, 2, 4, 6, 6].map(n => n * ANA_POLL_MS));
})
