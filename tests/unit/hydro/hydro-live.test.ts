import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ANA_STATION_ID, isAnaReading, isAnaSnapshot, type AnaSnapshot } from "../../../lib/hydro/anaContract.ts";
import { normalizeAnaSeries, resolveAnaTelemetryOffset } from "../../../lib/hydro/anaSeries.ts";
import { createAnaSyntheticSnapshot } from "../../../lib/hydro/anaSynthetic.ts";
import { computeLiveMetrics, rainfallTotals } from "../../../lib/hydro/liveMetrics.ts";
import { assertAnaCollectionApproved, ANA_LIVE, permitsHydro } from "../../../lib/hydro/hydroRights.ts";
import { handleHydroObservationsRequest } from "../../../lib/hydro/httpPolicy.ts";
import { querySeries } from "../../../lib/hydro/seriesQuery.ts";
import { isHydroSeries } from "../../../lib/hydro/seriesContract.ts";
import { createHydroReadGuard } from "../../../lib/hydro/readPolicy.ts";
import { parseIneaStationXml } from "../../../lib/hydro/ineaParser.ts";
import { assertAllowedIneaUrl, createIneaAdapter } from "../../../lib/hydro/providers/ineaAdapter.ts";
import { validateHydroMonitoringResponse } from "../../../lib/hydro/contract.ts";

const time = Date.parse("2027-01-01T01:30:00Z");
const now = () => time;
const row = {
  codigoestacao:ANA_STATION_ID, Cota_Adotada:"0", Cota_Adotada_Status:"0",
  Data_Hora_Medicao:"2026-12-31 23:55:00.0",Data_Atualizacao:"2027-01-01T00:00:00+00:00",
};
const payload = (...changes:Partial<typeof row>[]) => ({status:"OK", code:200, items:changes.map(r=>({...row,...r}))});

test("Adotada UTC is field specific and never applies an offset twice",()=>{
  assert.equal(resolveAnaTelemetryOffset(undefined),"Z");
  for (const suffix of ["","Z","+00:00"]) {
    const snapshot = normalizeAnaSeries(payload({Data_Hora_Medicao:row.Data_Hora_Medicao+suffix}),new Date(time),"Z","observed");
    assert.equal(snapshot.rows[0].measuredAt,"2026-12-31T23:55:00.000Z");
    assert.equal(snapshot.rows[0].updatedAt,"2027-01-01T00:00:00.000Z");
    assert.equal(snapshot.rows[0].originalMeasuredAt,row.Data_Hora_Medicao+suffix);
    assert.equal(snapshot.rows[0].stageM,0);
    assert.ok(isAnaSnapshot(snapshot));
  }
  for (const invalid of ["2026-12-31T21:00:00-03:00","2026-02-29 00:00:00","2027-01-01 01:31:00","2026-12-31T23:00:00ZZ"]) {
    assert.throws(()=>normalizeAnaSeries(payload({Data_Hora_Medicao:invalid}),new Date(time),"Z","observed"));
  }
  assert.throws(()=>normalizeAnaSeries(payload({}),new Date(time),"-03:00","observed"));
  assert.throws(()=>normalizeAnaSeries(payload({Data_Atualizacao:"2027-01-01 01:59:00"}),new Date(time),"Z","observed"));
  const example = {...row, Data_Publicacao:"2027-01-01 00:05:00"};
  const delayed = normalizeAnaSeries(payload(example),new Date(time),"+00:00","observed");
  assert.equal(delayed.publishedAt,undefined);
  assert.throws(()=>normalizeAnaSeries(payload({...example, Cota_Unidade:"m"} as typeof row),new Date(time),"Z","observed"));
});

test("QC distinguishes duplicate, superseded and conflicting observations at one instant",()=>{
  const s=normalizeAnaSeries(payload({},{},{Data_Atualizacao:"2026-12-31 23:59:00",Cota_Adotada:"105"},{Cota_Adotada:"500"}),new Date(time),"Z","observed");
  assert.equal(s.rows[0].stageM,null);
  assert.equal(s.quality?.duplicates,1);
  assert.equal(s.quality?.revisions,1);
  assert.equal(computeLiveMetrics(s).conflicts,1);
  assert.equal(computeLiveMetrics(s).meanM,null);
});

