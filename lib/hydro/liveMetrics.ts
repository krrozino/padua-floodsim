import { ANA_UNCONFIRMED_OFFSET, ANA_WINDOW_MS, type AnaSnapshot } from "./anaContract.ts";
import { computeExactRateCmPerHour, isUtcIsoTimestamp } from "./temporalContract.ts";

const minute = 60_000;
const windows = {"15m":15,"1h":60,"3h":180,"6h":360,"12h":720,"24h":1440} as const;
type Delta = keyof typeof windows;
type Point = { time: number; value: number };
type Direction = "rising" | "falling" | "stable" | "indeterminate";

// In the absence of an instrument specification, cadence is accepted only for
// the fixture or when at least 4 consecutive intervals agree on a grid.
function grid(points: Point[], demo: boolean) {
  const intervals = points.slice(1).map((p,i) => p.time - points[i].time);
  if (demo) return intervals.every(n => n % (15 * minute) === 0) ? 15 * minute : null;
  const step = Math.min(...intervals);
  if (step < minute || step > 60 * minute || step % minute ||
      intervals.some(n => n % step !== 0)) return null;
  let run = 0;
  for (const d of intervals) {
    run = d === step ? run + 1 : 0;
    if (run >= 4) return step;
  }
  return null;
}

export function computeLiveMetrics(snapshot: AnaSnapshot | null, hours: 6 | 12 | 24 = 24) {
  const flags = new Set<string>();
  const end = snapshot && isUtcIsoTimestamp(snapshot.retrievedAt) ? Date.parse(snapshot.retrievedAt) : NaN;
  const start = end - hours * 60 * minute;
  const byTime = new Map<number, number | null>();
  const quality = snapshot?.quality;
  let duplicates = quality?.duplicates ?? 0;
  let conflicts = 0;
  let received = 0;
  if (quality?.outOfOrder) flags.add("out_of_order");
  if (quality?.revisions) flags.add("revised");
  if (snapshot?.sourceOffset === ANA_UNCONFIRMED_OFFSET) flags.add("clock_unknown");
  for (const r of snapshot?.rows ?? []) {
    if (!isUtcIsoTimestamp(r.measuredAt) || !Number.isFinite(end)) {
      flags.add("invalid_timestamp");
      continue;
    }
    const time = Date.parse(r.measuredAt);
    if (time > end) { flags.add("future"); continue; }
    // A 6 h pair can start 6 h 05 min before retrieval if the last sample is
    // 5 min old. Keep its reference separate from statistics for (start, end].
    if (time < end - ANA_WINDOW_MS) continue;
    const inWindow = time > start;
    if (inWindow) received++;
    const value = Number.isFinite(r.stageM) && !r.conflict ? r.stageM : null;
    if (inWindow && r.conflict) { flags.add("conflict"); conflicts++; }
    else if (inWindow && value === null) flags.add("missing");
    if (byTime.has(time)) {
      if (byTime.get(time) === value) {
        if (inWindow) duplicates++;
      } else {
        if (inWindow) { flags.add("conflict"); conflicts++; }
        byTime.set(time, null);
      }
    } else byTime.set(time, value);
  }
  if (duplicates) flags.add("duplicate");
  const points = Array.from(byTime, ([time,value])=>({time,value}))
    .filter((p):p is Point => p.value !== null).sort((a,b)=>a.time-b.time);
  // Right-closed coverage. A sample on the left boundary is only a delta reference.
  const sample = points.filter(p => p.time > start);
  const cadence = flags.has("clock_unknown") || !Number.isFinite(end)
    ? null : grid(sample, snapshot?.classification === "synthetic");
  const expected = cadence && (end-start) % cadence === 0 ? (end-start)/cadence : null;
  if (!cadence) flags.add("unknown_cadence");
  const latest = sample.at(-1);
  const values = sample.map(p=>p.value).sort((a,b)=>a-b);
  const valid = values.length;
  const gaps = sample.slice(1).map((p,i)=>p.time-sample[i].time);
  const longer = cadence ? gaps.filter(d=>d>cadence) : [];
  if (longer.length || (expected && valid < expected)) flags.add("gap");
  if (!valid) flags.add("no_valid_stage");
  const deltasCm = {} as Record<Delta,number|null>;
  for (const key of Object.keys(windows) as Delta[]) {
    const ref = latest && windows[key] <= hours * 60
      ? byTime.get(latest.time - windows[key]*minute) : null;
    deltasCm[key] = latest && ref != null ? Math.round((latest.value-ref)*10000)/100 : null;
  }
  const hour = latest && sample.filter(p=>p.time >= latest.time-60*minute);
  const first = hour?.[0];
  let direction: Direction = "indeterminate";
  let rateCmPerHour: number|null = null;
  const stableTail = sample.slice(-9);
  const flat = stableTail.length >= 9 && stableTail.every(p=>p.value === latest?.value);
  if (flat) flags.add("possible_stuck_signal");
  if (!flat && first && latest && cadence && hour && hour.length >= 3 &&
      latest.time - first.time === 60*minute && hour.slice(1).every((p,i)=>p.time-hour[i].time === cadence)) {
    rateCmPerHour = computeExactRateCmPerHour({h1Cm:first.value*100,t1Ms:first.time,
      h2Cm:latest.value*100,t2Ms:latest.time});
    if (rateCmPerHour != null) direction = Math.abs(rateCmPerHour)<1 ? "stable" :
      rateCmPerHour>0 ? "rising" : "falling";
  } else flags.add("insufficient_trend_support");
  const middle = Math.floor(valid/2);
  const maxM = values.at(-1) ?? null;
  return {
    version:"stage-qc-v1", direction, rateCmPerHour, deltasCm, expected, valid, received,
    duplicates, revisions:quality?.revisions ?? 0, conflicts, gapCount:longer.length,
    largestInternalGapMinutes:cadence ? Math.max(0,...longer)/minute : null,
    cadenceMinutes:cadence ? cadence/minute : null,
    coveragePercent: expected && valid<=expected ? Math.round(1000*valid/expected)/10 : null,
    meanM: valid ? values.reduce((sum,n)=>sum+n,0)/valid : null,
    medianM: valid ? (values[middle]+values[Math.floor((valid-1)/2)])/2 : null,
    amplitudeM: valid ? values[valid-1]-values[0] : null,
    minM:values[0] ?? null,maxM,peakAt:valid ? new Date(sample.find(p=>p.value===maxM)!.time).toISOString() : null,
    flags:[...flags],
  };
}

