import type {
  HistoricalTimestampRecord,
  OriginalTimezoneKind,
  StageDisplayUnit,
} from "./hydrographTypes.ts";

const ISO_UTC_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:Z|\+00:00)$/;
const SPACE_DATE_TIME_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?(\s+GMT)?$/;
const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

const saoPauloDisplay = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "shortOffset",
  hourCycle: "h23",
});

/** Input is an already reconciled instant. Never use civil display time as an ingest rule. */
export function displayHistoricalInstant(epochMs: number, utc = false): string {
  return utc ? new Date(epochMs).toISOString().replace(".000Z", "Z") : saoPauloDisplay.format(epochMs);
}

function formatBrtDateTimeParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): string {
  const dd = String(day).padStart(2, "0");
  const mm = String(month).padStart(2, "0");
  const yyyy = String(year).padStart(4, "0");
  const hh = String(hour).padStart(2, "0");
  const min = String(minute).padStart(2, "0");
  return `${dd}/${mm}/${yyyy} ${hh}:${min}`;
}

function convertUtcMsToFixedBrtLabel(utcMs: number): string {
  // Fixed UTC-3 (BRT standard offset; Brazil abolished DST in 2019).
  const brtMs = utcMs - 3 * 60 * 60 * 1000;
  const dt = new Date(brtMs);
  return `${formatBrtDateTimeParts(
    dt.getUTCFullYear(),
    dt.getUTCMonth() + 1,
    dt.getUTCDate(),
    dt.getUTCHours(),
    dt.getUTCMinutes(),
  )} BRT (UTC−3)`;
}

function parseUtcMsFromGroups(
  match: RegExpExecArray,
  milliseconds = 0,
): number | null {
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4] ?? 0);
  const minute = Number(match[5] ?? 0);
  const second = Number(match[6] ?? 0);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, milliseconds);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null;
  }
  return date.getTime();
}

/** Parses an explicit UTC instant, rejecting calendar rollover and implicit offsets. */
export function parseHistoricalUtcIso(raw: string): number | null {
  const match = ISO_UTC_REGEX.exec(raw);
  return match ? parseUtcMsFromGroups(match, Number((match[7] ?? "").padEnd(3, "0"))) : null;
}

function buildDateOnlyTimestamp(
  trimmed: string,
  match: RegExpExecArray,
  hasExcelSerialRoundingNote: boolean,
  customNote?: string,
): HistoricalTimestampRecord {
  const displayBrt = `${match[3]}/${match[2]}/${match[1]} (data diária, sem horário instantâneo publicado)`;
  return {
    originalTimestamp: trimmed,
    originalTimezone: "DATE_ONLY_BRT",
    utcIso: null,
    displayBrt,
    hasDstAmbiguity: false,
    hasExcelSerialRoundingNote,
    conversionNote:
      customNote ??
      "Fonte documental publica apenas a data do pico diário, sem horário subdiário.",
  };
}

function buildAmbiguousDstTimestamp(
  trimmed: string,
  match: RegExpExecArray,
  hasExcelSerialRoundingNote: boolean,
  customNote?: string,
): HistoricalTimestampRecord {
  const formattedLocal = formatBrtDateTimeParts(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
  );
  return {
    originalTimestamp: trimmed,
    originalTimezone: "LOCAL_AMBIGUOUS_BRST_OR_BRT",
    utcIso: null,
    displayBrt: `${formattedLocal} (horário local da planilha; fuso BRST UTC−2 vs. UTC−3 em verificação)`,
    hasDstAmbiguity: true,
    hasExcelSerialRoundingNote,
    conversionNote:
      customNote ??
      "Cabeçalho 'DATA E HORA' sem sufixo GMT (abas INEA 2011–2014). Em janeiro de 2012 vigorava o horário brasileiro de verão (BRST, UTC−2), mas não há confirmação institucional se o datalogger operava em UTC−2 ou UTC−3 fixo; timestamp original preservado sem conversão silenciosa para UTC.",
  };
}

