import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ANA_POLL_MS, ANA_STALE_MS, ANA_WINDOW_MS, isAnaSnapshot } from "../../../lib/hydro/anaContract.ts";
import { normalizeAnaSeries } from "../../../lib/hydro/anaSeries.ts";
import { anaSnapshotLocation, createAnaUpdater, readAnaSnapshot } from "../../../lib/hydro/anaSnapshot.ts";
import { createAnaSyntheticSnapshot } from "../../../lib/hydro/anaSynthetic.ts";
import { isLiveIneaMonitoringEnabled } from "../../../lib/hydro/httpPolicy.ts";
import { createAnaAdapter } from "../../../lib/hydro/providers/anaAdapter.ts";

const BASE_TIME = Date.parse("2026-06-01T15:06:00.000Z");

test("an inaccessible SQLite store is unavailable without leaking local paths", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-unreadable-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const env = {FLOODSIM_ANA_MODE:"synthetic", FLOODSIM_ANA_SHARED_STORE_PATH:dir};
  const reading = await readAnaSnapshot(anaSnapshotLocation(env), () => BASE_TIME, {env});
  assert.deepEqual(reading, {classification:"synthetic", status:"unavailable", snapshot:null});
});

function series(items: unknown[]) { return { status: "OK", code: 200, items }; }
function reading(minute: string, cota: string | null, updatedAt = "12:05:00.0", status = "0") {
  return {
    codigoestacao: "58790002",
    Data_Hora_Medicao: `2026-06-01 12:${minute}:00.0`,
    Data_Atualizacao: `2026-06-01 ${updatedAt}`,
    Cota_Adotada: cota,
    Cota_Adotada_Status: status,
  };
}

test("the read-only ANA demo builds a 24-hour synthetic series with a valid zero and a gap", () => {
  const generatedAt = new Date(BASE_TIME);
  const demo = createAnaSyntheticSnapshot(generatedAt);
  assert.ok(isAnaSnapshot(demo));
  assert.equal(demo.classification, "synthetic");
  assert.equal(demo.stationId, "58790002");
  assert.equal(demo.retrievedAt, generatedAt.toISOString());
  assert.equal(demo.sourceOffset, "-03:00");
  assert.equal(demo.rows.length, 96);
  assert.deepEqual(demo.rows.slice(0, 3).map((row) => row.stageM), [0, 1.5725, null]);
  assert.ok(demo.rows.every((row, index) => index === 0 ||
    Date.parse(demo.rows[index-1].measuredAt) - Date.parse(row.measuredAt) === 15 * 60_000));
  const oldestAge = BASE_TIME - Date.parse(demo.rows[95].measuredAt);
  assert.ok(oldestAge > ANA_WINDOW_MS - 15 * 60_000 && oldestAge < ANA_WINDOW_MS);
  assert.deepEqual(createAnaSyntheticSnapshot(generatedAt), demo);

  const env = {
    FLOODSIM_ANA_MODE: "demo",
    FLOODSIM_ENABLE_LIVE_INEA: "true",
    FLOODSIM_ANA_SYNTHETIC_SNAPSHOT: join(tmpdir(), "unused-snapshot.json"),
    FLOODSIM_ANA_OBSERVED_SNAPSHOT: join(tmpdir(), "unused-observed.json"),
  };
  assert.equal(anaSnapshotLocation(env).path, null);
  assert.equal(isLiveIneaMonitoringEnabled(env), false);
  assert.equal(isLiveIneaMonitoringEnabled({ FLOODSIM_ENABLE_LIVE_INEA: "true" }), false);
  assert.equal(isLiveIneaMonitoringEnabled({
    FLOODSIM_ANA_MODE: "synthetic", FLOODSIM_ENABLE_LIVE_INEA: "true",
  }), false);
});

test("ANA validates station and dates, converts cm, orders and resolves revisions", () => {
  const payload = series([
    reading("02", "167.25"), { ...reading("03", "0.00"), Data_Atualizacao: null },
    reading("04", "102", "12:05:00.0", "1"),
    reading("01", null), reading("02", "240", "12:06:00.0"),
    reading("02", "240", "12:06:00.0"), reading("00", "500"), reading("00", "501"),
  ]);
  const snapshot = normalizeAnaSeries(payload, new Date(BASE_TIME), "-03:00", "synthetic");
  assert.deepEqual(snapshot.rows.map((row) => row.stageM), [null, 0, 2.4, null, null]);
  assert.equal(snapshot.rows[1].measuredAt, "2026-06-01T15:03:00.000Z");
  assert.equal(snapshot.rows[1].updatedAt, null);
  assert.equal(snapshot.rows[2].updatedAt, "2026-06-01T15:06:00.000Z");
  assert.equal(snapshot.retrievedAt, "2026-06-01T15:06:00.000Z");
  assert.throws(() => normalizeAnaSeries(series([{ ...reading("00", "1"), codigoestacao: "58774000" }]), new Date(BASE_TIME), "-03:00", "synthetic"), /station/);
  assert.throws(() => normalizeAnaSeries(series([{ ...reading("00", "1"), Data_Hora_Medicao: "2026-02-30 12:00:00" }]), new Date(BASE_TIME), "-03:00", "synthetic"), /timestamp/);
  assert.throws(() => normalizeAnaSeries(series([reading("07", "1")]), new Date(BASE_TIME), "-03:00", "synthetic"), /future/);
});

