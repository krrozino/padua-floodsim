import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ANA_STATION_ID,
  ANA_UNCONFIRMED_OFFSET,
  isAnaReading,
  isAnaSnapshot,
  type AnaReading,
  type AnaSnapshot,
} from "../../../lib/hydro/anaContract.ts";
import {
  validateHydroMonitoringResponse,
  type HydroMonitoringResponse,
} from "../../../lib/hydro/contract.ts";
import {
  STATION_REGISTRY,
  findStationEntry,
  getActiveStationIds,
  getInactiveStationIds,
  isStationEnabled,
  resolveCanonicalStationId,
} from "../../../lib/hydro/stationRegistry.ts";
import {
  OBSERVATION_STATES,
  computeExactRateCmPerHour,
  computeMeasurementAgeMs,
  deriveObservationConditionStates,
  deriveObservationState,
  deriveTimezoneConditionState,
  formatMeasuredTimestamp,
  isObservationState,
  toLegacyAnaStatus,
  toLegacyHydroStatus,
  validateRainfallRecord,
  type TemporalTimestamps,
} from "../../../lib/hydro/temporalContract.ts";

describe("Temporal contract and 7-state ObservationState", () => {
  it("maps all 7 ObservationState values cleanly and preserves legacy compatibility", () => {
    assert.equal(OBSERVATION_STATES.length, 7);
    for (const state of OBSERVATION_STATES) {
      assert.equal(isObservationState(state), true);
    }
    assert.equal(isObservationState("unknown_state"), false);

    assert.equal(
      deriveObservationState({
        status: "fresh",
        sourceOffset: "-03:00",
        hasMeasurements: true,
        timezoneConfirmed: true,
      }),
      "recent_measurement",
    );

    assert.equal(
      deriveObservationState({
        status: "fresh",
        sourceOffset: ANA_UNCONFIRMED_OFFSET,
        hasMeasurements: true,
        timezoneConfirmed: false,
      }),
      "recent_query",
    );

    assert.equal(
      deriveObservationState({
        status: "stale",
        sourceOffset: "-03:00",
        hasMeasurements: true,
        timezoneConfirmed: true,
      }),
      "delayed_data",
    );

    assert.equal(
      deriveObservationState({
        status: "stale",
        sourceOffset: ANA_UNCONFIRMED_OFFSET,
        hasMeasurements: true,
        timezoneConfirmed: false,
      }),
      "delayed_data",
    );

    assert.equal(
      deriveObservationState({
        status: "unavailable",
        sourceOffset: "-03:00",
        hasMeasurements: false,
      }),
      "source_unavailable",
    );

    assert.equal(
      deriveObservationState({
        status: "fresh",
        sourceOffset: "-03:00",
        hasMeasurements: false,
        timezoneConfirmed: true,
      }),
      "no_measurements",
    );

    assert.equal(
      deriveObservationState({
        status: "unavailable",
        sourceOffset: "-03:00",
        hasMeasurements: false,
        sourceReachable: true,
      }),
      "no_measurements",
    );

    assert.equal(
      deriveObservationState({
        status: "fresh",
        sourceOffset: "-03:00",
        hasMeasurements: true,
        invalidReason: "future_measurement",
      }),
      "invalid_data",
    );

    assert.equal(
      deriveObservationState({
        status: "invalid",
        sourceOffset: "-03:00",
        hasMeasurements: false,
      }),
      "invalid_data",
    );

    assert.equal(
      deriveObservationState({
        status: "fresh",
        sourceOffset: ANA_UNCONFIRMED_OFFSET,
        hasMeasurements: true,
        requireConfirmedTimezone: true,
      }),
      "unconfirmed_timezone",
    );

    assert.equal(
      deriveTimezoneConditionState(ANA_UNCONFIRMED_OFFSET),
      "unconfirmed_timezone",
    );
    assert.equal(deriveTimezoneConditionState("-03:00"), null);

    assert.deepEqual(
      deriveObservationConditionStates({
        status: "fresh",
        sourceOffset: ANA_UNCONFIRMED_OFFSET,
        hasMeasurements: true,
      }),
      ["recent_query", "unconfirmed_timezone"],
    );

    assert.equal(toLegacyAnaStatus("recent_measurement"), "fresh");
    assert.equal(toLegacyAnaStatus("recent_query"), "fresh");
    assert.equal(toLegacyAnaStatus("delayed_data"), "stale");
    assert.equal(toLegacyAnaStatus("source_unavailable"), "unavailable");
    assert.equal(toLegacyAnaStatus("no_measurements"), "unavailable");
    assert.equal(toLegacyAnaStatus("invalid_data"), "unavailable");
    assert.equal(toLegacyAnaStatus("unconfirmed_timezone"), "unavailable");

    assert.equal(toLegacyHydroStatus("invalid_data"), "invalid");
    assert.equal(toLegacyHydroStatus("no_measurements"), "unavailable");
  });

  it("never fabricates UTC when sourceOffset === 'unconfirmed' and separates publishedAt", () => {
    const timestamps: TemporalTimestamps = {
      measuredAt: "2026-06-01T12:00:00.000",
      sourceUpdatedAt: "2026-06-01T12:05:00.000",
      retrievedAt: "2026-06-01T15:06:00.000Z",
      publishedAt: null,
    };
    assert.equal(timestamps.publishedAt, null);
    assert.notEqual(timestamps.measuredAt, timestamps.retrievedAt);

    const unconfirmedFormatted = formatMeasuredTimestamp(
      "2026-06-01T12:00:00.000",
      ANA_UNCONFIRMED_OFFSET,
    );
    assert.equal(unconfirmedFormatted, "2026-06-01T12:00:00.000");
    assert.equal(unconfirmedFormatted?.endsWith("Z"), false);

    const confirmedFormatted = formatMeasuredTimestamp(
      "2026-06-01T12:00:00.000",
      "-03:00",
    );
    assert.equal(confirmedFormatted, "2026-06-01T15:00:00.000Z");

    assert.equal(
      computeMeasurementAgeMs(
        "2026-06-01T12:00:00.000",
        Date.parse("2026-06-01T15:06:00.000Z"),
        false,
      ),
      null,
    );
    assert.equal(
      computeMeasurementAgeMs(
        "2026-06-01T15:00:00.000Z",
        Date.parse("2026-06-01T15:06:00.000Z"),
        false,
      ),
      null,
    );
    assert.equal(
      computeMeasurementAgeMs(
        "2026-06-01T15:00:00.000Z",
        Date.parse("2026-06-01T15:06:00.000Z"),
        true,
      ),
      6 * 60_000,
    );
  });

  it("computes exact delta-t rateCmPerHour (-10 cm over 75 min 29 s = -7.9488 cm/h)", () => {
    const t1Ms = Date.parse("2026-06-01T12:00:00.000Z");
    const t2Ms = t1Ms + (75 * 60 + 29) * 1000;
    const rate = computeExactRateCmPerHour({
      h1Cm: 160,
      t1Ms,
      h2Cm: 150,
      t2Ms,
    });
    assert.ok(rate !== null);
    assert.equal(rate.toFixed(4), "-7.9488");

    assert.equal(
      computeExactRateCmPerHour({ h1Cm: 160, t1Ms, h2Cm: 150, t2Ms: t1Ms }),
      null,
    );
    assert.equal(
      computeExactRateCmPerHour({
        h1Cm: Number.NaN,
        t1Ms,
        h2Cm: 150,
        t2Ms,
      }),
      null,
    );
  });

  it("rejects conflicting_rainfall even when numeric and preserves unambiguous zero", () => {
    const conflictingNumeric = validateRainfallRecord({
      rainMm: 14.2,
      windowMinutes: 60,
      coverageKnown: true,
      qualityFlags: ["conflicting_rainfall"],
    });
    assert.equal(conflictingNumeric.accepted, false);
    assert.equal(conflictingNumeric.rainMm, null);
    assert.equal(conflictingNumeric.rejectionReason, "conflicting_rainfall");
    assert.ok(conflictingNumeric.qualityFlags.includes("conflicting_rainfall"));

    const conflictingFlag = validateRainfallRecord({
      rainMm: 0,
      windowMinutes: 15,
      coverageKnown: true,
      conflicting: true,
    });
    assert.equal(conflictingFlag.accepted, false);
    assert.equal(conflictingFlag.rainMm, null);
    assert.equal(conflictingFlag.rejectionReason, "conflicting_rainfall");
    assert.ok(conflictingFlag.qualityFlags.includes("conflicting_rainfall"));

    const unknownCoverage = validateRainfallRecord({
      rainMm: 5.4,
      windowMinutes: 60,
      coverageKnown: false,
    });
    assert.equal(unknownCoverage.accepted, false);
    assert.equal(unknownCoverage.rainMm, null);
    assert.equal(unknownCoverage.rejectionReason, "unknown_coverage");

    const validZero = validateRainfallRecord({
      rainMm: 0,
      windowMinutes: 60,
      coverageKnown: true,
    });
    assert.equal(validZero.accepted, true);
    assert.equal(validZero.rainMm, 0);
    assert.equal(validZero.rejectionReason, null);
  });
});

