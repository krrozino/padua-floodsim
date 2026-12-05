import { test, expect, type Page } from "@playwright/test";
import { ANA_POLL_MS, ANA_STATION_ID, type AnaReading } from "../lib/hydro/anaContract";

const endpoint = `/api/hydro/observations?provider=ana&station=${ANA_STATION_ID}`;
const measuredAt = "2026-11-25T02:45:00.000Z";
const retrievedAt = "2026-11-25T02:57:00.000Z";

function synthetic(status: AnaReading["status"], stageM = 0): AnaReading {
  return {
    classification: "synthetic",
    status,
    snapshot: status === "unavailable" ? null : {
      classification: "synthetic",
      stationId: ANA_STATION_ID,
      sourceOffset: "-03:00",
      retrievedAt,
      rows: [
        { measuredAt, updatedAt: null, stageM },
        { measuredAt: "2026-11-25T02:30:00.000Z", updatedAt: null, stageM: null },
      ],
    },
  };
}

async function stubExternalMap(page: Page) {
  await page.route("**/*", (route) => {
    const origin = new URL(route.request().url()).origin;
    return origin === "http://localhost:3000" || origin === "http://127.0.0.1:3000"
      ? route.fallback() : route.abort();
  });
  await page.route("**/api/sgb/flood?*", async (route) => {
    const levelCm = Number(new URL(route.request().url()).searchParams.get("level"));
    await route.fulfill({
      json: {
        classification: "official_reference",
        levelCm,
        layerName: `COTA_${levelCm}cm`,
        geojson: {
          type: "FeatureCollection",
          features: [{
            type: "Feature",
            properties: { testStage: levelCm },
            geometry: {
              type: "Polygon",
              coordinates: [[[-42.19, -21.54], [-42.18, -21.54], [-42.18, -21.53], [-42.19, -21.54]]],
            },
          }],
        },
      },
    });
  });
}

test("Rio Agora apresenta origem, zero, lacunas e horários e reconsulta o snapshot", async ({ page }) => {
  await page.clock.install({ time: new Date(retrievedAt) });
  await stubExternalMap(page);
  let polls = 0;
  await page.route(`**${endpoint}`, async (route) => {
    polls++;
    const status = polls === 1 ? "fresh" : polls === 2 ? "stale" : "unavailable";
    await route.fulfill({ status: status === "unavailable" ? 503 : 200, json: synthetic(status) });
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const card = page.locator("#realtime-card");
  await expect(card).toHaveAttribute("data-classification", "mock");
  await expect(card).toContainText("Demonstração com dados sintéticos");
  await expect(card).toContainText("ANA HidroWebService");
  await expect(card).toContainText("Estação 58790002");
  await expect(card).toContainText("America/Sao_Paulo");
  await expect(card).toContainText("0,00 m");
  await expect(card.locator(`time[datetime="${measuredAt}"]`).first()).toContainText("23:45");
  await expect(card.locator(`time[datetime="${retrievedAt}"]`)).toContainText("23:57");
  const table = card.getByRole("table", { name: "Cotas das últimas 24 horas" });
  await expect(table.getByRole("columnheader")).toHaveText(["Data", "Hora", "Nível (m)"]);
  await expect(table.getByRole("cell", { name: "Sem cota válida" })).toBeVisible();
  await page.clock.fastForward(ANA_POLL_MS + 1_000);
  await expect(card.getByRole("status")).toHaveText("Desatualizado");
  await expect(table).toBeVisible();
  await page.clock.fastForward(ANA_POLL_MS + 1_000);
  await expect(card.getByRole("status")).toHaveText("Indisponível");
  await expect(table).toHaveCount(0);
  expect(polls).toBe(3);
});

test("leitura ANA e mapa SGB são independentes, inclusive em tela estreita", async ({ page }) => {
  await stubExternalMap(page);
  await page.route(`**${endpoint}`, (route) => route.fulfill({ json: synthetic("fresh", 5.2) }));
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const card = page.locator("#realtime-card");
  await expect(card).toContainText("5,20 m");
  await expect(page.locator(".scenario-status-badge")).toContainText("4,25 m");
  for (const stage of ["3,00 m", "5,50 m"]) {
    await page.getByRole("button", { name: stage, exact: true }).click();
    await expect(page.locator(".scenario-status-badge")).toContainText(stage);
    await expect(card).toContainText("5,20 m");
  }
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole("link", { name: "Monitoramento", exact: true }).click();
  await expect(page.locator("#monitoring-section-card").getByRole("table")).toBeVisible();
});

test("leitores não aceitam refresh ou estação alheia e ficam indisponíveis por padrão", async ({ request }) => {
  for (const path of [
    "/api/hydro/observations?refresh=1",
    "/api/hydro/observations?provider=inea&nocache=123",
    endpoint + "&refresh=1",
    "/api/hydro/observations?provider=ana&station=58774000",
    endpoint + "&provider=ana",
  ]) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(400);
    expect(response.headers()["cache-control"]).toBe("no-store");
  }

  const legacy = await request.get("/api/hydro/observations");
  expect(legacy.status()).toBe(503);
  expect(legacy.headers()["cache-control"]).toBe("no-store");
  expect(await legacy.json()).toMatchObject({
    status: "unavailable", latestStage: null, message: expect.stringMatching(/homologação/i),
  });
  const ana = await request.get(endpoint);
  expect(ana.status()).toBe(503);
  expect(ana.headers()["cache-control"]).toBe("no-store");
  expect(await ana.json()).toEqual({ classification: "observed", snapshot: null, status: "unavailable" });
});