import { ANA_STATION_ID } from "./anaContract.ts";

type Environment = Readonly<Record<string, string | undefined>>;
type Operation = "query" | "schedule" | "temporary" | "archive" | "derive" | "research" | "public" | "export" | "bulk";
type Dataset = "telemetry" | "summary" | "historical";
type Variable = "stage" | "rain" | "flow";

interface Scope {
  provider: "ana" | "inea";
  stationId: string;
  dataset: Dataset;
  variable: Variable;
}

// Grants are conjunctive. A display decision never grants a right to export.
// The owner's 2026-12-17 ANA evidence does not extend to other stations.
export function permitsHydro(scope: Scope, operation: Operation): boolean {
  if (scope.provider === "ana" && scope.stationId === ANA_STATION_ID &&
      scope.variable === "stage") {
    switch (scope.dataset) {
      case "telemetry": return ["query", "schedule", "temporary", "derive", "research"].includes(operation);
      case "summary": return ["archive", "research"].includes(operation);
      case "historical": return operation === "research";
    }
  }
  if (scope.provider === "inea" && scope.stationId === "213042120" &&
      scope.dataset === "historical" && ["stage","rain"].includes(scope.variable)) {
    return operation === "research";
  }
  return false;
}

export const ANA_LIVE = {
  provider: "ana", stationId: ANA_STATION_ID, dataset: "telemetry", variable: "stage",
} as const;

export function isProtectedPilot(env: Environment) {
  if (env.FLOODSIM_ANA_PILOT_APPROVED !== "true") return false;
  // No public deployment or accidental fallback from hosted to local.
  if (env.VERCEL || env.VERCEL_ENV || env.VERCEL_TARGET_ENV) {
    return env.VERCEL_ENV === "preview" && env.FLOODSIM_PROTECTED_PREVIEW === "true" &&
      (!env.VERCEL_TARGET_ENV || env.VERCEL_TARGET_ENV === "preview") &&
      env.VERCEL_GIT_COMMIT_REF !== "test-academic";
  }
  return env.NODE_ENV !== "production";
}

export function assertAnaCollectionApproved(env: Environment) {
  if (!isProtectedPilot(env) || !permitsHydro(ANA_LIVE, "schedule") ||
      !permitsHydro(ANA_LIVE, "temporary") || !permitsHydro(ANA_LIVE, "derive") ||
      !permitsHydro({...ANA_LIVE, dataset:"summary"}, "archive")) {
    throw new Error("ANA pilot approval required");
  }
}

export function ineaFeedApproved() {
  return permitsHydro({ provider:"inea", stationId:"213042120", dataset:"telemetry", variable:"stage" }, "schedule");
}
