import {
  ANA_MAX_ROWS,
  ANA_STATION_ID,
  ANA_UNCONFIRMED_OFFSET,
  ANA_WINDOW_MS,
  type AnaEndpointKind,
  type AnaMode,
  type AnaRainfallSummary,
  type AnaSnapshot,
  type AnaStage,
  type AnaTimestampConflict,
  type AnaTimestampConflictCandidate,
} from "./anaContract.ts";
import { validateRainfallRecord } from "./temporalContract.ts";

export interface NormalizeAnaSeriesOptions {
  stationId?: string;
  endpointKind?: AnaEndpointKind;
  windowMs?: number | null;
}

interface ParsedAnaRainfall {
  rainMm: number | null;
  windowMinutes: number | null;
  coverageKnown: boolean;
  qualityFlags: string[];
  conflicting: boolean;
}

interface ParsedAnaRow {
  originals: Pick<AnaStage, "originalMeasuredAt" | "originalUpdatedAt" | "originalStage">;
  measuredAt: string;
  updatedAt: string | null;
  publishedAt: string | null;
  stageM: number | null;
  rawStageCm: number | null;
  qcStatus?: string;
  rainfall: ParsedAnaRainfall | null;
}

function parseCalendar(value: unknown): string {
  if (typeof value !== "string") throw new Error("ANA timestamp missing");
  const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?$/.exec(value);
  if (!match) throw new Error("ANA timestamp format invalid");
  const local = `${match[1]}T${match[2]}.${(match[3] ?? "").padEnd(3, "0")}`;
  const calendar = new Date(`${local}Z`);
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString() !== `${local}Z`) {
    throw new Error("ANA timestamp invalid");
  }
  return local;
}

// ANA CODIH/SGH, 2026-12-17. Only the two telemetry fields, never historical files.
export function resolveAnaTelemetryOffset(offset?: string): string {
  const configured = offset?.trim();
  if (configured && configured !== "Z" && configured !== "+00:00") {
    throw new Error("ANA telemetry offset must be UTC");
  }
  return "Z";
}

function anaInstant(value: unknown, offset: string): string {
  if (typeof value === "string") {
    const suffix = /(Z|[+-]\d{2}:\d{2})$/.exec(value)?.[0];
    if (suffix) {
      if (suffix !== offset && !(offset === "Z" && suffix === "+00:00")) {
        throw new Error("ANA timestamp offset mismatch");
      }
      value = value.slice(0, -suffix.length);
    }
  }
  const local = parseCalendar(value);
  if (offset === ANA_UNCONFIRMED_OFFSET) return local;
  const instant = new Date(`${local}${offset}`);
  if (!Number.isFinite(instant.getTime())) throw new Error("ANA timestamp invalid");
  return instant.toISOString();
}

function parseDecimalNumber(value: unknown): { kind: "number"; value: number } | { kind: "missing" } | { kind: "invalid" } {
  if (value === null || value === undefined || value === "") {
    return { kind: "missing" };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? { kind: "number", value } : { kind: "invalid" };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { kind: "missing" };
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? { kind: "number", value: parsed } : { kind: "invalid" };
    }
    return { kind: "invalid" };
  }
  return { kind: "invalid" };
}

