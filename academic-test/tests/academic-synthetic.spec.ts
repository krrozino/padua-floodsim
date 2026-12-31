import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

const archive = /ARCHIVE_SENTINEL|HIST-\d{4}-\d{2}-\d{2}|historicalCatalog|candidate_events|drive\.google|rigeo\.sgb|428 cm|431 cm|\.xlsx/i;

test("Histórico fictício tem filtros, downloads e replay local", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const external: string[] = [];
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (new URL(url).origin === "http://127.0.0.1:3057") return route.continue();
    external.push(url);
    return route.abort();
  });
  const response = await page.goto("/");
  expect(await response!.text()).not.toMatch(archive);
  await page.getByRole("link", { name: "Histórico", exact: true }).click();
  const kpiCards = page.getByRole("region", { name: "Indicadores do catálogo histórico" }).locator(".history-kpi-card");
  await expect(kpiCards).toHaveCount(4);
  await expect(kpiCards.nth(0)).toContainText("2");
  await expect(kpiCards.nth(1)).toContainText("1");
  await expect(kpiCards.nth(2)).toContainText("1");
  await expect(kpiCards.nth(3)).toContainText("1999–2000");
  await expect(page.getByRole("button", { name: /Carregar série local autorizada/i })).toHaveCount(0);
  await expect(page.getByText("Séries por período e comparação instrumental")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Explorar séries deste período/ })).toHaveCount(0);
  const events = page.locator(".history-event-card");
  await expect(events).toHaveCount(2);
  await page.locator("#history-filter-station").selectOption("DEMO-B");
  await expect(events).toHaveCount(1);
  await expect(events).toContainText("DEMO-1999-12");
  await page.getByRole("button", { name: "Limpar filtros" }).click();
  await expect(events).toHaveCount(2);
  for (const label of ["Baixar ficha de procedência (Markdown)", "Baixar comparação documental (Markdown)"]) {
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: label, exact: true }).click();
    const text = await readFile(await (await download).path(), "utf8");
    expect(text).toContain("Evento fictício");
    expect(text).not.toMatch(archive);
    expect(text).not.toMatch(/https?:\/\//i);
  }
  await expect(page.getByText(/replay interativo indisponíveis para eventos reais/)).toBeVisible();
  await page.getByText("Reproduzir série sintética no Histórico", { exact: true }).click();
  const slider = page.getByRole("slider", { name: "Cursor temporal do hidrograma" });
  const initial = await slider.inputValue();
  await slider.press("End");
  expect(await slider.inputValue()).not.toBe(initial);
  await page.getByRole("link", { name: "Rio Agora", exact: true }).click();
  const now = page.getByRole("article", { name: "Rio Agora" });
  await expect(now).toHaveAttribute("data-classification", "mock");
  await expect(now).toContainText("Demonstração com dados sintéticos");
  await expect(now.getByLabel("Indicadores verificáveis da janela")).toContainText("95 de 96");
  await expect(now.locator('[data-variation="24h"]')).toContainText("Indisponível");
  const chart = now.getByLabel("Gráfico interativo de nível do Rio Pomba");
  await expect(chart.locator("[data-gap-band]")).toHaveCount(1);
  await expect(chart.getByTestId("rio-agora-tooltip")).toContainText("UTC");
  await chart.getByRole("button", {name:"Aproximar gráfico"}).click();
  await expect(chart).toContainText("Zoom 2×");
  await chart.getByRole("button", {name:"Redefinir zoom"}).click();
  await chart.screenshot({path: test.info().outputPath("academico-360.png")});
  await expect(now.getByRole("row")).toHaveCount(97);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect(external).toEqual([]);
});

test("o runtime rejeita entradas alheias e serve apenas API sintética", async ({ request }) => {
  const ana = await request.get("/api/hydro/observations?provider=ana&station=58790002");
  expect(ana.status()).toBe(200);
  expect(ana.headers()["cache-control"]).toBe("no-store");
  const body = await ana.json();
  expect(body.classification).toBe("synthetic");
  expect(body.snapshot.rows).toHaveLength(96);
  expect(body.snapshot.rows.some((row: { stageM: number | null }) => row.stageM === 0)).toBe(true);
  expect(body.snapshot.rows.some((row: { stageM: number | null }) => row.stageM === null)).toBe(true);
  expect(await ana.text()).not.toMatch(archive);
  const inea = await request.get("/api/hydro/observations");
  expect(inea.status()).toBe(503);
  expect(inea.headers()["cache-control"]).toBe("no-store");
  expect(await inea.text()).not.toMatch(archive);
  expect((await request.get("/api/hydro/observations?provider=ana&refresh=1")).status()).toBe(400);
  expect((await request.get("/api/sgb/flood?level=425")).status()).toBe(404);
  for (const url of ["/api/history/local-series", "/__private/inea/archive", "/api/hydro/series", "/api/internal/ana-collect"]) {
    expect((await request.get(url)).status()).toBe(404);
  }
  const rsc = await request.get("/?_rsc=proof", { headers: { RSC: "1" } });
  expect(rsc.headers()["content-type"]).toContain("text/x-component");
  expect(await rsc.text()).not.toMatch(archive);
});
