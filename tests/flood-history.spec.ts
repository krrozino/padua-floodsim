import { readFile } from "node:fs/promises";
import { expect, test, syntheticSgbPayload } from "./fixtures/offline-map";

const forbidden = /ARCHIVE_SENTINEL_|candidateEventId|coverage_pct|available_records|drive\.google|\.xlsx|370\/395|81,08%|6,314 m|5,238 m|370,75 h|Tiago Vieira/i;

test("Histórico exibe metadados e baixa somente procedência", async ({ page }) => {
  await page.route("**/api/sgb/flood?*", (route) => route.fulfill({ json: syntheticSgbPayload(425) }));
  const response = await page.goto("/");
  expect(await response!.text()).not.toMatch(forbidden);
  await page.getByRole("link", { name: "Histórico", exact: true }).click();
  await expect(page.locator(".history-event-card")).toHaveCount(13);
  await expect(page.locator(".history-event-card").first()).toContainText("HIST-2026-03-21");
  await page.locator("#history-filter-sort").selectOption("oldest_first");
  await expect(page.locator(".history-event-card").first()).toContainText("HIST-2012-01-04");

  const detail = page.locator(".history-detail-panel");
  const table = detail.getByRole("table", { name: "Cobertura e qualidade por estação" });
  const inea = table.getByRole("row").filter({ hasText: "INEA 213042120" });
  for (const id of ["HIST-2012-01-04", "HIST-2020-01-25", "HIST-2022-01-08", "HIST-2026-02-25", "HIST-2023-01-08"]) {
    await page.locator(".history-event-card", { hasText: id }).click();
    await expect(inea).toContainText("Cobertura do evento não publicada");
    expect(await detail.innerText()).not.toMatch(forbidden);
  }

  await expect(detail.getByRole("link", { name: /Tabela 5.*SAH/ })).toHaveAttribute("href", /24903.*#page=17$/);
  await expect(detail.getByRole("link", { name: /Relatório da Mancha/ })).toHaveAttribute("href", /25035.*#page=12$/);
  await expect(detail).toContainText(/Tabela 5[\s\S]*428 cm[\s\S]*Mancha[\s\S]*431 cm/);
  await expect(inea).toContainText("Lacuna crítica na fonte");
  await expect(detail).toContainText("replay interativo indisponíveis para eventos reais");
  await expect(detail.getByLabel("Cursor temporal do hidrograma")).toHaveCount(0);

  const sheet = page.waitForEvent("download");
  await detail.getByRole("button", { name: "Baixar ficha de procedência (Markdown)" }).click();
  const downloaded = await sheet;
  expect(downloaded.suggestedFilename()).toBe("procedencia-HIST-2023-01-08.md");
  const markdown = await readFile(await downloaded.path(), "utf8");
  expect(markdown).toContain("lacuna na cheia de 08/01/2023");
  expect(markdown).toContain("relatorio_sa_padua.pdf");
  expect(markdown).toContain("Decreto Municipal nº 002/2023");
  expect(markdown).not.toMatch(forbidden);
  expect(markdown).not.toMatch(/428 cm|431 cm|Sinal travado|Cobertura do evento/);

  await page.locator(".history-event-card", { hasText: "HIST-2023-01-21" }).click();
  await expect(inea).toContainText("Fonte revisada");
  await expect(detail).not.toContainText("lacuna na cheia");

  const comparison = page.waitForEvent("download");
  await page.getByRole("button", { name: "Baixar comparação documental (Markdown)" }).click();
  const report = await readFile(await (await comparison).path(), "utf8");
  expect(report).toContain("HIST-2022-01-08");
  expect(report).toContain("HIST-2026-02-25");
  expect(report).toContain("Decreto Municipal nº 025/2026");
  expect(report).toContain("RHN 58790002");
  expect(report).not.toMatch(forbidden);
  expect(report).not.toMatch(/INEA 213042120|Fonte revisada|412 cm|423 cm/);
});

test("Histórico filtra medições verificadas e mantém a comparação independente no celular", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.route("**/api/sgb/flood?*", (route) => route.fulfill({ json: syntheticSgbPayload(425) }));
  await page.goto("/");
  await page.getByRole("link", { name: "Histórico", exact: true }).click();
  const cards = page.locator(".history-event-card");
  const station = page.locator("#history-filter-station");
  const year = page.locator("#history-filter-year");
  const classification = page.locator("#history-filter-class");
  await page.locator("#history-filter-sort").selectOption("oldest_first");
  await station.selectOption("INEA-213042120");
  await year.selectOption("2022");
  await classification.selectOption("documented_urban_flood");
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toContainText("HIST-2022-01-08");
  await expect(cards.nth(1)).toContainText("HIST-2022-02-04");
  await station.selectOption("RHN-58788600");
  await year.selectOption("2020");
  await classification.selectOption("elevated_hydrological_event");
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText("HIST-2020-02-28");
  await page.getByRole("button", { name: "Limpar filtros" }).click();
  await expect(cards).toHaveCount(13);
  await expect(cards.first()).toContainText("HIST-2026-03-21");

  const decree = "https://www.santoantoniodepadua.rj.gov.br/portal/arquivo/2/2020/01-janeiro/decreto_no_007-20_.pdf";
  await cards.filter({ hasText: "HIST-2020-01-25" }).click();
  await expect(page.getByRole("link", { name: /Decreto Municipal nº 007\/2020/ })).toHaveAttribute("href", decree);
  const sheetDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Baixar ficha de procedência (Markdown)" }).click();
  const sheet = await readFile(await (await sheetDownload).path(), "utf8");
  expect(sheet).toContain(decree);
  expect(sheet).not.toMatch(forbidden);

  await page.locator("#hist-cmp-station").selectOption("INEA-213042120");
  await page.locator("#hist-cmp-event-b").selectOption("HIST-2022-02-04");
  const compare = page.getByRole("button", { name: "Baixar comparação documental (Markdown)" });
  const comparisonDownload = page.waitForEvent("download");
  await compare.click();
  const comparison = await readFile(await (await comparisonDownload).path(), "utf8");
  expect(comparison).toContain("INEA 213042120");
  expect(comparison).toContain("HIST-2022-02-04");
  expect(comparison).not.toMatch(forbidden);
  await page.locator("#hist-cmp-event-b").selectOption("HIST-2022-01-08");
  await expect(compare).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});