function extractStageFromRow(
  row: Record<string, unknown>,
  endpointKind: AnaEndpointKind,
): { stageM: number | null; rawStageCm: number | null; qcStatus?: string } {
  if (endpointKind === "adotada") {
    if ([row.Unidade, row.Cota_Unidade].some((unit) => unit != null && unit !== "cm")) {
      throw new Error("ANA stage unit invalid");
    }
    const status = row.Cota_Adotada_Status;
    const qcStatus = typeof status === "string" ? status : undefined;
    const parsed = parseDecimalNumber(row.Cota_Adotada);
    if (qcStatus === "0" && parsed.kind === "number" && parsed.value >= 0) {
      return {
        stageM: parsed.value / 100,
        rawStageCm: parsed.value,
        qcStatus,
      };
    }
    return {
      stageM: null,
      rawStageCm: null,
      ...(qcStatus !== undefined ? { qcStatus } : {}),
    };
  }

  // Detalhada schema: fail closed on unmapped units or stage/status schema
  const rawUnit = row.Unidade ?? row.Cota_Unidade;
  if (rawUnit !== undefined && rawUnit !== null && rawUnit !== "cm") {
    throw new Error("ANA detailed contract invalid");
  }

  let rawStageValue: unknown;
  let rawStatusValue: unknown;

  if ("Cota_Adotada" in row || "Cota_Adotada_Status" in row) {
    rawStageValue = row.Cota_Adotada;
    rawStatusValue = row.Cota_Adotada_Status ?? row.Cota_Status;
  } else if ("Cota_Sensor" in row) {
    rawStageValue = row.Cota_Sensor;
    rawStatusValue = row.Cota_Status ?? row.Cota_Sensor_Status ?? row.Cota_Adotada_Status;
  } else if ("Nivel" in row) {
    rawStageValue = row.Nivel;
    rawStatusValue = row.Nivel_Status ?? row.Cota_Status;
  } else {
    throw new Error("ANA detailed contract invalid");
  }

  if (typeof rawStatusValue !== "string" || rawStatusValue.trim().length === 0) {
    throw new Error("ANA detailed contract invalid");
  }

  const qcStatus = rawStatusValue.trim();
  const parsed = parseDecimalNumber(rawStageValue);
  if (parsed.kind === "invalid") {
    throw new Error("ANA detailed contract invalid");
  }
  if (qcStatus === "0" && parsed.kind === "number" && parsed.value >= 0) {
    return {
      stageM: parsed.value / 100,
      rawStageCm: parsed.value,
      qcStatus,
    };
  }
  return {
    stageM: null,
    rawStageCm: null,
    qcStatus,
  };
}

function extractRainfallFromRow(row: Record<string, unknown>): ParsedAnaRainfall | null {
  const hasRainField =
    "Chuva_Adotada" in row ||
    "Chuva_Sensor" in row ||
    "Chuva" in row ||
    "rainMm" in row ||
    "Chuva_Qualidade" in row ||
    "qualityFlags" in row;
  if (!hasRainField) return null;

  const rawRain = row.Chuva_Adotada ?? row.Chuva_Sensor ?? row.Chuva ?? row.rainMm;
  const rainStatus = row.Chuva_Adotada_Status ?? row.Chuva_Status;
  const parsedRain = parseDecimalNumber(rawRain);
  const rainAllowedByStatus =
    rainStatus === undefined || rainStatus === null || rainStatus === "0";
  const rainMm =
    rainAllowedByStatus && parsedRain.kind === "number" ? parsedRain.value : null;

  const rawWindow = row.Chuva_Janela_Minutos ?? row.windowMinutes;
  const parsedWindow = parseDecimalNumber(rawWindow);
  const windowMinutes =
    parsedWindow.kind === "number" && parsedWindow.value > 0
      ? parsedWindow.value
      : null;

  const coverageKnown =
    row.Chuva_Cobertura_Conhecida === true || row.coverageKnown === true;

  const flags: string[] = [];
  if (Array.isArray(row.qualityFlags)) {
    for (const flag of row.qualityFlags) {
      if (typeof flag === "string" && flag.trim()) flags.push(flag.trim());
    }
  }
  if (typeof row.Chuva_Qualidade === "string" && row.Chuva_Qualidade.trim()) {
    for (const part of row.Chuva_Qualidade.split(/[;,]/)) {
      if (part.trim()) flags.push(part.trim());
    }
  }

  return {
    rainMm,
    windowMinutes,
    coverageKnown,
    qualityFlags: Array.from(new Set(flags)).sort((a, b) => a.localeCompare(b)),
    conflicting: flags.includes("conflicting_rainfall"),
  };
}

