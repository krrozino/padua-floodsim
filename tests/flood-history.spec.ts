import { expect, test } from "./fixtures/offline-map";
import { readFile } from "node:fs/promises";

test("Histórico apresenta cobertura por estação e baixa a procedência do evento", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Histórico", exact: true }).click();
  const detail = page.locator(".history-detail-panel");
  const table = detail.getByRole("table", { name: "Cobertura e qualidade por estação" });
  const inea = table.getByRole("row").filter({ hasText: "INEA-213042120" });

  const selectEvent = (id: string) => page.locator(".history-event-card", { hasText: id }).click();
  for (const [id, monthlyTotal] of [
    ["HIST-2012-01-04", "2.976/2.976"],
    ["HIST-2020-01-25", "19.111/35.136"],
    ["HIST-2022-01-08", "2.975/2.976"],
    ["HIST-2026-02-25", "2.688/2.688"],
  ]) {
    await selectEvent(id);
    await expect(inea).toContainText("Cobertura do evento não quantificada");
    const context = inea.locator("details");
    await expect(context).not.toHaveAttribute("open");
    await expect(inea.getByRole("cell").filter({ hasText: monthlyTotal }).locator(":scope > strong"))
      .toHaveText("Cobertura do evento não quantificada");
    await inea.getByText("Contexto mensal ou anual").click();
    await expect(context).toHaveAttribute("open", "");
    await expect(context).toContainText(monthlyTotal);
    await inea.getByText("Contexto mensal ou anual").click();
  }

  await selectEvent("HIST-2023-01-21");
  await expect(inea).toContainText("Telemetria verificada");
  const ineaPeak = detail.locator(".history-obs-grid")
    .filter({ hasText: "Escala local INEA 213042120" })
    .getByText("Nível máximo observado", { exact: true })
    .locator("xpath=following-sibling::dd[1]");
  await expect(ineaPeak).toContainText("5,238 m");
  await selectEvent("HIST-2023-01-08");
  await expect(inea).toContainText("Lacuna crítica na fonte");
  await expect(ineaPeak).toHaveText("Não disponível");
  await expect(detail.getByText(/Tabela 5.*428 cm.*Mancha.*431 cm/)).toBeVisible();
  const brauna = table.getByRole("row").filter({ hasText: "RHN-58788600" });
  await expect(brauna).toContainText("370/395 leituras não nulas");
  await expect(brauna).toContainText("24 h anteriores ao evento");
  await expect(brauna).toContainText("Sinal travado");
  await expect(detail).toContainText("Séries contínuas e replay interativo indisponíveis");
  await expect(detail.getByLabel("Cursor temporal do hidrograma")).toHaveCount(0);

  const downloading = page.waitForEvent("download");
  await detail.getByRole("button", { name: "Baixar ficha de procedência (Markdown)" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("procedencia-HIST-2023-01-08.md");
  const markdown = await readFile(await download.path(), "utf8");
  expect(markdown).toContain("Lacuna crítica na fonte");
  expect(markdown).toContain("relatorio_sa_padua.pdf");
  expect(markdown).toContain("370/395 leituras não nulas");
  expect(markdown).not.toMatch(/drive\.google|\.xlsx|\.jpe?g|\.png|428 cm|431 cm|5,238 m/i);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

function sgbPayload(level: number) {
  const span = 0.02 + (level - 300) * 0.00004;
  return {
    classification: "official_reference",
    levelCm: level,
    layerName: `COTA_${level}cm`,
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { testStage: level },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [-42.19, -21.55],
                [-42.19 + span, -21.55],
                [-42.19 + span, -21.55 + span],
                [-42.19, -21.55 + span],
                [-42.19, -21.55],
              ],
            ],
          },
        },
      ],
    },
  };
}

