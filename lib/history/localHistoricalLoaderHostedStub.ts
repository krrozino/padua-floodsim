export async function handleLocalSeriesRequest(searchParams: URLSearchParams) {
  return {
    status: 503,
    headers: { "Cache-Control": "no-store" },
    body: {
      status: "unavailable" as const,
      eventId: searchParams.get("eventId") ?? "",
      stationId: searchParams.get("stationId") ?? "",
      reasonCode: "blocked_local_data" as const,
      message:
        "BLOCKED_LOCAL_DATA: leitura de séries históricas em diretório local está desativada no ambiente serverless hospedado.",
      crosswalkValidated: false as const,
      conflicts: [] as const,
      unresolvedConflictCount: 0,
    },
  };
}
