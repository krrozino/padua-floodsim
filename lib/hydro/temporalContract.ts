export const OBSERVATION_STATES = [
  "recent_measurement",
  "recent_query",
  "delayed_data",
  "source_unavailable",
  "no_measurements",
  "invalid_data",
  "unconfirmed_timezone",
] as const;

export type ObservationState = (typeof OBSERVATION_STATES)[number];

export interface TemporalTimestamps {
  measuredAt: string | null;
  sourceUpdatedAt: string | null;
  retrievedAt: string;
  publishedAt: string | null;
}

export const OBSERVATION_STATE_LABELS: Readonly<Record<ObservationState, string>> = {
  recent_measurement: "Medição recente",
  recent_query: "Consulta recente",
  delayed_data: "Dados atrasados",
  source_unavailable: "Fonte indisponível",
  no_measurements: "Sem medições",
  invalid_data: "Dados inválidos",
  unconfirmed_timezone: "Fuso horário não confirmado",
};

const OBSERVATION_STATE_SET = new Set<string>(OBSERVATION_STATES);

export function isObservationState(value: unknown): value is ObservationState {
  return typeof value === "string" && OBSERVATION_STATE_SET.has(value);
}

export function isValidOffsetString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(value)
  );
}

export function isUtcIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

export function isSourceClockTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}$/.test(value) &&
    isUtcIsoTimestamp(`${value}Z`)
  );
}

export function isTimezoneConfirmed(
  sourceOffset: string | null | undefined,
  explicitTimezoneConfirmed?: boolean,
): boolean {
  if (explicitTimezoneConfirmed === false) return false;
  if (sourceOffset === "unconfirmed") return false;
  if (explicitTimezoneConfirmed === true) return true;
  return isValidOffsetString(sourceOffset);
}

/**
 * Formats a validated calendar clock string (`YYYY-MM-DDTHH:mm:ss.sss`) using
 * the source offset. When `sourceOffset === "unconfirmed"`, returns the local
 * source-clock string unchanged and NEVER fabricates a UTC (`Z`) timestamp.
 */
export function formatMeasuredTimestamp(
  calendarLocal: string,
  sourceOffset: string,
): string | null {
  if (!isSourceClockTimestamp(calendarLocal)) return null;
  if (sourceOffset === "unconfirmed") return calendarLocal;
  if (!isValidOffsetString(sourceOffset)) return null;
  const instant = new Date(`${calendarLocal}${sourceOffset}`);
  if (!Number.isFinite(instant.getTime())) return null;
  return instant.toISOString();
}

/**
 * Computes measurement age only when timezone is confirmed and `measuredAt` is
 * a verified UTC ISO-8601 instant. Never computes age on unconfirmed clocks.
 */
export function computeMeasurementAgeMs(
  measuredAt: string | null | undefined,
  referenceMs: number,
  timezoneConfirmed: boolean,
): number | null {
  if (!timezoneConfirmed || !measuredAt || !isUtcIsoTimestamp(measuredAt)) {
    return null;
  }
  if (!Number.isFinite(referenceMs)) return null;
  const measuredMs = Date.parse(measuredAt);
  const age = referenceMs - measuredMs;
  return age >= 0 ? age : null;
}

export interface DeriveObservationStateInput {
  status: "fresh" | "stale" | "unavailable" | "invalid";
  sourceOffset?: string | null;
  hasMeasurements: boolean;
  invalidReason?: string | null;
  timezoneConfirmed?: boolean;
  sourceReachable?: boolean;
  requireConfirmedTimezone?: boolean;
}

/**
 * Derives the 7-state `ObservationState` from status, timezone confirmation,
 * measurement presence, and validation outcome.
 */
export function deriveObservationState(
  input: DeriveObservationStateInput,
): ObservationState {
  if (
    input.status === "invalid" ||
    (typeof input.invalidReason === "string" && input.invalidReason.trim().length > 0)
  ) {
    return "invalid_data";
  }

  if (input.status === "unavailable") {
    if (input.sourceReachable === true && !input.hasMeasurements) {
      return "no_measurements";
    }
    return "source_unavailable";
  }

  if (!input.hasMeasurements) {
    return "no_measurements";
  }

  const confirmed = isTimezoneConfirmed(input.sourceOffset, input.timezoneConfirmed);
  if (!confirmed) {
    if (input.requireConfirmedTimezone) {
      return "unconfirmed_timezone";
    }
    return input.status === "stale" ? "delayed_data" : "recent_query";
  }

  return input.status === "stale" ? "delayed_data" : "recent_measurement";
}

export function deriveTimezoneConditionState(
  sourceOffset?: string | null,
  timezoneConfirmed?: boolean,
): "unconfirmed_timezone" | null {
  return isTimezoneConfirmed(sourceOffset, timezoneConfirmed)
    ? null
    : "unconfirmed_timezone";
}

