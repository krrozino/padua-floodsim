import { readFile } from "node:fs/promises";
import { expect, test, syntheticSgbPayload } from "./fixtures/offline-map";

const TEST_VIEWPORTS = [
  { name: "mobile-360x640", width: 360, height: 640 },
  { name: "mobile-390x844", width: 390, height: 844 },
  { name: "tablet-768x1024", width: 768, height: 1024 },
  { name: "mobile-landscape-844x390", width: 844, height: 390 },
  { name: "tablet-landscape-1024x768", width: 1024, height: 768 },
  { name: "desktop-1280x720", width: 1280, height: 720 },
  { name: "desktop-1440x900", width: 1440, height: 900 },
] as const;

const WIDTH_TOLERANCE_PX = 2;

for (const vp of TEST_VIEWPORTS) {
  test(`timeline do Histórico ocupa largura útil da coluna em ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.route("**/api/sgb/flood?*", (route) =>
      route.fulfill({ json: syntheticSgbPayload(425) }),
    );
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.getByRole("link", { name: "Histórico", exact: true }).click();

    const column = page.locator(".history-timeline-column");
    const items = page.locator(".history-timeline-item");
    const cards = page.locator(".history-event-card");

    await expect(column).toBeVisible();
    await expect(items).toHaveCount(13);
    await expect(cards).toHaveCount(13);

    const columnBox = await column.boundingBox();
    expect(columnBox).not.toBeNull();
    expect(columnBox!.width).toBeGreaterThanOrEqual(280);

    // Check every visible timeline card's real boundingBox against its column and item
    const count = await cards.count();
    for (let i = 0; i < count; i++) {
      const item = items.nth(i);
      const card = cards.nth(i);
      const itemBox = await item.boundingBox();
      const cardBox = await card.boundingBox();

      expect(itemBox, `item ${i} boundingBox`).not.toBeNull();
      expect(cardBox, `card ${i} boundingBox`).not.toBeNull();

      // Card width must match usable column width (within rounding tolerance)
      expect(
        Math.abs(cardBox!.width - columnBox!.width),
        `card ${i} width (${cardBox!.width}) must match column width (${columnBox!.width}) in ${vp.name}`,
      ).toBeLessThanOrEqual(WIDTH_TOLERANCE_PX);

      expect(
        Math.abs(cardBox!.width - itemBox!.width),
        `card ${i} width (${cardBox!.width}) must match item width (${itemBox!.width}) in ${vp.name}`,
      ).toBeLessThanOrEqual(WIDTH_TOLERANCE_PX);

      // Text inside the card must not overflow horizontally or escape card bounds
      const titleBox = await card.locator("strong").boundingBox();
      const datesBox = await card.locator(".history-card-dates").boundingBox();
      expect(titleBox).not.toBeNull();
      expect(datesBox).not.toBeNull();
      expect(titleBox!.x).toBeGreaterThanOrEqual(cardBox!.x - 1);
      expect(titleBox!.x + titleBox!.width).toBeLessThanOrEqual(
        cardBox!.x + cardBox!.width + WIDTH_TOLERANCE_PX,
      );
      expect(datesBox!.x).toBeGreaterThanOrEqual(cardBox!.x - 1);
      expect(datesBox!.x + datesBox!.width).toBeLessThanOrEqual(
        cardBox!.x + cardBox!.width + WIDTH_TOLERANCE_PX,
      );
    }

    const overflowCheck = await page.evaluate(() => {
      const docOverflow = document.documentElement.scrollWidth > window.innerWidth;
      const cardOverflow = Array.from(document.querySelectorAll(".history-event-card")).some(
        (el) => el.scrollWidth > el.clientWidth + 1,
      );
      return { docOverflow, cardOverflow };
    });
    expect(overflowCheck.docOverflow, `document overflow in ${vp.name}`).toBe(false);
    expect(overflowCheck.cardOverflow, `card text overflow in ${vp.name}`).toBe(false);
  });
}

test("timeline do Histórico mantém acessibilidade, seleção, filtros, ordenação e exportações", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.route("**/api/sgb/flood?*", (route) =>
    route.fulfill({ json: syntheticSgbPayload(425) }),
  );
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "Histórico", exact: true }).click();

  const cards = page.locator(".history-event-card");
  await expect(cards).toHaveCount(13);
  await expect(page.getByText("Exibindo 13 de 13 eventos catalogados.")).toBeVisible();

  // Accessibility: every card is a focusable button and one active card has aria-pressed="true"
  const firstCard = cards.first();
  await expect(firstCard).toHaveAttribute("type", "button");
  await expect(page.locator('.history-event-card[aria-pressed="true"]')).toHaveCount(1);

  // Selection updates detail panel
  const targetCard = cards.filter({ hasText: "HIST-2023-01-08" });
  await targetCard.click();
  await expect(targetCard).toHaveAttribute("aria-pressed", "true");
  const detail = page.locator(".history-detail-panel");
  await expect(detail).toContainText("HIST-2023-01-08");

  // Filters, sorting, and reset
  await page.locator("#history-filter-sort").selectOption("oldest_first");
  await expect(cards.first()).toContainText("HIST-2012-01-04");
  await page.locator("#history-filter-year").selectOption("2022");
  await page.locator("#history-filter-station").selectOption("INEA-213042120");
  await page.locator("#history-filter-class").selectOption("documented_urban_flood");
  await expect(cards).toHaveCount(2);
  await expect(page.getByText("Exibindo 2 de 13 eventos catalogados.")).toBeVisible();

  await page.getByRole("button", { name: "Limpar filtros" }).click();
  await expect(cards).toHaveCount(13);
  await expect(cards.first()).toContainText("HIST-2026-03-21");

  // Authorized exports preserved
  const mdDownloadPromise = page.waitForEvent("download");
  await detail.getByRole("button", { name: "Baixar ficha de procedência (Markdown)" }).click();
  const mdDownload = await mdDownloadPromise;
  expect(mdDownload.suggestedFilename()).toMatch(/^procedencia-HIST-.*\.md$/);
  const mdContent = await readFile(await mdDownload.path(), "utf8");
  expect(mdContent).toContain("HIST-");

  const jsonDownloadPromise = page.waitForEvent("download");
  await detail.getByRole("button", { name: "Baixar metadados de procedência (JSON)" }).click();
  const jsonDownload = await jsonDownloadPromise;
  expect(jsonDownload.suggestedFilename()).toMatch(/^procedencia-HIST-.*\.metadata\.json$/);
  JSON.parse(await readFile(await jsonDownload.path(), "utf8"));
});

test("Histórico 2.0 exibe indicadores dinâmicos, busca local, estado vazio e omite controles locais sem 503 no ambiente público", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const localSeriesCalls: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/history/local-series")) {
      localSeriesCalls.push(req.url());
    }
  });
  await page.route("**/api/sgb/flood?*", (route) =>
    route.fulfill({ json: syntheticSgbPayload(425) }),
  );
  await page.goto("/#historico", { waitUntil: "domcontentloaded" });

  // Dynamic KPIs derived from public catalog (13, 6, 7, 2012–2026)
  const kpiSection = page.getByRole("region", { name: "Indicadores do catálogo histórico" });
  const kpiCards = kpiSection.locator(".history-kpi-card");
  await expect(kpiCards).toHaveCount(4);
  await expect(kpiCards.nth(0)).toContainText("13");
  await expect(kpiCards.nth(1)).toContainText("6");
  await expect(kpiCards.nth(2)).toContainText("7");
  await expect(kpiCards.nth(3)).toContainText("2012–2026");
  await expect(kpiSection).toContainText("não a totalidade das enchentes");

  // Cards distinguish classification with text labels and Portuguese dates
  const urbanCard = page.locator(".history-event-card", { hasText: "HIST-2023-01-08" });
  await expect(urbanCard).toContainText("Inundação urbana documentada");
  await expect(urbanCard).toContainText("31 de dez. de 2022 a 16 de jan. de 2023");

  const hydroCard = page.locator(".history-event-card", { hasText: "HIST-2026-03-21" });
  await expect(hydroCard).toContainText("Evento hidrológico elevado");
  await expect(hydroCard).toContainText("21 a 23 de mar. de 2026");

  // Public hosted capability gate: local series button is NOT in DOM and triggers no 503
  const detail = page.locator(".history-detail-panel");
  await expect(detail.getByRole("button", { name: /Carregar série local autorizada/i })).toHaveCount(0);
  await expect(detail).toContainText("Consulta ao acervo local indisponível aqui");
  expect(localSeriesCalls).toEqual([]);

  // Local search on public fields + active filter pills + empty state
  const searchInput = page.locator("#history-filter-search");
  await searchInput.fill("2012");
  await expect(page.locator(".history-event-card")).toHaveCount(1);
  await expect(page.locator(".history-event-card").first()).toContainText("HIST-2012-01-04");
  await expect(page.getByRole("list", { name: "Filtros ativos" })).toContainText('Busca: "2012"');

  await searchInput.fill("termo-inexistente-xyz");
  await expect(page.locator(".history-event-card")).toHaveCount(0);
  await expect(page.getByText("Nenhum evento encontrado para os filtros selecionados.")).toBeVisible();
  await page.locator(".history-empty-state").getByRole("button", { name: "Limpar filtros" }).click();
  await expect(page.locator(".history-event-card")).toHaveCount(13);
});

test("Histórico 2.0 facilita acesso à ficha e retorno à lista no mobile preservando filtros", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/sgb/flood?*", (route) =>
    route.fulfill({ json: syntheticSgbPayload(425) }),
  );
  await page.goto("/#historico", { waitUntil: "domcontentloaded" });

  // Apply filter and select an event
  await page.locator("#history-filter-class").selectOption("documented_urban_flood");
  await expect(page.locator(".history-event-card")).toHaveCount(6);
  const card2023 = page.locator(".history-event-card", { hasText: "HIST-2023-01-08" });
  await card2023.click();
  await expect(card2023).toHaveAttribute("aria-pressed", "true");

  // Jump to detail panel via inline mobile action right under the selected card
  const inlineOpenBtn = page.getByRole("button", { name: /Abrir ficha selecionada/ });
  await expect(inlineOpenBtn).toBeVisible();
  await inlineOpenBtn.click();
  const detailHeading = page.locator("#history-detail-event-title");
  await expect(detailHeading).toBeFocused();
  await expect(detailHeading).toContainText("Enchente urbana de 8 de janeiro de 2023");

  // Return to timeline preserving filter & selection
  const returnBtn = page.getByRole("button", { name: /Voltar à lista/ });
  await expect(returnBtn).toBeVisible();
  await returnBtn.click();
  await expect(card2023).toBeFocused();
  await expect(page.locator("#history-filter-class")).toHaveValue("documented_urban_flood");
  await expect(page.locator(".history-event-card")).toHaveCount(6);
  await expect(page.getByRole("button", { name: /Ir para a ficha/ })).toBeVisible();
});

test("ficha do Histórico permanece sticky e alcançável no desktop baixo (1024x450) e normal (1440x900) sem overflow", async ({ page }) => {
  for (const vp of [
    { width: 1024, height: 450 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(vp);
    await page.route("**/api/sgb/flood?*", (route) =>
      route.fulfill({ json: syntheticSgbPayload(425) }),
    );
    await page.goto("/#historico", { waitUntil: "domcontentloaded" });

    const detail = page.locator(".history-detail-column");
    const timeline = page.locator(".history-timeline-column");
    await expect(detail).toBeVisible();
    await expect(timeline).toBeVisible();

    // Scroll onto the timeline grid so sticky engages at top: 82px
    const gridTop = await page.evaluate(() => {
      const el = document.querySelector(".history-master-detail");
      return el ? el.getBoundingClientRect().top + window.scrollY : 0;
    });
    await page.evaluate((y) => window.scrollTo(0, y), Math.max(0, gridTop - 40));
    const topBefore = (await detail.boundingBox())!.y;
    await page.evaluate((y) => window.scrollTo(0, y), Math.max(0, gridTop + 140));
    const topAfter = (await detail.boundingBox())!.y;

    expect(topBefore, `sticky top before scroll in ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(70);
    expect(topBefore, `sticky top before scroll in ${vp.width}x${vp.height}`).toBeLessThanOrEqual(92);
    expect(topAfter, `sticky top after +180px scroll in ${vp.width}x${vp.height}`).toBeGreaterThanOrEqual(70);
    expect(topAfter, `sticky top after +180px scroll in ${vp.width}x${vp.height}`).toBeLessThanOrEqual(92);

    const layoutCheck = await page.evaluate(() => {
      const detailEl = document.querySelector(".history-detail-column");
      return {
        docOverflow: document.documentElement.scrollWidth > window.innerWidth,
        detailHeight: detailEl ? detailEl.getBoundingClientRect().height : 0,
        viewportHeight: window.innerHeight,
      };
    });
    expect(layoutCheck.docOverflow, `no horizontal overflow in ${vp.width}x${vp.height}`).toBe(false);
    expect(layoutCheck.detailHeight, `detail column fits viewport in ${vp.width}x${vp.height}`).toBeLessThanOrEqual(
      layoutCheck.viewportHeight - 60,
    );

    // Keyboard focus can reach the export button inside the detail panel without trapping
    const exportBtn = detail.getByRole("button", { name: /Baixar ficha/i });
    await exportBtn.focus();
    await expect(exportBtn).toBeFocused();
  }
});
