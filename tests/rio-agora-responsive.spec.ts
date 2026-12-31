import type { Page } from "@playwright/test";
import { expect, syntheticSgbPayload, test } from "./fixtures/offline-map";
import { ANA_STATION_ID } from "../lib/hydro/anaContract";
import { createAnaSyntheticSnapshot } from "../lib/hydro/anaSynthetic";

const VIEWPORTS = [
  { name: "mobile-360x640", width: 360, height: 640 },
  { name: "mobile-390x844", width: 390, height: 844 },
  { name: "landscape-844x390", width: 844, height: 390 },
  { name: "tablet-768x1024", width: 768, height: 1024 },
  { name: "landscape-1024x450", width: 1024, height: 450 },
  { name: "desktop-1024x768", width: 1024, height: 768 },
  { name: "desktop-1280x720", width: 1280, height: 720 },
  { name: "desktop-1440x900", width: 1440, height: 900 },
] as const;

const FIXED_NOW = new Date("2026-12-07T18:00:00.000Z");

async function setupOfflineRoutes(page: Page): Promise<string[]> {
  await page.clock.setFixedTime(FIXED_NOW);
  const disallowedExternalUrls: string[] = [];
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === "http://localhost:3000" || url.origin === "http://127.0.0.1:3000") {
      return route.fallback();
    }
    if (url.hostname === "demotiles.maplibre.org") {
      return route.fulfill({
        status: 200,
        contentType: "application/x-protobuf",
        body: Buffer.alloc(0),
      });
    }
    if (url.hostname !== "tile.openstreetmap.org") {
      disallowedExternalUrls.push(url.toString());
    }
    return route.fallback();
  });

  await page.route("**/api/sgb/flood?*", async (route) => {
    const levelCm = Number(new URL(route.request().url()).searchParams.get("level"));
    await route.fulfill({ json: syntheticSgbPayload(levelCm) });
  });

  const snapshot = createAnaSyntheticSnapshot(FIXED_NOW, { cadenceMs: 900_000 });
  await page.route(`**/api/hydro/observations?provider=ana&station=${ANA_STATION_ID}`, async (route) => {
    await route.fulfill({
      status: 200,
      json: {
        status: "fresh",
        classification: "synthetic",
        observationState: "recent_measurement",
        timezoneConfirmed: true,
        unitOriginal: "cm",
        crosswalkValidated: false,
        availableRanges: ["6h", "12h", "24h"],
        publishedAt: null,
        rainfall: null,
        snapshot,
      },
    });
  });

  return disallowedExternalUrls;
}

for (const vp of VIEWPORTS) {
  test(`Rio Agora responsividade e zero overflow em ${vp.name}`, async ({ page }) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.setViewportSize({ width: vp.width, height: vp.height });
    const disallowedExternalUrls = await setupOfflineRoutes(page);
    await page.goto("/", { waitUntil: "domcontentloaded" });

    const card = page.locator("#realtime-card");
    await expect(card).toBeVisible();
    await expect(card.getByRole("status")).toHaveText("Atualizado");
    await expect(card.locator("[data-observation-state='recent_measurement']")).toBeVisible();
    await expect(card).toContainText("cm originais (÷ 100)");
    await expect(card.getByLabel("Indicadores verificáveis da janela")).toContainText("cobertura indisponível");
    await expect(card.getByLabel("Gráfico interativo de nível do Rio Pomba")).toBeVisible();

    const mapOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
    expect(mapOverflow, `Overflow horizontal no Mapa em ${vp.name}`).toBe(true);

    await page.getByRole("link", { name: "Monitoramento", exact: true }).click();
    const monitoringCard = page.locator("#monitoring-section-card");
    await expect(monitoringCard).toBeVisible();
    await expect(monitoringCard.getByRole("table", { name: "Cotas das últimas 24 horas" })).toBeVisible();

    const monitoringOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
    expect(monitoringOverflow, `Overflow horizontal em Monitoramento em ${vp.name}`).toBe(true);

    const clipped = await page.locator(
      '#monitoring-section-card, #monitoring-section-card .river-grid, #monitoring-section-card .rio-agora-chart-panel, [aria-label="Estação em análise"] button',
    ).evaluateAll(elements => elements.filter(el => el.scrollWidth > el.clientWidth + 1)
      .map(el => el.className));
    expect(clipped, `Conteúdo cortado em ${vp.name}`).toEqual([]);
    const header = page.locator(".topbar");
    if (vp.width === 390) expect(await header.evaluate(el => el.clientHeight)).toBeLessThan(130);
    await page.mouse.move(0, 0);
    const size = vp.width === 1024 ? vp.width + "x" + vp.height : String(vp.width);
    await page.screenshot({ path: test.info().outputPath("monitoramento-" + size + ".png") });
    if ([390, 1440].includes(vp.width)) {
      const chart = monitoringCard.locator(".rio-agora-chart-panel");
      const clip = await chart.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return {x: rect.left + window.scrollX, y: rect.top + window.scrollY, width:rect.width, height:rect.height};
      });
      await page.evaluate(() => window.scrollTo(0,0));
      await page.screenshot({fullPage:true, clip, path:test.info().outputPath("hidrograma-" + vp.width + ".png")});
    }
    expect(disallowedExternalUrls).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
}

