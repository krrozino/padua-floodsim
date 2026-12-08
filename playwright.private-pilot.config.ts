import { mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig } from "@playwright/test";

const scratch = resolve("D:/programations/_tmp/floodsim");
if (resolve(process.env.NUGET_SCRATCH ?? "").toLowerCase() !== join(scratch, "nuget").toLowerCase()) {
  throw new Error("Load Usar-Programations.ps1 -Project floodsim before running the private pilot.");
}

// Playwright reloads the config inside each worker after assigning its index.
// Only the controller creates a directory, regardless of its inherited environment.
const directory = process.env.TEST_WORKER_INDEX === undefined
  ? mkdtempSync(join(scratch, "rio-agora-private-"))
  : process.env.FLOODSIM_PRIVATE_PILOT_DIRECTORY;
if (!directory) throw new Error("Private pilot worker did not receive its run directory.");
process.env.FLOODSIM_PRIVATE_PILOT_DIRECTORY = directory;
process.env.FLOODSIM_PRIVATE_PILOT = "1";
if (process.env.FLOODSIM_PRIVATE_PILOT_OFF === "1") delete process.env.FLOODSIM_ANA_MODE;
else process.env.FLOODSIM_ANA_MODE = "synthetic";
process.env.FLOODSIM_ANA_SYNTHETIC_SNAPSHOT = join(directory, "snapshot.json");
process.env.FLOODSIM_ENABLE_LIVE_INEA = "false";
delete process.env.FLOODSIM_ENABLE_ANA_UPDATER;
delete process.env.FLOODSIM_ANA_IDENTIFIER;
delete process.env.FLOODSIM_ANA_PASSWORD;

export default defineConfig({
  testDir: "./tests",
  testMatch: "rio-agora-private-pilot.spec.ts",
  workers: 1,
  outputDir: join(directory, "results"),
  use: { baseURL: "http://127.0.0.1:3176", channel: process.env.PLAYWRIGHT_CHANNEL },
  webServer: {
    command: 'node --permission "--allow-fs-read=*" --allow-addons --require ./tests/fixtures/hydro/read-only-runtime.cjs ./node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3176',
    env: { NODE_DISABLE_COMPILE_CACHE: "1", NEXT_TELEMETRY_DISABLED: "1" },
    port: 3176,
    reuseExistingServer: false,
  },
});
