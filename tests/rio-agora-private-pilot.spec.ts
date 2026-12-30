import { execFile } from "node:child_process";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { pilotNodeArgs } from "./fixtures/hydro/pilotEnvironment";
import { ANA_POLL_MS, ANA_WINDOW_MS, isAnaReading } from "../lib/hydro/anaContract";
import { createAnaSyntheticSnapshot } from "../lib/hydro/anaSynthetic";

const pilot = process.env.FLOODSIM_PRIVATE_PILOT === "1";
const disabled = process.env.FLOODSIM_PRIVATE_PILOT_OFF === "1";
const root = process.env.TEMP ?? "";
const stationEndpoint = "/api/hydro/observations?provider=ana&station=58790002";
const exec = promisify(execFile);

test.skip(!pilot, "Requer a configuracao local playwright.private-pilot.config.ts");
test.beforeEach(({}, testInfo) => {
  test.skip(basename(testInfo.config.configFile ?? "") !== "playwright.private-pilot.config.ts");
});

test("Rio Agora reads a private file and polls independently of the synthetic writer", async ({ page, request }) => {
  test.skip(disabled, "Requires the synthetic reader");
  const path = resolve(process.env.FLOODSIM_ANA_SYNTHETIC_SNAPSHOT ?? "");
  expect(dirname(dirname(path)).toLowerCase()).toBe(resolve(root).toLowerCase());

  expect((await request.get(stationEndpoint)).status()).toBe(503);
  const expired = createAnaSyntheticSnapshot(new Date(Date.now() - ANA_WINDOW_MS));
  await writeFile(path, JSON.stringify(expired), { flag: "wx" });
  try {
    expect((await request.get(stationEndpoint)).status()).toBe(503);

    const stale = createAnaSyntheticSnapshot(new Date(Date.now() - 60 * 60_000));
    const previous = JSON.stringify(stale);
    await writeFile(path, previous);
    const update = (...args: string[]) => exec(process.execPath, [
      ...pilotNodeArgs(dirname(path)), "scripts/run-ana-snapshot.ts", "--synthetic", "--once", ...args,
    ]);
    await expect(update("--failure")).rejects.toMatchObject({ code: 1 });
    expect(await readFile(path, "utf8")).toBe(previous);

    await page.clock.install();
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://127.0.0.1:3176") return route.abort();
      if (url.pathname === "/api/sgb/flood") return route.fulfill({ status: 503 });
      return route.continue();
    });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const card = page.locator("#realtime-card");
    await expect(card.getByRole("status")).toHaveText("Desatualizado");

    const writers = await Promise.all([update(), update()]);
    expect(writers.map(({ stdout }) => stdout.trim().split(" ").at(-1)).sort((a = "", b = "") => a.localeCompare(b))).toEqual(["saved", "skipped"]);
    const saved = await readFile(path, "utf8");
    const response = await request.get(stationEndpoint);
    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toBe("no-store");
    const reading: unknown = await response.json();
    expect(isAnaReading(reading)).toBe(true);
    if (!isAnaReading(reading) || !reading.snapshot) throw new Error("Missing valid snapshot");
    const { rows, retrievedAt, sourceOffset, stationId } = reading.snapshot;
    expect({ sourceOffset, stationId }).toEqual({ sourceOffset: "-03:00", stationId: "58790002" });
    expect(rows).toHaveLength(96);
    expect(rows[0].stageM).toBe(0);
    expect(rows[1].stageM).toBe(1.5725);
    expect(rows[2].stageM).toBeNull();
    expect(rows.filter((row) => row.stageM === null)).toHaveLength(1);
    const ages = rows.map(({ measuredAt }) => Date.parse(retrievedAt) - Date.parse(measuredAt));
    expect(ages.every((age) => age > 0 && age < ANA_WINDOW_MS)).toBe(true);
    expect(ages.slice(1).every((age, index) => age - ages[index] === 15 * 60_000)).toBe(true);

    await page.clock.fastForward(ANA_POLL_MS + 1_000);
    await expect(card.getByRole("status")).toHaveText("Atualizado");
    await expect(card).toHaveAttribute("data-classification", "mock");
    await expect(card).toContainText("0,00 m");
    await expect(card.locator(`time[datetime="${retrievedAt}"]`)).toBeVisible();
    await expect(card.getByRole("cell", { name: "Sem cota v\u00e1lida" })).toBeVisible();
    await page.getByRole("link", { name: "Histórico", exact: true }).click();
    await page.getByText("Reproduzir série sintética no Histórico", { exact: true }).click();
    await page.locator("#ana-demo-file").setInputFiles({
      name: "snapshot-sintetico.json", mimeType: "application/json", buffer: Buffer.from(saved),
    });
    const cursor = page.getByRole("slider", { name: "Cursor temporal do hidrograma" });
    await expect(cursor).toBeVisible();
    const start = await cursor.inputValue();
    await cursor.press("End");
    expect(await cursor.inputValue()).not.toBe(start);
    expect(await readFile(path, "utf8")).toBe(saved);
    expect((await readdir(dirname(path))).filter((name) => name.startsWith(basename(path)))).toEqual([basename(path)]);
  } finally {
    await rm(path, { force: true });
  }
});

test("Rio Agora stays disabled with a valid synthetic file still present", async ({ request }) => {
  test.skip(!disabled, "Requires the disabled reader");
  const path = resolve(process.env.FLOODSIM_ANA_SYNTHETIC_SNAPSHOT ?? "");
  expect(dirname(dirname(path)).toLowerCase()).toBe(resolve(root).toLowerCase());
  const saved = JSON.stringify(createAnaSyntheticSnapshot(new Date()));
  await writeFile(path, saved, { flag: "wx" });
  try {
    const response = await request.get(stationEndpoint);
    expect(response.status()).toBe(503);
    expect(await response.json()).toEqual({ status: "unavailable", classification: "observed", snapshot: null });
    expect(await readFile(path, "utf8")).toBe(saved);
  } finally {
    await rm(path, { force: true });
  }
});