test("Histórico module: timeline, filters, station independence, duration decomposition, vertical continuity gate, comparison, control points, and mobile layout", async ({
  page,
}) => {
  await page.route("**/tile.openstreetmap.org/**", (route) => route.abort());
  await page.route("**/demotiles.maplibre.org/**", (route) => route.abort());

  const requestedLevels: number[] = [];
  await page.route("**/api/sgb/flood?*", async (route) => {
    const level = Number(
      new URL(route.request().url()).searchParams.get("level"),
    );
    requestedLevels.push(level);
    await route.fulfill({ json: sgbPayload(level) });
  });

  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto("/");
  await expect(page.locator(".scenario-status-badge")).toHaveClass(/official/);
  expect(requestedLevels).toEqual([425]);

  // Navigate to Histórico
  await page.getByRole("link", { name: "Histórico", exact: true }).click();
  await expect(
    page.getByRole("heading", {
      name: "Histórico hidrológico e acervo de enchentes",
    }),
  ).toBeVisible();

  // No raw internal tokens or mock labels leaked in visible body text
  await expect(page.locator("body")).not.toContainText("official_reference");
  await expect(page.locator("body")).not.toContainText("em breve");
  await expect(page.locator("nav button:disabled")).toHaveCount(0);

  // Verify all 13 cataloged events are listed initially, newest first
  const timelineCards = page.locator(".history-event-card");
  await expect(timelineCards).toHaveCount(13);
  await expect(timelineCards.first()).toContainText("HIST-2026-03-21");
  await expect(page.locator(".history-kpi-strip")).toContainText("5 com base primária e 1 com base secundária");

  // Default selected event is HIST-2026-02-25: generalized vertical continuity block (not mentioning 2012!)
  const detailPanel = page.locator(".history-detail-panel");
  await expect(detailPanel).toContainText("HIST-2026-02-25");
  await expect(detailPanel).toContainText("6,314 m");
  await expect(detailPanel).toContainText("412 cm");
  await expect(detailPanel).toContainText("BLOCKED_LOCAL_DATA");
  const ineaDuration = detailPanel.locator(".history-durations-box").filter({
    hasText: "Transbordo INEA",
  });
  await expect(ineaDuration).toContainText("38,5 h (catálogo anterior, origem pendente de confirmação)");
  await expect(ineaDuration).toContainText("62,5 h (intervalo calculado entre os horários)");
  await expect(ineaDuration).toContainText("Decreto Municipal nº 025/2026, p. 1");
  await expect(ineaDuration).toContainText("Duração física contínua indeterminada");
  await expect(ineaDuration).not.toContainText("duração atribuída à fonte documental");
  await expect(detailPanel).toContainText(
    "Associação histórica ao mapa bloqueada:",
  );
  await expect(detailPanel.locator(".history-blocked-notice")).not.toContainText(
    "2012",
  );

  // Sort chronologically (oldest first -> 2012 first)
  await page.locator("#history-filter-sort").selectOption("oldest_first");
  await expect(timelineCards.first()).toContainText("HIST-2012-01-04");

  // Inspect 2012: DST note and blocked historical map association
  await timelineCards.first().click();
  await expect(detailPanel).toContainText("HIST-2012-01-04");
  await expect(detailPanel).toContainText("BRST");
  await expect(detailPanel).toContainText(
    "Associação histórica ao mapa bloqueada:",
  );

  // Filter by station INEA-213042120 -> must exclude HIST-2023-01-08 (modem outage)
  await page
    .locator("#history-filter-station")
    .selectOption("INEA-213042120");
  await expect(page.locator(".history-timeline-list")).not.toContainText(
    "HIST-2023-01-08",
  );
  await expect(page.locator(".history-timeline-list")).toContainText(
    "HIST-2026-02-25",
  );

  // Clear filters and filter to year 2023
  await page.getByRole("button", { name: "Limpar filtros" }).click();
  await page.locator("#history-filter-year").selectOption("2023");
  await expect(timelineCards).toHaveCount(2);

  // Select HIST-2023-01-08 and verify decomposed EVT-20221231-27 durations (370,75 h / 1.162 / 290,5 h), 428 vs 431 cm, INEA gap, Braúna flatline, and photo credit
  await page
    .locator(".history-event-card", { hasText: "HIST-2023-01-08" })
    .click();
  await expect(detailPanel).toContainText("428 cm");
  await expect(detailPanel).toContainText("431 cm");
  await expect(detailPanel).toContainText("370,75 h");
  await expect(detailPanel).toContainText("1.162 leituras acima do limiar");
  await expect(detailPanel).toContainText("290,5 h");
  await expect(detailPanel).toContainText("LACUNA CRÍTICA");
  await expect(detailPanel).toContainText("81,08%");
  await expect(detailPanel).toContainText("Tiago Vieira / PR Drone");
  await expect(detailPanel).toContainText("Praça Pereira Lima");

  // Filter to 2020 elevated hydrological events -> verify HIST-2020-02-13 separation
  await page.locator("#history-filter-year").selectOption("2020");
  await page
    .locator("#history-filter-class")
    .selectOption("elevated_hydrological_event");
  await expect(timelineCards).toHaveCount(2);
  await page
    .locator(".history-event-card", { hasText: "HIST-2020-02-13" })
    .click();
  await expect(detailPanel).toContainText(
    "Evento hidrológico elevado (sem confirmação urbana)",
  );
  await expect(detailPanel).toContainText("408 cm");

  const bulletin = detailPanel.getByRole("link", { name: /14\/02\/2020 22:00/ });
  await expect(bulletin).toHaveAttribute("href", /20200214_22-/);
  await expect(detailPanel).toContainText("Observado 404 cm · Previsão 442 cm · Limiar operacional 500 cm");
  await expect(detailPanel).toContainText("Publicação indeterminada");
  await expect(detailPanel).toContainText("texto público indexado da tabela (p. 1)");
  await expect(detailPanel).toContainText("Contexto documental sem evento associado");
  await expect(detailPanel.getByRole("link", { name: /19\/02\/2021 15:00/ })).toBeVisible();
  await expect(detailPanel).toContainText("Vigência desconhecida");
  await expect(detailPanel).toContainText("Limiares analíticos retrospectivos");
  await expect(detailPanel).toContainText("Séries contínuas e replay interativo indisponíveis");
  await expect(detailPanel.getByLabel("Cursor temporal do hidrograma")).toHaveCount(0);

  await timelineCards.filter({ hasText: "HIST-2020-02-28" }).click();
  const durations = detailPanel.locator(".history-durations-box").filter({
    hasText: "Métricas acima dos limiares da própria estação",
  });
  await expect(durations.getByText("212 h", { exact: true })).toBeVisible();
  await expect(durations).toContainText("sequência amostral inferida");
  await expect(durations).toContainText("849 leituras");
  await expect(durations).toContainText("212,25 h");
  await expect(durations).toContainText("Duração contínua: não demonstrada");
  await expect(detailPanel.getByRole("link", { name: /02\/03\/2020 08:00/ })).toBeVisible();
  await expect(detailPanel).toContainText("Limiar operacional 400 cm");

  await page.locator("#history-filter-class").selectOption("documented_urban_flood");
  await timelineCards.filter({ hasText: "HIST-2020-01-25" }).click();
  await expect(detailPanel).toContainText("398,5 cm");
  await expect(detailPanel.getByRole("link", { name: /25\/01\/2020 08:00/ })).toBeVisible();
  await expect(detailPanel).toContainText("Abertura do boletim menciona 25/12/2019");
  await expect(detailPanel).toContainText("Base documental primária");
  await expect(detailPanel.locator('.history-doc-card a[href$="decreto_no_007-20_.pdf"]')).toBeVisible();
  await expect(detailPanel).toContainText("Associação histórica ao mapa bloqueada");
  expect(requestedLevels).toEqual([425]);

  // Event comparison tool: valid comparison on INEA (2022 vs 2026) and fail-closed on 2023 outage
  const cmpCard = page.locator(".history-comparison-card");
  await expect(cmpCard).toContainText("-11 cm");
  await expect(cmpCard).toContainText("153,75 h");
  await expect(cmpCard).toContainText("110,75 h");
  await page.locator("#hist-cmp-station").selectOption("INEA-213042120");
  await expect(cmpCard).toContainText("6,452 m");
  await expect(cmpCard).toContainText("6,314 m");
  await page.locator("#hist-cmp-event-b").selectOption("HIST-2023-01-08");
  await expect(cmpCard).toContainText(
    "Comparação bloqueada para a combinação selecionada",
  );

  // Clear filters, select HIST-2023-01-08, and launch independent SGB exploration (4,25 m) without confirmed historical equivalence
  await page.getByRole("button", { name: "Limpar filtros" }).click();
  await page
    .locator(".history-event-card", { hasText: "HIST-2023-01-08" })
    .click();
  await page
    .getByRole("button", {
      name: /Explorar cenário SGB independente \(4,25 m, sem equivalência confirmada\)/,
    })
    .click();

  const histBanner = page.locator(".historical-map-context-banner");
  await expect(histBanner).toBeVisible();
  await expect(histBanner).toContainText("HIST-2023-01-08");
  await expect(histBanner).toContainText(
    "Equivalência altimétrica histórica NÃO confirmada",
  );
  await expect(histBanner).toContainText("não representa inundação observada");

  // Stepping slider to 4,50 m automatically clears exploration context
  await page
    .getByRole("button", { name: "Aumentar cota em 25 centímetros" })
    .click();
  await expect(histBanner).toHaveCount(0);

  // Return to Histórico and launch independent bracketing exploration 4,25 × 4,50 m without interpolation
  await page.getByRole("link", { name: "Histórico", exact: true }).click();
  await page
    .locator(".history-event-card", { hasText: "HIST-2023-01-08" })
    .click();
  await page
    .getByRole("button", {
      name: /Explorar faixa SGB independente 4,25 × 4,50 m/,
    })
    .click();
  await expect(histBanner).toBeVisible();
  await expect(histBanner).toContainText(
    "Exploração independente derivada — faixa SGB 4,25 × 4,50 m",
  );
  await page.getByRole("button", { name: "Voltar ao Histórico" }).click();

  // Verify zero usable coordinate+state pairs disclosure on control points card
  await expect(page.locator(".history-control-points-card")).toContainText(
    "0 pares utilizáveis com coordenada auditada + estado conhecido",
  );

  // Inspect verified control point coordinate (Praça Monsenhor Diniz) on map
  await page
    .locator(".control-point-item", { hasText: "Praça Monsenhor Diniz" })
    .getByRole("button", { name: "Consultar ponto no mapa" })
    .click();
  await expect(page.locator(".location-selected-meta")).toContainText(
    "-21,54321, -42,17721",
  );

  // Mobile responsiveness check (390x844) without horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("link", { name: "Histórico", exact: true }).click();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);

  expect(pageErrors).toEqual([]);
});
