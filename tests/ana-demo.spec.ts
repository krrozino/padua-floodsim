import { expect, test } from "@playwright/test";

test("reproduz uma série ANA sintética no navegador e recusa dados observados", async ({ page }) => {
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://localhost:3000") return route.abort();
    if (url.pathname === "/api/sgb/flood") {
      return route.fulfill({ status: 503, json: { error: "synthetic_offline_review" } });
    }
    return route.continue();
  });

  const snapshot = {
    schemaVersion: 1,
    classification: "synthetic_fixture",
    stationId: "RHN-58790002",
    unit: "cm",
    gaugeReference: "synthetic:RHN-58790002-fixture",
    cadenceMinutes: 15,
    points: [
      { timestampUtc: "2026-01-01T03:00:00Z", stageCm: 0, qualityFlag: "valid" },
      { timestampUtc: "2026-01-01T03:15:00Z", stageCm: null, qualityFlag: "missing" },
      { timestampUtc: "2026-01-01T04:00:00Z", stageCm: 42, qualityFlag: "suspect" },
    ],
  };
  await page.goto("/");
  await page.getByRole("link", { name: "Histórico", exact: true }).click();
  await page.getByText("Reproduzir série sintética no Histórico", { exact: true }).click();
  const input = page.getByLabel("Arquivo JSON sintético da ANA");
  async function selectSnapshot(classification: string) {
    await input.setInputFiles({
      name: "serie-teste.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ ...snapshot, classification })),
    });
  }

  await selectSnapshot("synthetic_fixture");
  const viewer = page.locator(".hydrograph-viewer");
  await expect(viewer).toContainText("Replay sintético · dados fictícios");
  await expect(viewer).toContainText("0 cm");
  await expect(viewer).toContainText("Lacunas preservadas");
  await expect(viewer.getByLabel("Cursor temporal do hidrograma")).toBeVisible();

  await selectSnapshot("observed");
  await expect(input.locator("..").getByRole("alert")).toContainText("JSON sintético");
  await expect(viewer).toHaveCount(0);
});
