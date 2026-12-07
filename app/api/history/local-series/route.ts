import { NextRequest, NextResponse } from "next/server";
import { handleLocalSeriesRequest } from "@/lib/history/localHistoricalLoader";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const result = await handleLocalSeriesRequest(request.nextUrl.searchParams);
  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.headers,
  });
}
