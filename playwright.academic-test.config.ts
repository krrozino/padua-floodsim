import { defineConfig } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const receiptFile = process.env.FLOODSIM_ACADEMIC_RECEIPT;
if (!receiptFile) throw new Error("Informe FLOODSIM_ACADEMIC_RECEIPT com o recibo da extração.");
const receipt = JSON.parse(readFileSync(receiptFile, "utf8").replace(/^\uFEFF/, ""));
const runtime = receipt.extracted;
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
if (digest(receipt.archive) !== receipt.sha256 ||
    digest(resolve(runtime, "academic-inputs.json")) !== receipt.manifestSha256 ||
    readFileSync(resolve(runtime, ".next/BUILD_ID"), "utf8").trim() !== receipt.manifestSha256.slice(0, 24)) {
  throw new Error("O arquivo, o manifesto e a compilação precisam corresponder ao recibo.");
}
const guard = resolve("tests/fixtures/hydro/read-only-runtime.cjs");
const origin = "http://127.0.0.1:3057";

export default defineConfig({
  testDir: "./academic-test/tests",
  testMatch: "academic-synthetic.spec.ts",
  workers: 1,
  metadata: { archiveSha256: receipt.sha256, manifestSha256: receipt.manifestSha256 },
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
