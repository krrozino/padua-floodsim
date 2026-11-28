import type { GeoPoint } from "../sgb/location.ts";
import type { SgbFloodLevelCm } from "../sgb/stages.ts";

/**
 * Canonical information classes enforced by AGENTS.md and OBSERVATION_CONTRACT.md.
 * Public historical modules never expose `mock` data.
 */
export type HistoricalInformationClass =
  | "observed"
  | "processed"
  | "official_reference"
  | "derived";

/**
 * Independent hydrological station identifiers audited for the Rio Pomba basin.
 * Never merge or apply arbitrary offsets across these identifiers.
 */
export type HistoricalStationId =
  | "RHN-58790002"
  | "INEA-213042120"
  | "RHN-58788600"
  | "RHN-58770000"
  | "INEA-58789000";

export type StageDisplayUnit = "cm" | "m";

export type RetrospectiveStationThreshold = {
  readonly id: string;
  readonly label: string;
  readonly stageCm: number;
  readonly nativeDisplayLabel: string;
  readonly referenceDate: string;
  readonly source: string;
};

/** A bulletin table is a dated reference, with independent publication and validity metadata. */
export type OperationalThresholdReference = {
  readonly eventId: string | null;
  readonly stationId: HistoricalStationId;
  readonly tableReferenceDate: string;
  readonly tableReferenceTime: string;
  readonly tableReferenceTimezone: string | null;
  readonly publicationDate: string | null;
  readonly documentaryDiscrepancy: { readonly openingTextDate: string } | null;
  readonly observedStageCm: number;
  readonly forecastStageCm: number;
  readonly floodThresholdCm: number;
  readonly sourceUrl: string;
  readonly sourcePage: number;
  readonly stationIdentificationProvenanceId: string;
  readonly validity: "unknown";
  readonly verification: "public_indexed_table_text";
};

