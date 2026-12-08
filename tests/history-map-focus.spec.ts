import { expect, syntheticSgbPayload, test } from "./fixtures/offline-map";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test("Histórico preserva o bloqueio de associação e permite voltar ao mapa independente", async ({ page }) => {
  await page.route("**/api/sgb/flood?*", (route) => route.fulfill({ json: syntheticSgbPayload(425) }));
  await page.goto("/");
  const history = page.getByRole("link", { name: "Histórico", exact: true });
  await history.tap();
  const cards = page.locator(".history-event-card");
  await expect(cards).toHaveCount(13);
  for (const card of await cards.all()) {
    await card.tap();
    const detail = page.locator(".history-detail-panel");
    await expect(detail).toContainText("Associação histórica ao mapa bloqueada:");
    await expect(detail.getByRole("button", { name: /Associar cenário|Explorar faixa|Abrir extensão/ })).toHaveCount(0);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.getByRole("button", { name: "Voltar ao mapa", exact: true }).tap();
  await page.getByRole("button", { name: "Mapa em foco", exact: true }).tap();
  await expect(page.locator(".map-focus-exploration-note")).toHaveCount(0);
  await page.getByRole("button", { name: "Sair do mapa em foco", exact: true }).tap();
  await history.tap();
  await expect(history).toHaveAttribute("aria-current", "page");
});
