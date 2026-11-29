import { expect, syntheticSgbPayload, test } from "./fixtures/offline-map";

test("compact map controls and focus mode preserve scenario state on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/sgb/flood?*", async (route) => {
    const level = Number(new URL(route.request().url()).searchParams.get("level"));
    const geometry = { type: "Polygon", coordinates: [[[-42.19,-21.54],[-42.18,-21.54],[-42.18,-21.53],[-42.19,-21.53],[-42.19,-21.54]]] };
    await route.fulfill({ json: {
      classification: "official_reference", levelCm: level, layerName: `COTA_${level}cm`,
      geojson: { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry }] },
    } });
  });
  await page.goto("/");
  await expect(page.locator(".scenario-status-badge")).toHaveClass(/official/);
  const expanded = page.locator("#scenario-expanded-controls");
  await page.getByRole("button", { name: "Recolher controles" }).click();
  await expect(expanded).toBeHidden();
  await page.getByRole("button", { name: "Aumentar cota compacta em 25 centímetros" }).click();
  await expect(page.getByRole("combobox", { name: "Cota SGB", exact: true })).toHaveValue("450");
  await page.getByRole("button", { name: "Recolher camadas", exact: true }).click();
  await page.getByRole("button", { name: "Mapa em foco", exact: true }).click();
  await expect(page.locator("#map-information-panel")).toBeHidden();
  await expect(page.locator(".platform-root")).toHaveClass(/is-map-focused/);
  await expect(page.getByRole("button", { name: "Sair do mapa em foco" })).toBeVisible();
  await expect(page.locator(".map-focus-notice")).toBeVisible();
  await page.getByRole("button", { name: "Camadas", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Mancha SGB" })).toBeVisible();
  await page.getByRole("button", { name: "Recolher camadas" }).click();
  await page.getByRole("button", { name: "Comparar cenários", exact: true }).click();
  await page.getByRole("combobox", { name: "Cota B", exact: true }).selectOption("500");
  await expect(page.getByRole("combobox", { name: "Cota A", exact: true })).toHaveValue("450");
  await expect(page.getByRole("combobox", { name: "Cota B", exact: true })).toHaveValue("500");
  await page.keyboard.press("Escape");
  await expect(page.locator("#map-information-panel")).toBeVisible();
  await page.getByRole("button", { name: "Expandir controles" }).click();
  await expect(page.getByLabel("Cota A de referência SGB")).toHaveValue("450");
  await expect(page.getByLabel("Cota B de referência SGB")).toHaveValue("500");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("short landscape focus keeps the official notice, attribution and map usable", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await page.route("**/api/sgb/flood?*", (route) => route.fulfill({
    json: syntheticSgbPayload(425),
  }));

  await page.goto("/");
  await expect(page.locator(".scenario-status-badge.official")).toBeVisible();
  await page.getByRole("button", { name: "Mapa em foco", exact: true }).click();
  const notice = page.locator(".map-focus-notice");
  await expect(notice).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("combobox", { name: "Cota SGB", exact: true })).toBeInViewport();
  await expect(page.getByRole("checkbox", { name: "Mancha SGB" })).toBeInViewport();
  await expect(page.locator(".maplibregl-ctrl-attrib")).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("link", { name: "SGB/CPRM (2024)" })).toBeVisible();
  await expect(page.locator(".compact-stage-reference")).toBeInViewport({ ratio: 1 });
  const canvas = page.locator(".maplibregl-canvas");
  expect((await canvas.boundingBox())?.height).toBeGreaterThanOrEqual(190);
  await canvas.click();
  await page.getByRole("button", { name: "Sair do mapa em foco", exact: true }).click();
  await expect(page.getByTestId("location-selected-coords")).toContainText("Clique no mapa");
});

