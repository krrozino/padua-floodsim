import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createInitialReplayState,
  prepareHydrograph,
  seekHydrographReplay,
  sliceHydrographInterval,
  stepHydrographReplay,
  type RawHydrographPoint,
} from "../../../lib/history/hydrographCore.ts";
import { normalizeAnaSeries } from "../../../lib/hydro/anaSeries.ts";
import { ANA_UNCONFIRMED_OFFSET } from "../../../lib/hydro/anaContract.ts";

const TEST_STATION = {
  stationId: "RHN-58790002" as const,
  stationName: "Santo Antônio de Pádua II (teste)",
  nativeStageUnit: "cm" as const,
  nominalCadenceMinutes: 15,
  retrospectiveThresholds: [],
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWithSeed<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  const rand = mulberry32(seed);
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

describe("Deterministic order-independent conflict resolution in hydrographCore", () => {
  it("produces byte-identical output across forward, reversed, and shuffled permutations", () => {
    const raw: RawHydrographPoint[] = [
      { timestampUtc: "2023-01-08T10:00:00Z", stageCm: 380, rainMm: 1.2, qualityFlag: "valid" },
      // Identical duplicate -> must collapse cleanly to 1 valid point
      { timestampUtc: "2023-01-08T10:00:00Z", stageCm: 380, rainMm: 1.2, qualityFlag: "valid" },
      // Conflicting stageCm at 10:15 -> must NOT pick min, max, first, or last
      { timestampUtc: "2023-01-08T10:15:00Z", stageCm: 392, rainMm: 0.4, qualityFlag: "valid" },
      { timestampUtc: "2023-01-08T10:15:00Z", stageCm: 405, rainMm: 0.4, qualityFlag: "valid" },
      // Conflicting rainMm & qualityFlag at 10:30
      { timestampUtc: "2023-01-08T10:30:00Z", stageCm: 410, rainMm: 0.0, qualityFlag: "valid" },
      { timestampUtc: "2023-01-08T10:30:00Z", stageCm: 410, rainMm: 2.0, qualityFlag: "suspect" },
      { timestampUtc: "2023-01-08T10:45:00Z", stageCm: 418, rainMm: 0, qualityFlag: "valid" },
      { timestampUtc: "2023-01-08T11:00:00Z", stageCm: 422, rainMm: 0, qualityFlag: "adjusted" },
    ];

    const forward = prepareHydrograph(raw, TEST_STATION);
    const reversed = prepareHydrograph([...raw].reverse(), TEST_STATION);
    const shuffledA = prepareHydrograph(shuffleWithSeed(raw, 42), TEST_STATION);
    const shuffledB = prepareHydrograph(shuffleWithSeed(raw, 1337), TEST_STATION);

    const baselineJson = JSON.stringify(forward);
    assert.equal(JSON.stringify(reversed), baselineJson);
    assert.equal(JSON.stringify(shuffledA), baselineJson);
    assert.equal(JSON.stringify(shuffledB), baselineJson);

    assert.equal(forward.status, "ready");
    assert.equal(forward.points.length, 3);
    assert.deepEqual(
      forward.points.map((p) => [p.timestampUtc, p.stageCm]),
      [
        ["2023-01-08T10:00:00Z", 380],
        ["2023-01-08T10:45:00Z", 418],
        ["2023-01-08T11:00:00Z", 422],
      ],
    );
    assert.equal(forward.segments.length, 2);
    assert.equal(forward.gaps.length, 1);
    assert.equal(forward.gaps[0].startUtc, "2023-01-08T10:00:00Z");
    assert.equal(forward.gaps[0].endUtc, "2023-01-08T10:45:00Z");

    assert.equal(forward.unresolvedConflictCount, 2);
    assert.equal(forward.conflicts.length, 2);
    assert.equal(forward.conflicts[0].timestampUtc, "2023-01-08T10:15:00Z");
    assert.deepEqual(forward.conflicts[0].candidates, [
      { stageCm: 392, rainMm: 0.4, qualityFlag: "valid" },
      { stageCm: 405, rainMm: 0.4, qualityFlag: "valid" },
    ]);
    assert.equal(forward.conflicts[1].timestampUtc, "2023-01-08T10:30:00Z");
    assert.deepEqual(forward.conflicts[1].candidates, [
      { stageCm: 410, rainMm: 0, qualityFlag: "valid" },
      { stageCm: 410, rainMm: 2, qualityFlag: "suspect" },
    ]);
  });

  it("breaks contiguous line segments even when nominal cadence > conflict gap", () => {
    const hourlyStation = { ...TEST_STATION, nominalCadenceMinutes: 60 };
    const prepared = prepareHydrograph(
      [
        { timestampUtc: "2023-01-08T10:00:00Z", stageCm: 300 },
        { timestampUtc: "2023-01-08T10:30:00Z", stageCm: 305 },
        { timestampUtc: "2023-01-08T10:30:00Z", stageCm: 325 },
        { timestampUtc: "2023-01-08T11:00:00Z", stageCm: 310 },
      ],
      hourlyStation,
    );
    assert.equal(prepared.status, "ready");
    assert.equal(prepared.segments.length, 2);
    assert.equal(prepared.gaps.length, 1);
    assert.equal(prepared.unresolvedConflictCount, 1);
  });

  it("slices conflicts to selected interval and recomputes unresolvedConflictCount", () => {
    const prepared = prepareHydrograph(
      [
        { timestampUtc: "2023-01-08T10:00:00Z", stageCm: 300 },
        { timestampUtc: "2023-01-08T10:15:00Z", stageCm: 310 },
        { timestampUtc: "2023-01-08T10:15:00Z", stageCm: 330 },
        { timestampUtc: "2023-01-08T10:30:00Z", stageCm: 315 },
        { timestampUtc: "2023-01-08T10:45:00Z", stageCm: 320 },
      ],
      TEST_STATION,
    );
    assert.equal(prepared.status, "ready");

    const withConflict = sliceHydrographInterval(
      prepared,
      Date.parse("2023-01-08T10:00:00Z"),
      Date.parse("2023-01-08T10:30:00Z"),
    );
    assert.equal(withConflict.status, "ready");
    assert.equal(withConflict.unresolvedConflictCount, 1);
    assert.equal(withConflict.conflicts.length, 1);
    assert.equal(withConflict.segments.length, 2);

    const withoutConflict = sliceHydrographInterval(
      prepared,
      Date.parse("2023-01-08T10:30:00Z"),
      Date.parse("2023-01-08T10:45:00Z"),
    );
    assert.equal(withoutConflict.status, "ready");
    assert.equal(withoutConflict.unresolvedConflictCount, 0);
    assert.equal(withoutConflict.conflicts.length, 0);
    assert.equal(withoutConflict.segments.length, 1);
  });

  it("reports isInsideGap, activePoint: null, activeGap, and activeConflict when seeking onto a conflict gap slot", () => {
    const prepared = prepareHydrograph(
      [
        { timestampUtc: "2023-01-08T10:00:00Z", stageCm: 300 },
        { timestampUtc: "2023-01-08T10:15:00Z", stageCm: 312 },
        { timestampUtc: "2023-01-08T10:15:00Z", stageCm: 328 },
        { timestampUtc: "2023-01-08T10:30:00Z", stageCm: 318 },
      ],
      TEST_STATION,
    );
    assert.equal(prepared.status, "ready");

    let replay = { ...createInitialReplayState(prepared), isPlaying: true };
    assert.equal(replay.activeConflict, null);
    assert.equal(replay.activePoint?.stageCm, 300);

    replay = stepHydrographReplay(prepared, replay);
    assert.equal(replay.isInsideGap, true);
    assert.equal(replay.activePoint, null);
    assert.ok(replay.activeGap);
    assert.equal(replay.activeGap.startUtc, "2023-01-08T10:00:00Z");
    assert.equal(replay.activeGap.endUtc, "2023-01-08T10:30:00Z");
    assert.ok(replay.activeConflict);
    assert.equal(replay.activeConflict.timestampUtc, "2023-01-08T10:15:00Z");
    assert.equal(replay.activeConflict.candidates.length, 2);

    const soughtDirect = seekHydrographReplay(
      prepared,
      replay,
      Date.parse("2023-01-08T10:15:00Z"),
    );
    assert.equal(soughtDirect.isInsideGap, true);
    assert.equal(soughtDirect.activePoint, null);
    assert.equal(soughtDirect.activeConflict?.timestampUtc, "2023-01-08T10:15:00Z");

    const pastGap = stepHydrographReplay(prepared, replay);
    assert.equal(pastGap.isInsideGap, false);
    assert.equal(pastGap.activeConflict, null);
    assert.equal(pastGap.activeGap, null);
    assert.equal(pastGap.activePoint?.stageCm, 318);
  });

  it("surfaces conflicts and unresolvedConflictCount even when < 2 non-conflicting valid points remain", () => {
    const result = prepareHydrograph(
      [
        { timestampUtc: "2023-01-08T10:00:00Z", stageCm: 300 },
        { timestampUtc: "2023-01-08T10:15:00Z", stageCm: 310 },
        { timestampUtc: "2023-01-08T10:15:00Z", stageCm: 340 },
      ],
      TEST_STATION,
    );
    assert.equal(result.status, "unavailable");
    assert.equal(result.reasonCode, "insufficient_points_no_fabrication");
    assert.equal(result.unresolvedConflictCount, 1);
    assert.equal(result.conflicts.length, 1);
    assert.equal(result.conflicts[0].timestampUtc, "2023-01-08T10:15:00Z");
    assert.deepEqual(result.conflicts[0].candidates, [
      { stageCm: 310, rainMm: null, qualityFlag: "valid" },
      { stageCm: 340, rainMm: null, qualityFlag: "valid" },
    ]);
  });
});

describe("Deterministic order-independent conflict resolution and Detalhada/historical support in normalizeAnaSeries", () => {
  const BASE = new Date("2026-06-01T15:35:00.000Z");

  it("is permutation-invariant across forward, reversed, and shuffled ANA payloads", () => {
    const items = [
      {
        codigoestacao: "58790002",
        Data_Hora_Medicao: "2026-06-01 12:00:00.0",
        Data_Atualizacao: "2026-06-01 12:05:00.0",
        Cota_Adotada: "500",
        Cota_Adotada_Status: "0",
      },
      {
        codigoestacao: "58790002",
        Data_Hora_Medicao: "2026-06-01 12:00:00.0",
        Data_Atualizacao: "2026-06-01 12:05:00.0",
        Cota_Adotada: "501",
        Cota_Adotada_Status: "0",
      },
      {
        codigoestacao: "58790002",
        Data_Hora_Medicao: "2026-06-01 12:00:00.0",
        Data_Atualizacao: null,
        Cota_Adotada: "490",
        Cota_Adotada_Status: "0",
      },
      {
        codigoestacao: "58790002",
        Data_Hora_Medicao: "2026-06-01 12:15:00.0",
        Data_Atualizacao: "2026-06-01 12:16:00.0",
        Cota_Adotada: "240",
        Cota_Adotada_Status: "0",
      },
      {
        codigoestacao: "58790002",
        Data_Hora_Medicao: "2026-06-01 12:15:00.0",
        Data_Atualizacao: "2026-06-01 12:20:00.0",
        Cota_Adotada: "255",
        Cota_Adotada_Status: "0",
      },
      {
        codigoestacao: "58790002",
        Data_Hora_Medicao: "2026-06-01 12:30:00.0",
        Data_Atualizacao: null,
        Cota_Adotada: "0.00",
        Cota_Adotada_Status: "0",
      },
    ];

    const forward = normalizeAnaSeries(
      { status: "OK", code: 200, items },
      BASE,
      "Z",
      "observed",
    );
    const reversed = normalizeAnaSeries(
      { status: "OK", code: 200, items: [...items].reverse() },
      BASE,
      "Z",
      "observed",
    );
    const shuffled = normalizeAnaSeries(
      { status: "OK", code: 200, items: shuffleWithSeed(items, 99) },
      BASE,
      "Z",
      "observed",
    );

    // Acquisition order is a property of the input, not the resolved series.
    assert.equal(forward.quality?.outOfOrder, false);
    assert.equal(reversed.quality?.outOfOrder, false);
    assert.equal(shuffled.quality?.outOfOrder, true);
    const expectedJson = JSON.stringify(forward);
    assert.equal(JSON.stringify(reversed), expectedJson);
    assert.equal(JSON.stringify({
      ...shuffled, quality: { ...shuffled.quality, outOfOrder: false },
    }), expectedJson);

    assert.equal(forward.rows.length, 3);
    // 12:30 (0 m), 12:15 (2.55 m winning revision), 12:00 (null due to conflict)
    assert.deepEqual(
      forward.rows.map((r) => [r.stageM, r.conflict]),
      [
        [0, false],
        [2.55, false],
        [null, true],
      ],
    );
    assert.equal(forward.conflicts?.length, 1);
    assert.equal(forward.conflicts?.[0].measuredAt, "2026-06-01T12:00:00.000Z");
    assert.deepEqual(forward.conflicts?.[0].candidates, [
      {
        updatedAt: "2026-06-01T12:05:00.000Z",
        stageM: 5,
        rawStageCm: 500,
        qcStatus: "0",
      },
      {
        updatedAt: "2026-06-01T12:05:00.000Z",
        stageM: 5.01,
        rawStageCm: 501,
        qcStatus: "0",
      },
    ]);
  });

  it("supports endpointKind: 'detalhada', custom stationId, windowMs: null for 2023-01-08, Data_Publicacao, and fails closed on unmapped schema", () => {
    const payload = {
      status: "OK",
      code: 200,
      items: [
        {
          codigoestacao: "58788600",
          Data_Hora_Medicao: "2023-01-08 10:00:00.0",
          Data_Atualizacao: "2023-01-08 10:05:00.0",
          Data_Publicacao: "2023-01-08 10:10:00.0",
          Cota_Sensor: "428.0",
          Cota_Status: "0",
          Chuva_Adotada: "0.0",
          Chuva_Adotada_Status: "0",
          Chuva_Janela_Minutos: 15,
          Chuva_Cobertura_Conhecida: true,
        },
      ],
    };

    const snapshot = normalizeAnaSeries(
      payload,
      BASE,
      ANA_UNCONFIRMED_OFFSET,
      "observed",
      {
        stationId: "58788600",
        endpointKind: "detalhada",
        windowMs: null,
      },
    );
    assert.equal(snapshot.stationId, "58788600");
    assert.equal(snapshot.endpointKind, "detalhada");
    assert.equal(snapshot.publishedAt, "2023-01-08T10:10:00.000");
    assert.equal(snapshot.rows.length, 1);
    assert.equal(snapshot.rows[0].stageM, 4.28);
    assert.equal(snapshot.rows[0].rawStageCm, 428);
    assert.equal(snapshot.rows[0].unitOriginal, "cm");
    assert.equal(snapshot.rows[0].qcStatus, "0");
    assert.equal(snapshot.rows[0].publishedAt, "2023-01-08T10:10:00.000");
    assert.equal(snapshot.rainfall?.rainMm, 0);
    assert.equal(snapshot.rainfall?.coverageKnown, true);

    assert.throws(
      () =>
        normalizeAnaSeries(
          {
            status: "OK",
            code: 200,
            items: [
              {
                codigoestacao: "58790002",
                Data_Hora_Medicao: "2026-06-01 12:00:00.0",
                Campo_Desconhecido: "123",
              },
            ],
          },
          BASE,
          "-03:00",
          "observed",
          { endpointKind: "detalhada" },
        ),
      /detailed contract invalid/,
    );
  });

  it("rejects conflicting_rainfall even when paired with a numeric rainMm value", () => {
    const payload = {
      status: "OK",
      code: 200,
      items: [
        {
          codigoestacao: "58790002",
          Data_Hora_Medicao: "2026-06-01 12:00:00.0",
          Data_Atualizacao: "2026-06-01 12:05:00.0",
          Cota_Sensor: "150",
          Cota_Status: "0",
          Chuva_Adotada: "18.4",
          Chuva_Adotada_Status: "0",
          Chuva_Janela_Minutos: 60,
          Chuva_Cobertura_Conhecida: true,
          Chuva_Qualidade: "conflicting_rainfall",
        },
      ],
    };

    const snapshot = normalizeAnaSeries(payload, BASE, "-03:00", "observed", {
      endpointKind: "detalhada",
    });
    assert.equal(snapshot.rainfall?.rainMm, null);
    assert.ok(snapshot.rainfall?.qualityFlags?.includes("conflicting_rainfall"));
  });
});