test("time support, exact deltas and gap-aware variation preserve extremes",()=>{
  const rows=Array.from({length:6},(_,i)=>({measuredAt:new Date(time-i*900000).toISOString(),updatedAt:null,stageM:(5-i)*0.01}));
  const s:AnaSnapshot={classification:"observed",stationId:ANA_STATION_ID,retrievedAt:new Date(time).toISOString(),sourceOffset:"Z", rows};
  const m=computeLiveMetrics(s);
  assert.equal(m.direction,"rising");
  assert.equal(m.rateCmPerHour,4);
  assert.equal(m.deltasCm["1h"],4);
  assert.equal(m.deltasCm["3h"],null);
  assert.equal(m.deltasCm["15m"],1);
  assert.equal(m.expected,96);
  assert.equal(m.valid,6);
  assert.equal(m.medianM,0.025);
  assert.equal(m.peakAt,s.retrievedAt);
  const gap=computeLiveMetrics({...s,rows:rows.filter((_,i)=>i!==4)});
  assert.equal(gap.direction,"indeterminate");
  assert.equal(gap.deltasCm["1h"],null);
  assert.equal(gap.coveragePercent,null);
  const flat=computeLiveMetrics({...s,rows:Array.from({length:9},(_,i)=>({...rows[0],stageM:9,measuredAt:new Date(time-i*900000).toISOString()}))});
  assert.ok(flat.flags.includes("possible_stuck_signal"));
  assert.equal(flat.maxM,9);
  assert.equal(flat.direction,"indeterminate");
});

test("rain accumulation needs declared interval, no reset, no overlaps and complete coverage",()=>{
  const r = Array.from({length:4},(_,i)=>({endUtc:new Date(time-i*900000).toISOString(),kind:"increment" as const,durationMinutes:15,complete:true,mm:i}));
  assert.equal(rainfallTotals(r,r[0].endUtc)["1h"],6);
  for(const rows of [r.slice(1),[...r,r[0]],r.map(p=>({...p,complete:false})),r.map(p=>({...p,mm:-1}))]) {
    assert.equal(rainfallTotals(rows,r[0].endUtc)["1h"],null);
  }
  assert.equal(rainfallTotals([{...r[0],kind:"accumulated",durationMinutes:60}],r[0].endUtc)["1h"],0);
});

test("no permission transfers to another operation, variable, station or environment",()=>{
  assert.ok(permitsHydro(ANA_LIVE,"schedule"));
  for(const op of ["bulk","public","export","archive"] as const) assert.equal(permitsHydro(ANA_LIVE,op),false);
  for(const scope of [{stationId:"58788600"},{provider:"inea" as const},{variable:"flow" as const},{dataset:"historical" as const}]) {
    assert.equal(permitsHydro({...ANA_LIVE,...scope},"schedule"),false);
  }
  const approved={VERCEL:"1",VERCEL_ENV:"preview",FLOODSIM_ANA_PILOT_APPROVED:"true",FLOODSIM_PROTECTED_PREVIEW:"true"};
  assert.doesNotThrow(()=>assertAnaCollectionApproved(approved));
  for (const other of [{VERCEL_ENV:"production"},{VERCEL_GIT_COMMIT_REF:"test-academic"},{FLOODSIM_PROTECTED_PREVIEW:"false"}]) {
    assert.throws(()=>assertAnaCollectionApproved({...approved,...other}));
  }
  let t=0;
  const guard=createHydroReadGuard(2,()=>t);
  const req=new Request("https://example.test/");
  const env={...approved,FLOODSIM_ANA_MODE:"observed"};
  assert.equal(guard(req,env),200);
  assert.equal(guard(req,env),200);
  assert.equal(guard(req,env),429);
  t=60000;
  assert.equal(guard(req,env),200);
  assert.equal(guard(req,{FLOODSIM_ANA_MODE:"observed",FLOODSIM_ANA_PILOT_APPROVED:"true"}),403);
});

test("read requests stay independent and cannot override institutional gates",async()=>{
  const env={FLOODSIM_ENABLE_LIVE_INEA:"true",FLOODSIM_ANA_MODE:"observed",VERCEL_ENV:"production"};
  const inea=await handleHydroObservationsRequest(new URLSearchParams("provider=inea"),env,now);
  assert.equal(inea.status,503);
  assert.equal((inea.body as {error:string}).error,"live_inea_disabled");
  const params=new URLSearchParams("provider=ana&station=58790002");
  assert.equal((await handleHydroObservationsRequest(params,env,now)).status,403);
  const demo=await handleHydroObservationsRequest(params,{...env,FLOODSIM_ANA_MODE:"demo"},now);
  assert.equal(demo.status,200);
  assert.ok(isAnaReading(demo.body));
  assert.equal(demo.body.classification,"synthetic");
  assert.equal(demo.body.crosswalkValidated,false);
  assert.equal(isAnaReading({...demo.body,publishedAt:"yesterday"}),false);
  assert.equal(isAnaReading({...demo.body,snapshot:{...demo.body.snapshot,conflicts:[null]}}),false);
  assert.equal(isAnaSnapshot({...createAnaSyntheticSnapshot(new Date(time)),quality:{duplicates:-1}}),false);
});

