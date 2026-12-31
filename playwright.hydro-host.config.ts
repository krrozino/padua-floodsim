import { defineConfig } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const runtime = process.env.FLOODSIM_TEST_HOST_BUILD;
if (!runtime) throw new Error("Informe a compilação isolada já auditada.");
execFileSync(process.execPath, ["scripts/build-hydro-host.mjs", runtime, "--verify-build"], { stdio:"inherit" });

const demo = process.env.FLOODSIM_TEST_HOST_DEMO === "1";
for (const key of Object.keys(process.env)) {
  if (/^FLOODSIM_(ANA_|LOCAL_|ENABLE_|PRIVATE_)|^VERCEL/.test(key)) delete process.env[key];
}
const server = "http://127.0.0.1:3181";
const guard = resolve("tests/fixtures/hydro/read-only-runtime.cjs");

export default defineConfig({
  testDir: "./tests",
  testMatch: "hydro-host.pw.ts",
  workers: 1,
  timeout: 60_000,
  expect: {timeout: 12_000},
  use: {
    baseURL: server,
    serviceWorkers:"block",
    launchOptions: {
      channel:process.env.PLAYWRIGHT_CHANNEL || "msedge",
      proxy:{server:"http://127.0.0.1:9", bypass:"127.0.0.1"},
      args:["--disable-background-networking","--disable-quic",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    },
  },
  webServer: {
    cwd: runtime,
    command: `node --permission --allow-fs-read=* --allow-addons --require "${guard}" node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3181`,
    url:server,
    reuseExistingServer:false,
    env:{NODE_DISABLE_COMPILE_CACHE:"1", NEXT_TELEMETRY_DISABLED:"1", VERCEL:"1", VERCEL_ENV:"preview",
      FLOODSIM_ANA_MODE: demo ? "demo" : "observed", FLOODSIM_ENABLE_LIVE_INEA:"true"},
  },
});
