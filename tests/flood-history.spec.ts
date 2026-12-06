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