test("a future ANA revision cannot replace an existing valid zero", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-future-revision-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "demo.json");
  const location = { path, classification: "synthetic" as const };
  let tick = BASE_TIME;
  let payload = series([reading("05", "0", "12:04:00.0")]);
  const now = () => tick;
  const updater = createAnaUpdater({
    ...location,
    now,
    collect: async () => normalizeAnaSeries(payload, new Date(tick), "-03:00", "synthetic"),
  });
  assert.equal(await updater.refresh(), "saved");
  const previous = await readFile(path);
  const valid = (await readAnaSnapshot(location, now)).snapshot;
  assert.ok(valid);
  assert.equal(valid.rows[0].stageM, 0);
  assert.equal(valid.rows[0].updatedAt, "2026-06-01T15:04:00.000Z");

  tick += ANA_POLL_MS;
  payload = series([
    reading("05", "0"),
    { ...reading("05", "900"), Data_Atualizacao: "2026-06-02 12:05:00.0" },
  ]);
  const adulterated = {
    ...valid,
    rows: [{ ...valid.rows[0], stageM: 9, updatedAt: "2026-06-02T15:05:00.000Z" }],
  };
  await assert.rejects(updater.refresh(), /revision in future/);
  assert.deepEqual(await readFile(path), previous);
  assert.equal((await readAnaSnapshot(location, now)).snapshot?.rows[0].stageM, 0);
  assert.equal(isAnaSnapshot(adulterated), false);
  await writeFile(path, JSON.stringify(adulterated));
  assert.equal((await readAnaSnapshot(location, now)).status, "unavailable");
});

test("ANA collector is independent of reads, serializes writers and respects cadence", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-live-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "demo.json");
  const location = { path, classification: "synthetic" as const };
  let tick = BASE_TIME;
  const now = () => tick;
  let upstream = 0;
  let rejectUpstream = false;
  let empty = false;
  let changeClock = false;
  let unblock: () => void = () => undefined;
  let notifyStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
  const pause = new Promise<void>((resolve) => { unblock = resolve; });
  const collect = async () => {
    upstream++;
    notifyStarted();
    await pause;
    if (rejectUpstream) throw new Error("synthetic provider offline");
    if (changeClock) return { ...createAnaSyntheticSnapshot(new Date(tick)), sourceOffset: "-02:00" };
    return normalizeAnaSeries(series(empty ? [] : [reading("05", "0")]), new Date(tick), "-03:00", "synthetic");
  };
  const updater = createAnaUpdater({ ...location, now, collect });
  const secondWriter = createAnaUpdater({ ...location, now, collect });
  const concurrentReads = () => Promise.all(Array.from({ length: 8 }, () => readAnaSnapshot(location, now)));
  assert.ok((await concurrentReads()).every(({ status, snapshot }) => status === "unavailable" && snapshot === null));
  assert.equal(upstream, 0);
  const first = updater.refresh();
  assert.equal(updater.refresh(), first);
  await started;
  try {
    assert.equal(await secondWriter.refresh(), "skipped");
    assert.ok((await concurrentReads()).every(({ status }) => status === "unavailable"));
    assert.equal(upstream, 1);
  } finally { unblock(); }
  assert.equal(await first, "saved");
  assert.ok((await concurrentReads()).every(({ status, snapshot }) => status === "fresh" && snapshot?.rows[0].stageM === 0));
  assert.equal(await secondWriter.refresh(), "skipped");
  assert.equal(await updater.refresh(), "skipped");
  tick += ANA_STALE_MS;
  rejectUpstream = true;
  await assert.rejects(updater.refresh(), /offline/);
  assert.equal(await updater.refresh(), "skipped");
  assert.ok((await concurrentReads()).every(({ status, snapshot }) => status === "stale" && snapshot?.rows[0].stageM === 0));
  tick += ANA_WINDOW_MS;
  assert.ok((await concurrentReads()).every(({ status, snapshot }) => status === "unavailable" && snapshot === null));
  assert.equal(upstream, 2);
  rejectUpstream = false;
  empty = true;
  const previousBytes = await readFile(path, "utf8");
  await assert.rejects(updater.refresh(), /snapshot rejected/);
  assert.equal(await readFile(path, "utf8"), previousBytes);
  assert.equal((await readAnaSnapshot(location, now)).snapshot, null);
  tick += ANA_POLL_MS;
  empty = false;
  changeClock = true;
  await assert.rejects(updater.refresh(), /clock mismatch/);
  assert.equal(await readFile(path, "utf8"), previousBytes);
  assert.equal((await readAnaSnapshot({ path, classification: "observed" }, now)).snapshot, null);
  const wrongMode = createAnaUpdater({ path, classification: "observed", now, collect });
  await assert.rejects(wrongMode.refresh(), /mode mismatch/);
  assert.equal(anaSnapshotLocation({ FLOODSIM_ANA_OBSERVED_SNAPSHOT: path }).path, null);
  await writeFile(path, "{truncated");
  assert.equal((await readAnaSnapshot(location, now)).snapshot, null);
  assert.equal(upstream, 4);
});

