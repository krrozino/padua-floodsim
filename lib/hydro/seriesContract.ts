import { ANA_ATTRIBUTION, ANA_STATION_ID, ANA_STATION_NAME, type AnaMode } from "./anaContract.ts";
import { ANA_ARCHIVE_VERSION, checkSummaryRange, type AnaResolution, type AnaStageSummary } from "./anaArchive.ts";
import { isUtcIsoTimestamp } from "./temporalContract.ts";

export type { AnaStageSummary };
export interface HydroSeries {
  status: "available" | "empty" | "restricted" | "unavailable";
  classification: "derived";
  sourceClassification: AnaMode;
  stationId: typeof ANA_STATION_ID;
  stationName: string;
  attribution: string;
  from: string;
  to: string;
  resolution: AnaResolution;
  summaries: AnaStageSummary[];
  canExport: false;
  message: string;
}

export function isHydroSeries(body: unknown): body is HydroSeries {
  if (!body || typeof body !== "object") return false;
  const s = body as HydroSeries;
  if (!["available","empty","restricted","unavailable"].includes(s.status) ||
      s.classification !== "derived" || !["observed","synthetic"].includes(s.sourceClassification) ||
      s.stationId !== ANA_STATION_ID || s.stationName !== ANA_STATION_NAME ||
      s.attribution !== ANA_ATTRIBUTION || s.canExport !== false || typeof s.message !== "string" ||
      !Array.isArray(s.summaries) || s.summaries.length > 744 ||
      (s.status === "available") !== (s.summaries.length > 0)) return false;
  try { checkSummaryRange(s.from,s.to,s.resolution); } catch { return false; }
  const span = (s.resolution === "hour" ? 1 : 24) * 3_600_000;
  let previous = s.from;
  return s.summaries.every(p=>{
    if (!p || p.stationId !== s.stationId || p.sourceClassification !== s.sourceClassification ||
        p.resolution !== s.resolution || p.version !== ANA_ARCHIVE_VERSION ||
        p.classification !== "derived" || !isUtcIsoTimestamp(p.startUtc) || !isUtcIsoTimestamp(p.endUtc) ||
        p.startUtc < previous || p.endUtc > s.to ||
        Date.parse(p.startUtc) % span !== 0 || Date.parse(p.endUtc)-Date.parse(p.startUtc) !== span ||
        ![p.count,p.conflicts,p.valid].every(n=>Number.isSafeInteger(n) && n>=0) ||
        !p.count || p.valid+p.conflicts>p.count || p.coverage !== null ||
        (p.valid < 2 && p.maxGapMs !== null)) return false;
    previous=p.endUtc;
    const dates=[p.firstAt,p.lastAt,p.peakAt];
    const values=[p.minM,p.maxM,p.firstM,p.lastM];
    if (!p.valid) return [...dates,...values].every(v=>v===null);
    if (!dates.every(t=>isUtcIsoTimestamp(t) && t>=p.startUtc && t<p.endUtc) ||
        !values.every(n=>n!==null && Number.isFinite(n) && n>=p.minM! && n<=p.maxM!) ||
        p.firstAt! > p.peakAt! || p.peakAt! > p.lastAt! ||
        (p.peakAt === p.firstAt) !== (p.firstM === p.maxM) ||
        (p.peakAt === p.lastAt && p.lastM !== p.maxM)) return false;
    if (p.valid === 1) return p.firstAt === p.lastAt && p.minM === p.maxM;
    const elapsed = Date.parse(p.lastAt!) - Date.parse(p.firstAt!);
    return p.maxGapMs !== null && Number.isSafeInteger(p.maxGapMs) &&
      p.maxGapMs > 0 && p.maxGapMs <= elapsed && p.maxGapMs * (p.valid - 1) >= elapsed;
  });
}
