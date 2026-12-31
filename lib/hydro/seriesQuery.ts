import { Pool } from "pg";
import { ANA_ATTRIBUTION, ANA_STATION_ID, ANA_STATION_NAME } from "./anaContract.ts";
import { checkSummaryRange, summarizeStages, type AnaStageSummary } from "./anaArchive.ts";
import { isHydroSeries, type HydroSeries } from "./seriesContract.ts";
import { ANA_LIVE, isProtectedPilot, permitsHydro } from "./hydroRights.ts";
import { createPostgresAnaSharedStore, resolveAnaSharedPostgresConfig } from "./anaPostgresStore.ts";
import { createAnaSyntheticSnapshot } from "./anaSynthetic.ts";

// Exact, closed projection. Even a malformed store must not turn this into an export.
function project(p: AnaStageSummary) {
  const {classification,sourceClassification,stationId,resolution,startUtc,endUtc,firstM,
    lastM,firstAt,lastAt,minM,maxM,peakAt,count,valid,conflicts,maxGapMs,coverage,version} = p;
  return {classification,sourceClassification,stationId,resolution,startUtc,endUtc,firstM,
    lastM,firstAt,lastAt,minM,maxM,peakAt,count,valid,conflicts,maxGapMs,coverage,version};
}

export async function querySeries(params: URLSearchParams, env: Readonly<Record<string, string | undefined>> = process.env, now = Date.now) {
  const from=params.get("from") ?? "";
  const to=params.get("to") ?? "";
  const resolution=params.get("resolution");
  const invalid = {status:400, body:{error:"invalid_series_query"}};
  if (params.size!==6 || params.get("station")!==ANA_STATION_ID || params.get("provider")!=="ana" ||
      params.get("variable")!=="stage" || (resolution!=="hour" && resolution!=="day")) return invalid;
  try {checkSummaryRange(from,to,resolution);} catch { return invalid; }
  const demo = env.FLOODSIM_ANA_MODE==="demo";
  const mode = demo || env.FLOODSIM_ANA_MODE==="synthetic" ? "synthetic" : "observed";
  const result:HydroSeries = {
    classification:"derived", sourceClassification:mode, stationId:ANA_STATION_ID,
    stationName:ANA_STATION_NAME, attribution:ANA_ATTRIBUTION, from,to,resolution,canExport:false,
    summaries:[],status:"restricted",message:"Série sem permissão para esta consulta.",
  };
  if (mode==="observed" && (env.FLOODSIM_ANA_MODE!=="observed" ||
      !isProtectedPilot(env) || !permitsHydro({...ANA_LIVE,dataset:"summary"},"research"))) {
    return {status:403,body:result};
  }
  let pool: Pool | undefined;
  try {
    if (demo) {
      const rows=createAnaSyntheticSnapshot(new Date(now())).rows
        .filter(row=>row.measuredAt>=from && row.measuredAt<to).reverse();
      result.summaries=summarizeStages("synthetic",resolution,[],rows);
    } else {
      const config = resolveAnaSharedPostgresConfig(env);
      if (!config) throw new Error("storage unavailable");
      pool=new Pool(config);
      pool.on("error",()=>{ /* handled by the query and the sanitized fallback */ });
      const store=createPostgresAnaSharedStore({client:pool,now});
      result.summaries=(await store.readSummaries(mode,from,to,resolution)).map(project);
    }
    result.status=result.summaries.length ? "available":"empty";
    result.message=result.summaries.length ? "Resumos parciais em UTC. Cobertura instrumental não comprovada." :
      "Nenhum resumo disponível no intervalo solicitado.";
    if (!isHydroSeries(result)) throw new Error("invalid summary");
    return {status:200,body:result};
  } catch {
    return {status:503,body:{...result,summaries:[],status:"unavailable",message:"Consulta temporariamente indisponível."}};
  } finally {
    await pool?.end().catch(()=>undefined);
  }
}
