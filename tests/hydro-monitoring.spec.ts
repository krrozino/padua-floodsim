import { test, expect, type Page } from "@playwright/test";
import { ANA_DEMO_MODE, ANA_POLL_MS, ANA_STATION_ID, ANA_UNCONFIRMED_OFFSET, isAnaReading, type AnaReading } from "../lib/hydro/anaContract";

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

test("Rio Agora reconsulta e recupera após snapshot inválido ou indisponível", async ({ page }) => {
  await page.clock.install({ time: new Date(retrievedAt) });
  await stubExternalMap(page);
  let polls = 0;
  await page.route(`**${endpoint}`, async (route) => {
    polls++;
    const responses = [
      synthetic("fresh"), synthetic("stale"), synthetic("fresh", 9),
      synthetic("fresh", 1.25), synthetic("unavailable"), synthetic("fresh", 1.5),
    ];
    const reading = responses[polls - 1] ?? responses[5];
    if (polls === 3 && reading.snapshot) {
      reading.snapshot.rows[0].updatedAt = "2026-11-26T02:45:00.000Z";
    }
    await route.fulfill({ status: reading.status === "unavailable" ? 503 : 200, json: reading });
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
  await expect(card.locator(`time[datetime="${retrievedAt}"]`)).toContainText("02:57 UTC");
  const table = card.getByRole("table", { name: "Cotas das últimas 24 horas" });
  await expect(table.getByRole("columnheader")).toHaveText(["Data", "Hora", "Nível (m)"]);
  await expect(table.getByRole("cell", { name: "Sem cota válida" })).toBeVisible();
  await page.clock.fastForward(ANA_POLL_MS + 1_000);
  await expect(card.getByRole("status")).toHaveText("Desatualizado");
  await expect(table).toBeVisible();
  await page.clock.fastForward(ANA_POLL_MS + 1_000);
  await expect(card.getByRole("status")).toHaveText("Indisponível");
  await expect(table).toHaveCount(0);
  await expect(card.getByText("9,00 m", { exact: true })).toHaveCount(0);
  await page.clock.fastForward(ANA_POLL_MS + 1_000);
  await expect(card.getByRole("status")).toHaveText("Atualizado");
  await expect(card).toContainText("1,25 m");
  await page.clock.fastForward(ANA_POLL_MS + 1_000);
  await expect(card.getByRole("status")).toHaveText("Indisponível");
  await expect(table).toHaveCount(0);
  await page.clock.fastForward(ANA_POLL_MS + 1_000);
  await expect(card.getByRole("status")).toHaveText("Atualizado");
  await expect(card).toContainText("1,50 m");
  expect(polls).toBe(6);
});

test("Rio Agora separa consulta recente da idade da medição com fuso desconhecido", async ({ page }) => {
  await page.clock.install({ time: new Date(retrievedAt) });
  await stubExternalMap(page);
  const reading: AnaReading = {
    status: "fresh",
    classification: "observed",
    snapshot: {
      classification: "observed",
      stationId: ANA_STATION_ID,
      sourceOffset: ANA_UNCONFIRMED_OFFSET,
      retrievedAt,
      rows: [{ measuredAt: "2026-11-24T13:00:00.000", updatedAt: null, stageM: 1.25 }],
    },
  };
  await page.route(`**${endpoint}`, (route) => route.fulfill({ json: reading }));
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const card = page.locator("#realtime-card");
  await expect(card).toHaveAttribute("data-classification", "observed");
  await expect(card.getByRole("status")).toHaveText("Consulta recente");
  await expect(card).toContainText("a idade da medição é desconhecida");
  await expect(card).toContainText("24/11/2026 às 13:00 (fonte)");
  await expect(card.locator(`time[datetime="${retrievedAt}"]`)).toContainText("02:57 UTC");
  reading.status = "stale";
  await page.clock.fastForward(ANA_POLL_MS + 1_000);
  await expect(card.getByRole("status")).toHaveText("Desatualizado");
  await expect(card.getByText("A consulta está atrasada.")).toBeVisible();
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

test("Dados e fontes e metodologia atribuem Rio Agora à ANA e preservam as referências", async ({ page }) => {
  await stubExternalMap(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "Dados e fontes", exact: true }).click();
  const sources = page.locator("article").filter({ hasText: "Rio Agora — ANA HidroWebService" });
  await expect(sources).toContainText("Santo Antônio de Pádua II (58790002)");
  await expect(sources).toContainText("Referência documental legada");
  await expect(sources).toContainText("INEA 213042120 / ANA FLU 58774000");
  await expect(sources.getByRole("link", { name: /Documentação ANA/ })).toHaveAttribute(
    "href", "https://www.ana.gov.br/hidrowebservice/swagger-ui/index.html",
  );

  await page.getByRole("link", { name: "Sobre e metodologia", exact: true }).click();
  const methodology = page.locator("article").filter({
    has: page.getByRole("heading", { name: "Independência entre Rio Agora e cenários SGB" }),
  });
  await expect(methodology).toContainText("ANA HidroWebService");
  await expect(methodology).toContainText("Santo Antônio de Pádua II (58790002)");
  await expect(methodology).toContainText("não seleciona nem altera automaticamente as manchas");
  await expect(methodology).toContainText("datum vertical");
  await expect(methodology).toContainText("INEA 213042120 (ANA FLU 58774000)");
  await expect(page.getByRole("note")).toContainText("Esta plataforma não substitui os alertas");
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
  expect((await request.get(endpoint + "&demo=1")).status()).toBe(400);
  const ana = await request.get(endpoint);
  expect(ana.headers()["cache-control"]).toBe("no-store");
  if (process.env.FLOODSIM_ANA_MODE === ANA_DEMO_MODE) {
    expect(ana.status()).toBe(200);
    const body: unknown = await ana.json();
    expect(isAnaReading(body)).toBe(true);
    expect(body).toMatchObject({ status: "fresh", classification: "synthetic" });
  } else {
    expect(ana.status()).toBe(503);
    expect(await ana.json()).toEqual({ classification: "observed", snapshot: null, status: "unavailable" });
  }
});
test("Rio Agora em modo demo lê uma série sintética real do endpoint local", async ({ page }) => {
  test.skip(process.env.FLOODSIM_ANA_MODE !== ANA_DEMO_MODE, "requer inicialização com modo demo");
  await stubExternalMap(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "Monitoramento", exact: true }).click();
  const card = page.locator("#monitoring-section-card");
  await expect(card).toHaveAttribute("data-classification", "mock");
  await expect(card).toContainText("Demonstração com dados sintéticos");
  await expect(card).toContainText("Formato ANA HidroWebService · Estação 58790002");
  await expect(card).toContainText("Horários de medição simulados");
  await expect(card).toContainText("Horário da geração");
  await expect(card).toContainText("0,00 m");
  const table = card.getByRole("table", { name: "Cotas das últimas 24 horas" });
  await expect(table.getByRole("row")).toHaveCount(97);
  await expect(table.getByRole("cell", { name: "Sem cota válida" })).toHaveCount(1);
});