export function deriveObservationConditionStates(
  input: DeriveObservationStateInput,
): ObservationState[] {
  const primary = deriveObservationState(input);
  const states: ObservationState[] = [primary];
  const tzCondition = deriveTimezoneConditionState(
    input.sourceOffset,
    input.timezoneConfirmed,
  );
  if (
    tzCondition &&
    primary !== "unconfirmed_timezone" &&
    primary !== "source_unavailable" &&
    primary !== "invalid_data"
  ) {
    states.push(tzCondition);
  }
  return states;
}

export function toLegacyAnaStatus(
  state: ObservationState,
): "fresh" | "stale" | "unavailable" {
  switch (state) {
    case "recent_measurement":
    case "recent_query":
      return "fresh";
    case "delayed_data":
      return "stale";
    case "source_unavailable":
    case "no_measurements":
    case "invalid_data":
    case "unconfirmed_timezone":
      return "unavailable";
  }
}

export function toLegacyHydroStatus(
  state: ObservationState,
): "fresh" | "stale" | "unavailable" | "invalid" {
  switch (state) {
    case "recent_measurement":
    case "recent_query":
      return "fresh";
    case "delayed_data":
      return "stale";
    case "invalid_data":
      return "invalid";
    case "source_unavailable":
    case "no_measurements":
    case "unconfirmed_timezone":
      return "unavailable";
  }
}

export interface ExactRateInput {
  h1Cm: number;
  t1Ms: number;
  h2Cm: number;
  t2Ms: number;
}

/**
 * Exact delta-t stage rate in cm/h: `(h2Cm - h1Cm) / ((t2Ms - t1Ms) / 3_600_000)`.
 * Never uses nominal step counts; returns `null` when timestamps are invalid or `t2Ms <= t1Ms`.
 */
export function computeExactRateCmPerHour(input: ExactRateInput): number | null {
  const { h1Cm, t1Ms, h2Cm, t2Ms } = input;
  if (
    !Number.isFinite(h1Cm) ||
    !Number.isFinite(h2Cm) ||
    !Number.isFinite(t1Ms) ||
    !Number.isFinite(t2Ms)
  ) {
    return null;
  }
  const deltaMs = t2Ms - t1Ms;
  if (deltaMs <= 0) return null;
  return (h2Cm - h1Cm) / (deltaMs / 3_600_000);
}

export interface RainfallValidationInput {
  rainMm: number | null | undefined;
  windowMinutes: number | null | undefined;
  coverageKnown: boolean;
  qualityFlags?: readonly string[];
  conflicting?: boolean;
}

export interface ValidatedRainfallRecord {
  rainMm: number | null;
  windowMinutes: number | null;
  coverageKnown: boolean;
  accepted: boolean;
  rejectionReason:
    | "conflicting_rainfall"
    | "unknown_coverage"
    | "invalid_window"
    | "invalid_value"
    | null;
  qualityFlags: string[];
}

/**
 * Strictly validates rainfall records:
 * - Any record flagged `conflicting_rainfall` (even with a numeric `rainMm`) is rejected (`rainMm: null`).
 * - Numeric `rainMm` is accepted ONLY with valid `windowMinutes > 0` and `coverageKnown === true`.
 * - Unambiguous `0` is preserved as `0`.
 */
export function validateRainfallRecord(
  input: RainfallValidationInput,
): ValidatedRainfallRecord {
  const flags = Array.from(new Set(input.qualityFlags ?? []));
  const validWindow =
    typeof input.windowMinutes === "number" &&
    Number.isFinite(input.windowMinutes) &&
    input.windowMinutes > 0
      ? input.windowMinutes
      : null;

  const hasConflict =
    input.conflicting === true || flags.includes("conflicting_rainfall");
  if (hasConflict) {
    if (!flags.includes("conflicting_rainfall")) {
      flags.push("conflicting_rainfall");
    }
    return {
      rainMm: null,
      windowMinutes: validWindow,
      coverageKnown: Boolean(input.coverageKnown),
      accepted: false,
      rejectionReason: "conflicting_rainfall",
      qualityFlags: flags,
    };
  }

  if (validWindow === null) {
    return {
      rainMm: null,
      windowMinutes: null,
      coverageKnown: Boolean(input.coverageKnown),
      accepted: false,
      rejectionReason: "invalid_window",
      qualityFlags: flags,
    };
  }

  if (input.coverageKnown !== true) {
    return {
      rainMm: null,
      windowMinutes: validWindow,
      coverageKnown: false,
      accepted: false,
      rejectionReason: "unknown_coverage",
      qualityFlags: flags,
    };
  }

  if (
    typeof input.rainMm !== "number" ||
    !Number.isFinite(input.rainMm) ||
    input.rainMm < 0
  ) {
    return {
      rainMm: null,
      windowMinutes: validWindow,
      coverageKnown: true,
      accepted: false,
      rejectionReason: "invalid_value",
      qualityFlags: flags,
    };
  }

  return {
    rainMm: input.rainMm,
    windowMinutes: validWindow,
    coverageKnown: true,
    accepted: true,
    rejectionReason: null,
    qualityFlags: flags,
  };
}