export type HistoricalStationReference = {
  readonly id: HistoricalStationId;
  readonly shortName: string;
  readonly officialName: string;
  readonly codesLabel: string;
  readonly institution: string;
  readonly operator: string;
  readonly river: string;
  readonly roleLabel: string;
  readonly nativeStageUnit: StageDisplayUnit;
  readonly nominalCadenceMinutes: number | null;
  readonly drainageAreaKm2: number | null;
  readonly gaugeZeroMeters: number | null;
  readonly gaugeZeroStatusNote: string;
  readonly verticalDatum: string | null;
  readonly verticalDatumStatus: "confirmed" | "unconfirmed" | "not_applicable";
  readonly coordinatesWgs84: GeoPoint | null;
  readonly coordinateStatusNote: string;
  readonly retrospectiveThresholds: readonly RetrospectiveStationThreshold[];
  readonly sgbCrosswalkValidated: boolean;
  readonly independenceConstraintNote: string;
  readonly historicalAuditStatus:
    | "audited_primary_target"
    | "audited_independent_local"
    | "audited_upstream"
    | "inventory_only_not_audited";
  readonly officialUrl: string;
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

export type SecondaryPeakReport = {
  readonly valueCm: number;
  readonly nativeLabel: string;
  readonly sourceTitle: string;
  readonly informationClass: HistoricalInformationClass;
  readonly isSecondaryPressOrBulletin: boolean;
  readonly isPeriodAggregate?: boolean;
  readonly note: string;
};

export type ThresholdDurationAggregationScope =
  | "single_event"
  | "multi_event_or_annual_aggregate";

/** The document records the endpoints. Their elapsed time is a derived quantity. */
export type DocumentedTimeInterval = {
  readonly overflowAt: string;
  readonly belowThresholdAt: string;
  readonly sourceProvenanceId: string;
  readonly sourceLabel: string;
  readonly sourcePage: number;
};

/**
 * Keeps merged windows, nominal sample support and continuity evidence separate.
 * Full nominal cadence inferred from metadata gives the span between the first
 * and last samples. It does not resolve river behavior between measurements.
 * Period totals are separate from event windows.
 */
export type StationThresholdDuration = {
  readonly thresholdLabel: string;
  readonly thresholdNativeValue: string;
  readonly aggregationScope: ThresholdDurationAggregationScope;
  readonly mergedWindowSpanHours: number | null;
  readonly readingsAboveCount: number | null;
  readonly nominalSampleSupportHours: number | null;
  readonly unaccountedSlotsInWindow: number | null;
  readonly inferredConsecutiveSampleSpanHours: number | null;
  readonly provenContinuousHours: number | null;
  readonly legacyDurationAttribution?: {
    readonly hours: number;
    readonly source: "prior_catalog";
    readonly originalSourceStatus: "unconfirmed";
  };
  readonly documentedTimeInterval?: DocumentedTimeInterval;
  readonly aggregateHoursReported: number | null;
  readonly includesMergedGapsOrRecessions: boolean;
  readonly sourceLabel: string;
  readonly note: string | null;
};

export type HistoricalSeriesAvailability =
  | "available_authorized"
  | "blocked_local_data"
  | "blocked_authorization"
  | "unavailable_source_gap";

export type StationEventAvailability =
  | "verified_telemetry"
  | "verified_documentary_peak"
  | "unavailable_critical_gap"
  | "suspect_flatline"
  | "partial_coverage_unusable"
  | "not_audited_for_period";

export type DatumContinuityStatus =
  | "verified_leveling_record"
  | "unverified_internal_consistency_only"
  | "unverified_no_leveling_record"
  | "not_applicable_independent_station";

export type StationEventObservation = {
  readonly stationId: HistoricalStationId;
  readonly informationClass: HistoricalInformationClass;
  readonly availability: StationEventAvailability;
  readonly usableForComparison: boolean;
  readonly datumContinuityVerified: boolean;
  readonly datumContinuityStatus: DatumContinuityStatus;
  readonly datumContinuityEvidence: string | null;
  readonly datumContinuityNote: string;
  readonly peakStageCm: number | null;
  readonly rawPeakValue: number | null;
  readonly rawPeakUnit: StageDisplayUnit;
  readonly secondaryPeaks: readonly SecondaryPeakReport[];
  readonly peakTimestamp: HistoricalTimestampRecord | null;
  readonly peakDischargeM3s: number | null;
  readonly dischargeNote: string | null;
  readonly accumulatedRainMm: number | null;
  readonly rainStationLabel: string | null;
  readonly rainWindowNote: string | null;
  readonly operationalThresholdReferences?: readonly OperationalThresholdReference[];
  readonly thresholdDurations: readonly StationThresholdDuration[];
  /** Event-window coverage percentage ONLY (`null` when only monthly/annual aggregates exist). */
  readonly coveragePct: number | null;
  /** Explicit monthly/annual context statistics kept strictly separate from event-window metrics. */
  readonly periodAggregateNote: string | null;
  readonly qualitySummary: string;
  readonly gapsAndInconsistencies: readonly string[];
  readonly verticalReferenceLabel: string;
  readonly seriesAvailability: HistoricalSeriesAvailability;
  readonly seriesAvailabilityNote: string;
  readonly provenanceIds: readonly string[];
};

export type ProvenanceArtifact = {
  readonly id: string;
  readonly title: string;
  readonly institution: string;
  readonly url: string;
  readonly sha256: string | null;
  readonly sizeBytes: number | null;
  readonly versionOrDate: string;
  readonly informationClass: HistoricalInformationClass;
  readonly accessStatus:
    | "verified_public"
    | "verified_repo_manifest"
    | "blocked_local_data"
    | "blocked_direct_access"
    | "timeout_in_cloud";
  readonly verificationNote?: string;
  readonly usageAndRedistribution: string;
};

export type ExternalPhotoAttribution = {
  readonly photographerOrCredit: string;
  readonly captureOrPublicationDate: string;
  readonly verifiedLocation: string;
  readonly usageRights: string;
  readonly externalOnlyReason: string;
};

export type DocumentaryEvidenceKind =
  | "municipal_decree"
  | "technical_report"
  | "civil_defense_record"
  | "academic_study"
  | "press_report"
  | "external_photograph"
  | "project_audit";

export type DocumentaryFloodEvidence = {
  readonly id: string;
  readonly kind: DocumentaryEvidenceKind;
  readonly title: string;
  readonly authorOrInstitution: string;
  readonly publishedDate: string | null;
  readonly documentDate?: string;
  readonly provenanceId?: string;
  readonly url: string;
  readonly sha256: string | null;
  readonly locationDescription: string | null;
  readonly summary: string;
  readonly usageRights: string;
  readonly photoAttribution: ExternalPhotoAttribution | null;
};

/**
 * Explicit separation between hydrological threshold exceedance on a gauge and
 * confirmed urban flooding documented by official/field sources.
 */
export type HistoricalEventClassification =
  | "documented_urban_flood"
  | "elevated_hydrological_event";

export type DocumentaryBasisLevel =
  | "primary_official_act_and_report"
  | "secondary_press_citing_civil_defense"
  | "hydrological_telemetry_only";

/**
 * Spatial representation categories mandated by Section 7 (Mapa Histórico):
 * - `observed_flood_extent`: inundação observada (georreferenciada em campo/sensoriamento)
 * - `official_modeled_extent`: extensão oficial modelada (cota exata publicada pelo SGB)
 * - `derived_representation`: representação derivada (ex.: comparação topológica A×B entre cotas SGB adjacentes, sem interpolar mancha)
 * - `approximate_reference_scenario`: cenário aproximado (cota discreta SGB mais próxima em estação/datum compatíveis)
 * - `independent_unconfirmed_exploration`: exploração independente de cenário SGB sem equivalência altimétrica histórica confirmada
 * - `blocked_incompatible_reference`: associação espacial bloqueada por incompatibilidade de estação, datum ou faixa de cotas
 */
export type HistoricalSpatialRepresentationKind =
  | "observed_flood_extent"
  | "official_modeled_extent"
  | "derived_representation"
  | "approximate_reference_scenario"
  | "independent_unconfirmed_exploration"
  | "blocked_incompatible_reference";

export type HistoricalFloodEvent = {
  readonly id: string;
  readonly candidateEventId: string | null;
  readonly title: string;
  readonly periodLabel: string;
  readonly year: number;
  readonly startDateIso: string;
  readonly endDateIso: string;
  readonly windowTimestampNote: string;
  readonly classification: HistoricalEventClassification;
  readonly documentaryBasisLevel: DocumentaryBasisLevel;
  readonly classificationRationale: string;
  readonly primaryStationId: HistoricalStationId;
  readonly summary: string;
  readonly hydrologicalContext: string;
  readonly urbanImpactSummary: string | null;
  readonly stationObservations: readonly StationEventObservation[];
  readonly documentaryEvidence: readonly DocumentaryFloodEvidence[];
  readonly keyDivergencesAndCaveats: readonly string[];
  readonly controlPointIds: readonly string[];
};

export type HistoricalMapBlockCode =
  | "missing_sgb_station_observation"
  | "unverified_datum_continuity"
  | "outside_sgb_modeled_range";

export type IndependentSgbExplorationOption = {
  readonly nominalObservedPeakCm: number;
  readonly nominalSingleStageCm: SgbFloodLevelCm;
  readonly nominalBracketingStagesCm: readonly [
    SgbFloodLevelCm,
    SgbFloodLevelCm,
  ] | null;
  readonly disclaimer: string;
};

export type HistoricalMapAssociation =
  | {
      readonly status: "compatible";
      readonly historicalEquivalenceConfirmed: true;
      readonly eventId: string;
      readonly eventTitle: string;
      readonly eventPeriodLabel: string;
      readonly stationId: "RHN-58790002";
      readonly verticalDatum: "hgeoHNOR_IMBITUBA";
      readonly datumContinuityEvidence: string;
      readonly observedPeakCm: number;
      readonly isExactSgbStage: boolean;
      readonly primaryRepresentationKind:
        | "official_modeled_extent"
        | "approximate_reference_scenario";
      readonly recommendedSingleStageCm: SgbFloodLevelCm;
      readonly stageOffsetFromPeakCm: number;
      readonly bracketingCompareStagesCm: readonly [
        SgbFloodLevelCm,
        SgbFloodLevelCm,
      ] | null;
      readonly observedExtentAvailable: false;
      readonly taxonomyNotes: {
        readonly observedFloodExtent: string;
        readonly officialModeledExtent: string;
        readonly derivedRepresentation: string;
        readonly approximateScenario: string;
      };
      readonly nonExactWarning: string;
    }
  | {
      readonly status: "blocked";
      readonly historicalEquivalenceConfirmed: false;
      readonly blockCode: HistoricalMapBlockCode;
      readonly eventId: string;
      readonly representationKind: "blocked_incompatible_reference";
      readonly observedExtentAvailable: false;
      readonly reason: string;
      readonly independentScenarioExploration: IndependentSgbExplorationOption | null;
      readonly taxonomyNotes: {
        readonly observedFloodExtent: string;
        readonly officialModeledExtent: string;
        readonly derivedRepresentation: string;
        readonly approximateScenario: string;
      };
    };

export type ControlPointCategory =
  | "urban_square"
  | "fluvial_island"
  | "marginal_avenue"
  | "bridge_or_footbridge"
  | "critical_facility"
  | "tributary_urban_area";

export type ControlPointEvidenceState =
  | "water_present"
  | "water_absent"
  | "unknown";

export type ControlPointEventRecord = {
  readonly eventId: string;
  readonly state: ControlPointEvidenceState;
  readonly evidenceSummary: string;
  readonly sourceIds: readonly string[];
};

export type HistoricalControlPoint = {
  readonly id: string;
  readonly name: string;
  readonly category: ControlPointCategory;
  readonly neighborhoodOrSector: string;
  readonly coordinatesWgs84: GeoPoint | null;
  readonly coordinateStatus: "verified_cartographic" | "unverified_kept_null";
  readonly coordinateProvenance: string;
  readonly featureGeometryNote: string;
  readonly sgbReferenceBehaviorNote: string;
  readonly validationUsageNote: string;
  readonly eventRecords: readonly ControlPointEventRecord[];
};
