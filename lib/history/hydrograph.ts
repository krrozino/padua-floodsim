import { getStationReferenceById } from "./catalog.ts";
import type { HistoricalSeriesAvailability, HistoricalStationId } from "./contract.ts";
import { prepareHydrograph, type PreparedHydrographResult, type RawHydrographPoint } from "./hydrographCore.ts";

export * from "./hydrographCore.ts";

function checkAvailabilityGate(
  availability: HistoricalSeriesAvailability,
): Extract<PreparedHydrographResult, { status: "unavailable" }> | null {
  if (availability === "blocked_local_data") {
    return {
      status: "unavailable",
      reasonCode: "blocked_local_data",
      message:
        "BLOCKED_LOCAL_DATA: os arquivos processados de séries contínuas estão armazenados fora do repositório Git e não estão montados neste ambiente cloud.",
      conflicts: [],
      unresolvedConflictCount: 0,
    };
  }
  if (availability === "blocked_authorization") {
    return {
      status: "unavailable",
      reasonCode: "blocked_authorization",
      message:
        "Redistribuição pública da série contínua bloqueada até confirmação formal das condições institucionais de uso (#6, #37, #46).",
      conflicts: [],
      unresolvedConflictCount: 0,
    };
  }
  if (availability === "unavailable_source_gap") {
    return {
      status: "unavailable",
      reasonCode: "unavailable_source_gap",
      message:
        "Série temporal indisponível na fonte original para este evento (lacuna crítica de memória ou travamento de sensor).",
      conflicts: [],
      unresolvedConflictCount: 0,
    };
  }
  return null;
}

/**
 * Prepares a verified time series for hydrograph visualization and temporal replay
 * (Section 6 — Hidrogramas e Replay).
 */
export function prepareHistoricalHydrograph(input: {
  readonly stationId: HistoricalStationId;
  readonly seriesAvailability: HistoricalSeriesAvailability;
  readonly rawPoints: readonly RawHydrographPoint[];
}): PreparedHydrographResult {
  const gateError = checkAvailabilityGate(input.seriesAvailability);
  if (gateError) return gateError;

  const station = getStationReferenceById(input.stationId);
  if (!station?.nominalCadenceMinutes) {
    return {
      status: "unavailable",
      reasonCode: "invalid_timestamps_or_station",
      message: "Estação sem cadência nominal configurada para hidrograma.",
      conflicts: [],
      unresolvedConflictCount: 0,
    };
  }

  return prepareHydrograph(input.rawPoints, {
    stationId: station.id,
    stationName: station.shortName,
    nativeStageUnit: station.nativeStageUnit,
    nominalCadenceMinutes: station.nominalCadenceMinutes,
    retrospectiveThresholds: station.retrospectiveThresholds,
  });
}