function buildFixedBrtTimestamp(
  trimmed: string,
  hasExcelSerialRoundingNote: boolean,
  customNote?: string,
): HistoricalTimestampRecord | null {
  const match = SPACE_DATE_TIME_REGEX.exec(trimmed);
  if (!match || match[7]) return null;
  const localMs = parseUtcMsFromGroups(match);
  if (localMs === null) return null;
  const utcMs = localMs + 3 * 60 * 60 * 1000;
  return {
    originalTimestamp: trimmed,
    originalTimezone: "BRT_UTC_MINUS_3",
    utcIso: new Date(utcMs).toISOString().replace(".000Z", "Z"),
    displayBrt: `${formatBrtDateTimeParts(
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
    )} BRT (UTC−3)`,
    hasDstAmbiguity: false,
    hasExcelSerialRoundingNote,
    conversionNote:
      customNote ??
      "Horário oficial de Brasília (BRT, UTC−3, sem horário de verão após 2019) convertido deterministicamente para UTC (+3 h).",
  };
}

function buildUtcOrGmtTimestamp(
  trimmed: string,
  originalTimezone: OriginalTimezoneKind,
  hasExcelSerialRoundingNote: boolean,
  customNote?: string,
): HistoricalTimestampRecord | null {
  const isoMs = parseHistoricalUtcIso(trimmed);
  if (isoMs !== null) {
    const utcMs = isoMs;
    return {
      originalTimestamp: trimmed,
      originalTimezone,
      utcIso: new Date(utcMs).toISOString().replace(".000Z", "Z"),
      displayBrt: convertUtcMsToFixedBrtLabel(utcMs),
      hasDstAmbiguity: false,
      hasExcelSerialRoundingNote,
      conversionNote:
        customNote ??
        "Timestamp auditado em UTC; exibido em UTC−3 fixo, sem aplicar regras locais de horário de verão.",
    };
  }

  const gmtMatch = SPACE_DATE_TIME_REGEX.exec(trimmed);
  if (!gmtMatch) return null;

  const utcMs = parseUtcMsFromGroups(gmtMatch);
  if (utcMs === null) return null;
  const baseNote = originalTimezone === "GMT"
    ? "Cabeçalho 'Data e Hora (GMT)' (UTC+0 confirmado por confronto cruzado com o Decreto Municipal nº 025/2026: 17:15 GMT = 14:15 BRT em 28/02/2026)."
    : "Timestamp em UTC, exibido no referencial UTC−3 fixo.";
  const roundingNote = hasExcelSerialRoundingNote
    ? " Inclui artefato de ponto flutuante de serial Excel (ex.: :29 em vez de :30), preservado literalmente."
    : "";
  return {
    originalTimestamp: trimmed,
    originalTimezone,
    utcIso: new Date(utcMs).toISOString().replace(".000Z", "Z"),
    displayBrt: convertUtcMsToFixedBrtLabel(utcMs),
    hasDstAmbiguity: false,
    hasExcelSerialRoundingNote,
    conversionNote: customNote ?? `${baseNote}${roundingNote}`,
  };
}

/**
 * Preserves original historical timestamps while producing deterministic UTC and
 * local display labels when unambiguous. Never guesses UTC offsets when DST
 * (`BRST UTC-2` vs `BRT UTC-3` in 2011–2014 INEA sheets) is unconfirmed.
 */
export function buildHistoricalTimestamp(
  originalTimestamp: string,
  originalTimezone: OriginalTimezoneKind,
  options: {
    readonly hasExcelSerialRoundingNote?: boolean;
    readonly customNote?: string;
  } = {},
): HistoricalTimestampRecord {
  const trimmed = originalTimestamp.trim();
  const rounding = Boolean(options.hasExcelSerialRoundingNote);

  if (originalTimezone === "DATE_ONLY_BRT") {
    const match = DATE_ONLY_REGEX.exec(trimmed);
    if (match && parseUtcMsFromGroups(match) !== null) {
      return buildDateOnlyTimestamp(trimmed, match, rounding, options.customNote);
    }
  } else if (originalTimezone === "LOCAL_AMBIGUOUS_BRST_OR_BRT") {
    const match = SPACE_DATE_TIME_REGEX.exec(trimmed);
    if (match && !match[7] && parseUtcMsFromGroups(match) !== null) {
      return {
        ...buildAmbiguousDstTimestamp(trimmed, match, rounding, options.customNote),
        originalTimestamp,
      };
    }
  } else if (originalTimezone === "BRT_UTC_MINUS_3") {
    const fixed = buildFixedBrtTimestamp(trimmed, rounding, options.customNote);
    if (fixed) return fixed;
  } else {
    const utcOrGmt = buildUtcOrGmtTimestamp(trimmed, originalTimezone, rounding, options.customNote);
    if (utcOrGmt) return utcOrGmt;
  }

  return {
    originalTimestamp,
    originalTimezone,
    utcIso: null,
    displayBrt: originalTimestamp,
    hasDstAmbiguity: false,
    hasExcelSerialRoundingNote: rounding,
    conversionNote: "Data, horário ou formato incompatível com o fuso declarado. Registro original preservado sem conversão.",
  };
}