describe("Additive ANA and INEA contracts preserve backward compatibility", () => {
  it("validates ANA snapshot and reading with optional additive metadata", () => {
    const snapshot: AnaSnapshot = {
      classification: "synthetic",
      stationId: ANA_STATION_ID,
      sourceOffset: ANA_UNCONFIRMED_OFFSET,
      retrievedAt: "2026-06-01T15:06:00.000Z",
      publishedAt: null,
      endpointKind: "detalhada",
      cadenceMs: 900_000,
      conflicts: [],
      rainfall: {
        rainMm: null,
        windowMinutes: 60,
        coverageKnown: false,
        measuredAt: null,
        unitOriginal: "mm",
      },
      rows: [
        {
          measuredAt: "2026-06-01T12:00:00.000",
          updatedAt: "2026-06-01T12:05:00.000",
          publishedAt: null,
          stageM: 1.5725,
          rawStageCm: 157.25,
          unitOriginal: "cm",
          qcStatus: "0",
          conflict: false,
        },
      ],
    };

    const reading: AnaReading = {
      status: "fresh",
      classification: "synthetic",
      snapshot,
      observationState: "recent_query",
      timezoneConfirmed: false,
      unitOriginal: "cm",
      crosswalkValidated: false,
      availableRanges: ["6h", "12h", "24h"],
      publishedAt: null,
    };

    assert.equal(isAnaSnapshot(snapshot), true);
    assert.equal(isAnaReading(reading), true);
  });

  it("validates INEA HydroMonitoringResponse with optional publishedAt, observationState, and timezoneConfirmed", () => {
    const baseResponse: HydroMonitoringResponse = {
      schemaVersion: "1.0",
      classification: "observed",
      status: "unavailable",
      provider: "inea",
      institution: "INEA — Instituto Estadual do Ambiente (Alerta de Cheias)",
      station: {
        stationId: "213042120",
        stationName: "Santo Antônio de Pádua",
        riverName: "Rio Pomba",
        coordinates: null,
        publicPageUrl: "https://example.invalid/inea/213042120",
        sourceUrl: "https://example.invalid/inea/213042120.xml",
        gaugeReference: {
          stationCode: "213042120",
          rhnCode: null,
          gaugeZeroMeters: null,
          verticalDatum: null,
          attentionStageCm: 400,
          overflowStageCm: 500,
          crosswalkValidated: false,
        },
      },
      measuredAt: null,
      retrievedAt: "2026-06-01T15:06:00.000Z",
      publishedAt: null,
      observationState: "source_unavailable",
      timezoneConfirmed: true,
      ageMinutes: null,
      freshnessPolicy: {
        expectedCadenceMinutes: 15,
        staleAfterMinutes: 45,
        cacheTtlSeconds: 300,
      },
      latestStage: null,
      recentTrend: null,
      rainfall: [],
      qualityFlags: [],
      message: "Desativado por padrão.",
      scientificDisclaimer: "Sem crosswalk validado.",
    };

    assert.equal(validateHydroMonitoringResponse(baseResponse), true);
    assert.equal(
      validateHydroMonitoringResponse({
        ...baseResponse,
        observationState: "not_a_state",
      }),
      false,
    );
  });
});

