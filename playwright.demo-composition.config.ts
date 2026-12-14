import { mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig } from "@playwright/test";

const scratch = resolve("D:/programations/_tmp/floodsim");
if (resolve(process.env.NUGET_SCRATCH ?? "").toLowerCase() !== join(scratch, "nuget").toLowerCase()) {
  throw new Error("Load Usar-Programations.ps1 -Project floodsim before running the DEMO composition.");
}

const directory = process.env.TEST_WORKER_INDEX === undefined
  ? mkdtempSync(join(scratch, "demo-monitor-history-"))
  : process.env.FLOODSIM_DEMO_COMPOSITION_DIR;
if (!directory) throw new Error("DEMO composition worker did not receive its run directory.");

process.env.FLOODSIM_DEMO_COMPOSITION_DIR = directory;
process.env.FLOODSIM_DEMO_COMPOSITION = "1";
process.env.FLOODSIM_ANA_MODE = "synthetic";
process.env.FLOODSIM_ANA_SHARED_STORE_PATH = join(directory, "demo-shared.sqlite");
process.env.FLOODSIM_ENABLE_LIVE_INEA = "false";
delete process.env.FLOODSIM_ANA_SYNTHETIC_SNAPSHOT;
delete process.env.FLOODSIM_ANA_OBSERVED_SNAPSHOT;
delete process.env.FLOODSIM_ENABLE_ANA_UPDATER;
delete process.env.FLOODSIM_ANA_IDENTIFIER;
delete process.env.FLOODSIM_ANA_PASSWORD;
delete process.env.FLOODSIM_LOCAL_HYDRO_DATA_DIR;

export default defineConfig({
  testDir: "./tests",
  testMatch: "demo-monitor-history.spec.ts",
  workers: 1,
  outputDir: join(directory, "results"),
  use: { baseURL: "http://127.0.0.1:3177", channel: process.env.PLAYWRIGHT_CHANNEL },
  webServer: {
    command: "node ./node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3177",
    env: { NODE_DISABLE_COMPILE_CACHE: "1", NEXT_TELEMETRY_DISABLED: "1" },
    port: 3177,
    reuseExistingServer: false,
  },
});
