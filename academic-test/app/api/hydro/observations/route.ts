import { NextRequest, NextResponse } from "next/server";
import { ANA_STATION_ID, type AnaReading } from "@/lib/hydro/anaContract";
import { createAnaSyntheticSnapshot } from "@/lib/hydro/anaSynthetic";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

export function GET({ nextUrl }: NextRequest) {
  const params = nextUrl.searchParams;
  if (!params.getAll("provider").includes("ana")) {
    return NextResponse.json({ status: "unavailable", reason: "inea_disabled" }, { status: 503, headers });
  }
  if (params.getAll("provider").length !== 1 || params.getAll("station").length > 1 ||
      (params.has("station") && params.get("station") !== ANA_STATION_ID) ||
      [...params.keys()].some((key) => key !== "provider" && key !== "station")) {
    return NextResponse.json({ error: "invalid_ana_query" }, { status: 400, headers });
  }
  const reading: AnaReading = {
    status: "fresh", classification: "synthetic", snapshot: createAnaSyntheticSnapshot(new Date()),
  };
  return NextResponse.json(reading, { headers });
}