test("summary endpoint bounds intervals, reports partial/empty windows and rejects malformed projections",async()=>{
  const p=new URLSearchParams({provider:"ana",station:"58790002",variable:"stage",resolution:"day",
    from:"2026-12-31T00:00:00.000Z",to:"2027-01-01T00:00:00.000Z"});
  const env={FLOODSIM_ANA_MODE:"demo"};
  const response=await querySeries(p,env,now);
  assert.ok(isHydroSeries(response.body));
  assert.equal(response.body.summaries.length,1);
  assert.equal(response.body.sourceClassification,"synthetic");
  assert.equal(isHydroSeries({...response.body,canExport:true}),false);
  assert.equal(isHydroSeries({...response.body,summaries:[null]}),false);
  assert.equal((await querySeries(p,{},now)).status,403);
  for(const [key,value] of [["to","2027-02-02T00:00:00.000Z"],["from","2026-02-30T00:00:00.000Z"],
    ["station","58774000"],["resolution","15m"],["export","true"]]) {
    const q=new URLSearchParams(p);q.set(key,value);
    assert.equal((await querySeries(q,env,now)).status,400);
  }
  const empty=await querySeries(p,env,()=>time+7*86400000);
  assert.ok(isHydroSeries(empty.body));
  assert.equal(empty.body.status,"empty");
});

test("a delayed measurement keeps the exact 6h or 12h reference without enlarging the returned window", async () => {
  const env = { FLOODSIM_ANA_MODE: "demo" };
  for (const hours of [6, 12]) {
    const result = await handleHydroObservationsRequest(
      new URLSearchParams({ provider: "ana", station: ANA_STATION_ID, range: hours + "h" }), env, now,
    );
    assert.equal(result.status, 200);
    const response = result.body as { snapshot: AnaSnapshot; metrics: ReturnType<typeof computeLiveMetrics> };
    assert.equal(response.snapshot.rows.length, hours * 4);
    assert.equal(response.metrics.received, hours * 4);
    assert.equal(response.metrics.deltasCm[hours === 6 ? "6h" : "12h"], hours === 6 ? -158 : -176);
    assert.equal(response.metrics.deltasCm["24h"], null);
  }
});

test("rejects shifted UTC summaries and impossible counts, gaps and extrema", async () => {
  const query = new URLSearchParams({ provider:"ana", station:ANA_STATION_ID, variable:"stage", resolution:"day",
    from:"2026-12-30T00:00:00.000Z", to:"2027-01-02T00:00:00.000Z" });
  const { body } = await querySeries(query, { FLOODSIM_ANA_MODE:"demo" }, now);
  assert.ok(isHydroSeries(body));
  const original = body.summaries[0];
  for (const altered of [
    {startUtc:"2026-12-31T00:15:00.000Z", endUtc:"2027-01-01T00:15:00.000Z"},
    {count:1, valid:1}, {maxGapMs:0}, {maxGapMs:86_400_000}, {maxGapMs:null},
    {peakAt:original.firstAt, firstM:original.minM}, {firstAt:original.lastAt, peakAt:original.lastAt},
  ]) {
    assert.equal(isHydroSeries({...body, summaries:[{...original, ...altered}]}), false);
  }
});

test("INEA synthetic XML is bounded, inert, and rejects ambiguous envelopes and invalid UTF-8",async()=>{
  const xml=readFileSync("tests/fixtures/hydro/inea-213042120-synthetic.xml","utf8");
  const options={now:new Date("2026-06-15T17:55:00Z")};
  const valid=parseIneaStationXml(xml,options);
  assert.equal(valid.classification,"synthetic");
  assert.equal(valid.latestStage?.classification,"synthetic");
  assert.equal(validateHydroMonitoringResponse({...valid,classification:"observed"}),false);
  for(const invalid of ["<!DOCTYPE estacao>"+xml,xml+xml,xml.replace("utf-8","iso-8859-1"),
    xml.replace("<registro>","<registro><data_hora>0</data_hora>"),xml.replace("</registro>","</incorrect>")]) {
    assert.equal(parseIneaStationXml(invalid,options).status,"invalid");
  }
  assert.throws(()=>assertAllowedIneaUrl("https://alertadecheias.inea.rj.gov.br:8443/a"));
  await assert.rejects(createIneaAdapter().fetchRawPayload(),/authorization pending/);
  await assert.rejects(createIneaAdapter({fetchImpl:async()=>new Response(new Uint8Array([255,255])),maxRetries:0}).fetchRawPayload());
});