test("ANA adapter reuses authentication, bounds query and aborts on its deadline", async () => {
  let tick = BASE_TIME;
  let authRequests = 0;
  let reads = 0;
  const signals = new Set<AbortSignal | null | undefined>();
  const fetcher: typeof fetch = async (url, init) => {
    const target = new URL(String(url));
    const headers = new Headers(init?.headers);
    signals.add(init?.signal);
    assert.equal(target.origin, "https://www.ana.gov.br");
    assert.equal(init?.redirect, "error");
    if (target.pathname.endsWith("/OAUth/v1")) {
      authRequests++;
      assert.equal(headers.get("Identificador"), "synthetic-identifier");
      assert.equal(headers.get("Senha"), "synthetic-password");
      return Response.json({ code: 200, items: { tokenautenticacao: "synthetic-token" } });
    }
    reads++;
    assert.equal(headers.get("Authorization"), "Bearer synthetic-token");
    assert.equal(headers.has("Senha"), false);
    assert.equal(target.searchParams.get("Código da Estação"), "58790002");
    assert.equal(target.searchParams.get("Tipo Filtro Data"), "DATA_LEITURA");
    assert.equal(target.searchParams.get("Data de Busca (yyyy-MM-dd)"), "2026-06-01");
    assert.equal(target.searchParams.get("Range Intervalo de busca"), "HORA_24");
    return Response.json(series([]));
  };
  const adapter = createAnaAdapter({
    identifier: "synthetic-identifier", password: "synthetic-password", fetcher, now: () => tick,
  });
  await adapter();
  assert.equal(signals.size, 1); // authentication and reading share the deadline
  tick += ANA_POLL_MS;
  await adapter();
  assert.deepEqual([authRequests, reads], [1, 2]);
  tick = Date.parse("2026-06-02T01:30:00.000Z"); // 22:30 in America/Sao_Paulo (still 2026-06-01)
  await adapter();
  assert.deepEqual([authRequests, reads], [2, 3]);

  const tooLarge = createAnaAdapter({
    identifier: "unused", password: "unused",
    fetcher: async () => new Response("x".repeat(256 * 1024 + 1)),
  });
  await assert.rejects(tooLarge(), /too large/);
  const aborting = createAnaAdapter({
    identifier: "unused", password: "unused",
    fetcher: async (_url, init) => {
      assert.ok(init?.signal);
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    },
  });
  const keepAlive = setTimeout(() => undefined, 11_000);
  try { await assert.rejects(aborting(), { name: "TimeoutError" }); }
  finally { clearTimeout(keepAlive); }
});

test("unconfirmed ANA source offset preserves source clock, separates UTC consultation, and keeps delayed readings", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-unconfirmed-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "observed.json");
  const location = { path, classification: "observed" as const };
  const payload = series([
    reading("00", "125.5", "12:04:00.0"),
    reading("15", "0", "12:18:00.0"),
  ]);
  const snapshot = normalizeAnaSeries(payload, new Date(BASE_TIME), "unconfirmed", "observed", {endpointKind: "detalhada"});
  assert.equal(snapshot.sourceOffset, "unconfirmed");
  assert.equal(snapshot.retrievedAt, "2026-06-01T15:06:00.000Z");
  assert.equal(snapshot.rows[0].measuredAt, "2026-06-01T12:15:00.000");
  assert.equal(snapshot.rows[0].stageM, 0);
  assert.ok(isAnaSnapshot(snapshot));
  assert.equal(isAnaSnapshot({
    ...snapshot,
    rows: [{ ...snapshot.rows[0], measuredAt: "2026-06-01T12:15:00.000Z" }],
  }), false);

  await writeFile(path, JSON.stringify(snapshot));
  const fresh = await readAnaSnapshot(location, () => BASE_TIME + ANA_POLL_MS);
  assert.equal(fresh.status, "fresh");
  assert.equal(fresh.snapshot?.rows.length, 2);

  const stale = await readAnaSnapshot(location, () => BASE_TIME + 2 * ANA_POLL_MS);
  assert.equal(stale.status, "stale");
  assert.equal(stale.snapshot?.rows[0].stageM, 0);
});