describe("5-station operational registry (inactive by default, crosswalkValidated: false)", () => {
  it("registers all 5 stations disabled by default with crosswalkValidated: false", () => {
    assert.equal(STATION_REGISTRY.length, 5);
    assert.deepEqual(
      STATION_REGISTRY.map((s) => s.stationId),
      ["58790002", "58788600", "58770000", "213042120", "58789000"],
    );

    for (const station of STATION_REGISTRY) {
      assert.equal(station.enabledByDefault, false);
      assert.equal(station.gaugeReference.crosswalkValidated, false);
      assert.equal(isStationEnabled(station, {}), false);
    }

    assert.deepEqual(getActiveStationIds({}), []);
    assert.deepEqual(getInactiveStationIds({}), [
      "58790002",
      "58788600",
      "58770000",
      "213042120",
      "58789000",
    ]);
  });

  it("maps alias INEA-BE7176FE to canonical 58789000 and keeps inactive stations disabled", () => {
    assert.equal(resolveCanonicalStationId("INEA-BE7176FE", "inea"), "58789000");
    assert.equal(resolveCanonicalStationId("inea-be7176fe"), "58789000");
    assert.equal(findStationEntry("INEA-BE7176FE", "ana"), null);

    const paraoquena = findStationEntry("INEA-BE7176FE", "inea");
    assert.ok(paraoquena);
    assert.equal(paraoquena.stationId, "58789000");
    assert.equal(paraoquena.defaultStatus, "inactive_station");
    assert.equal(
      isStationEnabled(paraoquena, { FLOODSIM_ENABLE_LIVE_INEA: "true" }),
      false,
    );

    assert.equal(
      isStationEnabled("58788600", { FLOODSIM_ANA_MODE: "observed" }),
      false,
    );
    assert.equal(
      isStationEnabled("58770000", { FLOODSIM_ANA_MODE: "observed" }),
      false,
    );
    assert.equal(
      isStationEnabled("58790002", { FLOODSIM_ANA_MODE: "observed" }),
      false,
    );
    assert.equal(
      isStationEnabled("213042120", { FLOODSIM_ENABLE_LIVE_INEA: "true" }),
      false,
    );
    assert.equal(
      isStationEnabled("213042120", {
        FLOODSIM_ANA_MODE: "demo",
        FLOODSIM_ENABLE_LIVE_INEA: "true",
      }),
      false,
    );
  });

  it("keeps temporalContract.ts and anaContract.ts free of server imports and academic-test forbidden strings", () => {
    const forbidden =
      /ARCHIVE_SENTINEL|HIST-\d{4}-\d{2}-\d{2}|historicalCatalog|candidate_events|projectPublicHistory|hydroMonitoringService|readAnaSnapshot|data\/metadata\/hydrology|drive\.google\.com|rigeo\.sgb\.gov\.br|alertadecheias\.inea\.rj\.gov\.br|\b428 cm|\b431 cm|periodAggregateNote|sourceArchiveSha256/i;

    for (const relPath of [
      "lib/hydro/temporalContract.ts",
      "lib/hydro/anaContract.ts",
    ]) {
      const content = readFileSync(path.resolve(process.cwd(), relPath), "utf8");
      assert.doesNotMatch(content, forbidden, relPath);
      assert.doesNotMatch(content, /node:fs|node:sqlite|node:path/, relPath);
    }
  });
});
