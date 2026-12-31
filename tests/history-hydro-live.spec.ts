import { test, expect, syntheticSgbPayload } from "./fixtures/offline-map";
import { ANA_STATION_NAME, ANA_ATTRIBUTION } from "../lib/hydro/anaContract";
import { ANA_ARCHIVE_VERSION } from "../lib/hydro/anaArchive";

test("Histórico consulta apenas a pedido, distingue demonstração e preserva intervalos sem leitura", async ({ page }) => {
  await page.setViewportSize({width:360, height:640});
  let requests = 0;
  await page.route("**/api/sgb/flood?*", (route) => route.fulfill({json:syntheticSgbPayload(425)}));
  await page.route("**/api/hydro/series?*", (route) => {
    requests += 1;
    const q = new URL(route.request().url()).searchParams;
    const from = q.get("from")!;
    const end = new Date(Date.parse(from) + 86_400_000).toISOString();
    const meta = {
      classification:"derived", sourceClassification:"synthetic", resolution:"day", stationId:"58790002",
    };
    return route.fulfill({json:{
      ...meta, status:"available", from, to:q.get("to"), stationName:ANA_STATION_NAME,
      attribution:ANA_ATTRIBUTION, canExport:false, message:"",
      summaries:[{
        ...meta, startUtc:from, endUtc:end, firstAt:from, lastAt:from, peakAt:from, firstM:0, lastM:0,
        minM:0, maxM:0, valid:1, count:1, conflicts:0, maxGapMs:null, coverage:null, version:ANA_ARCHIVE_VERSION,
      }],
    }});
  });
  await page.goto("/#historico");
  await page.locator("#history-filter-quality").selectOption("gap");
  await page.locator("#history-card-HIST-2023-01-08").click();
  await page.getByRole("button", { name:/Explorar séries deste período/ }).click();
  const a = page.getByRole("region", { name:"Série A", exact:true });
  await expect(a).toBeVisible();
  await expect(a.getByLabel("Primeiro dia UTC")).toHaveValue("2022-12-31");
  expect(requests).toBe(0);
  const submit = a.getByRole("button", {name:"Consultar resumos"});
  await submit.click();
  await expect(a).toContainText("Dados sintéticos não representam este evento");
  await expect(a.getByRole("slider")).toHaveCount(0);
  await a.getByLabel("Intervalo documental").selectOption("");
  await submit.click();
  await expect(a).toContainText("Resumos de dados sintéticos");
  await expect(a).toContainText("1 de 17 dias");
  await expect(a).toContainText("0 m");
  const cursor = a.getByRole("slider", {name:"Cursor dos resumos"});
  await cursor.press("ArrowRight");
  await expect(a).toContainText("Lacuna · sem leitura válida");
  await a.getByRole("button", {name:"Reproduzir resumos"}).click();
  await a.getByRole("button", {name:"Pausar"}).click();
  await a.getByRole("button", {name:"Ver em UTC"}).click();
  await expect(a.getByRole("button", {name:/Exportar/})).toHaveCount(0);
  await page.getByRole("button", {name:"Comparar outro recorte"}).click();
  const b = page.getByRole("region", { name:"Série B", exact:true });
  await b.getByLabel("Último dia UTC").fill("2024-03-01");
  await expect(b.getByRole("button", {name:"Consultar resumos"})).toBeDisabled();
  await expect(a.getByRole("slider")).toBeVisible();
  expect(requests).toBe(2);
  for (const [width,height] of [[360,640],[390,844],[768,1024],[844,390],[1024,450],[1024,768],[1280,720],[1440,900]]) {
    await page.setViewportSize({width,height});
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(await a.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const clipped = await a.locator("select").evaluateAll(fields => {
      const ctx = document.createElement("canvas").getContext("2d")!;
      return fields.filter(field => {
        const style = getComputedStyle(field);
        ctx.font = style.font;
        const text = (field as HTMLSelectElement).selectedOptions[0].text;
        return ctx.measureText(text).width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + 18 > field.clientWidth;
      }).map(field => field.parentElement?.querySelector("span")?.textContent);
    });
    expect(clipped, `Rótulos cortados em ${width}x${height}`).toEqual([]);
    await a.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().top -
      document.querySelector(".topbar")!.getBoundingClientRect().bottom - 8));
    const size = width === 1024 ? width + "x" + height : String(width);
    await page.screenshot({path:test.info().outputPath("historico-" + size + ".png")});
  }
});