test("ANA empty official envelope normalizes safely and keeps INEA disabled by default", async () => {
  const adapter = createAnaAdapter({
    identifier: "synthetic-identifier",
    password: "synthetic-password",
    fetcher: async (url) => {
      const target = new URL(String(url));
      if (target.pathname.endsWith("/OAUth/v1")) {
        return Response.json({ status: "OK", code: 200, items: { tokenautenticacao: "synthetic-token" } });
      }
      assert.equal(target.searchParams.get("Código da Estação"), "58790002");
      return Response.json({
        status: "OK",
        code: 200,
        message: "Não houve retorno de registros. Verifique!",
        items: [],
      });
    },
  });

  const payload = await adapter();
  const snapshot = normalizeAnaSeries(payload, new Date(BASE_TIME), "Z", "observed");
  assert.equal(snapshot.stationId, "58790002");
  assert.equal(snapshot.classification, "observed");
  assert.deepEqual(snapshot.rows, []);
  assert.equal(isLiveIneaMonitoringEnabled({}), false);
});

test("ANA empty window preserves last eligible observation and staleness, stays unavailable without prior, and updates on new valid reading", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ana-empty-retention-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const emptyOnlyPath = join(dir, "empty-only.json");
  const retainedPath = join(dir, "retained.json");

  let tick = BASE_TIME;
  const now = () => tick;

  // 1. Sem observação prévia, janela vazia permanece indisponível
  const emptyUpdater = createAnaUpdater({
    path: emptyOnlyPath,
    classification: "synthetic",
    now,
    collect: async () => normalizeAnaSeries(series([]), new Date(tick), "-03:00", "synthetic"),
  });
  assert.equal(await emptyUpdater.refresh(), "saved");
  const withoutPrior = await readAnaSnapshot({ path: emptyOnlyPath, classification: "synthetic" }, now);
  assert.equal(withoutPrior.status, "unavailable");

  // 2. Com observação prévia válida, janela vazia conserva a última observação e a regra de atraso
  let items: unknown[] = [reading("05", "0")];
  const retainedLocation = { path: retainedPath, classification: "synthetic" as const };
  const updater = createAnaUpdater({
    ...retainedLocation,
    now,
    collect: async () => normalizeAnaSeries(series(items), new Date(tick), "-03:00", "synthetic"),
  });
  assert.equal(await updater.refresh(), "saved");
  const initial = await readAnaSnapshot(retainedLocation, now);
  assert.equal(initial.status, "fresh");
  assert.equal(initial.snapshot?.rows[0].stageM, 0);

  tick += ANA_POLL_MS;
  items = [];
  assert.equal(await updater.refresh(), "skipped");
  const afterEmptyFresh = await readAnaSnapshot(retainedLocation, now);
  assert.equal(afterEmptyFresh.status, "fresh");
  assert.equal(afterEmptyFresh.snapshot?.stationId, "58790002");
  assert.equal(afterEmptyFresh.snapshot?.sourceOffset, "-03:00");
  assert.equal(afterEmptyFresh.snapshot?.rows[0].stageM, 0);

  tick += ANA_STALE_MS;
  assert.equal(await updater.refresh(), "skipped");
  const afterEmptyStale = await readAnaSnapshot(retainedLocation, now);
  assert.equal(afterEmptyStale.status, "stale");
  assert.equal(afterEmptyStale.snapshot?.rows[0].stageM, 0);

  // 3. Nova leitura válida atualiza a série normalmente
  tick += ANA_POLL_MS;
  const nextMinute = new Date(tick - 3 * 60 * 60_000).toISOString().slice(0, 19).replace("T", " ") + ".0";
  items = [{
    codigoestacao: "58790002",
    Data_Hora_Medicao: nextMinute,
    Data_Atualizacao: nextMinute,
    Cota_Adotada: "185",
    Cota_Adotada_Status: "0",
  }];
  assert.equal(await updater.refresh(), "saved");
  const updated = await readAnaSnapshot(retainedLocation, now);
  assert.equal(updated.status, "fresh");
  assert.equal(updated.snapshot?.rows[0].stageM, 1.85);
});
