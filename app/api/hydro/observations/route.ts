import { guardHydroRead } from "@/lib/hydro/readPolicy";
import { NextRequest, NextResponse } from "next/server";
import { handleHydroObservationsRequest } from "@/lib/hydro/httpPolicy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const status = guardHydroRead(request);
  if (status !== 200) return NextResponse.json(
    { error: status === 403 ? "restricted" : "rate_limited" },
    { status, headers: { "Cache-Control":"no-store", ...(status===429 ? {"Retry-After":"60"} : {}) } },
  );
  const result = await handleHydroObservationsRequest(
    request.nextUrl.searchParams,
  );
  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.headers,
  });
}