test("Rio Agora acessibilidade por teclado, zoom, filtro de janela e compatibilidade com Mapa em foco", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setupOfflineRoutes(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });

  const card = page.locator("#realtime-card");
  const chart = card.getByLabel("Gráfico interativo de nível do Rio Pomba");
  const tooltip = chart.getByTestId("rio-agora-tooltip");
  await expect(tooltip).toBeVisible();
  const initialTooltip = await tooltip.textContent();

  // Keyboard navigation across chart points
  const activePoint = chart.locator('[data-chart-point="true"][tabindex="0"]');
  await activePoint.focus();
  await expect(activePoint).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  const afterArrowText = await tooltip.textContent();
  expect(afterArrowText).not.toBe(initialTooltip);

  await page.keyboard.press("Home");
  const firstPointText = await tooltip.textContent();
  await page.keyboard.press("End");
  expect(await tooltip.textContent()).not.toBe(firstPointText);

  // Keyboard zoom controls
  const zoomInBtn = chart.getByRole("button", { name: "Aproximar gráfico" });
  await zoomInBtn.focus();
  await page.keyboard.press("Enter");
  await expect(chart).toContainText("Zoom 2×");
  const resetZoomBtn = chart.getByRole("button", { name: "Redefinir zoom" });
  await resetZoomBtn.focus();
  await page.keyboard.press("Enter");
  await expect(chart).toContainText("Zoom 1×");

  // Client-side window switching (6h / 12h / 24h)
  await expect(card.getByRole("table", { name: "Cotas das últimas 24 horas" }).locator("tbody tr")).toHaveCount(96);
  await chart.getByRole("button", { name: "6h", exact: true }).click();
  await expect(card.getByRole("table", { name: "Cotas das últimas 6 horas" }).locator("tbody tr")).toHaveCount(24);
  await chart.getByRole("button", { name: "24h", exact: true }).click();
  await expect(card.getByRole("table", { name: "Cotas das últimas 24 horas" }).locator("tbody tr")).toHaveCount(96);

  // Disabled unauthorized windows
  for (const disabledName of ["7d", "30d", "Personalizado"]) {
    const btn = chart.getByRole("button", { name: disabledName, exact: true });
    await expect(btn).toBeDisabled();
    await expect(btn).toHaveAttribute("aria-disabled", "true");
  }

  // Map Focus compatibility preserved
  await page.getByRole("button", { name: "Mapa em foco", exact: true }).click();
  await expect(page.locator(".platform-root")).toHaveClass(/is-map-focused/);
  await expect(page.locator("#map-information-panel")).toBeHidden();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);

  await page.getByRole("button", { name: "Sair do mapa em foco", exact: true }).click();
  await expect(page.locator("#map-information-panel")).toBeVisible();
  await expect(card).toBeVisible();
  await expect(card).toContainText("0,00 m");
});
