/**
 * Independent hydrological station identifiers audited for the Rio Pomba basin.
 * Never merge or apply arbitrary offsets across these identifiers.
 */
export type HistoricalStationId =
  | "RHN-58790002"
  | "INEA-213042120"
  | "RHN-58788600"
  | "RHN-58770000"
  | "INEA-BE7176FE"
  | "INEA-58789000";

export type StageDisplayUnit = "cm" | "m";

export type RetrospectiveStationThreshold = {
  readonly stationId?: HistoricalStationId;
  readonly id: string;
  readonly label: string;
  readonly stageCm: number;
  readonly nativeDisplayLabel: string;
  readonly referenceDate: string;
  readonly source: string;
};

export type OriginalTimezoneKind =
  | "UTC"
  | "GMT"
  | "BRT_UTC_MINUS_3"
  | "LOCAL_AMBIGUOUS_BRST_OR_BRT"
  | "DATE_ONLY_BRT";

export type HistoricalTimestampRecord = {
  readonly originalTimestamp: string;
  readonly originalTimezone: OriginalTimezoneKind;
  readonly utcIso: string | null;
  readonly displayBrt: string;
  readonly hasDstAmbiguity: boolean;
  readonly hasExcelSerialRoundingNote: boolean;
  readonly conversionNote: string | null;
};
