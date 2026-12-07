import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
if (!process.argv[2]) throw new Error("Informe um diretório de saída novo em D:.");
const output = resolve(process.argv[2]);
const fromRoot = relative(root, output);
if (!fromRoot || (!fromRoot.startsWith(".." + sep) && !isAbsolute(fromRoot))) {
  throw new Error("A saída deve ficar fora da worktree.");
}

// Only these inputs are physically available to the academic compilation.
const shared = [
  "package.json", "package-lock.json", "tsconfig.json", "postcss.config.mjs", "vercel.json",
  "app/globals.css",
  "components/history/EventComparisonPanel.tsx",
  "components/history/EventDetailPanel.tsx",
  "components/history/FloodHistorySection.tsx",
  "components/history/HistoricalHydrographViewer.tsx",
  "components/monitoring/AnaRiverCard.tsx",
  "lib/history/hydrographCore.ts",
  "lib/history/hydrographTypes.ts",
  "lib/history/normalize.ts",
  "lib/history/publicHistory.ts",
  "lib/history/publicHistoryDownload.ts",
  "lib/hydro/anaContract.ts",
  "lib/hydro/anaSeries.ts",
  "lib/hydro/anaSynthetic.ts",
  "tests/fixtures/hydro/ana-58790002-synthetic.json",
];
const entries = [
  "app/layout.tsx", "app/page.tsx", "app/api/hydro/observations/route.ts",
];
const files = [...shared.map(path => [path, path]), ...entries.map(path => ["academic-test/" + path, path])];
mkdirSync(output);
const manifest = files.map(([source, path]) => {
  const bytes = readFileSync(join(root, source));
  const target = join(output, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes, { flag: "wx" });
  return { source, path, sha256: createHash("sha256").update(bytes).digest("hex") };
});
writeFileSync(join(output, "academic-inputs.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
symlinkSync(realpathSync(join(root, "node_modules")), join(output, "node_modules"), "junction");
const next = join(output, "node_modules", "next", "dist", "bin", "next");
const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };
// Webpack supports reusing the installed dependency junction from an isolated input directory.
const build = spawnSync(process.execPath, [next, "build", "--webpack"], { cwd: output, env, stdio: "inherit" });
if (build.error) throw build.error;
process.exitCode = build.status ?? 1;
