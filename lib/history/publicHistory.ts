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

export const gaugeCaveat = "A continuidade do zero da régua entre eventos não foi confirmada.";
