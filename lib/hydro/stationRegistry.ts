import { isProtectedPilot, ineaFeedApproved } from "./hydroRights.ts";
import type { HydroGaugeReference } from "./contract.ts";

export type OperationalStationProvider = "ana" | "inea";

export type OperationalStationRole =
  | "primary_target"
  | "upstream_inactive"
  | "local_disabled_by_default";

export type OperationalStationDefaultStatus =
  | "disabled_by_default"
  | "inactive_station";

export interface OperationalStationEntry {
  readonly stationId: string;
  readonly aliases: readonly string[];
  readonly provider: OperationalStationProvider;
  readonly stationName: string;
  readonly riverName: string;
  readonly institution: string;
  readonly role: OperationalStationRole;
  readonly isPrimaryTarget: boolean;
  readonly enabledByDefault: false;
  readonly defaultStatus: OperationalStationDefaultStatus;
  readonly nativeStageUnit: "cm" | "m";
  readonly nominalCadenceMinutes: number;
  readonly coordinates: {
    readonly latitude: number;
    readonly longitude: number;
    readonly crs: "EPSG:4326";
  } | null;
  readonly gaugeReference: HydroGaugeReference;
}

export const STATION_REGISTRY: readonly OperationalStationEntry[] = [
  {
    stationId: "58790002",
    aliases: ["58790002", "RHN-58790002"],
    provider: "ana",
    stationName: "Santo Antônio de Pádua II",
    riverName: "Rio Pomba",
    institution: "ANA / SGB-CPRM (RHN)",
    role: "primary_target",
    isPrimaryTarget: true,
    enabledByDefault: false,
    defaultStatus: "disabled_by_default",
    nativeStageUnit: "cm",
    nominalCadenceMinutes: 15,
    coordinates: null,
    gaugeReference: {
      stationCode: "58790002",
      rhnCode: "58790002",
      gaugeZeroMeters: 79.709,
      verticalDatum: "hgeoHNOR_IMBITUBA",
      attentionStageCm: 240,
      overflowStageCm: 310,
      crosswalkValidated: false,
    },
  },
  {
    stationId: "58788600",
    aliases: ["58788600", "RHN-58788600"],
    provider: "ana",
    stationName: "UHE Barra do Braúna Jusante",
    riverName: "Rio Pomba",
    institution: "ANA / ANEEL / BRAÚNA (RHN)",
    role: "upstream_inactive",
    isPrimaryTarget: false,
    enabledByDefault: false,
    defaultStatus: "inactive_station",
    nativeStageUnit: "cm",
    nominalCadenceMinutes: 60,
    coordinates: {
      latitude: -21.4453,
      longitude: -42.3919,
      crs: "EPSG:4326",
    },
    gaugeReference: {
      stationCode: "58788600",
      rhnCode: "58788600",
      gaugeZeroMeters: null,
      verticalDatum: null,
      attentionStageCm: null,
      overflowStageCm: null,
      crosswalkValidated: false,
    },
  },
  {
    stationId: "58770000",
    aliases: ["58770000", "RHN-58770000"],
    provider: "ana",
    stationName: "Cataguases",
    riverName: "Rio Pomba",
    institution: "ANA / SGB-CPRM (RHN)",
    role: "upstream_inactive",
    isPrimaryTarget: false,
    enabledByDefault: false,
    defaultStatus: "inactive_station",
    nativeStageUnit: "cm",
    nominalCadenceMinutes: 15,
    coordinates: {
      latitude: -21.3894,
      longitude: -42.6964,
      crs: "EPSG:4326",
    },
    gaugeReference: {
      stationCode: "58770000",
      rhnCode: "58770000",
      gaugeZeroMeters: null,
      verticalDatum: null,
      attentionStageCm: null,
      overflowStageCm: null,
      crosswalkValidated: false,
    },
  },
  {
    stationId: "213042120",
    aliases: ["213042120", "INEA-213042120"],
    provider: "inea",
    stationName: "Santo Antônio de Pádua",
    riverName: "Rio Pomba",
    institution: "INEA — Instituto Estadual do Ambiente (Alerta de Cheias)",
    role: "local_disabled_by_default",
    isPrimaryTarget: false,
    enabledByDefault: false,
    defaultStatus: "disabled_by_default",
    nativeStageUnit: "m",
    nominalCadenceMinutes: 15,
    coordinates: {
      latitude: -21.511110305786,
      longitude: -42.207527160645,
      crs: "EPSG:4326",
    },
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
  {
    stationId: "58789000",
    aliases: ["58789000", "INEA-BE7176FE", "INEA-58789000", "BE7176FE"],
    provider: "inea",
    stationName: "Ponte Paraoquena",
    riverName: "Rio Pomba",
    institution: "INEA — Instituto Estadual do Ambiente",
    role: "upstream_inactive",
    isPrimaryTarget: false,
    enabledByDefault: false,
    defaultStatus: "inactive_station",
    nativeStageUnit: "m",
    nominalCadenceMinutes: 15,
    coordinates: {
      latitude: -21.49539,
      longitude: -42.25336,
      crs: "EPSG:4326",
    },
    gaugeReference: {
      stationCode: "58789000",
      rhnCode: "58789000",
      gaugeZeroMeters: null,
      verticalDatum: null,
      attentionStageCm: null,
      overflowStageCm: null,
      crosswalkValidated: false,
    },
  },
] as const;

/**
 * Looks up a registered station by canonical ID or known alias (e.g., `INEA-BE7176FE` -> `58789000`).
 * If `provider` is supplied, restricts matches to that provider.
 */
export function findStationEntry(
  stationInput: string | null | undefined,
  provider?: OperationalStationProvider,
): OperationalStationEntry | null {
  if (typeof stationInput !== "string") return null;
  const trimmed = stationInput.trim();
  if (!trimmed) return null;
  const normalized = trimmed.toUpperCase();

  for (const entry of STATION_REGISTRY) {
    if (provider && entry.provider !== provider) continue;
    if (
      entry.stationId.toUpperCase() === normalized ||
      entry.aliases.some((alias) => alias.toUpperCase() === normalized)
    ) {
      return entry;
    }
  }
  return null;
}

export function resolveCanonicalStationId(
  stationInput: string | null | undefined,
  provider?: OperationalStationProvider,
): string | null {
  return findStationEntry(stationInput, provider)?.stationId ?? null;
}

export function listStationsByProvider(
  provider: OperationalStationProvider,
): readonly OperationalStationEntry[] {
  return STATION_REGISTRY.filter((entry) => entry.provider === provider);
}

/**
 * Evaluates whether a registered station is enabled in the given environment.
 * All stations are disabled by default:
 * - `58790002` (ANA primary): enabled ONLY when `FLOODSIM_ANA_MODE` is `"demo"`, `"synthetic"`, or `"observed"`.
 * - `213042120` (INEA): feed rights required even with the legacy flag.
 * - `58788600`, `58770000`, `58789000` (`INEA-BE7176FE`): always inactive (`false`).
 */
export function isStationEnabled(
  stationOrId: OperationalStationEntry | string,
  env: Readonly<Record<string, string | undefined>> = {},
): boolean {
  const entry =
    typeof stationOrId === "string" ? findStationEntry(stationOrId) : stationOrId;
  if (!entry) return false;

  if (entry.defaultStatus === "inactive_station") {
    return false;
  }

  const anaMode = env.FLOODSIM_ANA_MODE;
  if (entry.provider === "ana" && entry.stationId === "58790002") {
    return (
      anaMode === "demo" || anaMode === "synthetic" || (anaMode === "observed" && isProtectedPilot(env))
    );
  }

  if (entry.provider === "inea" && entry.stationId === "213042120") {
    if (anaMode === "demo" || anaMode === "synthetic") return false;
    return ineaFeedApproved() && env.FLOODSIM_ENABLE_LIVE_INEA === "true";
  }

  return false;
}

export function getActiveStationIds(
  env: Readonly<Record<string, string | undefined>> = {},
): string[] {
  return STATION_REGISTRY.filter((entry) => isStationEnabled(entry, env)).map(
    (entry) => entry.stationId,
  );
}

export function getInactiveStationIds(
  env: Readonly<Record<string, string | undefined>> = {},
): string[] {
  return STATION_REGISTRY.filter((entry) => !isStationEnabled(entry, env)).map(
    (entry) => entry.stationId,
  );
}