test("keyboard focus, camera, layers and point survive entering and leaving focus", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const requestedLevels: number[] = [];
  await page.route("**/api/sgb/flood?*", (route) => {
    const level = Number(new URL(route.request().url()).searchParams.get("level"));
    requestedLevels.push(level);
    return route.fulfill({ json: syntheticSgbPayload(level) });
  });
  await page.goto("/");
  await expect(page.locator(".scenario-status-badge.official")).toBeVisible();

  const enterFocus = page.getByRole("button", { name: "Mapa em foco", exact: true });
  const exitFocus = page.getByRole("button", { name: "Sair do mapa em foco", exact: true });
  const canvas = page.getByLabel("Mapa interativo de Santo Antônio de Pádua", { exact: true });
  const coords = page.getByTestId("location-selected-coords").locator("strong");
  const canvasSize = () => canvas.evaluate((element: HTMLCanvasElement) => ({
    width: element.width,
    height: element.height,
  }));
  const coordinatesAt = async (dx: number, dy: number) => {
    const box = await canvas.boundingBox();
    if (!box) throw new Error("Map canvas was not displayed");
    const previous = await coords.count() ? await coords.textContent() : null;
    await canvas.click({ position: { x: Math.floor(box.width / 2) + dx, y: Math.floor(box.height / 2) + dy } });
    await expect(coords).not.toHaveText(previous ?? "");
    return coords.textContent();
  };
  const sampleCamera = async () => [
    await coordinatesAt(0, 0),
    await coordinatesAt(-65, 32),
    await coordinatesAt(-95, -24),
  ];
  const original = await sampleCamera();
  let changed = original;
  for (const key of ["ArrowRight", "Equal", "Shift+ArrowRight", "Shift+ArrowUp"]) {
    await canvas.focus();
    await page.keyboard.press(key);
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    const next = await sampleCamera();
    expect(next).not.toEqual(changed);
    changed = next;
  }
  expect(changed[0]).not.toBe(original[0]);
  const selected = changed[2];
  const regularSize = await canvasSize();

  const stations = page.getByRole("checkbox", { name: "Estações hidrológicas" });
  await stations.uncheck();
  await enterFocus.focus();
  await page.keyboard.press("Enter");
  await expect(exitFocus).toBeFocused();
  await expect(exitFocus).toHaveAttribute("aria-expanded", "false");
  await expect.poll(canvasSize).not.toEqual(regularSize);
  await expect(page.getByRole("navigation", { name: "Navegação principal" })).toHaveCount(0);
  await page.keyboard.press("Tab");
  await expect(canvas).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(exitFocus).toBeFocused();
  await expect(exitFocus).toHaveCSS("outline-style", "solid");
  await expect(stations).not.toBeChecked();

  const layers = page.getByRole("button", { name: "Recolher camadas", exact: true });
  await layers.focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("button", { name: "Camadas", exact: true })).toBeFocused();
  await expect(stations).toHaveCount(0);

  const legend = page.getByRole("button", { name: "Legenda do mapa", exact: true });
  const expand = page.getByRole("button", { name: "Expandir controles", exact: true });
  const collapse = page.getByRole("button", { name: "Recolher controles", exact: true });
  await expand.focus();
  await page.keyboard.press("Space");
  await expect(collapse).toBeFocused();
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("slider")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(expand).toBeFocused();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("slider")).toHaveCount(0);

  await legend.focus();
  await page.keyboard.press("Space");
  await expect(legend).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#map-focus-legend")).toContainText("Cenário oficial SGB (2024)");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Fonte e metodologia", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(exitFocus).toBeVisible();
  await expect(page.getByRole("button", { name: "Fonte e metodologia", exact: true })).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(enterFocus).toBeFocused();
  await expect(enterFocus).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("button", { name: "Recolher controles", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Camadas", exact: true })).toHaveAttribute("aria-expanded", "false");
  await expect(coords).toHaveText(selected ?? "");
  await expect.poll(canvasSize).toEqual(regularSize);
  expect(await sampleCamera()).toEqual(changed);
  expect(requestedLevels).toEqual([425]);
});

test("compact comparison shows loading and error, then retries only the unavailable stage", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  const requestedLevels: number[] = [];
  let failStageB = true;
  const failure = Promise.withResolvers<void>();
  await page.route("**/api/sgb/flood?*", async (route) => {
    const level = Number(new URL(route.request().url()).searchParams.get("level"));
    requestedLevels.push(level);
    if (level === 550 && failStageB) {
      failStageB = false;
      await failure.promise;
      return route.fulfill({ status: 502, json: { error: "fixture unavailable" } });
    }
    return route.fulfill({ json: syntheticSgbPayload(level) });
  });
  await page.goto("/");
  await expect(page.locator(".scenario-status-badge.official")).toBeVisible();
  await page.getByRole("button", { name: "Mapa em foco", exact: true }).click();
  await page.getByRole("button", { name: "Comparar cenários", exact: true }).click();
  const status = page.locator(".compact-scenario-controls .scenario-status-badge");
  try {
    await expect(status).toContainText("Carregando cenários SGB");
  } finally {
    failure.resolve();
  }
  await expect(status).toContainText("comparação pausada");
  await expect(page.locator(".map-focus-notice")).toBeInViewport({ ratio: 1 });
  const retry = page.getByRole("button", { name: "Tentar novamente", exact: true });
  await expect(retry).toBeInViewport({ ratio: 1 });
  await retry.press("Enter");
  await expect(status).toContainText("Comparação A 4,25 m × B 5,50 m");
  await expect(status.locator("output")).toBeFocused();
  expect(requestedLevels).toEqual([425, 550, 550]);

  await page.getByRole("button", { name: "Cenário único", exact: true }).click();
  const stage = page.getByRole("combobox", { name: "Cota SGB", exact: true });
  await stage.selectOption("550");
  await expect(page.getByRole("button", { name: "Aumentar cota compacta em 25 centímetros" })).toBeDisabled();
  await stage.selectOption("300");
  await expect(page.getByRole("button", { name: "Diminuir cota compacta em 25 centímetros" })).toBeDisabled();
});
