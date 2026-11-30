import { expect, syntheticSgbPayload, test } from "./fixtures/offline-map";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/sgb/flood?*", async (route) => {
    const level = Number(new URL(route.request().url()).searchParams.get("level"));
    await route.fulfill({ json: syntheticSgbPayload(level) });
  });
});

test("abre Dados e fontes por endereço e recupera as seções no histórico do navegador", async ({ page }) => {
  const navigation = page.getByRole("navigation", { name: "Navegação principal" });
  const mapLink = navigation.getByRole("link", { name: "Mapa e cenários" });
  const sourcesLink = navigation.getByRole("link", { name: "Dados e fontes" });
  const sourcesHeading = page.getByRole("heading", { name: "Dados e fontes" });
  const map = page.getByRole("region", { name: "Mapa e cenários de inundação" });

  await page.goto("/#fontes");
  await expect(sourcesHeading).toBeVisible();
  await expect(sourcesLink).toHaveAttribute("aria-current", "page");
  await expect(map).toBeHidden();
  await page.reload();
  await expect(sourcesHeading).toBeVisible();

  await page.keyboard.press("Tab");
  await expect(mapLink).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/#mapa$/);
  await expect(map).toBeVisible();
  await expect(mapLink).toHaveAttribute("aria-current", "page");
  await page.goBack();
  await expect(page).toHaveURL(/\/#fontes$/);
  await expect(sourcesHeading).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL(/\/#mapa$/);
  await expect(map).toBeVisible();
  await page.reload();
  await expect(map).toBeVisible();

  await sourcesLink.click();
  await page.getByRole("button", { name: "Ver no mapa" }).first().click();
  await expect(page).toHaveURL(/\/#mapa$/);
  await expect(page.locator(".scenario-status-badge")).toContainText("3,00 m");
  await page.goBack();
  await expect(sourcesHeading).toBeVisible();
  await page.goForward();
  await expect(page.locator(".scenario-status-badge")).toContainText("3,00 m");

  await page.goto("/#secao-desconhecida");
  await expect(map).toBeVisible();
  await expect(mapLink).toHaveAttribute("aria-current", "page");
});

test.describe("navegação no celular", () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });

  test("abre o mapa e Dados e fontes por toque sem rolagem horizontal", async ({ page }) => {
    await page.goto("/#mapa");
    const navigation = page.getByRole("navigation", { name: "Navegação principal" });
    await navigation.getByRole("link", { name: "Dados e fontes" }).tap();
    await expect(page).toHaveURL(/\/#fontes$/);
    await expect(page.getByRole("heading", { name: "Dados e fontes" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await navigation.getByRole("link", { name: "Mapa e cenários" }).tap();
    await expect(page).toHaveURL(/\/#mapa$/);
    await expect(page.getByRole("region", { name: "Mapa e cenários de inundação" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
});
