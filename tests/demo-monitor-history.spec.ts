import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { pilotNodeArgs } from "./fixtures/hydro/pilotEnvironment";

const exec = promisify(execFile);
const demoActive = process.env.FLOODSIM_DEMO_COMPOSITION === "1";

test.skip(!demoActive, "Requer playwright.demo-composition.config.ts");
test.beforeEach(({}, testInfo) => {
  test.skip(basename(testInfo.config.configFile ?? "") !== "playwright.demo-composition.config.ts");
});

test("DEMO composition shows Rio Agora shared store + empty-window preservation and isolated Private INEA history", async ({ page, request }) => {
  const dir = process.env.FLOODSIM_DEMO_COMPOSITION_DIR!;
  const dbPath = process.env.FLOODSIM_ANA_SHARED_STORE_PATH!;
  const validFixture = join(dir, "fixture-valid.json");
  const emptyFixture = join(dir, "fixture-empty.json");

  const localNow = new Date(Date.now() - 3 * 60 * 60_000 - 2 * 60_000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ") + ".0";
  await writeFile(
    validFixture,
    JSON.stringify({
      status: "OK",
      code: 200,
      items: [
        {
          codigoestacao: "58790002",
          Data_Hora_Medicao: localNow,
          Data_Atualizacao: localNow,
          Cota_Adotada: "248",
          Cota_Adotada_Status: "0",
        },
      ],
    }),
    "utf8",
  );
  await writeFile(emptyFixture, JSON.stringify({ status: "OK", code: 200, items: [] }), "utf8");

  // 1. Before collection: Rio Agora endpoint fails closed (503) and local-series route is blocked (503)
  expect((await request.get("/api/hydro/observations?provider=ana&station=58790002")).status()).toBe(503);
  const blockedLocal = await request.get("/api/history/local-series?eventId=HIST-2023-01-08&stationId=RHN-58790002");
  expect(blockedLocal.status()).toBe(503);
  expect((await blockedLocal.json()).reasonCode).toBe("blocked_local_data");

  // 2. Populate shared store via CLI with valid fixture, then run empty-window refresh (--ignore-cadence)
  const firstRun = await exec(process.execPath, [...pilotNodeArgs(dir), "scripts/run-ana-snapshot.ts", "--synthetic", "--once"], {
    env: { ...process.env, FLOODSIM_ANA_SHARED_STORE_PATH: dbPath, FLOODSIM_ANA_SYNTHETIC_FIXTURE: validFixture },
  });
  expect(firstRun.stdout).toMatch(/Snapshot ANA \(synthetic\): saved/);

  const secondRun = await exec(process.execPath, [...pilotNodeArgs(dir), "scripts/run-ana-snapshot.ts", "--synthetic", "--once", "--ignore-cadence"], {
    env: { ...process.env, FLOODSIM_ANA_SHARED_STORE_PATH: dbPath, FLOODSIM_ANA_SYNTHETIC_FIXTURE: emptyFixture },
  });
  expect(secondRun.stdout).toMatch(/Snapshot ANA \(synthetic\): skipped_empty/);

  const liveRes = await request.get("/api/hydro/observations?provider=ana&station=58790002");
  expect(liveRes.status()).toBe(200);
  const reading = await liveRes.json();
  expect(reading.status).toBe("fresh");
  expect(reading.classification).toBe("synthetic");
  expect(reading.snapshot).toMatchObject({ classification: "synthetic", stationId: "58790002" });
  expect(reading.snapshot.rows[0].stageM).toBe(2.48);

  // 3. Render the combined UI in loopback and verify both Monitoramento and Histórico Privado
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://127.0.0.1:3177") return route.abort();
    if (url.pathname === "/__private/inea/archive") {
      const stationParam = url.searchParams.get("station") || "INEA-213042120";
      const isPonte = stationParam === "INEA-BE7176FE";
      const stations = [
        {
          station: "INEA-213042120",
          label: "Santo Antônio de Pádua",
          anaFluCrossReference: "58774000",
          unit: "cm",
          classification: "synthetic_fixture",
          coverage: { first: "2013-01-01T00:00:00Z", last: "2013-01-01T23:45:00Z", totalRows: 4 },
        },
        {
          station: "INEA-BE7176FE",
          label: "Ponte Paraoquena",
          anaFluCrossReference: "58789000",
          unit: "cm",
          classification: "synthetic_fixture",
          coverage: { first: "2013-01-01T00:00:00Z", last: "2013-01-01T23:45:00Z", totalRows: 4 },
        },
      ];
      return route.fulfill({
        status: 200,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          station: isPonte ? "INEA-BE7176FE" : "INEA-213042120",
          label: isPonte ? "Ponte Paraoquena" : "Santo Antônio de Pádua",
          anaFluCrossReference: isPonte ? "58789000" : "58774000",
          unit: "cm",
          classification: "synthetic_fixture",
          source: "Fixture sintética local",
          authorizationStatus: "synthetic",
          crosswalkValidated: false,
          date: "2013-01-01",
          verification: "all",
          clockNote: "Fixture sintética identificada: até 2014 em BRT/BRST convertida para UTC.",
          unresolvedCount: 0,
          coverage: { first: "2013-01-01T00:00:00Z", last: "2013-01-01T23:45:00Z", totalRows: 4 },
          stations,
          rows: [
            { time: "2013-01-01T02:00:00Z", raw: isPonte ? 180 : 210, corrected: isPonte ? 180 : 210, conflict: 0, verificationState: "verified", quality: null, origin: "synthetic" },
            { time: "2013-01-01T02:15:00Z", raw: isPonte ? 185 : 215, corrected: isPonte ? 185 : 215, conflict: 0, verificationState: "verified", quality: null, origin: "synthetic" },
            { time: "2013-01-01T02:30:00Z", raw: isPonte ? 190 : 220, corrected: isPonte ? 190 : 220, conflict: 0, verificationState: "verified", quality: null, origin: "synthetic" },
            { time: "2013-01-01T02:45:00Z", raw: isPonte ? 188 : 218, corrected: isPonte ? 188 : 218, conflict: 0, verificationState: "verified", quality: null, origin: "synthetic" },
          ],
        }),
      });
    }
    if (url.pathname === "/api/sgb/flood") return route.fulfill({ status: 503 });
    return route.continue();
  });

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "Monitoramento", exact: true }).click();
  const monitor = page.locator("#monitoring-section-card");
  await expect(monitor.locator(".river-grid")).toContainText("2,48 m");
  await expect(monitor).toContainText("Demonstração com dados sintéticos");
  await expect(monitor).toContainText("ANA HidroWebService");

  await page.screenshot({ path: join(dir, "demo-monitor.png"), fullPage: false });
  await page.getByRole("link", { name: "Histórico", exact: true }).click();
  const privateHeading = page.getByRole("heading", { name: /INEA · Histórico privado/i });
  await privateHeading.scrollIntoViewIfNeeded();
  await expect(privateHeading).toBeVisible();
  await expect(page.getByRole("article", { name: /INEA · Histórico privado/i }).getByText("crosswalkValidated: false")).toBeVisible();

  const stationSelect = page.locator("#private-inea-station");
  await stationSelect.selectOption("INEA-BE7176FE");
  await expect(page.getByRole("article", { name: /INEA · Histórico privado/i }))
    .toContainText("Estação INEA-BE7176FE (Ponte Paraoquena)");
  await expect(privateHeading).toContainText("Fixture sintética identificada");

  await page.screenshot({ path: join(dir, "demo-monitor-history.png"), fullPage: false });
});
