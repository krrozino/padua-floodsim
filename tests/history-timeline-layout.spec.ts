import { readFile } from "node:fs/promises";
import { expect, test, syntheticSgbPayload } from "./fixtures/offline-map";

const TEST_VIEWPORTS = [
  { name: "mobile-360x640", width: 360, height: 640 },
  { name: "mobile-390x844", width: 390, height: 844 },
  { name: "tablet-768x1024", width: 768, height: 1024 },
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
