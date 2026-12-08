export type PublicReference = {
  id: string;
  label: string;
  url: string;
};

export type PublicStation = {
  id: string;
  name: string;
  gauge: string;
  reference?: PublicReference;
};

export type HistoryStationStatus = "documentary" | "reviewed" | "gap" | "flatline" | "partial" | "unavailable";

export type PublicHistoryEvent = {
  id: string;
  title: string;
  start: string;
  end: string;
  classification: "documented_urban_flood" | "elevated_hydrological_event";
  stations: { stationId: string; status: HistoryStationStatus; hasVerifiedMeasurement: boolean }[];
  references: PublicReference[];
  documentaryStages?: { label: string; url: string; stageCm: number }[];
  gapNote?: { stationId: string; text: string };
};

export type PublicHistory = {
  stations: PublicStation[];
  events: PublicHistoryEvent[];
  defaults?: { event: string; comparison: [string, string] };
};

export const historyStatusLabels: Record<HistoryStationStatus, string> = {
  documentary: "Referência documental oficial",
  reviewed: "Fonte revisada",
  gap: "Lacuna crítica na fonte",
  flatline: "Sinal travado",
  partial: "Cobertura parcial insuficiente",
  unavailable: "Recorte indisponível",
};

export const historyClassificationLabels: Record<
  PublicHistoryEvent["classification"],
  string
> = {
  documented_urban_flood: "Inundação urbana documentada",
  elevated_hydrological_event: "Evento hidrológico elevado",
};

export const historyClassificationDescriptions: Record<
  PublicHistoryEvent["classification"],
  string
> = {
  documented_urban_flood:
    "Evento passado com registro documental público de inundação urbana em Santo Antônio de Pádua. A classificação não representa alerta atual nem valida automaticamente manchas do mapa.",
  elevated_hydrological_event:
    "Elevação hidrológica catalogada no acervo público sem confirmação documental de inundação urbana neste recorte. Trata-se de registro retrospectivo, sem caráter de alerta.",
};

export const gaugeCaveat = "A continuidade do zero da régua entre eventos não foi confirmada.";

const PT_BR_MONTHS_SHORT = [
  "jan.",
  "fev.",
  "mar.",
  "abr.",
  "mai.",
  "jun.",
  "jul.",
  "ago.",
  "set.",
  "out.",
  "nov.",
  "dez.",
] as const;

const PT_BR_MONTHS_LONG = [
  "janeiro",
  "fevereiro",
  "março",
  "abril",
  "maio",
  "junho",
  "julho",
  "agosto",
  "setembro",
  "outubro",
  "novembro",
  "dezembro",
] as const;

const ISO_CIVIL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseCivilDateParts(
  isoDate: string,
): { year: number; month: number; day: number } | null {
  const match = ISO_CIVIL_DATE.exec(isoDate.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

export function formatCivilDatePtBr(
  isoDate: string,
  style: "short" | "long" = "short",
): string {
  const parts = parseCivilDateParts(isoDate);
  if (!parts) return isoDate;
  const monthName =
    style === "long"
      ? PT_BR_MONTHS_LONG[parts.month - 1]
      : PT_BR_MONTHS_SHORT[parts.month - 1];
  const dayStr = String(parts.day).padStart(2, "0");
  return `${dayStr} de ${monthName} de ${parts.year}`;
}

export function formatCivilDateRangePtBr(
  startIso: string,
  endIso: string,
  style: "short" | "long" = "short",
): string {
  const start = parseCivilDateParts(startIso);
  const end = parseCivilDateParts(endIso);
  if (!start || !end) {
    return startIso === endIso ? startIso : `${startIso} a ${endIso}`;
  }
  const months = style === "long" ? PT_BR_MONTHS_LONG : PT_BR_MONTHS_SHORT;
  const startDay = String(start.day).padStart(2, "0");
  const endDay = String(end.day).padStart(2, "0");
  if (start.year === end.year && start.month === end.month && start.day === end.day) {
    return `${startDay} de ${months[start.month - 1]} de ${start.year}`;
  }
  if (start.year === end.year && start.month === end.month) {
    return `${startDay} a ${endDay} de ${months[start.month - 1]} de ${start.year}`;
  }
  if (start.year === end.year) {
    return `${startDay} de ${months[start.month - 1]} a ${endDay} de ${months[end.month - 1]} de ${start.year}`;
  }
  return `${startDay} de ${months[start.month - 1]} de ${start.year} a ${endDay} de ${months[end.month - 1]} de ${end.year}`;
}

export type PublicHistorySummary = {
  totalEvents: number;
  urbanFloodCount: number;
  elevatedEventCount: number;
  startYear: string | null;
  endYear: string | null;
  periodLabel: string;
};

export function summarizePublicHistory(
  events: readonly PublicHistoryEvent[],
): PublicHistorySummary {
  let urbanFloodCount = 0;
  let elevatedEventCount = 0;
  let minYear: string | null = null;
  let maxYear: string | null = null;

  for (const event of events) {
    if (event.classification === "documented_urban_flood") {
      urbanFloodCount += 1;
    } else {
      elevatedEventCount += 1;
    }
    const startYear = parseCivilDateParts(event.start)?.year;
    const endYear = parseCivilDateParts(event.end)?.year;
    for (const candidate of [startYear, endYear]) {
      if (candidate === undefined) continue;
      const yearStr = String(candidate);
      if (minYear === null || yearStr < minYear) minYear = yearStr;
      if (maxYear === null || yearStr > maxYear) maxYear = yearStr;
    }
  }

  let periodLabel = "Indisponível";
  if (minYear && maxYear) {
    periodLabel = minYear === maxYear ? minYear : `${minYear}–${maxYear}`;
  }

  return {
    totalEvents: events.length,
    urbanFloodCount,
    elevatedEventCount,
    startYear: minYear,
    endYear: maxYear,
    periodLabel,
  };
}

function normalizeSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

export function matchesPublicEventSearch(
  event: PublicHistoryEvent,
  rawQuery: string,
): boolean {
  const query = normalizeSearchText(rawQuery);
  if (!query) return true;
  const haystack = normalizeSearchText(
    [
      event.id,
      event.title,
      event.start,
      event.end,
      formatCivilDateRangePtBr(event.start, event.end, "long"),
    ].join(" "),
  );
  return haystack.includes(query);
}