/**
 * Normalizes a finite non-negative stage measurement into centimeters (`cm`)
 * within its own station scale, rejecting NaN, negative artifacts (such as the
 * `-0,769 m` sensor glitches in Jan–Feb 2022 INEA data), and null values without
 * substituting zero.
 */
export function normalizeStageReadingToCm(
  rawValue: number | null | undefined,
  unit: StageDisplayUnit,
): number | null {
  if (rawValue === null || rawValue === undefined || !Number.isFinite(rawValue)) {
    return null;
  }
  if (rawValue < 0) {
    return null;
  }
  if (unit === "m") {
    return Math.round(rawValue * 10000) / 100;
  }
  return Math.round(rawValue * 100) / 100;
}

/**
 * Formats a stage reading preserving station-native units (`cm` for RHN/SGB,
 * `m` with cm parenthetical for INEA), returning `"Não disponível"` when absent.
 * Never substitutes `0` for missing data.
 */
export function formatTrimmedDecimalPtBr(
  value: number,
  maxDecimals: number,
): string {
  let trimmed = value.toFixed(maxDecimals);
  if (maxDecimals > 0 && trimmed.includes(".")) {
    while (trimmed.endsWith("0")) {
      trimmed = trimmed.slice(0, -1);
    }
    if (trimmed.endsWith(".")) {
      trimmed = trimmed.slice(0, -1);
    }
  }
  return trimmed.replace(".", ",");
}

export function formatHistoricalStage(
  peakStageCm: number | null,
  rawPeakValue: number | null,
  rawPeakUnit: StageDisplayUnit,
): string {
  if (
    peakStageCm === null ||
    !Number.isFinite(peakStageCm) ||
    rawPeakValue === null ||
    !Number.isFinite(rawPeakValue)
  ) {
    return "Não disponível";
  }

  if (rawPeakUnit === "m") {
    const decimals =
      Math.abs(rawPeakValue * 100 - Math.round(rawPeakValue * 100)) > 1e-6
        ? 3
        : 2;
    const formattedMeters = rawPeakValue.toFixed(decimals).replace(".", ",");
    const formattedCm = formatTrimmedDecimalPtBr(peakStageCm, 1);
    return `${formattedMeters} m (${formattedCm} cm na régua INEA)`;
  }

  const formattedCm = formatTrimmedDecimalPtBr(peakStageCm, 2);
  const formattedMeters = (peakStageCm / 100).toFixed(2).replace(".", ",");
  return `${formattedCm} cm (${formattedMeters} m)`;
}

export function formatHistoricalDischarge(
  dischargeM3s: number | null,
): string {
  if (dischargeM3s === null || !Number.isFinite(dischargeM3s)) {
    return "Não disponível";
  }
  return `${dischargeM3s.toLocaleString("pt-BR", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 2,
  })} m³/s`;
}

export function formatHistoricalRain(rainMm: number | null): string {
  if (rainMm === null || !Number.isFinite(rainMm)) {
    return "Não disponível";
  }
  return `${rainMm.toLocaleString("pt-BR", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })} mm`;
}

export function formatDurationHours(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) {
    return "Não disponível";
  }
  return `${formatTrimmedDecimalPtBr(hours, 2)} h`;
}

export function formatCoveragePct(coveragePct: number | null): string {
  if (coveragePct === null || !Number.isFinite(coveragePct)) {
    return "Não avaliada";
  }
  return `${coveragePct.toLocaleString("pt-BR", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 2,
  })}%`;
}
