import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";

const runtime = process.env.FLOODSIM_ACADEMIC_RUNTIME;
if (!runtime) throw new Error("Informe FLOODSIM_ACADEMIC_RUNTIME com o pacote extraído.");
const guard = resolve("tests/fixtures/hydro/read-only-runtime.cjs");
const origin = "http://127.0.0.1:3057";

export default defineConfig({
  testDir: "./academic-test/tests",
  testMatch: "academic-synthetic.spec.ts",
  workers: 1,
  use: {
    baseURL: origin,
    serviceWorkers: "block",
    launchOptions: {
      channel: process.env.PLAYWRIGHT_CHANNEL || "msedge",
      proxy: { server: "http://127.0.0.1:9", bypass: "127.0.0.1" },
      args: ["--disable-background-networking", "--disable-quic",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    },
  },
  webServer: {
    cwd: runtime,
    command: `node --permission --allow-fs-read=* --allow-addons --require "${guard}" node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3057`,
    url: origin,
    env: {
      NODE_DISABLE_COMPILE_CACHE: "1", NEXT_TELEMETRY_DISABLED: "1",
      FLOODSIM_ANA_MODE: "observed", FLOODSIM_ENABLE_LIVE_INEA: "true",
    },
  },
});
