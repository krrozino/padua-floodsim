import { NextRequest, NextResponse } from "next/server";
import { handleLocalSeriesRequest } from "@/lib/history/localHistoricalLoader";
import { isLocalHistoricalArchiveEnabled, isLocalHistoryRequest } from "@/lib/history/localArchiveCapability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  const unavailable = (status: number) => NextResponse.json({
    status: "unavailable", reasonCode: "blocked_local_data", crosswalkValidated: false,
    message: "Série local indisponível neste ambiente.",
  }, { status, headers });
  if (!isLocalHistoricalArchiveEnabled()) return unavailable(503);
  if (!isLocalHistoryRequest(request.headers)) return unavailable(403);
  try {
    const result = await handleLocalSeriesRequest(request.nextUrl.searchParams);
    return NextResponse.json(result.body, { status: result.status, headers });
  } catch {
    return unavailable(503);
  }
}
