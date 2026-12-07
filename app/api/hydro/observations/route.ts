import { NextRequest, NextResponse } from "next/server";
import { validateHydroMonitoringResponse } from "@/lib/hydro/contract";
import {
  buildHydroCacheControlHeader,
  validateHydroQueryParams,
} from "@/lib/hydro/httpPolicy";
import { ANA_DEMO_MODE, ANA_STATION_ID, type AnaReading } from "@/lib/hydro/anaContract";
import { anaRuntimeCacheClassification, readAnaRuntimeCache } from "@/lib/hydro/anaRuntimeCache";
import { readAnaSnapshot } from "@/lib/hydro/anaSnapshot";
import { createAnaSyntheticSnapshot } from "@/lib/hydro/anaSynthetic";
import { hydroMonitoringService } from "@/lib/hydro/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  if (params.getAll("provider").includes("ana")) {
    const headers = { "Cache-Control": "no-store" };
    if (params.getAll("provider").length !== 1 || params.getAll("station").length > 1 ||
        (params.has("station") && params.get("station") !== ANA_STATION_ID) ||
        [...params.keys()].some((key) => key !== "provider" && key !== "station")) {
      return NextResponse.json({ error: "invalid_ana_query" }, { status: 400, headers });
    }
    const reading: AnaReading = process.env.FLOODSIM_ANA_MODE === ANA_DEMO_MODE
      ? { status: "fresh", classification: "synthetic", snapshot: createAnaSyntheticSnapshot(new Date()) }
      : anaRuntimeCacheClassification() !== null
        ? await readAnaRuntimeCache()
        : await readAnaSnapshot();
    return NextResponse.json(reading, {
      status: reading.status === "unavailable" ? 503 : 200,
      headers,
    });
  }

  const queryCheck = validateHydroQueryParams(params);
  if (!queryCheck.ok) {
    return NextResponse.json(
      {
        error: queryCheck.error,
        message: queryCheck.message,
      },
      {
        status: queryCheck.status,
        headers: {
          "Cache-Control": "no-store",
        },
      },
    );
  }

  const observation = await hydroMonitoringService.getLatestObservation();

  if (!validateHydroMonitoringResponse(observation)) {
    return NextResponse.json(
      {
        error: "invalid_observation_contract",
        message:
          "Falha interna de validação do contrato de observação hidrológica.",
      },
      {
        status: 502,
        headers: {
          "Cache-Control": "no-store",
        },
      },
    );
  }

  const httpStatus =
    observation.status === "unavailable"
      ? 503
      : observation.status === "invalid"
        ? 502
        : 200;

  const cacheControl =
    httpStatus === 200 ? buildHydroCacheControlHeader(observation) : "no-store";

  return NextResponse.json(observation, {
    status: httpStatus,
    headers: {
      "Cache-Control": cacheControl,
      Vary: "Accept-Encoding",
    },
  });
}
