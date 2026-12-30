import { join } from "node:path";
import { defineConfig } from "@playwright/test";
import { pilotNodeArgs, preparePilot } from "./tests/fixtures/hydro/pilotEnvironment";

const directory = preparePilot("FLOODSIM_PRIVATE_PILOT_DIRECTORY", "rio-agora-private-");
process.env.FLOODSIM_PRIVATE_PILOT = "1";
if (process.env.FLOODSIM_PRIVATE_PILOT_OFF !== "1") process.env.FLOODSIM_ANA_MODE = "synthetic";
process.env.FLOODSIM_ANA_SYNTHETIC_SNAPSHOT = join(directory, "snapshot.json");

export default defineConfig({
  testDir: "./tests",
  testMatch: "rio-agora-private-pilot.spec.ts",
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  outputDir: join(directory, "results"),
  use: { baseURL: "http://127.0.0.1:3176", channel: process.env.PLAYWRIGHT_CHANNEL },
  webServer: {
    command: ["node", ...pilotNodeArgs(),
      "./node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3176"].join(" "),
    env: { NODE_DISABLE_COMPILE_CACHE: "1", NEXT_TELEMETRY_DISABLED: "1" },
    port: 3176,
    reuseExistingServer: false,
  },
});