function compareNullableStrings(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a.localeCompare(b);
}

function compareNullableNumbers(a: number | null | undefined, b: number | null | undefined): number {
  const normA = a ?? null;
  const normB = b ?? null;
  if (normA === normB) return 0;
  if (normA === null) return -1;
  if (normB === null) return 1;
  return normA - normB;
}

function compareConflictCandidates(
  a: AnaTimestampConflictCandidate,
  b: AnaTimestampConflictCandidate,
): number {
  return (
    compareNullableStrings(a.updatedAt, b.updatedAt) ||
    compareNullableNumbers(a.stageM, b.stageM) ||
    compareNullableNumbers(a.rawStageCm, b.rawStageCm) ||
    compareNullableStrings(a.qcStatus ?? null, b.qcStatus ?? null)
  );
}

function deduplicateAndSortCandidates(
  candidates: readonly AnaTimestampConflictCandidate[],
): AnaTimestampConflictCandidate[] {
  const sorted = [...candidates].sort(compareConflictCandidates);
  const unique: AnaTimestampConflictCandidate[] = [];
  for (const item of sorted) {
    const prev = unique.at(-1);
    if (prev && compareConflictCandidates(prev, item) === 0) continue;
    unique.push(item);
  }
  return unique;
}

function maxTimestamp(values: readonly (string | null)[]): string | null {
  let current: string | null = null;
  for (const value of values) {
    if (value !== null && (current === null || value.localeCompare(current) > 0)) {
      current = value;
    }
  }
  return current;
}