// Never sum overlaps, incomplete windows, instant readings or unverified resets.
export function rainfallTotals(readings: readonly {
  endUtc:string; durationMinutes:number; mm:number|null; kind:"increment"|"accumulated"|"instant";
  complete:boolean;
}[], endUtc:string) {
  const totals: Record<string,number|null> = {};
  for (const h of [1,3,6,12,24]) {
    const end = Date.parse(endUtc);
    const start = end-h*60*minute;
    const rows = readings.filter(r=>isUtcIsoTimestamp(r.endUtc) && Date.parse(r.endUtc)>start &&
      Date.parse(r.endUtc)<=end).sort((a,b)=>a.endUtc.localeCompare(b.endUtc));
    const direct = rows.filter(r=>r.kind==="accumulated" && r.endUtc===endUtc && r.durationMinutes===60*h);
    const sequence = direct.length ? direct : rows.filter(r=>r.kind==="increment");
    let cursor=start;
    let sum=0;
    const complete = isUtcIsoTimestamp(endUtc) && sequence.every(r=>{
      const t=Date.parse(r.endUtc);
      if (!r.complete || r.mm===null || !Number.isFinite(r.mm) || r.mm<0 ||
          r.durationMinutes<=0 || cursor!==t-r.durationMinutes*minute) return false;
      cursor=t;
      sum+=r.mm;
      return true;
    });
    totals[h+"h"]=complete && cursor===end ? sum : null;
  }
  return totals;
}
