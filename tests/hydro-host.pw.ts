import { expect, syntheticSgbPayload, test } from "./fixtures/offline-map";

const demo = process.env.FLOODSIM_TEST_HOST_DEMO === "1";
const endpoint = "/api/hydro/observations?provider=ana&station=58790002";
const restricted = /ARCHIVE_SENTINEL|privateInea|FLOODSIM_|\.xlsx|\.sqlite|__private\/inea|candidateEventId|sourceArchiveSha256/i;

test("a compilação sanitizada protege as rotas locais e separa as permissões", async ({request}) => {
  const local = await request.get("/api/history/local-series?stationId=INEA-213042120");
  expect(local.status()).toBe(503);
  expect(await local.text()).not.toMatch(restricted);
  expect((await request.get("/__private/inea/archive")).status()).toBe(404);
  const info = await request.get("/api/hydro/diagnostics");
  expect(await info.json()).toMatchObject({crosswalkValidated:false, countersSource:"not_queried",
    dailyQueryCount:null, localDataDirConfigured:false,
    providers:{ana:{live:false}, inea:{enabled:false}}});
  const ana = await request.get(endpoint);
  expect(ana.status()).toBe(demo ? 200 : 403);
  expect(ana.headers()["cache-control"]).toContain("no-store");
  if (demo) expect(await ana.json()).toMatchObject({classification:"synthetic",crosswalkValidated:false});
  const inea = await request.get("/api/hydro/observations?provider=inea");
  expect(inea.status()).toBe(demo ? 503 : 403);
  if (demo) expect(await inea.json()).toMatchObject({error:"live_inea_disabled",latestStage:null});
  const range = await request.get("/api/hydro/series?provider=ana&station=58790002&variable=stage&resolution=day&from=2000-01-01T00:00:00.000Z&to=2000-01-02T00:00:00.000Z");
  expect(range.status()).toBe(demo ? 200 : 403);
  if (demo) expect(await range.json()).toMatchObject({canExport:false,sourceClassification:"synthetic",status:"empty"});
});

test("o painel hospedável mantém 13 eventos e a cota SGB manual", async ({page,baseURL}) => {
  const errors:string[] = [];
  page.on("pageerror", e => errors.push(e.name));
  await page.route("**/api/sgb/flood?*", route =>
    route.fulfill({json:syntheticSgbPayload(Number(new URL(route.request().url()).searchParams.get("level")))}));
  await page.route("**/api/hydro/**", route =>
    new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
  const response = await page.goto("/");
  expect(await response!.text()).not.toMatch(restricted);
  await page.getByRole("button",{name:"5,50 m",exact:true}).click();
  await expect(page.locator(".scenario-status-badge")).toContainText("5,50 m");
  await page.getByRole("link",{name:"Monitoramento",exact:true}).click();
  const card = page.locator("#monitoring-section-card");
  if (demo) {
    await expect(card).toHaveAttribute("data-classification","mock");
    await expect(card.getByRole("row")).toHaveCount(97);
  } else {
    await expect(card).toContainText("Acesso desativado");
    await expect(card.getByRole("table")).toHaveCount(0);
  }
  await page.screenshot({path:test.info().outputPath((demo ? "demo" : "bloqueado")+"-1280.png")});
  await page.getByRole("button",{name:/INEA · 213042120/}).click();
  await expect(page.locator("#monitoring-section-card")).toContainText("Aguardando autorização");
  await page.getByRole("link",{name:"Histórico",exact:true}).click();
  await expect(page.locator(".history-event-card")).toHaveCount(13);
  await expect(page.getByRole("article",{name:/INEA · Histórico privado/})).toHaveCount(0);
  await expect(page.getByRole("button",{name:/Carregar série local autorizada/})).toHaveCount(0);
  await page.getByRole("link",{name:"Mapa e cenários",exact:true}).click();
  await expect(page.locator(".scenario-status-badge")).toContainText("5,50 m");
  expect(errors).toEqual([]);
});
