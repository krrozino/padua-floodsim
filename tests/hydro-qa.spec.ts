import { expect, syntheticSgbPayload, test } from "./fixtures/offline-map";
import { ANA_STATION_ID, type AnaReading } from "../lib/hydro/anaContract";

const now = Date.parse("2026-12-07T18:00:00Z");
const iso = (i:number) => new Date(now - i * 900_000).toISOString();
const endpoint = "**/api/hydro/observations?provider=ana&station=58790002*";

function fixture(values: (number | null)[], conflict = -1): AnaReading {
  return {
    status:"fresh", classification:"synthetic", timezoneConfirmed:true, crosswalkValidated:false,
    availableRanges:["6h", "12h", "24h", "7d"], unitOriginal:"cm",
    snapshot:{
      classification:"synthetic", stationId:ANA_STATION_ID, sourceOffset:"Z", retrievedAt:iso(0),
      rows:values.map((stageM,i) => ({stageM, conflict:i===conflict, updatedAt:null, measuredAt:iso(i),
        rawStageCm:stageM === null ? null : stageM*100, unitOriginal:"cm"})),
    },
  };
}

test.beforeEach(async ({page}) => {
  await page.clock.setFixedTime(new Date(now));
  await page.route("**/api/sgb/flood?*", route =>
    route.fulfill({json:syntheticSgbPayload(Number(new URL(route.request().url()).searchParams.get("level")))}));
});

test("extremos sintéticos preservam sinal, lacunas, pico e zero sem interpolação", async ({page}) => {
  let reading = fixture([4,3,2,1,0]);
  await page.route(endpoint, route => route.fulfill({json:reading}));
  await page.goto("/#monitoramento");
  const card = page.locator("#monitoring-section-card");
  const chart = card.getByLabel("Gráfico interativo de nível do Rio Pomba");
  const metrics = card.getByLabel("Indicadores verificáveis da janela");
  await expect(card).toHaveAttribute("data-classification","mock");
  await expect(metrics).toContainText("Subindo");
  await expect(card.locator('[data-variation="15m"]')).toContainText("+100,0 cm");
  await expect(chart.getByTestId("rio-agora-tooltip")).toContainText("UTC");
  await expect(chart.locator("[data-chart-peak]")).toHaveAttribute("data-chart-peak", iso(0));
  await chart.locator('[data-chart-point="true"]').first().hover();
  await expect(chart.getByTestId("rio-agora-tooltip")).toContainText("0,00 m");
  reading = fixture([0,1,2,3,4]);
  await page.reload();
  await expect(metrics).toContainText("Descendo");
  await expect(card.locator('[data-variation="1h"]')).toContainText("-400,0 cm");
  reading = fixture(Array(9).fill(0));
  await page.reload();
  await expect(card.getByTestId("monitoring-quality")).toContainText("Sinal constante");
  await expect(metrics).toContainText("Indeterminada");
  reading = fixture([2,null,1,null,0],1);
  await page.reload();
  await expect(card.getByTestId("monitoring-quality")).toContainText("1 conflito");
  await expect(card.locator('[data-variation="15m"]')).toContainText("Indisponível");
  await expect(chart.locator("[data-gap-band]")).toHaveCount(2);
  await expect(chart.locator("[data-chart-segment]")).toHaveCount(3);
  reading = fixture([]);
  await page.reload();
  await expect(card).toContainText("Sem dados para o período");
  await expect(chart).toHaveCount(0);
});

test("arquivo sintético de sete dias aceita 672 leituras sem ampliar a janela observada", async ({page}) => {
  const live = fixture([1,2,3]);
  const archive = fixture(Array.from({length:672}, (_,i)=>i/100));
  await page.route(endpoint, route => route.fulfill({json:
    new URL(route.request().url()).searchParams.get("range")==="7d" ? archive : live}));
  await page.goto("/#monitoramento");
  const card = page.locator("#monitoring-section-card");
  await card.getByRole("button",{name:"7d",exact:true}).click();
  await expect(card.getByRole("table",{name:"Cotas dos últimos 7 dias"}).locator("tbody tr")).toHaveCount(672);
  await expect(card).toHaveAttribute("data-classification","mock");
  await card.getByRole("button",{name:"24h",exact:true}).click();
  await expect(card.getByRole("table").locator("tbody tr")).toHaveCount(3);
});

test("MapLibre navega em mosaico sintético sem trocar a régua manual", async ({page}) => {
  const tiles = new Set<string>();
  page.on("request", req => {
    const url = new URL(req.url());
    if (url.hostname === "tile.openstreetmap.org") tiles.add(url.pathname);
  });
  await page.route(endpoint, route => route.fulfill({json:fixture([1.5,1.4,1.3])}));
  await page.goto("/");
  const canvas = page.locator("canvas.maplibregl-canvas");
  await expect(canvas).toBeVisible();
  await page.getByRole("button",{name:"5,50 m",exact:true}).click();
  await expect.poll(()=>tiles.size).toBeGreaterThan(0);
  const maxZoom = () => Math.max(...Array.from(tiles, path=>Number(path.split("/")[1])));
  const zoom = maxZoom();
  await page.locator(".maplibregl-ctrl-zoom-in").click();
  await expect.poll(maxZoom).toBeGreaterThan(zoom);
  const box = (await canvas.boundingBox())!;
  const before = new Set(tiles);
  await page.mouse.move(box.x + box.width*.72, box.y + box.height*.4);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width*.2, box.y + box.height*.4,{steps:16});
  await page.mouse.up();
  await expect.poll(()=>[...tiles].filter(path=>!before.has(path)).length).toBeGreaterThan(0);
  await expect(page.locator(".scenario-status-badge")).toContainText("5,50 m");
  await page.getByRole("link",{name:"Monitoramento",exact:true}).click();
  await page.getByRole("button",{name:/INEA · 213042120/}).click();
  await page.getByRole("link",{name:"Mapa e cenários",exact:true}).click();
  await expect(page.locator(".scenario-status-badge")).toContainText("5,50 m");
});
