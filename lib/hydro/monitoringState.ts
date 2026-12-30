import {
  ANA_POLL_MS,
  ANA_STALE_MS,
  ANA_UNCONFIRMED_OFFSET,
  ANA_WINDOW_MS,
  isAnaReading,
  type AnaReading,
} from "./anaContract.ts";
import { computeMeasurementAgeMs, isUtcIsoTimestamp } from "./temporalContract.ts";

export const DIRECTION_LABELS = {
  rising: "Subindo",
  stable: "Estável",
  falling: "Descendo",
  indeterminate: "Indeterminada",
};

export interface MonitoringState {
  reading: AnaReading | null;
  problem: "invalid" | "unavailable" | "disabled" | "empty" | null;
  checkedAt: string | null;
}

export const initialMonitoringState: MonitoringState = {
  reading: null,
  problem: null,
  checkedAt: null,
};

export function nextPollDelay(failures: number): number {
  return ANA_POLL_MS * Math.min(6, 2 ** Math.max(0, failures - 1));
}

/** A new HTTP response is not evidence of a new measurement. */
export function ageMonitoringState(state: MonitoringState, nowMs: number): MonitoringState {
  const reading = state.reading;
  const snapshot = reading?.snapshot;
  if (!snapshot || !reading) return state;
  const consultationAge = nowMs - Date.parse(snapshot.retrievedAt);
  const timed = snapshot.sourceOffset !== ANA_UNCONFIRMED_OFFSET;
  const latest = snapshot.rows.find(row => row.stageM !== null && !row.conflict);
  const age = computeMeasurementAgeMs(latest?.measuredAt, nowMs, timed);
  if (consultationAge < 0 || consultationAge >= ANA_WINDOW_MS ||
      (timed && (age === null || age >= ANA_WINDOW_MS))) {
    return { ...state, reading: null, problem: "unavailable" };
  }
  const limit = snapshot.cadenceMs ? 2 * snapshot.cadenceMs + 300_000 : 2 * ANA_POLL_MS;
  const stale = reading.status === "stale" || state.problem !== null ||
    consultationAge >= limit || (age !== null && age >= ANA_STALE_MS);
  const rows = timed
    ? snapshot.rows.filter(row => nowMs - Date.parse(row.measuredAt) < ANA_WINDOW_MS)
    : snapshot.rows;
  if (rows.length === snapshot.rows.length && (!stale || reading.status === "stale")) return state;
  return {
    ...state,
    reading: {
      ...reading,
      ...(stale ? { status: "stale", observationState: "delayed_data" } as const : {}),
      snapshot: { ...snapshot, rows },
    },
  };
}

export function updateMonitoringState(
  previous: MonitoringState,
  httpStatus: number,
  body: unknown,
  nowMs: number,
): MonitoringState {
  const checkedAt = new Date(nowMs).toISOString();
  const valid = isAnaReading(body);
  if (httpStatus === 200 && valid) {
    if (!body.snapshot || body.status === "unavailable" ||
        !body.snapshot.rows.some(row => row.stageM !== null && !row.conflict)) {
      return { reading: null, checkedAt, problem: "empty" };
    }
    return ageMonitoringState({ reading: body, checkedAt, problem: null }, nowMs);
  }
  if (httpStatus === 401 || httpStatus === 403 || httpStatus === 410) {
    return { reading: null, checkedAt, problem: "disabled" };
  }
  const transient = httpStatus === 0 || httpStatus === 408 ||
    httpStatus === 429 || httpStatus >= 500;
  const sameMode = !valid || body.classification === previous.reading?.classification;
  const problem = httpStatus === 200 ? "invalid" : "unavailable";
  if (!transient || !sameMode) return { reading: null, checkedAt, problem };
  return ageMonitoringState({ ...previous, checkedAt, problem }, nowMs);
}

export function measurementAgeMinutes(reading: AnaReading | null, nowMs: number): number | null {
  const snapshot = reading?.snapshot;
  const latest = snapshot?.rows.find(row => !row.conflict && row.stageM !== null);
  if (!latest || !isUtcIsoTimestamp(latest.measuredAt)) return null;
  const age = computeMeasurementAgeMs(latest.measuredAt, nowMs, reading?.timezoneConfirmed !== false);
  return age === null ? null : Math.floor(age / 60_000);
}