export function normalizeAnaSeries(
  payload: unknown,
  retrievedAt: Date,
  sourceOffset: string,
  classification: AnaMode,
  options?: NormalizeAnaSeriesOptions,
): AnaSnapshot {
  const envelope = payload as { status?: unknown; code?: unknown; items?: unknown } | null;
  if (
    envelope?.status !== "OK" ||
    envelope.code !== 200 ||
    !Array.isArray(envelope.items) ||
    envelope.items.length > ANA_MAX_ROWS
  ) {
    throw new Error("ANA series contract invalid");
  }

  const expectedStationId = options?.stationId ?? ANA_STATION_ID;
  if (typeof expectedStationId !== "string" || expectedStationId.trim().length === 0) {
    throw new Error("ANA station invalid");
  }

  const endpointKind: AnaEndpointKind = options?.endpointKind ?? "adotada";
  if (endpointKind !== "adotada" && endpointKind !== "detalhada") {
    throw new Error("ANA endpointKind invalid");
  }

  let windowMs: number | null = ANA_WINDOW_MS;
  if (options?.windowMs === null) {
    windowMs = null;
  } else if (options?.windowMs !== undefined) {
    if (
      typeof options.windowMs !== "number" ||
      !Number.isFinite(options.windowMs) ||
      options.windowMs <= 0
    ) {
      throw new Error("ANA windowMs invalid");
    }
    windowMs = options.windowMs;
  }

  const telemetry = classification === "observed" && expectedStationId === ANA_STATION_ID &&
    endpointKind === "adotada";
  if (telemetry) sourceOffset = resolveAnaTelemetryOffset(sourceOffset);
  const unconfirmed = sourceOffset === ANA_UNCONFIRMED_OFFSET;
  let duplicates = 0;
  let revisions = 0;
  let ascending = false;
  let descending = false;
  let lastTime = "";
  const retrievedAtMs = retrievedAt.getTime();
  const groupedByMeasuredAt = new Map<string, ParsedAnaRow[]>();

  for (const rawItem of envelope.items) {
    if (!rawItem || typeof rawItem !== "object") {
      throw new Error("ANA series contract invalid");
    }
    const row = rawItem as Record<string, unknown>;
    if (row.codigoestacao !== expectedStationId) {
      throw new Error("ANA station mismatch");
    }

    const measuredAt = anaInstant(row.Data_Hora_Medicao, sourceOffset);
    const updatedAt =
      row.Data_Atualizacao == null ? null : anaInstant(row.Data_Atualizacao, sourceOffset);
    // Data_Publicacao has no institutional clock confirmation without a suffix.
    const publishedAt = row.Data_Publicacao == null ||
      (telemetry && !/(?:Z|\+00:00)$/.test(String(row.Data_Publicacao)))
      ? null : anaInstant(row.Data_Publicacao, sourceOffset);

    if (!unconfirmed) {
      const measurement = Date.parse(measuredAt);
      if (measurement > retrievedAtMs) throw new Error("ANA measurement in future");
      if (updatedAt !== null && Date.parse(updatedAt) > retrievedAtMs) {
        throw new Error("ANA revision in future");
      }
      if (publishedAt !== null && Date.parse(publishedAt) > retrievedAtMs) {
        throw new Error("ANA publication in future");
      }
      if (windowMs !== null && measurement < retrievedAtMs - windowMs) continue;
    }

    const { stageM, rawStageCm, qcStatus } = extractStageFromRow(row, endpointKind);
    const rainfall = extractRainfallFromRow(row);
    const parsedRow: ParsedAnaRow = {
      originals: telemetry ? {
        originalMeasuredAt: row.Data_Hora_Medicao as string,
        originalUpdatedAt: (row.Data_Atualizacao ?? null) as string | null,
        originalStage: typeof row.Cota_Adotada === "number" || typeof row.Cota_Adotada === "string"
          ? row.Cota_Adotada : null,
      } : {},
      measuredAt,
      updatedAt,
      publishedAt,
      stageM,
      rawStageCm,
      ...(qcStatus !== undefined ? { qcStatus } : {}),
      rainfall,
    };

    if (lastTime) {
      ascending ||= measuredAt > lastTime;
      descending ||= measuredAt < lastTime;
    }
    lastTime = measuredAt;
    const bucket = groupedByMeasuredAt.get(measuredAt);
    if (bucket) {
      bucket.push(parsedRow);
    } else {
      groupedByMeasuredAt.set(measuredAt, [parsedRow]);
    }
  }

  const rows: AnaStage[] = [];
  const conflicts: AnaTimestampConflict[] = [];
  const publishedTimestamps: (string | null)[] = [];
  let latestRainfall: AnaRainfallSummary | null = null;
  let hasAnyRainfall = false;

  const sortedMeasuredInstants = [...groupedByMeasuredAt.keys()].sort((a, b) =>
    b.localeCompare(a),
  );

  for (const measuredAt of sortedMeasuredInstants) {
    const group = groupedByMeasuredAt.get(measuredAt)!;
    const winningUpdatedAt = maxTimestamp(group.map((item) => item.updatedAt));
    const winningGroup = group.filter((item) => item.updatedAt === winningUpdatedAt);

    const first = winningGroup.sort((a,b) =>
      JSON.stringify(a.originals).localeCompare(JSON.stringify(b.originals)))[0];
    const unique = new Set(group.map(({updatedAt, rawStageCm, qcStatus, rainfall}) =>
      JSON.stringify([updatedAt, rawStageCm, qcStatus, rainfall])));
    duplicates += group.length - unique.size;
    revisions += new Set(group.map(item => item.updatedAt)).size - 1;
    const allAgreeOnStage = winningGroup.every(
      (item) =>
        item.stageM === first.stageM &&
        item.rawStageCm === first.rawStageCm &&
        item.qcStatus === first.qcStatus,
    );

    const winningPublishedAt = maxTimestamp(winningGroup.map((item) => item.publishedAt));
    if (winningPublishedAt !== null) {
      publishedTimestamps.push(winningPublishedAt);
    }

    if (allAgreeOnStage) {
      rows.push({
        ...first.originals,
        measuredAt,
        updatedAt: winningUpdatedAt,
        stageM: first.stageM,
        ...(winningPublishedAt !== null ? { publishedAt: winningPublishedAt } : {}),
        rawStageCm: first.rawStageCm,
        unitOriginal: "cm",
        ...(first.qcStatus !== undefined ? { qcStatus: first.qcStatus } : {}),
        conflict: false,
      });
    } else {
      const candidates = deduplicateAndSortCandidates(
        winningGroup.map((item) => ({
          updatedAt: item.updatedAt,
          stageM: item.stageM,
          rawStageCm: item.rawStageCm,
          ...(item.qcStatus !== undefined ? { qcStatus: item.qcStatus } : {}),
        })),
      );
      conflicts.push({ measuredAt, candidates });
      rows.push({
        measuredAt,
        updatedAt: winningUpdatedAt,
        stageM: null,
        ...(winningPublishedAt !== null ? { publishedAt: winningPublishedAt } : {}),
        rawStageCm: null,
        unitOriginal: "cm",
        conflict: true,
      });
    }

    const rainRecords = winningGroup
      .map((item) => item.rainfall)
      .filter((r): r is ParsedAnaRainfall => r !== null);
    if (rainRecords.length > 0) {
      hasAnyRainfall = true;
      if (latestRainfall === null) {
        const firstRain = rainRecords[0];
        const rainConflict =
          rainRecords.some((r) => r.conflicting) ||
          rainRecords.some(
            (r) =>
              r.rainMm !== firstRain.rainMm ||
              r.windowMinutes !== firstRain.windowMinutes ||
              r.coverageKnown !== firstRain.coverageKnown,
          );
        const firstWindow = firstRain.windowMinutes;
        const validFirstWindow =
          typeof firstWindow === "number" &&
          Number.isFinite(firstWindow) &&
          firstWindow > 0
            ? firstWindow
            : null;
        const resolvedWindowMinutes =
          validFirstWindow !== null &&
          rainRecords.every((r) => r.windowMinutes === validFirstWindow)
            ? validFirstWindow
            : null;
        const resolvedCoverageKnown = rainRecords.every(
          (r) => r.coverageKnown === true,
        );
        const resolvedRainMm = rainConflict ? null : firstRain.rainMm;
        const flagSet = new Set(rainRecords.flatMap((r) => r.qualityFlags));
        if (rainConflict) {
          flagSet.add("conflicting_rainfall");
        }
        const combinedFlags = Array.from(flagSet).sort((a, b) => a.localeCompare(b));
        const validated = validateRainfallRecord({
          rainMm: resolvedRainMm,
          windowMinutes: resolvedWindowMinutes,
          coverageKnown: resolvedCoverageKnown,
          qualityFlags: combinedFlags,
          conflicting: rainConflict,
        });
        const sortedQualityFlags = [...validated.qualityFlags].sort((a, b) =>
          a.localeCompare(b),
        );
        latestRainfall = {
          rainMm: validated.rainMm,
          windowMinutes: validated.windowMinutes,
          coverageKnown: validated.coverageKnown,
          measuredAt,
          unitOriginal: "mm",
          ...(sortedQualityFlags.length > 0
            ? { qualityFlags: sortedQualityFlags }
            : {}),
        };
      }
    }
  }

  conflicts.sort((a, b) => a.measuredAt.localeCompare(b.measuredAt));
  const snapshotPublishedAt = maxTimestamp(publishedTimestamps);

  return {
    classification,
    ...(telemetry ? { parserVersion: "ana-adotada-utc-v1",
      quality: { duplicates, revisions, outOfOrder: ascending && descending } } : {}),
    stationId: expectedStationId as typeof ANA_STATION_ID,
    retrievedAt: retrievedAt.toISOString(),
    sourceOffset,
    rows,
    ...(options?.endpointKind !== undefined ? { endpointKind: options.endpointKind } : {}),
    ...(snapshotPublishedAt !== null ? { publishedAt: snapshotPublishedAt } : {}),
    ...(conflicts.length > 0 ? { conflicts } : {}),
    ...(hasAnyRainfall ? { rainfall: latestRainfall } : {}),
  };
}
