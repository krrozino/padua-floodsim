import { NextRequest, NextResponse } from "next/server";
import { handleHydroDiagnosticsRequest } from "@/lib/hydro/httpPolicy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const result = await handleHydroDiagnosticsRequest(
    request.nextUrl.searchParams,
  );
  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.headers,
  });
}
