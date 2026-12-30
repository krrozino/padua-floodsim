import { join } from "node:path";
import { defineConfig } from "@playwright/test";
import { pilotNodeArgs, preparePilot } from "./tests/fixtures/hydro/pilotEnvironment";

const directory = preparePilot("FLOODSIM_DEMO_COMPOSITION_DIR", "demo-monitor-history-");
process.env.FLOODSIM_DEMO_COMPOSITION = "1";
process.env.FLOODSIM_ANA_MODE = "synthetic";
process.env.FLOODSIM_ANA_SHARED_STORE_PATH = join(directory, "demo-shared.sqlite");

export default defineConfig({
  testDir: "./tests",
  testMatch: "demo-monitor-history.spec.ts",
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  outputDir: join(directory, "results"),
  use: { baseURL: "http://127.0.0.1:3177", channel: process.env.PLAYWRIGHT_CHANNEL },
  webServer: {
    command: ["node", ...pilotNodeArgs(directory),
      "./node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3177"].join(" "),
    env: { NODE_DISABLE_COMPILE_CACHE: "1", NEXT_TELEMETRY_DISABLED: "1" },
    port: 3177,
    reuseExistingServer: false,
  },
});
